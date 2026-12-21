import crypto from 'node:crypto';
import os from 'node:os';
import { extractItemSignals, getActiveLeasesBySlot } from './factory-protocol.mjs';
import {
  addIssueAssignees,
  fetchIssueSnapshot,
  postGitHubComment,
  removeIssueAssignees,
} from './github-sync.mjs';
import { matchesAssigneeRule, normalizeItemAssignees } from './rule-engine.mjs';

const INSTANCE_ID_KV_KEY = 'sidecar_instance_id';

/**
 * Resolve or persist a stable per-data-dir instance identifier used to distinguish
 * concurrent Sidecar processes even when sharing the same GitHub login.
 */
export function resolveSidecarInstanceId(db, explicitInstanceId = '') {
  const clean = String(explicitInstanceId || '').trim();
  if (clean) return clean;
  if (db && typeof db.getKv === 'function') {
    const existing = String(db.getKv(INSTANCE_ID_KV_KEY, '') || '').trim();
    if (existing) return existing;
    const generated = `inst-${crypto.randomUUID().slice(0, 8)}`;
    if (typeof db.setKv === 'function') {
      db.setKv(INSTANCE_ID_KV_KEY, generated, Date.now());
    }
    return generated;
  }
  return `inst-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Determine whether a dispatch target should perform GitHub CAS lease claim + readback backoff.
 * Enabled automatically for assignee-sharded subscriptions or when `rules.claimReadback` is true.
 */
export function shouldUseClaimReadback(sub, target) {
  if (!sub || !target || target.status !== 'ready') return false;
  if (target.routeMode === 'notify-only') return false;
  const rules = sub.rules || {};
  if (rules.claimReadback === false) return false;
  if (rules.claimReadback === true) return true;
  const hasSharding =
    (Array.isArray(rules.assignees) && rules.assignees.length > 0) ||
    Boolean(rules.unassignedOnly);
  return hasSharding && rules.respectLeases !== false;
}

function buildLeaseCommentBody(payload, actionLabel, note = '') {
  const tag = `<!-- factory:lease ${JSON.stringify(payload)} -->`;
  if (payload.status === 'released') {
    return `${tag}\n【${payload.unit}】释放租约 (slot=${payload.slot})${note ? `：${note}` : ''}`;
  }
  return `${tag}\n【${payload.unit}】【${actionLabel}】并发认领占位 (slot=${payload.slot}, sub=${payload.subscriptionId}, instance=${payload.instanceId}, expiresAt=${payload.expiresAt})`;
}

async function persistItemReadbackSnapshot(db, item, rawIssue, events, nowMs) {
  if (!db) {
    return {
      refreshedItem: {
        ...item,
        assignees: rawIssue
          ? (rawIssue.assignees || []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
          : item.assignees || [],
      },
      refreshedEvents: events,
      refreshedSignals: extractItemSignals(rawIssue || item, events, nowMs),
    };
  }
  if (Array.isArray(events) && events.length > 0) {
    db.upsertRepoEvents(item.repo, item.number, events);
  }
  const allEvents = db.listRepoEvents(item.repo, item.number);
  const sourceItem = rawIssue || item;
  const signals = extractItemSignals(sourceItem, allEvents, nowMs);
  const assignees = rawIssue
    ? (rawIssue.assignees || []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
    : Array.isArray(item.assignees)
      ? item.assignees
      : [];

  const saved = db.upsertRepoItem(
    {
      ...item,
      ...(rawIssue
        ? {
            title: rawIssue.title ?? item.title ?? '',
            body: rawIssue.body ?? item.body ?? '',
            state: rawIssue.state || item.state || 'open',
            updated_at_iso: rawIssue.updated_at || item.updated_at_iso || '',
            updated_at_ms: Date.parse(rawIssue.updated_at || '') || item.updated_at_ms || nowMs,
          }
        : {}),
      labels: signals.labels,
      assignees,
      stage: signals.stage,
      priority: signals.priority,
      priority_rank: signals.priorityRank,
      track: signals.track,
      is_best_of_2: signals.isBestOf2,
      has_winner: signals.hasWinner,
      has_human_override: signals.hasHumanOverride,
      active_leases: signals.activeLeases,
    },
    nowMs
  );

  return {
    refreshedItem: saved || { ...item, assignees, active_leases: signals.activeLeases },
    refreshedEvents: allEvents,
    refreshedSignals: signals,
  };
}

async function releaseClaimBestEffort(
  db,
  { item, claimPayload, note, addedSelfAssignee, selfAssignee, nowMs, execFn }
) {
  const releasePayload = {
    issue: Number(item.number),
    slot: claimPayload.slot,
    unit: claimPayload.unit,
    subscriptionId: claimPayload.subscriptionId,
    instanceId: claimPayload.instanceId,
    nonce: claimPayload.nonce,
    status: 'released',
  };
  const releaseBody = buildLeaseCommentBody(releasePayload, '释放', note);
  let commentRes = null;
  try {
    commentRes = await postGitHubComment(item.repo, item.number, releaseBody, {
      ...(execFn ? { execFn } : {}),
    });
  } catch {
    // Best-effort GitHub lease release during backoff
  }
  if (db) {
    const releaseEvent = {
      event_uid: commentRes?.id
        ? `comment:${commentRes.id}`
        : `claim-release:${item.repo}#${item.number}:${claimPayload.slot}:${claimPayload.nonce}:${nowMs}`,
      event_type: 'comment',
      author_login: commentRes?.user?.login || '',
      body: releaseBody,
      created_at_iso: commentRes?.created_at || new Date(nowMs).toISOString(),
      created_at_ms: nowMs,
    };
    db.upsertRepoEvents(item.repo, item.number, [releaseEvent]);
    const allEvents = db.listRepoEvents(item.repo, item.number);
    const signals = extractItemSignals(item, allEvents, nowMs);
    db.upsertRepoItem(
      {
        ...item,
        active_leases: signals.activeLeases,
        has_human_override: signals.hasHumanOverride,
      },
      nowMs
    );
  }
  if (addedSelfAssignee && selfAssignee) {
    try {
      await removeIssueAssignees(item.repo, item.number, [selfAssignee], {
        ...(execFn ? { execFn } : {}),
      });
    } catch {
      // Best-effort assignee cleanup
    }
  }
}

/**
 * Claim a slot on GitHub with unique identity (`subscriptionId`, `instanceId`, `nonce`, `acquiredAt`),
 * optionally claim `assignee` when picking up an unassigned issue in own territory,
 * immediately read back remote `assignees` and `factory:lease` comments, and automatically
 * release + back off if another instance/account already won the lease or assignee drifted.
 */
export async function claimAndVerifyLeaseWithReadback(
  db,
  {
    subscription,
    target,
    item,
    authLogin = '',
    instanceId = '',
    ttlMinutes = 45,
    nowMs = Date.now(),
    execFn = null,
  }
) {
  const slot = String(target?.slot || 'default').trim() || 'default';
  const unit = String(target?.unit || subscription?.unit || 'Worker').trim() || 'Worker';
  const resolvedInstanceId = resolveSidecarInstanceId(db, instanceId);
  const nonce = crypto.randomUUID().slice(0, 8);
  const ttl = Math.max(5, Number(ttlMinutes) || 45);

  const claimPayload = {
    issue: Number(item.number),
    slot,
    unit,
    subscriptionId: subscription.id,
    instanceId: resolvedInstanceId,
    machine: os.hostname(),
    model: String(target?.model || subscription.model || 'inherit'),
    nonce,
    acquiredAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttl * 60_000).toISOString(),
    status: 'active',
  };

  const claimBody = buildLeaseCommentBody(claimPayload, '认领');
  let postCommentRes = null;
  try {
    postCommentRes = await postGitHubComment(item.repo, item.number, claimBody, {
      ...(execFn ? { execFn } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      status: 'claim_backoff',
      claimNonce: nonce,
      claimPayload,
      reason: `claim_post_failed: ${String(err?.stderr || err?.message || err || 'unknown error').trim()}`,
    };
  }

  const cleanLogin = String(authLogin || '').trim().replace(/^@+/, '');
  const currentAssignees = normalizeItemAssignees(item);
  const ruleAssignees = Array.isArray(subscription.rules?.assignees)
    ? subscription.rules.assignees
        .map((a) => String(a || '').trim().replace(/^@+/, '').toLowerCase())
        .filter(Boolean)
    : [];
  const shouldAssignSelf = Boolean(
    cleanLogin &&
      currentAssignees.length === 0 &&
      subscription.rules?.unassignedOnly &&
      ruleAssignees.includes(cleanLogin.toLowerCase())
  );

  let addedSelfAssignee = false;
  if (shouldAssignSelf) {
    try {
      await addIssueAssignees(item.repo, item.number, [cleanLogin], {
        ...(execFn ? { execFn } : {}),
      });
      addedSelfAssignee = true;
    } catch {
      // Non-fatal: lease CAS readback still arbitrates ownership
    }
  }

  let snapshot;
  try {
    snapshot = await fetchIssueSnapshot(item.repo, item.number, {
      ...(execFn ? { execFn } : {}),
    });
  } catch (err) {
    const backoffReason = `claim_readback_failed: ${String(err?.stderr || err?.message || err || 'unknown error').trim()}`;
    await releaseClaimBestEffort(db, {
      item,
      claimPayload,
      note: backoffReason,
      addedSelfAssignee,
      selfAssignee: cleanLogin,
      nowMs,
      execFn,
    });
    return {
      ok: false,
      status: 'claim_backoff',
      claimNonce: nonce,
      claimPayload,
      reason: backoffReason,
    };
  }

  // Ensure our own posted comment is represented if a mock readback omitted it, without altering remote ordering
  const readbackEvents = Array.isArray(snapshot?.events) ? [...snapshot.events] : [];
  if (
    postCommentRes?.id &&
    !readbackEvents.some((ev) => ev?.event_uid === `comment:${postCommentRes.id}`)
  ) {
    readbackEvents.push({
      event_uid: `comment:${postCommentRes.id}`,
      event_type: 'comment',
      author_login: postCommentRes.user?.login || cleanLogin,
      is_bot: false,
      review_state: '',
      body: claimBody,
      metadata: { html_url: postCommentRes.html_url || '' },
      created_at_iso: postCommentRes.created_at || claimPayload.acquiredAt,
      created_at_ms: nowMs,
    });
  }

  const { refreshedItem, refreshedEvents, refreshedSignals } = await persistItemReadbackSnapshot(
    db,
    item,
    snapshot?.rawIssue || null,
    readbackEvents,
    nowMs
  );

  const remoteAssignees = normalizeItemAssignees(refreshedItem);
  if (!matchesAssigneeRule(refreshedItem, subscription.rules)) {
    const backoffReason = `remote_assignee_conflict: assignees=[${remoteAssignees.join(',')}] outside subscription territory`;
    await releaseClaimBestEffort(db, {
      item: refreshedItem,
      claimPayload,
      note: backoffReason,
      addedSelfAssignee,
      selfAssignee: cleanLogin,
      nowMs,
      execFn,
    });
    return {
      ok: false,
      status: 'claim_backoff',
      claimNonce: nonce,
      claimPayload,
      remoteAssignees,
      refreshedItem,
      refreshedSignals,
      reason: backoffReason,
    };
  }

  const activeLeases = getActiveLeasesBySlot(readbackEvents, nowMs);
  const winner = activeLeases[slot] || null;
  const isOwnWinner = Boolean(
    winner &&
      winner.nonce === nonce &&
      (!winner.instanceId || winner.instanceId === resolvedInstanceId) &&
      (!winner.subscriptionId || winner.subscriptionId === subscription.id)
  );

  if (!isOwnWinner) {
    const winnerDesc = winner
      ? `unit=${winner.unit || '?'}, nonce=${winner.nonce || '?'}, instance=${winner.instanceId || '?'}, sub=${winner.subscriptionId || '?'}`
      : 'no_active_winner';
    const backoffReason = `lease_readback_conflict: slot=${slot} held by ${winnerDesc}`;
    await releaseClaimBestEffort(db, {
      item: refreshedItem,
      claimPayload,
      note: backoffReason,
      addedSelfAssignee,
      selfAssignee: cleanLogin,
      nowMs,
      execFn,
    });
    return {
      ok: false,
      status: 'claim_backoff',
      claimNonce: nonce,
      claimPayload,
      holder: winner,
      remoteAssignees,
      refreshedItem,
      refreshedSignals,
      reason: backoffReason,
    };
  }

  return {
    ok: true,
    claimNonce: nonce,
    claimPayload,
    addedSelfAssignee,
    selfAssignee: cleanLogin,
    remoteAssignees,
    refreshedItem,
    refreshedSignals,
  };
}

export async function releaseClaimedLeaseOnAbort(db, claimResult, { reason = 'dispatch_failed', nowMs = Date.now(), execFn = null } = {}) {
  if (!claimResult?.ok || !claimResult?.claimPayload || !claimResult?.refreshedItem) {
    return;
  }
  await releaseClaimBestEffort(db, {
    item: claimResult.refreshedItem,
    claimPayload: claimResult.claimPayload,
    note: reason,
    addedSelfAssignee: Boolean(claimResult.addedSelfAssignee),
    selfAssignee: claimResult.selfAssignee || '',
    nowMs,
    execFn,
  });
}
