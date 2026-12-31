import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  evaluateHeterogeneityWarning,
  isEphemeralSpecialist,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import {
  buildChallengerPrompt,
  classifyCreateSessionError,
  cleanupFinishedSpecialistSession,
  emitSpecialistReceipt,
  fetchOpenPrsCached,
  handleChallengerCircuitBreak,
  reconcileStaleInFlightRounds,
  resolveScopedGhOpts,
  resolveSpecialistAdapter,
} from './ephemeral-specialist-actions.mjs';

export { buildChallengerPrompt };
import {
  buildSpecialistRoundKey,
  canAdmitSpecialistSessionOwnership,
  claimSpecialistRoundSlot,
  collectKnownSpecialistSessionIds,
  listRoundsForIssueSub,
  recordSpecialistSessionOwnership,
  sanitizeSpecialistText,
  syncSpecialistIssueReset,
  transitionSpecialistRoundEntry,
} from './ephemeral-specialist-state.mjs';
import { normalizeLabels } from './factory-protocol.mjs';
import { extractSessionIdFromOutput } from './hosts/index.mjs';
import { findUniqueOpenPrForIssue, stripMarkdownForMarkers } from './merge-queue-gates.mjs';
import { parseSpecRev } from './spec-rev.mjs';

export const DEFAULT_SPECIALIST_TIMEOUT_MS = 10 * 60_000;
const CHALLENGER_MARKER_RE = /<!--\s*factory:challenger\b([\s\S]*?)-->/g;
const SHA_40_RE = /^[0-9a-f]{40}$/;

function cleanStr(value) {
  return typeof value === 'string'
    ? value.trim()
    : value === undefined || value === null
      ? ''
      : String(value).trim();
}

export function parseChallengerMarkerFromEvents(
  events = [],
  {
    issueNumber,
    headSha,
    round,
    minCreatedAtMs = 0,
    maxCreatedAtMs = 0,
    excludedEventUids = [],
    knownSecretValues = [],
  } = {}
) {
  const targetIssue = Number(issueNumber);
  const targetSha = cleanStr(headSha).toLowerCase();
  const targetRound = Number(round);
  if (!Number.isSafeInteger(targetIssue) || targetIssue <= 0 || !SHA_40_RE.test(targetSha)) {
    return null;
  }

  const excludedSet = new Set((Array.isArray(excludedEventUids) ? excludedEventUids : []).map(cleanStr).filter(Boolean));
  const minMs = Number(minCreatedAtMs || 0);
  const maxMs = Number(maxCreatedAtMs || 0);
  const ordered = [...(Array.isArray(events) ? events : [])].sort(
    (a, b) => Number(a?.created_at_ms || 0) - Number(b?.created_at_ms || 0)
  );
  let matched = null;

  for (const ev of ordered) {
    const uid = cleanStr(ev?.event_uid);
    if (uid && excludedSet.has(uid)) continue;
    const createdMs = Number(ev?.created_at_ms || 0);
    if (minMs > 0 && createdMs < minMs) continue;
    if (maxMs > 0 && (!(createdMs > 0) || createdMs >= maxMs)) continue;
    const rawBody = String(ev?.body || '');
    if (!rawBody.includes('factory:challenger')) continue;
    const cleaned = stripMarkdownForMarkers(rawBody);
    CHALLENGER_MARKER_RE.lastIndex = 0;
    let m;
    while ((m = CHALLENGER_MARKER_RE.exec(cleaned)) !== null) {
      const jsonText = String(m[1] || '').trim();
      if (!jsonText) continue;
      let payload;
      try {
        payload = JSON.parse(jsonText);
      } catch {
        continue;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
      const verdict = cleanStr(payload.verdict).toLowerCase();
      if (verdict !== 'pass' && verdict !== 'challenge') continue;
      if (Number(payload.issue) !== targetIssue) continue;
      const commit = cleanStr(payload.commit).toLowerCase();
      if (!SHA_40_RE.test(commit) || commit !== targetSha) continue;
      if (Number(payload.round) !== targetRound) continue;
      matched = {
        verdict,
        issue: targetIssue,
        commit,
        round: targetRound,
        maxRounds: Number(payload.maxRounds || DEFAULT_SPECIALIST_MAX_ROUNDS),
        summary: sanitizeSpecialistText(payload.summary || '', { knownSecretValues }),
        eventUid: uid,
      };
    }
  }
  return matched;
}

export function shouldDeferCandidateBySpecialist(cand, specialistGateResult) {
  if (!cand || !specialistGateResult?.deferredIssues) return false;
  if (cand.item?.kind === 'pr') return false;
  const sub = cand.subscription;
  if (!sub || cleanStr(sub.role).toLowerCase() === 'control') return false;
  const deferredStages = specialistGateResult.deferredIssues.get(Number(cand.item?.number));
  if (!deferredStages || deferredStages.size === 0) return false;
  if (cleanStr(sub.role).toLowerCase() === 'judge') return true;
  const allLabels = Array.isArray(sub.rules?.allLabels) ? sub.rules.allLabels : [];
  const anyLabels = Array.isArray(sub.rules?.anyLabels) ? sub.rules.anyLabels : [];
  return [...allLabels, ...anyLabels].some((lbl) => deferredStages.has(lbl));
}

function hasActiveBlockingRound(db, { scopeKey, issueNumber, subscriptionId, nowMs }) {
  const rounds = listRoundsForIssueSub(db, scopeKey, issueNumber, subscriptionId);
  return rounds.some(
    (r) =>
      (r.status === 'in_flight' && Number(r.deadlineMs || 0) > nowMs) ||
      r.status === 'circuit_break_pending' ||
      Boolean(r.circuitBroken)
  );
}

function emitCleanupFailureReceipts(db, ctx, cleanups = [], nowMs = Date.now()) {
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

async function handlePrGateSkip(db, adapter, ctx, { keepRoundKey = '', cleanupPolicy, env, execFn, fetchFn, nowMs, statusCode, summary }) {
  const staleCleanups = await reconcileStaleInFlightRounds(db, adapter, {
    scopeKey: ctx.scopeKey,
    issueNumber: ctx.issueNumber,
    subscriptionId: ctx.sub.id,
    keepRoundKey,
    cleanupPolicy,
    env,
    execFn,
    fetchFn,
    nowMs,
  });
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
  return { issueNumber: ctx.issueNumber, status: statusCode, deferredJudge: false };
}

export async function evaluateEphemeralSpecialistsForRepo(
  db,
  cfg,
  repoConfig,
  {
    specialistSubs = [],
    residentSubs = [],
    allRepoItems = [],
    itemsByNumber = null,
    eventsByNumber = new Map(),
    signalsByNumber = new Map(),
    blockedIdentityNumbers = new Set(),
    nowMs = Date.now(),
    execFn = null,
    fetchFn,
    secretsPath = '',
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
    dispatchEnabled = true,
  } = {}
) {
  const deferredIssues = new Map();
  const results = [];
  if (!Array.isArray(specialistSubs) || specialistSubs.length === 0) {
    return { deferredIssues, results };
  }

  const scopeKey = cleanStr(repoConfig?.scopeKey || specialistSubs[0]?.scopeKey);
  const repo = cleanStr(repoConfig?.repo || specialistSubs[0]?.repo);
  const centerNodeId = cleanStr(db?.getClusterState?.()?.centerNodeId);
  const centerHostId = cleanStr(hostAdapter?.id);

  const addDeferred = (issueNumber, triggerStage) => {
    const num = Number(issueNumber);
    let set = deferredIssues.get(num);
    if (!set) {
      set = new Set();
      deferredIssues.set(num, set);
    }
    set.add(triggerStage);
  };

  let cachedOpenPrsRes = null;
  let openPrsError = '';

  for (const sub of specialistSubs) {
    if (!sub || sub.enabled === false || !isEphemeralSpecialist(sub)) continue;
    const specCfg = projectSpecialistConfig(sub.specialist);
    const triggerStage = specCfg.triggerStage || 'stage:judge';
    const maxRounds = specCfg.maxRounds || DEFAULT_SPECIALIST_MAX_ROUNDS;
    const cleanupPolicy = specCfg.cleanupPolicy || 'archive';
    const specTimeoutMs = Math.max(
      1000,
      Number(sub.specialist?.timeoutMs || cfg?.ephemeralSpecialistTimeoutMs || DEFAULT_SPECIALIST_TIMEOUT_MS)
    );
    const heterogeneityWarning = evaluateHeterogeneityWarning(sub, residentSubs, { centerHostId });
    const scopedGh = resolveScopedGhOpts(cfg, repoConfig, sub, { secretsPath, execFn });
    const ghOpts = scopedGh.ghOpts;
    const adapter = resolveSpecialistAdapter(sub, { hostAdapter, hostRegistry, env });

    for (const item of allRepoItems) {
      if (!item || item.kind === 'pr') continue;
      const issueNum = Number(item.number);
      const ctx = { scopeKey, repo, issueNumber: issueNum, sub, maxRounds, heterogeneityWarning };
      const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
      const isHumanGate = item.stage === 'stage:human-gate' || itemLabels.has('stage:human-gate');
      const specRev = parseSpecRev(item.body).currentRev || '';
      const events = eventsByNumber.get(issueNum) || db.listRepoEvents(scopeKey, issueNum);

      const hasTriggerLabel = item.stage === triggerStage || itemLabels.has(triggerStage);
      const resetRes = syncSpecialistIssueReset(db, {
        scopeKey,
        issueNumber: issueNum,
        subscriptionId: sub.id,
        isHumanGate,
        hasTriggerLabel,
        specRev,
        existingEvents: events,
        nowMs,
      });
      const resetCleanups = [];
      for (const cleared of resetRes.clearedEntries || []) {
        const res = await cleanupFinishedSpecialistSession(adapter, {
          sessionId: cleared.sessionId,
          cleanupPolicy,
          env,
          execFn,
          fetchFn,
        });
        resetCleanups.push({
          sessionId: cleared.sessionId,
          round: cleared.round,
          headSha: cleared.headSha,
          cleanupStatus: res.cleanupStatus,
          error: res.error || '',
        });
      }
      emitCleanupFailureReceipts(db, ctx, resetCleanups, nowMs);

      const isBlocked =
        item.stage === 'stage:blocked' ||
        itemLabels.has('stage:blocked') ||
        itemLabels.has('叫停') ||
        blockedIdentityNumbers.has(issueNum);

      const preRounds = listRoundsForIssueSub(db, scopeKey, issueNum, sub.id);
      const pendingCb = preRounds.find((r) => r.status === 'circuit_break_pending') || null;
      if (pendingCb && item.state === 'open' && !isBlocked) {
        let defer = true;
        if (dispatchEnabled && scopedGh.ok) {
          const cbRes = await handleChallengerCircuitBreak({
            db,
            repoConfig,
            sub,
            item,
            signals: signalsByNumber.get(issueNum) || {},
            roundKey: pendingCb.key,
            entry: pendingCb,
            marker: null,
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
            isRetry: true,
          });
          defer = cbRes.stale
            ? hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs })
            : cbRes.deferredJudge !== false;
          results.push({ issueNumber: issueNum, ...cbRes, deferredJudge: defer });
        }
        if (defer) addDeferred(issueNum, triggerStage);
        continue;
      }

      const isTriggerMatch = item.stage === triggerStage || itemLabels.has(triggerStage);
      if (item.state !== 'open' || !isTriggerMatch || isHumanGate || isBlocked) {
        const staleCleanups = await reconcileStaleInFlightRounds(db, adapter, {
          scopeKey,
          issueNumber: issueNum,
          subscriptionId: sub.id,
          keepRoundKey: '',
          cleanupPolicy,
          env,
          execFn,
          fetchFn,
          nowMs,
        });
        emitCleanupFailureReceipts(db, ctx, staleCleanups, nowMs);
        continue;
      }
      if (!dispatchEnabled) continue;

      if (preRounds.some((r) => Boolean(r.circuitBroken))) {
        addDeferred(issueNum, triggerStage);
        continue;
      }

      if (!scopedGh.ok) {
        emitSpecialistReceipt(
          db,
          ctx,
          { round: 0, status: 'github_account_auth_failed', errorCode: 'github_account_auth_failed', summary: scopedGh.authError },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        results.push({ issueNumber: issueNum, status: 'github_account_auth_failed', deferredJudge: false });
        continue;
      }

      if (cachedOpenPrsRes === null && !openPrsError) {
        try {
          cachedOpenPrsRes = await fetchOpenPrsCached(repo, ghOpts);
        } catch (err) {
          openPrsError = cleanStr(err?.message || err || 'pr list failed');
          console.warn(`[ephemeral-specialist] failed to list open PRs for ${repo}:`, openPrsError);
        }
      }

      if (openPrsError || cachedOpenPrsRes?.truncated) {
        const code = openPrsError ? 'pr_list_failed' : 'pr_list_truncated';
        const msg = openPrsError || `Open PR list for ${repo} exceeded pagination ceiling`;
        emitSpecialistReceipt(db, ctx, { round: 0, status: code, errorCode: code, summary: msg }, { nowMs, dedupeConsecutiveSkip: true });
        results.push({ issueNumber: issueNum, status: code, deferredJudge: false });
        continue;
      }

      const prMatch = findUniqueOpenPrForIssue(cachedOpenPrsRes.items, issueNum);
      if (!prMatch.ok) {
        const statusCode =
          prMatch.code === 'PR_AMBIGUOUS' || prMatch.code === 'PR_MULTI_ISSUE_LINKED'
            ? 'ambiguous_linked_prs'
            : 'no_linked_pr';
        results.push(await handlePrGateSkip(db, adapter, ctx, { cleanupPolicy, env, execFn, fetchFn, nowMs, statusCode, summary: prMatch.error || statusCode }));
        continue;
      }

      const pr = prMatch.pr;
      const headSha = cleanStr(pr.headRefOid || pr.head?.sha).toLowerCase();
      if (!SHA_40_RE.test(headSha)) {
        results.push(
          await handlePrGateSkip(db, adapter, ctx, {
            cleanupPolicy,
            env,
            execFn,
            fetchFn,
            nowMs,
            statusCode: 'missing_head_sha',
            summary: `PR #${pr.number} missing valid 40-char headRefOid`,
          })
        );
        continue;
      }

      const roundKey = buildSpecialistRoundKey(scopeKey, issueNum, sub.id, headSha);
      const staleCleanups = await reconcileStaleInFlightRounds(db, adapter, {
        scopeKey,
        issueNumber: issueNum,
        subscriptionId: sub.id,
        keepRoundKey: roundKey,
        cleanupPolicy,
        env,
        execFn,
        fetchFn,
        nowMs,
      });
      emitCleanupFailureReceipts(db, ctx, staleCleanups, nowMs);

      const currentEntry = listRoundsForIssueSub(db, scopeKey, issueNum, sub.id).find((r) => r.key === roundKey) || null;
      if (currentEntry) {
        if (currentEntry.status === 'circuit_break_pending') {
          addDeferred(issueNum, triggerStage);
          results.push({ issueNumber: issueNum, status: 'circuit_break_pending', deferredJudge: true });
          continue;
        }
        if (currentEntry.status === 'in_flight') {
          const freshEvents = eventsByNumber.get(issueNum) || db.listRepoEvents(scopeKey, issueNum);
          const knownSecrets = Array.from(
            new Set([currentEntry.sessionId, ...collectKnownSpecialistSessionIds(db)].filter(Boolean))
          );
          const marker = parseChallengerMarkerFromEvents(freshEvents, {
            issueNumber: issueNum,
            headSha,
            round: currentEntry.round,
            minCreatedAtMs: currentEntry.minCreatedAtMs,
            maxCreatedAtMs: Number(currentEntry.deadlineMs || 0),
            excludedEventUids: currentEntry.excludedEventUids,
            knownSecretValues: knownSecrets,
          });
          if (marker) {
            if (marker.verdict === 'challenge' && Number(currentEntry.round) >= maxRounds) {
              const cbRes = await handleChallengerCircuitBreak({
                db,
                repoConfig,
                sub,
                item,
                signals: signalsByNumber.get(issueNum) || {},
                roundKey,
                entry: currentEntry,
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
                isRetry: false,
              });
              const defer = cbRes.stale
                ? hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs })
                : cbRes.deferredJudge !== false;
              if (defer) addDeferred(issueNum, triggerStage);
              results.push({ issueNumber: issueNum, ...cbRes, deferredJudge: defer });
              continue;
            }

            const compTr = transitionSpecialistRoundEntry(
              db,
              roundKey,
              {
                expectedClaimId: currentEntry.claimId,
                expectedRound: currentEntry.round,
                expectedStatus: 'in_flight',
                patchOrFn: { status: 'completed', verdict: marker.verdict, summary: marker.summary },
              },
              nowMs
            );
            if (compTr.transitioned) {
              const cleanup = await cleanupFinishedSpecialistSession(adapter, {
                sessionId: currentEntry.sessionId,
                cleanupPolicy,
                env,
                execFn,
                fetchFn,
              });
              emitSpecialistReceipt(
                db,
                ctx,
                {
                  verdict: marker.verdict,
                  round: currentEntry.round,
                  headSha,
                  cleanupStatus: cleanup.cleanupStatus,
                  status: 'completed',
                  errorCode: cleanup.cleanupStatus === 'archive_failed' ? 'archive_failed' : '',
                  summary: marker.summary || `Challenger ${marker.verdict}`,
                },
                { nowMs, knownSecretValues: knownSecrets }
              );
            }
            const defer = compTr.transitioned
              ? false
              : hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
            if (defer) addDeferred(issueNum, triggerStage);
            results.push({ issueNumber: issueNum, status: compTr.transitioned ? 'completed' : 'stale_superseded', deferredJudge: defer });
            continue;
          }

          if (nowMs >= Number(currentEntry.deadlineMs || 0)) {
            const toTr = transitionSpecialistRoundEntry(
              db,
              roundKey,
              { expectedClaimId: currentEntry.claimId, expectedRound: currentEntry.round, expectedStatus: 'in_flight', patchOrFn: { status: 'timed_out' } },
              nowMs
            );
            if (toTr.transitioned) {
              emitSpecialistReceipt(
                db,
                ctx,
                { round: currentEntry.round, headSha, status: 'timed_out', errorCode: 'timed_out', summary: 'Challenger review timed out; failing open to Judge.' },
                { nowMs, knownSecretValues: knownSecrets }
              );
            }
            const defer = toTr.transitioned
              ? false
              : hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
            if (defer) addDeferred(issueNum, triggerStage);
            results.push({ issueNumber: issueNum, status: toTr.transitioned ? 'timed_out' : 'stale_superseded', deferredJudge: defer });
            continue;
          }

          addDeferred(issueNum, triggerStage);
          results.push({ issueNumber: issueNum, status: 'in_flight', deferredJudge: true });
          continue;
        }

        results.push({ issueNumber: issueNum, status: currentEntry.status, deferredJudge: false });
        continue;
      }

      const claim = claimSpecialistRoundSlot(db, {
        scopeKey,
        issueNumber: issueNum,
        subscriptionId: sub.id,
        headSha,
        maxRounds,
        specRev,
        existingEvents: events,
        deadlineMs: nowMs + specTimeoutMs,
        nowMs,
      });
      if (!claim.claimed) {
        if (claim.capacityExhausted) {
          emitSpecialistReceipt(
            db,
            ctx,
            {
              round: 0,
              headSha,
              status: 'failed',
              errorCode: 'round_capacity_exhausted',
              summary: 'Challenger round state capacity exhausted; failing open to Judge.',
            },
            { nowMs, dedupeConsecutiveSkip: true }
          );
          const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
          if (defer) addDeferred(issueNum, triggerStage);
          results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: defer });
          continue;
        }
        if (claim.entry?.status === 'in_flight' || claim.entry?.status === 'circuit_break_pending') {
          addDeferred(issueNum, triggerStage);
        }
        continue;
      }

      const roundNum = claim.entry.round;
      const claimId = claim.entry.claimId;
      const canAdmitSession = canAdmitSpecialistSessionOwnership(db, {
        excludeRoundKey: roundKey,
        claimCreatedAtMs: claim.entry.createdAtMs,
        claimId,
      });
      if (!canAdmitSession) {
        transitionSpecialistRoundEntry(
          db,
          roundKey,
          { expectedClaimId: claimId, expectedRound: roundNum, expectedStatus: 'in_flight', patchOrFn: { status: 'failed', errorCode: 'session_capacity_exhausted' } },
          nowMs
        );
        emitSpecialistReceipt(
          db,
          ctx,
          {
            round: roundNum,
            headSha,
            status: 'failed',
            errorCode: 'session_capacity_exhausted',
            summary: 'Challenger session ownership capacity exhausted; failing open to Judge.',
          },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
        if (defer) addDeferred(issueNum, triggerStage);
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: defer });
        continue;
      }

      const targetNodeId = cleanStr(sub?.nodeId);
      const remoteErr = targetNodeId && centerNodeId && targetNodeId !== centerNodeId ? 'offline' : '';
      if (remoteErr || !adapter || typeof adapter.createSession !== 'function') {
        const errCode = remoteErr || 'offline';
        const failTr = transitionSpecialistRoundEntry(
          db,
          roundKey,
          { expectedClaimId: claimId, expectedRound: roundNum, expectedStatus: 'in_flight', patchOrFn: { status: 'failed', errorCode: errCode } },
          nowMs
        );
        if (failTr.transitioned) {
          emitSpecialistReceipt(
            db,
            ctx,
            { round: roundNum, headSha, status: 'failed', errorCode: errCode, summary: `Target host unavailable (${errCode}); failing open to Judge.` },
            { nowMs }
          );
        }
        const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
        if (defer) addDeferred(issueNum, triggerStage);
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: defer });
        continue;
      }

      const prompt = buildChallengerPrompt({
        repo,
        issueNumber: issueNum,
        issueTitle: item.title || '',
        prNumber: pr.number,
        headSha,
        round: roundNum,
        maxRounds,
        specRev,
      });

      let sessionId = '';
      let returnedSecrets = [];
      try {
        const res = await adapter.createSession({
          prompt,
          model: cleanStr(sub.model) || 'pro',
          env,
          execFn,
          title: `[${sub.unit || 'Challenger'}] ${repo}#${issueNum}`,
          repoPath: cleanStr(repoConfig?.localPath),
          projectId: cleanStr(repoConfig?.hostProjectId),
          eventKey: `challenger:${scopeKey}#${issueNum}:${headSha}:r${roundNum}`,
        });
        sessionId = normalizeConversationId(res?.sessionId || extractSessionIdFromOutput(String(res?.stdout || '')));
        returnedSecrets = [sessionId, res?.sessionId, res?.conversationId].map(cleanStr).filter(Boolean);
        if (!sessionId || res?.ok === false) {
          throw Object.assign(new Error(cleanStr(res?.error || 'createSession returned empty sessionId')), {
            code: cleanStr(res?.code) || 'create_session_failed',
            returnedSecrets,
          });
        }
      } catch (err) {
        const errCode = classifyCreateSessionError(err);
        const secretList = Array.from(
          new Set([
            ...returnedSecrets,
            ...(Array.isArray(err?.returnedSecrets) ? err.returnedSecrets : []),
            cleanStr(err?.sessionId),
            cleanStr(err?.conversationId),
            ...collectKnownSpecialistSessionIds(db),
          ].filter(Boolean))
        );
        const failTr = transitionSpecialistRoundEntry(
          db,
          roundKey,
          { expectedClaimId: claimId, expectedRound: roundNum, expectedStatus: 'in_flight', patchOrFn: { status: 'failed', errorCode: errCode } },
          nowMs
        );
        if (failTr.transitioned) {
          emitSpecialistReceipt(
            db,
            ctx,
            {
              round: roundNum,
              headSha,
              status: 'failed',
              errorCode: errCode,
              summary: sanitizeSpecialistText(err?.message || errCode, { knownSecretValues: secretList }),
            },
            { nowMs, knownSecretValues: secretList }
          );
        }
        const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
        if (defer) addDeferred(issueNum, triggerStage);
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: defer });
        continue;
      }

      const ownership = recordSpecialistSessionOwnership(
        db,
        { sessionId, subscriptionId: sub.id, cleanupPolicy, scopeKey, number: issueNum },
        nowMs
      );
      if (!ownership) {
        transitionSpecialistRoundEntry(
          db,
          roundKey,
          { expectedClaimId: claimId, expectedRound: roundNum, expectedStatus: 'in_flight', patchOrFn: { status: 'failed', errorCode: 'session_capacity_exhausted' } },
          nowMs
        );
        const cleanup = await cleanupFinishedSpecialistSession(adapter, { sessionId, cleanupPolicy, env, execFn, fetchFn });
        emitSpecialistReceipt(
          db,
          ctx,
          {
            round: roundNum,
            headSha,
            cleanupStatus: cleanup.cleanupStatus,
            status: 'failed',
            errorCode: 'session_capacity_exhausted',
            summary: 'Challenger session ownership capacity exhausted after create; retired session and failing open to Judge.',
          },
          { nowMs, knownSecretValues: [sessionId] }
        );
        const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
        if (defer) addDeferred(issueNum, triggerStage);
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: defer });
        continue;
      }
      const attachTr = transitionSpecialistRoundEntry(
        db,
        roundKey,
        { expectedClaimId: claimId, expectedRound: roundNum, expectedStatus: 'in_flight', patchOrFn: { sessionId } },
        nowMs
      );
      if (!attachTr.transitioned) {
        const cleanup = await cleanupFinishedSpecialistSession(adapter, { sessionId, cleanupPolicy, env, execFn, fetchFn });
        emitSpecialistReceipt(
          db,
          ctx,
          {
            round: roundNum,
            headSha,
            cleanupStatus: cleanup.cleanupStatus,
            status: 'stale_superseded',
            errorCode: 'stale_claim',
            summary: 'Late Challenger session superseded by newer round or reset; safely retired.',
          },
          { nowMs, knownSecretValues: [sessionId] }
        );
        const defer = hasActiveBlockingRound(db, { scopeKey, issueNumber: issueNum, subscriptionId: sub.id, nowMs });
        if (defer) addDeferred(issueNum, triggerStage);
        results.push({ issueNumber: issueNum, status: 'stale_superseded', deferredJudge: defer });
        continue;
      }

      addDeferred(issueNum, triggerStage);
      results.push({ issueNumber: issueNum, status: 'in_flight', deferredJudge: true });
    }
  }

  return { deferredIssues, results };
}
