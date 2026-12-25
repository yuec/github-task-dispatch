import crypto from 'node:crypto';
import os from 'node:os';
import { extractItemSignals, getActiveLeasesBySlot } from './factory-protocol.mjs';
import {
  normalizeScopedGithubAuthError,
  resolveScopedGithubAccountStrict,
} from './github-accounts.mjs';
import {
  addIssueAssignees,
  fetchIssueSnapshot,
  postGitHubComment,
  removeIssueAssignees,
} from './github-sync.mjs';
import { matchesAssigneeRule, normalizeItemAssignees } from './rule-engine.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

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
  const itemScopeKey = item.scope_key || item.scopeKey || resolveScopeComponents(item)?.scopeKey || '';
  const scopedTarget = itemScopeKey ? { ...item, scopeKey: itemScopeKey } : item;
  if (Array.isArray(events) && events.length > 0) {
    db.upsertRepoEvents(itemScopeKey ? scopedTarget : item.repo, item.number, events);
  }
  const allEvents = db.listRepoEvents(itemScopeKey ? scopedTarget : item.repo, item.number);
  const sourceItem = rawIssue || item;
  const signals = extractItemSignals(sourceItem, allEvents, nowMs);
  const assignees = rawIssue
    ? (rawIssue.assignees || []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
    : Array.isArray(item.assignees)
      ? item.assignees
      : [];

  const saved = db.upsertRepoItem(
    {
      ...scopedTarget,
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
  { item, claimPayload, note, addedSelfAssignee, selfAssignee, nowMs, execFn, ghAuthOpts = {} }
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
      ...ghAuthOpts,
    });
  } catch {
    // Best-effort GitHub lease release during backoff
  }
  if (db) {
    const itemScope = item.scope_key || item.scopeKey ? item : item.repo;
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
    db.upsertRepoEvents(itemScope, item.number, [releaseEvent]);
    const allEvents = db.listRepoEvents(itemScope, item.number);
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
        ...ghAuthOpts,
      });
    } catch {
      // Best-effort assignee cleanup
    }
  }
}

/**
 * Verify readback snapshot against territory rules and strict CAS lease ownership.
 */
function evaluateClaimReadback(
  readbackEvents,
  refreshedItem,
  { subscription, slot, nonce, resolvedInstanceId, expectedLogin = '', nowMs }
) {
  const remoteAssignees = normalizeItemAssignees(refreshedItem);
  if (!matchesAssigneeRule(refreshedItem, subscription.rules)) {
    return {
      ok: false,
      remoteAssignees,
      holder: null,
      reason: `remote_assignee_conflict: assignees=[${remoteAssignees.join(',')}] outside subscription territory`,
    };
  }
  const activeLeases = getActiveLeasesBySlot(readbackEvents, nowMs);
  const winner = activeLeases[slot] || null;
  const isOwnWinner = Boolean(
    winner &&
      winner.nonce === nonce &&
      winner.instanceId === resolvedInstanceId &&
      winner.subscriptionId === subscription.id
  );
  if (!isOwnWinner) {
    const winnerDesc = winner
      ? `unit=${winner.unit || '?'}, nonce=${winner.nonce || '?'}, instance=${winner.instanceId || '?'}, sub=${winner.subscriptionId || '?'}`
      : 'no_active_winner';
    return {
      ok: false,
      remoteAssignees,
      holder: winner,
      reason: `lease_readback_conflict: slot=${slot} held by ${winnerDesc}`,
    };
  }
  const cleanExpected = String(expectedLogin || '').trim().replace(/^@+/, '');
  const actualAuthor = String(winner?.githubUser || '').trim().replace(/^@+/, '');
  if (cleanExpected && actualAuthor && actualAuthor.toLowerCase() !== cleanExpected.toLowerCase()) {
    return {
      ok: false,
      code: 'github_identity_mismatch',
      status: 'failed',
      remoteAssignees,
      holder: winner,
      actualLogin: actualAuthor,
      expectedLogin: cleanExpected,
      reason: `github_identity_mismatch: factory:lease author @${actualAuthor} != expected @${cleanExpected}`,
    };
  }
  return { ok: true, remoteAssignees, holder: winner };
}

/**
 * Fetch remote issue snapshot, persist locally, verify territory + strict lease ownership,
 * and automatically release + return a backoff result if any check fails.
 */
async function verifyReadbackStep(
  db,
  {
    item,
    subscription,
    slot,
    nonce,
    resolvedInstanceId,
    claimPayload,
    addedSelfAssignee,
    cleanLogin,
    expectedLogin = '',
    ghAuthOpts = {},
    fallbackAssignees = null,
    fallbackSignals = null,
    nowMs,
    execFn,
  }
) {
  let snapshot;
  try {
    snapshot = await fetchIssueSnapshot(item.repo, item.number, {
      ...(execFn ? { execFn } : {}),
      ...ghAuthOpts,
    });
  } catch (err) {
    const isAuthErr =
      err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND';
    const normalizedErr = isAuthErr ? normalizeScopedGithubAuthError(err, ghAuthOpts.accountId) : null;
    const backoffReason = isAuthErr
      ? `github_account_auth_failed: ${normalizedErr.message}`
      : `claim_readback_failed: ${String(err?.stderr || err?.message || err || 'unknown error').trim()}`;
    if (!isAuthErr) {
      await releaseClaimBestEffort(db, {
        item,
        claimPayload,
        note: backoffReason,
        addedSelfAssignee,
        selfAssignee: cleanLogin,
        nowMs,
        execFn,
        ghAuthOpts,
      });
    }
    return {
      ok: false,
      failureResult: {
        ok: false,
        status: isAuthErr ? 'failed' : 'claim_backoff',
        ...(isAuthErr
          ? {
              code: 'github_account_auth_failed',
              accountId: normalizedErr.accountId || ghAuthOpts.accountId || '',
            }
          : {}),
        claimNonce: nonce,
        claimPayload,
        ...(fallbackAssignees ? { remoteAssignees: fallbackAssignees } : {}),
        ...(fallbackSignals ? { refreshedItem: item, refreshedSignals: fallbackSignals } : {}),
        reason: backoffReason,
      },
    };
  }

  const itemScopeKey =
    item.scope_key ||
    item.scopeKey ||
    subscription?.scopeKey ||
    resolveScopeComponents(subscription || item)?.scopeKey ||
    '';
  const scopedItem = itemScopeKey && !item.scope_key && !item.scopeKey ? { ...item, scopeKey: itemScopeKey } : item;
  const readbackEvents = Array.isArray(snapshot?.events) ? [...snapshot.events] : [];
  const { refreshedItem, refreshedEvents, refreshedSignals } = await persistItemReadbackSnapshot(
    db,
    scopedItem,
    snapshot?.rawIssue || null,
    readbackEvents,
    nowMs
  );

  const check = evaluateClaimReadback(refreshedEvents, refreshedItem, {
    subscription,
    slot,
    nonce,
    resolvedInstanceId,
    expectedLogin,
    nowMs,
  });
  if (!check.ok) {
    await releaseClaimBestEffort(db, {
      item: refreshedItem,
      claimPayload,
      note: check.reason,
      addedSelfAssignee,
      selfAssignee: cleanLogin,
      nowMs,
      execFn,
      ghAuthOpts,
    });
    return {
      ok: false,
      failureResult: {
        ok: false,
        status: check.status || 'claim_backoff',
        ...(check.code ? { code: check.code } : {}),
        ...(check.actualLogin ? { actualLogin: check.actualLogin } : {}),
        ...(check.expectedLogin ? { expectedLogin: check.expectedLogin } : {}),
        claimNonce: nonce,
        claimPayload,
        ...(check.holder ? { holder: check.holder } : {}),
        remoteAssignees: check.remoteAssignees,
        refreshedItem,
        refreshedSignals,
        reason: check.reason,
      },
    };
  }

  return {
    ok: true,
    refreshedItem,
    refreshedSignals,
    remoteAssignees: check.remoteAssignees,
  };
}

/**
 * Claim a slot on GitHub with unique identity (`subscriptionId`, `instanceId`, `nonce`, `acquiredAt`),
 * immediately read back remote `assignees` and `factory:lease` comments, release + back off if
 * another instance/account already won or assignee drifted, and only after winning the lease
 * optionally self-assign an unassigned issue in own territory (with a second readback check).
 */
export async function claimAndVerifyLeaseWithReadback(
  db,
  {
    subscription,
    target,
    item,
    authLogin = '',
    accountId = '',
    expectedLogin = '',
    cfg = null,
    configPath = '',
    secretsPath = '',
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

  let resolvedAccountId = String(accountId || '').trim();
  let resolvedExpectedLogin = String(expectedLogin || '').trim().replace(/^@+/, '');
  if (cfg && !resolvedAccountId) {
    try {
      const scoped = resolveScopedGithubAccountStrict(cfg, {
        repo: item.repo,
        subscription,
        member: target?.memberId || unit,
      });
      if (scoped) {
        resolvedAccountId = scoped.id;
        if (!resolvedExpectedLogin) {
          resolvedExpectedLogin = String(scoped.login || '').trim().replace(/^@+/, '');
        }
      }
    } catch (err) {
      const authErr = normalizeScopedGithubAuthError(err);
      return {
        ok: false,
        status: 'failed',
        code: 'github_account_auth_failed',
        accountId: authErr.accountId || '',
        claimNonce: nonce,
        reason: `github_account_auth_failed: ${authErr.message}`,
      };
    }
  } else if (cfg && resolvedAccountId && !resolvedExpectedLogin) {
    const acct = (cfg.githubAccounts || []).find((a) => a && a.id === resolvedAccountId) || null;
    if (!acct) {
      return {
        ok: false,
        status: 'failed',
        code: 'github_account_auth_failed',
        accountId: resolvedAccountId,
        claimNonce: nonce,
        reason: `github_account_auth_failed: GitHub account "${resolvedAccountId}" does not exist in configuration`,
      };
    }
    resolvedExpectedLogin = String(acct.login || '').trim().replace(/^@+/, '');
  }

  const ghAuthOpts = {
    ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
    ...(cfg ? { cfg } : {}),
    ...(configPath ? { configPath } : {}),
    ...(secretsPath ? { secretsPath } : {}),
  };

  const cleanLogin = String(authLogin || resolvedExpectedLogin || '').trim().replace(/^@+/, '');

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
  let claimCommentRes = null;
  try {
    claimCommentRes = await postGitHubComment(item.repo, item.number, claimBody, {
      ...(execFn ? { execFn } : {}),
      ...ghAuthOpts,
    });
  } catch (err) {
    const isAuthErr =
      err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND';
    if (isAuthErr) {
      const authErr = normalizeScopedGithubAuthError(err, resolvedAccountId);
      return {
        ok: false,
        status: 'failed',
        code: 'github_account_auth_failed',
        accountId: authErr.accountId || resolvedAccountId,
        claimNonce: nonce,
        claimPayload,
        reason: `github_account_auth_failed: ${authErr.message}`,
      };
    }
    return {
      ok: false,
      status: 'claim_backoff',
      claimNonce: nonce,
      claimPayload,
      reason: `claim_post_failed: ${String(err?.stderr || err?.message || err || 'unknown error').trim()}`,
    };
  }

  const postedLogin = String(claimCommentRes?.user?.login || '').trim().replace(/^@+/, '');
  if (
    resolvedExpectedLogin &&
    postedLogin &&
    postedLogin.toLowerCase() !== resolvedExpectedLogin.toLowerCase()
  ) {
    const mismatchReason = `github_identity_mismatch: factory:lease author @${postedLogin} != expected @${resolvedExpectedLogin}`;
    await releaseClaimBestEffort(db, {
      item,
      claimPayload,
      note: mismatchReason,
      addedSelfAssignee: false,
      selfAssignee: cleanLogin,
      nowMs,
      execFn,
      ghAuthOpts,
    });
    return {
      ok: false,
      status: 'failed',
      code: 'github_identity_mismatch',
      accountId: resolvedAccountId,
      expectedLogin: resolvedExpectedLogin,
      actualLogin: postedLogin,
      claimNonce: nonce,
      claimPayload,
      reason: mismatchReason,
    };
  }

  const firstReadback = await verifyReadbackStep(db, {
    item: item.scope_key || item.scopeKey || !subscription?.scopeKey ? item : { ...item, scopeKey: subscription.scopeKey },
    subscription,
    slot,
    nonce,
    resolvedInstanceId,
    claimPayload,
    addedSelfAssignee: false,
    cleanLogin,
    expectedLogin: resolvedExpectedLogin,
    ghAuthOpts,
    nowMs,
    execFn,
  });
  if (!firstReadback.ok) {
    return firstReadback.failureResult;
  }

  let { refreshedItem, refreshedSignals, remoteAssignees } = firstReadback;

  const ruleAssignees = Array.isArray(subscription.rules?.assignees)
    ? subscription.rules.assignees
        .map((a) => String(a || '').trim().replace(/^@+/, '').toLowerCase())
        .filter(Boolean)
    : [];
  const shouldAssignSelf = Boolean(
    cleanLogin &&
      remoteAssignees.length === 0 &&
      subscription.rules?.unassignedOnly &&
      ruleAssignees.includes(cleanLogin.toLowerCase())
  );

  let addedSelfAssignee = false;
  if (shouldAssignSelf) {
    try {
      await addIssueAssignees(item.repo, item.number, [cleanLogin], {
        ...(execFn ? { execFn } : {}),
        ...ghAuthOpts,
      });
      addedSelfAssignee = true;
    } catch {
      // Non-fatal: lease CAS ownership already won
    }
  }

  if (addedSelfAssignee) {
    const secondReadback = await verifyReadbackStep(db, {
      item: refreshedItem,
      subscription,
      slot,
      nonce,
      resolvedInstanceId,
      claimPayload,
      addedSelfAssignee: true,
      cleanLogin,
      expectedLogin: resolvedExpectedLogin,
      ghAuthOpts,
      fallbackAssignees: remoteAssignees,
      fallbackSignals: refreshedSignals,
      nowMs,
      execFn,
    });
    if (!secondReadback.ok) {
      return secondReadback.failureResult;
    }
    refreshedItem = secondReadback.refreshedItem;
    refreshedSignals = secondReadback.refreshedSignals;
    remoteAssignees = secondReadback.remoteAssignees;
  }

  return {
    ok: true,
    claimNonce: nonce,
    claimPayload,
    addedSelfAssignee,
    selfAssignee: cleanLogin,
    accountId: resolvedAccountId,
    expectedLogin: resolvedExpectedLogin,
    ghAuthOpts,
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
    ghAuthOpts: claimResult.ghAuthOpts || {},
  });
}
