import crypto from 'node:crypto';
import os from 'node:os';
import {
  extractItemSignals,
  getActiveLeasesBySlot,
  normalizeLabels,
  parseLeaseRecords,
  STAGE_LABELS,
} from './factory-protocol.mjs';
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
import {
  buildLeaseTakeoverContext,
  canCrossStageTakeOver,
  selectEffectivePriorEvents,
} from './lease-takeover.mjs';
import { matchesAssigneeRule, matchesLabelCompoundRule, normalizeItemAssignees } from './rule-engine.mjs';
import { resolveScopeComponents } from './scope-key.mjs';
import { classifyLeaseForSubscription } from './stale-lease-guard.mjs';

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

function resolveClaimRepoSubs(item, subscription, repoSubs = null, cfg = null) {
  const source =
    Array.isArray(repoSubs) && repoSubs.length > 0
      ? repoSubs
      : Array.isArray(cfg?.subscriptions)
        ? cfg.subscriptions
        : [];
  if (source.length === 0) return [];
  const targetScope = String(
    item?.scope_key || item?.scopeKey || subscription?.scopeKey || subscription?.scope_key || ''
  ).trim();
  const targetRepo = String(item?.repo || subscription?.repo || '').trim().toLowerCase();
  return source.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    const subScope = String(s.scopeKey || s.scope_key || '').trim();
    if (targetScope && subScope) return subScope === targetScope;
    const subRepo = String(s.repo || '').trim().toLowerCase();
    return targetRepo && subRepo ? subRepo === targetRepo : true;
  });
}

function normalizeClaimItem(item, subscription = null, rawIssue = null) {
  if (!item || typeof item !== 'object') return item;
  const scopeKey =
    item.scope_key ||
    item.scopeKey ||
    subscription?.scopeKey ||
    resolveScopeComponents(subscription || item)?.scopeKey ||
    '';
  const kind =
    rawIssue?.pull_request || rawIssue?.kind === 'pr' || item.pull_request || item.kind === 'pr'
      ? 'pr'
      : 'issue';
  return {
    ...item,
    repo: item.repo || subscription?.repo || '',
    ...(scopeKey && !item.scope_key && !item.scopeKey ? { scopeKey } : {}),
    kind,
  };
}

function buildClaimTakeoverOpts(item, repoSubs, nowMs) {
  if (!item || !Array.isArray(repoSubs) || repoSubs.length === 0) return null;
  const takeoverCtx = buildLeaseTakeoverContext({
    item,
    repoSubs,
    matchRuleFn: matchesLabelCompoundRule,
    classifyLeaseFn: classifyLeaseForSubscription,
    stageLabels: STAGE_LABELS,
    nowMs,
  });
  return takeoverCtx ? { takeoverCtx } : null;
}

async function persistItemReadbackSnapshot(db, item, rawIssue, events, nowMs, repoSubs = []) {
  const scopedTarget = normalizeClaimItem(item, null, rawIssue);
  const itemScopeKey = scopedTarget.scope_key || scopedTarget.scopeKey || '';
  const sourceItem = rawIssue
    ? {
        ...rawIssue,
        repo: rawIssue.repo || scopedTarget.repo || '',
        ...(itemScopeKey && !rawIssue.scope_key && !rawIssue.scopeKey ? { scopeKey: itemScopeKey } : {}),
        kind: scopedTarget.kind,
      }
    : scopedTarget;
  const takeoverOpts = buildClaimTakeoverOpts(sourceItem, repoSubs, nowMs);
  if (!db) {
    const signals = extractItemSignals(sourceItem, events, nowMs, takeoverOpts);
    return {
      refreshedItem: {
        ...scopedTarget,
        kind: sourceItem.kind,
        assignees: rawIssue
          ? (rawIssue.assignees || []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
          : item.assignees || [],
        active_leases: signals.activeLeases,
      },
      refreshedEvents: events,
      refreshedSignals: signals,
    };
  }
  if (Array.isArray(events) && events.length > 0) {
    db.upsertRepoEvents(itemScopeKey ? scopedTarget : scopedTarget.repo, item.number, events);
  }
  const allEvents = db.listRepoEvents(itemScopeKey ? scopedTarget : scopedTarget.repo, item.number, { limit: null });
  const signals = extractItemSignals(sourceItem, allEvents, nowMs, takeoverOpts);
  const assignees = rawIssue
    ? (rawIssue.assignees || []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
    : Array.isArray(item.assignees)
      ? item.assignees
      : [];

  const saved = db.upsertRepoItem(
    {
      ...scopedTarget,
      kind: sourceItem.kind,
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
    refreshedItem: saved || { ...scopedTarget, kind: sourceItem.kind, assignees, active_leases: signals.activeLeases },
    refreshedEvents: allEvents,
    refreshedSignals: signals,
  };
}

async function releaseClaimBestEffort(
  db,
  { item, claimPayload, note, addedSelfAssignee, selfAssignee, nowMs, execFn, ghAuthOpts = {}, repoSubs = null }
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
  let releaseResult = null;
  if (db) {
    const scopedItem = normalizeClaimItem(item);
    const itemScope = scopedItem.scope_key || scopedItem.scopeKey ? scopedItem : scopedItem.repo;
    const releaseEvent = {
      event_uid: commentRes?.id
        ? `comment:${commentRes.id}`
        : `claim-release:${item.repo}#${item.number}:${claimPayload.slot}:${claimPayload.nonce}:${nowMs}`,
      event_type: 'comment',
      author_login: commentRes?.user?.login || '',
      body: releaseBody,
      created_at_iso: commentRes?.created_at || new Date(nowMs).toISOString(),
      created_at_ms: Math.max(nowMs, Date.parse(commentRes?.created_at || '') || 0),
    };
    db.upsertRepoEvents(itemScope, item.number, [releaseEvent]);
    const allEvents = db.listRepoEvents(itemScope, item.number, { limit: null });
    const effectiveRepoSubs = resolveClaimRepoSubs(scopedItem, null, repoSubs, ghAuthOpts?.cfg || null);
    const takeoverOpts = buildClaimTakeoverOpts(scopedItem, effectiveRepoSubs, nowMs);
    const signals = extractItemSignals(scopedItem, allEvents, nowMs, takeoverOpts);
    const saved = db.upsertRepoItem(
      {
        ...scopedItem,
        active_leases: signals.activeLeases,
        has_human_override: signals.hasHumanOverride,
      },
      nowMs
    );
    releaseResult = {
      refreshedItem: saved || { ...scopedItem, active_leases: signals.activeLeases },
      refreshedSignals: signals,
    };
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
  return releaseResult;
}

async function handleReadbackError(
  db,
  err,
  prefix,
  { item, claimPayload, addedSelfAssignee, cleanLogin, ghAuthOpts, repoSubs, fallbackAssignees = null, fallbackSignals = null, nowMs, execFn }
) {
  const isAuthErr = err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND';
  const normalizedErr = isAuthErr ? normalizeScopedGithubAuthError(err, ghAuthOpts.accountId) : null;
  const backoffReason = isAuthErr
    ? `github_account_auth_failed: ${normalizedErr.message}`
    : `${prefix}: ${String(err?.stderr || err?.message || err || 'unknown error').trim()}`;
  const released = isAuthErr
    ? null
    : await releaseClaimBestEffort(db, {
        item,
        claimPayload,
        note: backoffReason,
        addedSelfAssignee,
        selfAssignee: cleanLogin,
        nowMs,
        execFn,
        ghAuthOpts,
        repoSubs,
      });
  const outSignals = released?.refreshedSignals || fallbackSignals;
  return {
    ok: false,
    failureResult: {
      ok: false,
      status: isAuthErr ? 'failed' : 'claim_backoff',
      ...(isAuthErr ? { code: 'github_account_auth_failed', accountId: normalizedErr.accountId || ghAuthOpts.accountId || '' } : {}),
      claimNonce: claimPayload.nonce,
      claimPayload,
      ...(fallbackAssignees ? { remoteAssignees: fallbackAssignees } : {}),
      ...(outSignals ? { refreshedItem: released?.refreshedItem || item, refreshedSignals: outSignals } : {}),
      reason: backoffReason,
    },
  };
}

/**
 * Verify readback snapshot against territory rules and strict CAS lease ownership.
 */
function evaluateClaimReadback(
  readbackEvents,
  refreshedItem,
  { subscription, slot, nonce, resolvedInstanceId, expectedLogin = '', nowMs, repoSubs = [] }
) {
  const normalizedItem = normalizeClaimItem(refreshedItem, subscription);
  const remoteAssignees = normalizeItemAssignees(normalizedItem);
  if (!matchesAssigneeRule(normalizedItem, subscription.rules)) {
    return {
      ok: false,
      remoteAssignees,
      holder: null,
      reason: `remote_assignee_conflict: assignees=[${remoteAssignees.join(',')}] outside subscription territory`,
    };
  }
  const takeoverOpts = buildClaimTakeoverOpts(normalizedItem, repoSubs, nowMs);
  const activeLeases = getActiveLeasesBySlot(readbackEvents, nowMs, takeoverOpts);
  const ownIdx = readbackEvents.findIndex((ev) =>
    parseLeaseRecords([ev]).some((r) => r.nonce === nonce && r.subscriptionId === subscription.id)
  );
  const priorWinner =
    ownIdx > 0
      ? getActiveLeasesBySlot(
          selectEffectivePriorEvents(readbackEvents.slice(0, ownIdx), parseLeaseRecords, nowMs, getActiveLeasesBySlot, takeoverOpts),
          nowMs,
          takeoverOpts
        )[slot] || null
      : null;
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
  return { ok: true, remoteAssignees, holder: winner, priorWinner };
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
    repoSubs = [],
    fallbackAssignees = null,
    fallbackSignals = null,
    confirmedTakeover = false,
    nowMs,
    execFn,
  }
) {
  const errOpts = { item, claimPayload, addedSelfAssignee, cleanLogin, ghAuthOpts, repoSubs, nowMs, execFn };
  let snapshot;
  try {
    snapshot = await fetchIssueSnapshot(item.repo, item.number, { ...(execFn ? { execFn } : {}), ...ghAuthOpts });
  } catch (err) {
    return handleReadbackError(db, err, 'claim_readback_failed', { ...errOpts, fallbackAssignees, fallbackSignals });
  }

  const scopedItem = normalizeClaimItem(item, subscription);
  const readbackEvents = Array.isArray(snapshot?.events) ? [...snapshot.events] : [];
  let { refreshedItem, refreshedEvents, refreshedSignals } = await persistItemReadbackSnapshot(
    db, scopedItem, snapshot?.rawIssue || null, readbackEvents, nowMs, repoSubs
  );

  const check = evaluateClaimReadback(refreshedEvents, refreshedItem, {
    subscription, slot, nonce, resolvedInstanceId, expectedLogin, nowMs, repoSubs,
  });
  if (!check.ok) {
    await releaseClaimBestEffort(db, { ...errOpts, item: refreshedItem, note: check.reason });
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

  let didConfirmTakeover = Boolean(confirmedTakeover);
  const supersededNonce = String(check.priorWinner?.nonce || '').trim();
  if (!didConfirmTakeover && claimPayload.stage && supersededNonce && supersededNonce !== nonce && claimPayload.takeoverNonce !== supersededNonce) {
    const confirmBody = buildLeaseCommentBody({ ...claimPayload, takeoverNonce: supersededNonce }, '认领');
    let confirmRes = null;
    try {
      confirmRes = await postGitHubComment(scopedItem.repo, scopedItem.number, confirmBody, {
        ...(execFn ? { execFn } : {}),
        ...ghAuthOpts,
      });
    } catch (err) {
      return handleReadbackError(db, err, 'takeover_confirm_failed', {
        ...errOpts,
        item: refreshedItem,
        fallbackAssignees: check.remoteAssignees,
        fallbackSignals: refreshedSignals,
      });
    }
    didConfirmTakeover = true;
    const confirmEvent = {
      event_uid: confirmRes?.id ? `comment:${confirmRes.id}` : `claim-confirm:${scopedItem.repo}#${scopedItem.number}:${slot}:${nonce}:${nowMs}`,
      event_type: 'comment',
      author_login: confirmRes?.user?.login || '',
      body: confirmBody,
      created_at_iso: confirmRes?.created_at || new Date(nowMs).toISOString(),
      created_at_ms: Math.max(nowMs, Date.parse(confirmRes?.created_at || '') || 0),
    };
    try {
      const updated = await persistItemReadbackSnapshot(
        db,
        refreshedItem,
        snapshot?.rawIssue || null,
        db ? [confirmEvent] : [...refreshedEvents, confirmEvent],
        nowMs,
        repoSubs
      );
      refreshedItem = updated.refreshedItem;
      refreshedSignals = updated.refreshedSignals;
    } catch (err) {
      console.warn(
        `[lease-claim] local takeover snapshot save failed after remote confirm for ${scopedItem.repo}#${scopedItem.number}: ${err?.message || err}`
      );
    }
  }

  return {
    ok: true,
    refreshedItem,
    refreshedSignals,
    remoteAssignees: check.remoteAssignees,
    confirmedTakeover: didConfirmTakeover,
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
    repoSubs = null,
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

  const preScopedItem = normalizeClaimItem(item, subscription);
  const effectiveRepoSubs = resolveClaimRepoSubs(preScopedItem, subscription, repoSubs, cfg);
  const preTakeoverOpts = buildClaimTakeoverOpts(preScopedItem, effectiveRepoSubs, nowMs);
  const itemLabels = normalizeLabels(preScopedItem.labels ?? preScopedItem.labels_json);
  const stageTags = itemLabels.filter((l) => l.startsWith('stage:'));
  const claimStage = stageTags.length === 1 ? stageTags[0] : '';
  const acquiredAtIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + ttl * 60_000).toISOString();
  let takeoverNonce = '';
  if (db && claimStage) {
    const localScope = preScopedItem.scope_key || preScopedItem.scopeKey ? preScopedItem : preScopedItem.repo;
    const localEvents = selectEffectivePriorEvents(
      db.listRepoEvents(localScope, item.number, { limit: null }),
      parseLeaseRecords,
      nowMs,
      getActiveLeasesBySlot,
      preTakeoverOpts
    );
    const localActive = getActiveLeasesBySlot(localEvents, nowMs, preTakeoverOpts);
    const currentSlotLease = localActive[slot] || null;
    if (
      currentSlotLease?.nonce &&
      canCrossStageTakeOver(
        currentSlotLease,
        {
          issue: Number(item.number),
          slot,
          unit,
          subscriptionId: subscription.id,
          instanceId: resolvedInstanceId,
          nonce,
          stage: claimStage,
          acquiredAt: acquiredAtIso,
          expiresAt: expiresAtIso,
          status: 'active',
        },
        preTakeoverOpts?.takeoverCtx,
        nowMs
      )
    ) {
      takeoverNonce = String(currentSlotLease.nonce).trim();
    }
  }

  const claimPayload = {
    issue: Number(item.number),
    slot,
    unit,
    subscriptionId: subscription.id,
    instanceId: resolvedInstanceId,
    machine: os.hostname(),
    model: String(target?.model || subscription.model || 'inherit'),
    nonce,
    ...(claimStage ? { stage: claimStage } : {}),
    ...(takeoverNonce ? { takeoverNonce } : {}),
    acquiredAt: acquiredAtIso,
    expiresAt: expiresAtIso,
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
      repoSubs: effectiveRepoSubs,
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

  const baseReadbackOpts = {
    subscription, slot, nonce, resolvedInstanceId, claimPayload, cleanLogin,
    expectedLogin: resolvedExpectedLogin, ghAuthOpts, repoSubs: effectiveRepoSubs, nowMs, execFn,
  };
  const firstReadback = await verifyReadbackStep(db, {
    ...baseReadbackOpts, item: preScopedItem, addedSelfAssignee: false,
  });
  if (!firstReadback.ok) {
    return firstReadback.failureResult;
  }

  let { refreshedItem, refreshedSignals, remoteAssignees, confirmedTakeover } = firstReadback;

  const ruleAssignees = Array.isArray(subscription.rules?.assignees)
    ? subscription.rules.assignees.map((a) => String(a || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean)
    : [];
  const shouldAssignSelf = Boolean(
    cleanLogin && remoteAssignees.length === 0 && subscription.rules?.unassignedOnly && ruleAssignees.includes(cleanLogin.toLowerCase())
  );

  let addedSelfAssignee = false;
  if (shouldAssignSelf) {
    try {
      await addIssueAssignees(item.repo, item.number, [cleanLogin], { ...(execFn ? { execFn } : {}), ...ghAuthOpts });
      addedSelfAssignee = true;
    } catch {
      // Non-fatal: lease CAS ownership already won
    }
  }

  if (addedSelfAssignee) {
    const secondReadback = await verifyReadbackStep(db, {
      ...baseReadbackOpts,
      item: refreshedItem,
      addedSelfAssignee: true,
      fallbackAssignees: remoteAssignees,
      fallbackSignals: refreshedSignals,
      confirmedTakeover,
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
    repoSubs: effectiveRepoSubs,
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
    repoSubs: claimResult.repoSubs || null,
  });
}
