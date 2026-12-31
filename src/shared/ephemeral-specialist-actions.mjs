import crypto from 'node:crypto';
import { normalizeConversationId } from './config.mjs';
import {
  appendSpecialistReceipt,
  collectKnownSpecialistSessionIds,
  listRoundsForIssueSub,
  recordSpecialistSessionOwnership,
  sanitizeSpecialistText,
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

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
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
  { scopeKey, issueNumber, subscriptionId, keepRoundKey = '', cleanupPolicy = 'archive', env, execFn, fetchFn, nowMs }
) {
  const rounds = listRoundsForIssueSub(db, scopeKey, issueNumber, subscriptionId);
  for (const r of rounds) {
    if (r.status !== 'in_flight') continue;
    if (keepRoundKey && r.key === keepRoundKey) continue;
    const tr = transitionSpecialistRoundEntry(
      db,
      r.key,
      { expectedClaimId: r.claimId, expectedRound: r.round, expectedStatus: 'in_flight', patchOrFn: { status: 'superseded' } },
      nowMs
    );
    if (tr.transitioned && r.sessionId) {
      recordSpecialistSessionOwnership(
        db,
        { sessionId: r.sessionId, subscriptionId, cleanupPolicy, scopeKey, number: issueNumber },
        nowMs
      );
      await cleanupFinishedSpecialistSession(adapter, { sessionId: r.sessionId, cleanupPolicy, env, execFn, fetchFn });
    }
  }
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
          patchOrFn: (cur) => (cur.escalationToken ? null : { escalationToken }),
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
            commentPosted: false,
            sessionCleaned: false,
            escalationToken,
            summary: sanitizedSummary,
          },
        },
    nowMs
  );
  if (!claimCb.transitioned) {
    return { status: 'circuit_break_pending', deferredJudge: true };
  }
  let working = claimCb.entry;

  let cleanupStatus = cleanStr(working.cleanupStatus);
  if (!working.sessionCleaned) {
    const cleanup = await cleanupFinishedSpecialistSession(adapter, {
      sessionId: working.sessionId,
      cleanupPolicy,
      env,
      execFn,
      fetchFn,
    });
    cleanupStatus = cleanup.cleanupStatus;
    const trClean = transitionSpecialistRoundEntry(
      db,
      roundKey,
      { expectedClaimId: working.claimId, patchOrFn: { sessionCleaned: true, cleanupStatus } },
      nowMs
    );
    if (trClean.transitioned) working = trClean.entry;
  }

  if (!working.labelsTransitioned) {
    try {
      await updateGithubItemLabels(repo, item.number, {
        addLabels: ['stage:human-gate'],
        removeLabels: ['stage:judge'],
        ...ghOpts,
      });
    } catch (err) {
      console.warn(`[ephemeral-specialist] failed to label stage:human-gate on ${repo}#${item.number}:`, err?.message || err);
      transitionSpecialistRoundEntry(
        db,
        roundKey,
        { expectedClaimId: working.claimId, patchOrFn: { escalationToken: '' } },
        nowMs
      );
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
          summary: sanitizeSpecialistText(err?.message || 'Failed to add stage:human-gate label', {
            knownSecretValues: knownSecrets,
          }),
        },
        { nowMs, knownSecretValues: knownSecrets, dedupeConsecutiveSkip: true }
      );
      return { status: 'circuit_break_failed', deferredJudge: true };
    }

    markItemHumanGateLocally(db, item, signals, { allRepoItems, itemsByNumber, signalsByNumber, nowMs });
    const trLabels = transitionSpecialistRoundEntry(
      db,
      roundKey,
      { expectedClaimId: working.claimId, patchOrFn: { labelsTransitioned: true, inHumanGate: true } },
      nowMs
    );
    if (trLabels.transitioned) working = trLabels.entry;
  }

  if (!working.commentPosted) {
    const rawBody = [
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
      transitionSpecialistRoundEntry(
        db,
        roundKey,
        { expectedClaimId: working.claimId, patchOrFn: { escalationToken: '' } },
        nowMs
      );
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
      return { status: 'circuit_break_failed', deferredJudge: true };
    }
  }

  transitionSpecialistRoundEntry(
    db,
    roundKey,
    {
      expectedClaimId: working.claimId,
      patchOrFn: {
        status: 'completed',
        verdict: 'challenge',
        circuitBroken: true,
        inHumanGate: true,
        labelsTransitioned: true,
        commentPosted: true,
        escalationToken: '',
      },
    },
    nowMs
  );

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
  return { status: 'circuit_broken', deferredJudge: true };
}
