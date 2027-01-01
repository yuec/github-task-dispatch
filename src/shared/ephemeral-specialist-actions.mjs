import crypto from 'node:crypto';
import { normalizeConversationId } from './config.mjs';
import {
  appendSpecialistReceipt,
  collectKnownSpecialistSessionIds,
  expireTimedOutRoundsForIssueSub,
  hasActiveBlockingRound,
  recordSpecialistSessionOwnership,
  sanitizeSpecialistText,
  supersedeStaleInFlightRounds,
  transitionSpecialistRoundEntry,
} from './ephemeral-specialist-state.mjs';
import { extractItemSignals, normalizeLabels } from './factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from './github-accounts.mjs';
import { postGitHubComment, runGh, updateGithubItemLabels } from './github-sync.mjs';
import {
  getDefaultHostRegistry,
  getHostAdapter,
  resolveActiveHostAdapter,
} from './hosts/index.mjs';
import { stripMarkdownForMarkers } from './merge-queue-gates.mjs';

const ESCALATION_LEASE_MS = 2 * 60_000;
const CIRCUIT_BREAK_MARKER_RE = /<!--\s*factory:challenger-circuit-break\b([\s\S]*?)-->/g;

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

function isEscalationLeaseAvailable(cur, nowMs) {
  if (!cleanStr(cur?.escalationToken)) return true;
  const leaseExp = Number(cur?.escalationLeaseExpiresAtMs || 0);
  if (Number.isFinite(leaseExp) && leaseExp > 0) {
    return leaseExp <= nowMs;
  }
  const claimedAt = Number(cur?.escalationClaimedAtMs || cur?.updatedAtMs || cur?.createdAtMs || 0);
  return claimedAt + ESCALATION_LEASE_MS <= nowMs;
}

async function probeRemoteIssueLabels(repo, number, ghOpts) {
  try {
    const { stdout } = await runGh(['api', `/repos/${repo}/issues/${number}/labels?per_page=100`], ghOpts);
    const parsed = JSON.parse(String(stdout || 'null'));
    if (Array.isArray(parsed)) {
      const labels = new Set(parsed.map((l) => cleanStr(typeof l === 'string' ? l : l?.name)).filter(Boolean));
      return { known: true, labels };
    }
  } catch (err) {
    console.warn(`[ephemeral-specialist] remote issue label probe skipped for ${repo}#${number}:`, err?.message || err);
  }
  return { known: false, labels: new Set() };
}

function buildCircuitBreakMarker(issueNumber, round, headSha, claimId = '') {
  return `<!-- factory:challenger-circuit-break ${JSON.stringify({
    issue: Number(issueNumber),
    round: Number(round),
    commit: cleanStr(headSha).toLowerCase(),
    ...(cleanStr(claimId) ? { claimId: cleanStr(claimId) } : {}),
  })} -->`;
}

async function probeRemoteCircuitBreakComment(
  repo,
  number,
  { round, headSha, claimId = '', minCreatedAtMs = 0 },
  ghOpts
) {
  const targetIssue = Number(number);
  const targetRound = Number(round);
  const targetSha = cleanStr(headSha).toLowerCase();
  const targetClaimId = cleanStr(claimId);
  const minMs = Number(minCreatedAtMs || 0);
  const maxPages = 10;
  try {
    let completedAllPages = false;
    for (let page = 1; page <= maxPages; page += 1) {
      const { stdout } = await runGh(
        ['api', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`],
        ghOpts
      );
      const parsed = JSON.parse(String(stdout || '[]'));
      if (!Array.isArray(parsed)) {
        return { state: 'unknown', error: 'Unexpected comments API response' };
      }
      for (const c of parsed) {
        const rawBody = String(c?.body || '');
        if (!rawBody.includes('factory:challenger-circuit-break')) continue;
        const cleaned = stripMarkdownForMarkers(rawBody);
        CIRCUIT_BREAK_MARKER_RE.lastIndex = 0;
        let m;
        while ((m = CIRCUIT_BREAK_MARKER_RE.exec(cleaned)) !== null) {
          let payload;
          try {
            payload = JSON.parse(String(m[1] || '').trim());
          } catch {
            continue;
          }
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
          if (Number(payload.issue) !== targetIssue) continue;
          if (Number(payload.round) !== targetRound) continue;
          if (cleanStr(payload.commit).toLowerCase() !== targetSha) continue;
          const markerClaimId = cleanStr(payload.claimId);
          if (markerClaimId) {
            if (targetClaimId && markerClaimId === targetClaimId) return { state: 'exists' };
            continue;
          }
          if (minMs > 0) {
            const commentMs = Date.parse(String(c?.created_at || c?.created_at_iso || ''));
            if (!Number.isFinite(commentMs) || commentMs < minMs) continue;
          }
          return { state: 'exists' };
        }
      }
      if (parsed.length < 100) {
        completedAllPages = true;
        break;
      }
    }
    return completedAllPages
      ? { state: 'absent' }
      : { state: 'unknown', error: 'Comment pagination truncated before completion' };
  } catch (err) {
    const msg = cleanStr(err?.message || err || 'comment probe failed');
    console.warn(`[ephemeral-specialist] remote circuit-break comment probe skipped for ${repo}#${number}:`, msg);
    return { state: 'unknown', error: msg };
  }
}

export function buildChallengerPrompt({
  repo,
  issueNumber,
  issueTitle = '',
  prNumber,
  headSha,
  round,
  maxRounds,
  specRev = '',
}) {
  const sampleMarker = JSON.stringify({
    verdict: 'pass',
    issue: Number(issueNumber),
    commit: headSha,
    round: Number(round),
    maxRounds: Number(maxRounds),
    summary: 'concise review summary',
  });
  return [
    `[Challenger Read-Only Pre-Judge Review] ${repo} #${issueNumber}${issueTitle ? ` - ${issueTitle}` : ''}`,
    `Linked PR: #${prNumber} | headSha: ${headSha} | Round: ${round}/${maxRounds}${specRev ? ` | Spec-Rev: ${specRev}` : ''}`,
    '',
    'Strict Read-Only Contract (只读模式):',
    '- You are strictly read-only. Do NOT modify files, create commits, push branches, open/edit PRs, change GitHub labels, or acquire/release `factory:lease` locks.',
    '- Inspect the linked PR diff, test coverage, and Issue requirements independently for regressions, missing edge cases, or spec drift.',
    '- Post your findings as a single comment on the Issue (NOT on the PR) containing this exact marker outside any code block or blockquote:',
    `<!-- factory:challenger ${sampleMarker} -->`,
    '- Use `"verdict":"challenge"` if you find concrete issues that require attention, or `"verdict":"pass"` if checks look sound.',
  ].join('\n');
}

export function resolveSpecialistAdapter(sub, { hostAdapter = null, hostRegistry = null, env = process.env } = {}) {
  const desiredHost = cleanStr(sub?.hostId).toLowerCase();
  if (hostAdapter && (!desiredHost || cleanStr(hostAdapter.id).toLowerCase() === desiredHost)) {
    return hostAdapter;
  }
  const registry = hostRegistry || getDefaultHostRegistry();
  if (desiredHost) {
    return (typeof registry?.get === 'function' ? registry.get(desiredHost) : null) || getHostAdapter(desiredHost) || null;
  }
  try {
    return hostAdapter || resolveActiveHostAdapter(env);
  } catch (err) {
    console.warn('[ephemeral-specialist] failed to resolve active host adapter:', err?.message || err);
    return null;
  }
}

export async function cleanupFinishedSpecialistSession(
  adapter,
  { sessionId, cleanupPolicy = 'archive', env = process.env, execFn = null, fetchFn }
) {
  if (cleanupPolicy === 'keep') return { cleanupStatus: 'kept', error: '' };
  const cleanId = normalizeConversationId(sessionId);
  if (!cleanId) return { cleanupStatus: 'skipped', error: '' };
  if (!adapter || typeof adapter.archiveSession !== 'function') {
    console.warn(`[ephemeral-specialist] archiveSession unsupported for session ${cleanId}`);
    return { cleanupStatus: 'archive_failed', error: 'archiveSession unsupported' };
  }
  try {
    const res = await adapter.archiveSession({
      sessionId: cleanId,
      env,
      ...(execFn ? { execFn } : {}),
      ...(fetchFn ? { fetchFn } : {}),
    });
    const status = cleanStr(res?.status).toLowerCase();
    if (res?.ok === true || status === 'archived' || status === 'not_found') {
      return { cleanupStatus: 'archived', error: '' };
    }
    const errMsg = cleanStr(res?.error || status || 'archive failed');
    console.warn(`[ephemeral-specialist] archiveSession failed for ${cleanId}: ${errMsg}`);
    return { cleanupStatus: 'archive_failed', error: errMsg };
  } catch (err) {
    const errMsg = cleanStr(err?.message || err || 'archive failed');
    console.warn(`[ephemeral-specialist] archiveSession threw for ${cleanId}: ${errMsg}`);
    return { cleanupStatus: 'archive_failed', error: errMsg };
  }
}

export function resolveScopedGhOpts(cfg, repoConfig, sub, { secretsPath = '', execFn = null } = {}) {
  try {
    const account = resolveScopedGithubAccountStrict(cfg, { repo: repoConfig, subscription: sub });
    const accountId = cleanStr(account?.id);
    return {
      ok: true,
      ghOpts: { cfg, secretsPath, ...(accountId ? { accountId } : {}), ...(execFn ? { execFn } : {}) },
    };
  } catch (err) {
    const msg = cleanStr(err?.message || err || 'scoped github account resolution failed');
    console.warn('[ephemeral-specialist] scoped GitHub account resolution failed:', msg);
    return { ok: false, authError: msg, ghOpts: null };
  }
}

export async function fetchOpenPrsCached(repo, ghOpts, maxPages = 30) {
  const items = [];
  let reachedEnd = false;
  for (let page = 1; page <= maxPages && !reachedEnd; page += 1) {
    const { stdout } = await runGh(
      ['api', `/repos/${repo}/pulls?state=open&per_page=100&page=${page}`],
      ghOpts
    );
    const parsed = JSON.parse(String(stdout || '[]'));
    const batch = Array.isArray(parsed) ? parsed : [];
    for (const pr of batch) {
      if (!pr || typeof pr !== 'object') continue;
      items.push({
        ...pr,
        state: String(pr.state || 'open').toUpperCase(),
        headRefOid: cleanStr(pr.headRefOid || pr.head?.sha),
      });
    }
    if (batch.length !== 100) reachedEnd = true;
  }
  return { items, truncated: !reachedEnd && items.length > 0 };
}

function markItemHumanGateLocally(db, item, signals, { allRepoItems, itemsByNumber, signalsByNumber, nowMs }) {
  const scopeKey = item.scope_key || item.scopeKey || '';
  const prevLabels = normalizeLabels(item.labels ?? item.labels_json);
  const nextLabels = Array.from(new Set([...prevLabels.filter((l) => l !== 'stage:judge'), 'stage:human-gate']));
  const savedItem = db.upsertRepoItem(
    {
      ...item,
      scopeKey,
      repo: item.repo,
      labels: nextLabels,
      stage: 'stage:human-gate',
      priority: signals?.priority || item.priority || '',
      priority_rank: signals?.priorityRank ?? item.priority_rank ?? 99,
      track: signals?.track || item.track || '',
      is_best_of_2: Boolean(signals?.isBestOf2 ?? item.is_best_of_2),
      has_winner: Boolean(signals?.hasWinner ?? item.has_winner),
      has_human_override: Boolean(signals?.hasHumanOverride ?? item.has_human_override),
      active_leases: signals?.activeLeases || item.active_leases || {},
    },
    nowMs
  );
  const resolvedItem = savedItem || { ...item, labels: nextLabels, stage: 'stage:human-gate' };
  const events = db.listRepoEvents(scopeKey, item.number);
  const updatedSignals = extractItemSignals(resolvedItem, events, nowMs);
  if (itemsByNumber instanceof Map) itemsByNumber.set(Number(item.number), resolvedItem);
  if (Array.isArray(allRepoItems)) {
    const idx = allRepoItems.findIndex((it) => Number(it?.number) === Number(item.number));
    if (idx >= 0) allRepoItems[idx] = resolvedItem;
  }
  if (signalsByNumber instanceof Map) signalsByNumber.set(Number(item.number), updatedSignals);
  return resolvedItem;
}

export function classifyCreateSessionError(err) {
  const code = cleanStr(err?.code || err?.errorCode).toLowerCase();
  const msg = String(err?.stderr || err?.message || err || '');
  if (code === 'offline' || /\boffline\b/i.test(msg)) return 'offline';
  if (code === 'model_unavailable' || /model_unavailable|quota|capacity/i.test(msg)) return 'model_unavailable';
  if (code === 'github_account_auth_failed') return 'github_account_auth_failed';
  return 'create_session_failed';
}

export function emitSpecialistReceipt(db, ctx, fields, opts = {}) {
  return appendSpecialistReceipt(
    db,
    {
      scopeKey: ctx.scopeKey,
      repo: ctx.repo,
      issueNumber: ctx.issueNumber,
      subscriptionId: ctx.sub.id,
      unit: ctx.sub.unit || 'Challenger',
      maxRounds: ctx.maxRounds,
      heterogeneityWarning: ctx.heterogeneityWarning,
      ...fields,
    },
    opts
  );
}

export async function reconcileStaleInFlightRounds(
  db,
  adapter,
  {
    scopeKey, issueNumber, subscriptionId, keepRoundKey = '',
    expectedPrSnapshotSeq = 0, expectedNowMs = 0, specRev,
    itemUpdatedAtMs = 0, itemSyncedAtMs = 0, isHumanGate, hasTriggerLabel,
    triggerStage = '', state = '', itemStage, checkAuthState = false,
    cleanupPolicy = 'archive', env, execFn, fetchFn, nowMs,
  }
) {
  const { stale, superseded } = supersedeStaleInFlightRounds(db, {
    scopeKey, issueNumber, subscriptionId, keepRoundKey,
    expectedPrSnapshotSeq, expectedNowMs, specRev,
    itemUpdatedAtMs, itemSyncedAtMs, isHumanGate, hasTriggerLabel,
    triggerStage, state, itemStage, checkAuthState, nowMs,
  });
  const cleanups = [];
  Object.defineProperty(cleanups, 'stale', { value: Boolean(stale), enumerable: false });
  if (stale) return cleanups;
  for (const r of superseded) {
    if (!r.sessionId) continue;
    recordSpecialistSessionOwnership(
      db,
      { sessionId: r.sessionId, subscriptionId, cleanupPolicy, scopeKey, number: issueNumber },
      nowMs
    );
    const res = await cleanupFinishedSpecialistSession(adapter, { sessionId: r.sessionId, cleanupPolicy, env, execFn, fetchFn });
    cleanups.push({
      sessionId: r.sessionId,
      round: Number(r.round || 0),
      headSha: cleanStr(r.headSha).toLowerCase(),
      cleanupStatus: res.cleanupStatus,
      error: res.error || '',
    });
  }
  return cleanups;
}

export function expireAndEmitTimedOut(db, ctx, nowMs) {
  const expired = expireTimedOutRoundsForIssueSub(db, {
    scopeKey: ctx.scopeKey,
    issueNumber: ctx.issueNumber,
    subscriptionId: ctx.sub.id,
    nowMs,
  });
  if (expired.length === 0) return;
  const knownSecrets = Array.from(
    new Set([...expired.map((e) => e.sessionId), ...collectKnownSpecialistSessionIds(db)].filter(Boolean))
  );
  for (const e of expired) {
    emitSpecialistReceipt(
      db,
      ctx,
      { round: e.round, headSha: e.headSha, status: 'timed_out', errorCode: 'timed_out', summary: 'Challenger review timed out; failing open to Judge.' },
      { nowMs, knownSecretValues: knownSecrets }
    );
  }
}

export function emitCleanupFailureReceipts(db, ctx, cleanups = [], nowMs = Date.now()) {
  const failed = (Array.isArray(cleanups) ? cleanups : []).filter((c) => c?.cleanupStatus === 'archive_failed');
  if (failed.length === 0) return false;
  const knownSecrets = Array.from(
    new Set([...failed.map((c) => c.sessionId), ...collectKnownSpecialistSessionIds(db)].filter(Boolean))
  );
  for (const c of failed) {
    emitSpecialistReceipt(
      db,
      ctx,
      {
        round: Number(c.round || 0),
        headSha: cleanStr(c.headSha),
        cleanupStatus: 'archive_failed',
        status: 'archive_failed',
        errorCode: 'archive_failed',
        summary: sanitizeSpecialistText(
          `Failed to archive retired Challenger session: ${c.error || 'archive_failed'}`,
          { knownSecretValues: knownSecrets }
        ),
      },
      { nowMs, knownSecretValues: knownSecrets }
    );
  }
  return true;
}

export async function handlePrGateSkip(
  db,
  adapter,
  ctx,
  {
    keepRoundKey = '', expectedPrSnapshotSeq = 0, expectedNowMs = 0, specRev,
    itemUpdatedAtMs = 0, itemSyncedAtMs = 0, isHumanGate, hasTriggerLabel,
    triggerStage = '', state = '', itemStage, checkAuthState = false,
    cleanupPolicy, env, execFn, fetchFn, nowMs, statusCode, summary,
  }
) {
  const staleCleanups = await reconcileStaleInFlightRounds(db, adapter, {
    scopeKey: ctx.scopeKey, issueNumber: ctx.issueNumber, subscriptionId: ctx.sub.id,
    keepRoundKey, expectedPrSnapshotSeq, expectedNowMs, specRev,
    itemUpdatedAtMs, itemSyncedAtMs, isHumanGate, hasTriggerLabel,
    triggerStage, state, itemStage, checkAuthState, cleanupPolicy, env, execFn, fetchFn, nowMs,
  });
  if (staleCleanups.stale) {
    return { issueNumber: ctx.issueNumber, status: 'stale_snapshot', deferredJudge: true };
  }
  const hasArchFail = emitCleanupFailureReceipts(db, ctx, staleCleanups, nowMs);
  const staleCleanupStatus = hasArchFail ? 'archive_failed' : staleCleanups[0]?.cleanupStatus || '';
  emitSpecialistReceipt(
    db,
    ctx,
    {
      round: staleCleanups[0]?.round || 0,
      headSha: staleCleanups[0]?.headSha || '',
      cleanupStatus: staleCleanupStatus,
      status: statusCode,
      errorCode: statusCode,
      summary: summary || statusCode,
    },
    { nowMs, dedupeConsecutiveSkip: staleCleanups.length === 0 }
  );
  const defer = hasActiveBlockingRound(db, {
    scopeKey: ctx.scopeKey,
    issueNumber: ctx.issueNumber,
    subscriptionId: ctx.sub.id,
    nowMs,
  });
  return { issueNumber: ctx.issueNumber, status: statusCode, deferredJudge: defer };
}

export async function handleChallengerCircuitBreak({
  db,
  repoConfig,
  sub,
  item,
  signals,
  roundKey,
  entry,
  marker,
  maxRounds,
  cleanupPolicy,
  heterogeneityWarning,
  adapter,
  ghOpts,
  env,
  execFn,
  fetchFn,
  allRepoItems,
  itemsByNumber,
  signalsByNumber,
  nowMs,
  isRetry = false,
}) {
  const scopeKey = cleanStr(entry.scopeKey);
  const repo = cleanStr(repoConfig?.repo || item.repo);
  const ctx = { scopeKey, repo, issueNumber: item.number, sub, maxRounds, heterogeneityWarning };
  const escalationToken = crypto.randomUUID();
  const knownSecrets = Array.from(
    new Set([entry.sessionId, ...collectKnownSpecialistSessionIds(db)].filter(Boolean))
  );
  const sanitizedSummary = sanitizeSpecialistText(marker?.summary || entry.summary || '', {
    knownSecretValues: knownSecrets,
  });

  const claimCb = transitionSpecialistRoundEntry(
    db,
    roundKey,
    isRetry
      ? {
          expectedClaimId: entry.claimId,
          expectedStatus: 'circuit_break_pending',
          patchOrFn: (cur) =>
            isEscalationLeaseAvailable(cur, nowMs)
              ? {
                  escalationToken,
                  escalationClaimedAtMs: nowMs,
                  escalationLeaseExpiresAtMs: nowMs + ESCALATION_LEASE_MS,
                }
              : null,
        }
      : {
          expectedClaimId: entry.claimId,
          expectedRound: entry.round,
          expectedStatus: 'in_flight',
          patchOrFn: {
            status: 'circuit_break_pending',
            verdict: 'challenge',
            circuitBroken: true,
            inHumanGate: false,
            labelsTransitioned: false,
            humanGateLabelAdded: false,
            commentPosted: false,
            commentPostAttempted: false,
            sessionCleaned: false,
            escalationToken,
            escalationClaimedAtMs: nowMs,
            escalationLeaseExpiresAtMs: nowMs + ESCALATION_LEASE_MS,
            summary: sanitizedSummary,
          },
        },
    nowMs
  );
  if (!claimCb.transitioned) {
    return { status: 'circuit_break_pending', deferredJudge: true, stale: false };
  }
  let working = claimCb.entry;
  const commitIfValid = (patchOrFn) =>
    transitionSpecialistRoundEntry(
      db,
      roundKey,
      {
        expectedClaimId: working.claimId,
        expectedStatus: 'circuit_break_pending',
        patchOrFn: (cur) => {
          if (cur.escalationToken !== escalationToken) return null;
          return typeof patchOrFn === 'function' ? patchOrFn(cur) : patchOrFn;
        },
      },
      nowMs
    );

  let cleanupStatus = cleanStr(working.cleanupStatus);
  if (!working.sessionCleaned) {
    let alreadyCleaned = false;
    if (isRetry && cleanupPolicy === 'archive' && working.sessionId && typeof adapter?.getSessionStatus === 'function') {
      try {
        const st = await adapter.getSessionStatus({
          sessionId: normalizeConversationId(working.sessionId),
          env,
          ...(fetchFn ? { fetchFn } : {}),
          ...(execFn ? { execFn } : {}),
        });
        const stStr = cleanStr(st?.status).toLowerCase();
        if (stStr === 'archived' || stStr === 'not_found') {
          alreadyCleaned = true;
          cleanupStatus = 'archived';
        }
      } catch (err) {
        console.warn('[ephemeral-specialist] getSessionStatus retry probe skipped:', err?.message || err);
      }
    }
    if (!alreadyCleaned) {
      const cleanup = await cleanupFinishedSpecialistSession(adapter, {
        sessionId: working.sessionId,
        cleanupPolicy,
        env,
        execFn,
        fetchFn,
      });
      cleanupStatus = cleanup.cleanupStatus;
    }
    const trClean = commitIfValid({ sessionCleaned: true, cleanupStatus });
    if (!trClean.transitioned) {
      return { status: 'stale_superseded', stale: true };
    }
    working = trClean.entry;
  }

  if (!working.labelsTransitioned) {
    let addLabels = working.humanGateLabelAdded ? [] : ['stage:human-gate'];
    let removeLabels = ['stage:judge'];
    if (isRetry) {
      const probe = await probeRemoteIssueLabels(repo, item.number, ghOpts);
      const stillValid = commitIfValid({});
      if (!stillValid.transitioned) {
        return { status: 'stale_superseded', stale: true };
      }
      working = stillValid.entry;
      if (probe.known) {
        addLabels = probe.labels.has('stage:human-gate') ? [] : ['stage:human-gate'];
        removeLabels = probe.labels.has('stage:judge') ? ['stage:judge'] : [];
      }
    }
    const failLabelStep = (err, fallbackMsg) => {
      console.warn(`[ephemeral-specialist] ${fallbackMsg} on ${repo}#${item.number}:`, err?.message || err);
      const releaseTr = commitIfValid({ escalationToken: '', escalationLeaseExpiresAtMs: 0 });
      if (!releaseTr.transitioned) {
        return { status: 'stale_superseded', stale: true };
      }
      emitSpecialistReceipt(
        db,
        ctx,
        {
          verdict: 'challenge',
          round: working.round,
          headSha: working.headSha,
          cleanupStatus,
          status: 'circuit_break_failed',
          errorCode: 'human_gate_label_failed',
          summary: sanitizeSpecialistText(err?.message || fallbackMsg, { knownSecretValues: knownSecrets }),
        },
        { nowMs, knownSecretValues: knownSecrets, dedupeConsecutiveSkip: true }
      );
      return { status: 'circuit_break_failed', deferredJudge: true, stale: false };
    };
    if (addLabels.length > 0) {
      try {
        await updateGithubItemLabels(repo, item.number, { addLabels, removeLabels: [], ...ghOpts });
      } catch (err) {
        return failLabelStep(err, 'Failed to add stage:human-gate label');
      }
      const trAdded = commitIfValid({ humanGateLabelAdded: true });
      if (!trAdded.transitioned) {
        return { status: 'stale_superseded', stale: true };
      }
      working = trAdded.entry;
    }
    if (removeLabels.length > 0) {
      try {
        await updateGithubItemLabels(repo, item.number, { addLabels: [], removeLabels, ...ghOpts });
      } catch (err) {
        return failLabelStep(err, 'Failed to remove stage:judge label');
      }
    }

    const trLabels = commitIfValid({
      humanGateLabelAdded: true,
      labelsTransitioned: true,
      inHumanGate: true,
      itemSyncedAtMs: Math.max(Number(working.itemSyncedAtMs || 0), Number(nowMs || 0)),
    });
    if (!trLabels.transitioned) {
      return { status: 'stale_superseded', stale: true };
    }
    working = trLabels.entry;
    markItemHumanGateLocally(db, item, signals, { allRepoItems, itemsByNumber, signalsByNumber, nowMs });
  }

  if (!working.commentPosted) {
    let alreadyCommented = false;
    if (isRetry || working.commentPostAttempted) {
      const probe = await probeRemoteCircuitBreakComment(
        repo,
        item.number,
        {
          round: working.round,
          headSha: working.headSha,
          claimId: working.claimId,
          minCreatedAtMs: Number(working.minCreatedAtMs || 0),
        },
        ghOpts
      );
      const stillValid = commitIfValid({});
      if (!stillValid.transitioned) {
        return { status: 'stale_superseded', stale: true };
      }
      working = stillValid.entry;
      if (probe.state === 'exists') {
        alreadyCommented = true;
      } else if (probe.state === 'unknown') {
        const releaseTr = commitIfValid({ escalationToken: '', escalationLeaseExpiresAtMs: 0 });
        if (!releaseTr.transitioned) {
          return { status: 'stale_superseded', stale: true };
        }
        emitSpecialistReceipt(
          db,
          ctx,
          {
            verdict: 'challenge',
            round: working.round,
            headSha: working.headSha,
            cleanupStatus,
            status: 'circuit_break_failed',
            errorCode: 'circuit_break_comment_failed',
            summary: sanitizeSpecialistText(
              probe.error || 'Unable to verify remote circuit-break comment; keeping pending verification',
              { knownSecretValues: knownSecrets }
            ),
          },
          { nowMs, knownSecretValues: knownSecrets, dedupeConsecutiveSkip: true }
        );
        return { status: 'circuit_break_failed', deferredJudge: true, stale: false };
      }
    }

    if (!alreadyCommented) {
      const prepTr = commitIfValid({ commentPostAttempted: true });
      if (!prepTr.transitioned) {
        return { status: 'stale_superseded', stale: true };
      }
      working = prepTr.entry;
      const cbMarker = buildCircuitBreakMarker(item.number, working.round, working.headSha, working.claimId);
      const rawBody = [
        cbMarker,
        `【Challenger 熔断转交人工】#${item.number} 在第 ${working.round}/${maxRounds} 轮仍存在未收敛质疑（commit \`${working.headSha.slice(0, 7)}\`），已停止自动重审并转入 \`stage:human-gate\`。`,
        sanitizedSummary ? `- **最新摘要**: ${sanitizedSummary}` : '',
        '- **恢复方式**: 人工确认后移除 `stage:human-gate`（或更新 `Spec-Rev`）即可重置 Challenger 轮次计数。',
      ]
        .filter(Boolean)
        .join('\n');
      const summaryBody = sanitizeSpecialistText(rawBody, { knownSecretValues: knownSecrets });

      try {
        await postGitHubComment(repo, item.number, summaryBody, ghOpts);
      } catch (err) {
        console.warn(`[ephemeral-specialist] failed to post circuit-break comment on ${repo}#${item.number}:`, err?.message || err);
        const releaseTr = commitIfValid({ escalationToken: '', escalationLeaseExpiresAtMs: 0 });
        if (!releaseTr.transitioned) {
          return { status: 'stale_superseded', stale: true };
        }
        emitSpecialistReceipt(
          db,
          ctx,
          {
            verdict: 'challenge',
            round: working.round,
            headSha: working.headSha,
            cleanupStatus,
            status: 'circuit_break_failed',
            errorCode: 'circuit_break_comment_failed',
            summary: sanitizeSpecialistText(err?.message || 'Failed to post circuit-break comment', {
              knownSecretValues: knownSecrets,
            }),
          },
          { nowMs, knownSecretValues: knownSecrets, dedupeConsecutiveSkip: true }
        );
        return { status: 'circuit_break_failed', deferredJudge: true, stale: false };
      }
    }
  }

  const finalTr = commitIfValid({
    status: 'completed',
    verdict: 'challenge',
    circuitBroken: true,
    inHumanGate: true,
    labelsTransitioned: true,
    commentPosted: true,
    itemSyncedAtMs: Math.max(Number(working.itemSyncedAtMs || 0), Number(nowMs || 0)),
    escalationToken: '',
    escalationLeaseExpiresAtMs: 0,
  });
  if (!finalTr.transitioned) {
    return { status: 'stale_superseded', stale: true };
  }

  emitSpecialistReceipt(
    db,
    ctx,
    {
      verdict: 'challenge',
      round: working.round,
      headSha: working.headSha,
      cleanupStatus,
      status: 'circuit_broken',
      errorCode: 'circuit_broken',
      summary: sanitizedSummary || 'Challenger circuit breaker escalated to stage:human-gate',
    },
    { nowMs, knownSecretValues: knownSecrets }
  );
  return { status: 'circuit_broken', deferredJudge: true, stale: false };
}
