import { normalizeConversationId } from './config.mjs';
import {
  DEFAULT_SPECIALIST_MAX_ROUNDS,
  evaluateHeterogeneityWarning,
  isEphemeralSpecialist,
  projectSpecialistConfig,
} from './ephemeral-specialist.mjs';
import {
  appendSpecialistReceipt,
  buildSpecialistRoundKey,
  claimSpecialistRoundSlot,
  listRoundsForIssueSub,
  recordSpecialistSessionOwnership,
  sanitizeSpecialistText,
  syncSpecialistIssueReset,
  updateSpecialistRoundEntry,
} from './ephemeral-specialist-state.mjs';
import { extractItemSignals, normalizeLabels } from './factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from './github-accounts.mjs';
import { postGitHubComment, runGh, updateGithubItemLabels } from './github-sync.mjs';
import {
  extractSessionIdFromOutput,
  getDefaultHostRegistry,
  getHostAdapter,
  resolveActiveHostAdapter,
} from './hosts/index.mjs';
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
  { issueNumber, headSha, round } = {}
) {
  const targetIssue = Number(issueNumber);
  const targetSha = cleanStr(headSha).toLowerCase();
  const targetRound = Number(round);
  if (!Number.isSafeInteger(targetIssue) || targetIssue <= 0 || !SHA_40_RE.test(targetSha)) {
    return null;
  }

  const ordered = [...(Array.isArray(events) ? events : [])].sort(
    (a, b) => Number(a?.created_at_ms || 0) - Number(b?.created_at_ms || 0)
  );
  let matched = null;

  for (const ev of ordered) {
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
        summary: sanitizeSpecialistText(payload.summary || ''),
        eventUid: cleanStr(ev?.event_uid),
      };
    }
  }
  return matched;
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

function resolveSpecialistAdapter(sub, { hostAdapter = null, hostRegistry = null, env = process.env } = {}) {
  const desiredHost = cleanStr(sub?.hostId).toLowerCase();
  if (hostAdapter) {
    if (!desiredHost || cleanStr(hostAdapter.id).toLowerCase() === desiredHost) {
      return hostAdapter;
    }
  }
  const registry = hostRegistry || getDefaultHostRegistry();
  if (desiredHost) {
    return (
      (typeof registry?.get === 'function' ? registry.get(desiredHost) : null) ||
      getHostAdapter(desiredHost) ||
      null
    );
  }
  try {
    return hostAdapter || resolveActiveHostAdapter(env);
  } catch (err) {
    console.warn('[ephemeral-specialist] failed to resolve active host adapter:', err?.message || err);
    return null;
  }
}

async function cleanupFinishedSpecialistSession(
  adapter,
  { sessionId, cleanupPolicy = 'archive', env = process.env, execFn = null, fetchFn }
) {
  if (cleanupPolicy === 'keep') {
    return { cleanupStatus: 'kept', error: '' };
  }
  const cleanId = normalizeConversationId(sessionId);
  if (!cleanId) {
    return { cleanupStatus: 'skipped', error: '' };
  }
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

function resolveScopedGhOpts(cfg, repoConfig, sub, { secretsPath = '', execFn = null } = {}) {
  try {
    const account = resolveScopedGithubAccountStrict(cfg, { repo: repoConfig, subscription: sub });
    const accountId = cleanStr(account?.id);
    return {
      ok: true,
      ghOpts: {
        cfg,
        secretsPath,
        ...(accountId ? { accountId } : {}),
        ...(execFn ? { execFn } : {}),
      },
    };
  } catch (err) {
    const msg = cleanStr(err?.message || err || 'scoped github account resolution failed');
    console.warn('[ephemeral-specialist] scoped GitHub account resolution failed:', msg);
    return { ok: false, authError: msg, ghOpts: null };
  }
}

async function fetchOpenPrsCached(repo, ghOpts) {
  const { stdout } = await runGh(
    ['pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,state,title,body,headRefOid', '--limit', '100'],
    ghOpts
  );
  const parsed = JSON.parse(String(stdout || '[]'));
  return Array.isArray(parsed) ? parsed : [];
}

function markItemHumanGateLocally(db, item, signals, { allRepoItems, itemsByNumber, signalsByNumber, nowMs }) {
  const scopeKey = item.scope_key || item.scopeKey || '';
  const prevLabels = normalizeLabels(item.labels ?? item.labels_json);
  const nextLabels = Array.from(
    new Set([...prevLabels.filter((l) => l !== 'stage:judge'), 'stage:human-gate'])
  );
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

function classifyCreateSessionError(err) {
  const code = cleanStr(err?.code || err?.errorCode).toLowerCase();
  const msg = String(err?.stderr || err?.message || err || '');
  if (code === 'offline' || /\boffline\b/i.test(msg)) return 'offline';
  if (code === 'model_unavailable' || /model_unavailable|quota|capacity/i.test(msg)) {
    return 'model_unavailable';
  }
  return code || 'create_session_failed';
}

function resolveRemoteOrUnsupportedReason(sub, centerNodeId) {
  const targetNodeId = cleanStr(sub?.nodeId);
  if (targetNodeId && centerNodeId && targetNodeId !== centerNodeId) {
    return 'offline';
  }
  return '';
}

async function handleChallengerCircuitBreak({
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
}) {
  const scopeKey = cleanStr(entry.scopeKey);
  const repo = cleanStr(repoConfig?.repo || item.repo);
  try {
    await updateGithubItemLabels(repo, item.number, {
      addLabels: ['stage:human-gate'],
      removeLabels: ['stage:judge'],
      ...ghOpts,
    });
  } catch (err) {
    console.warn(`[ephemeral-specialist] failed to label stage:human-gate on ${repo}#${item.number}:`, err?.message || err);
  }

  markItemHumanGateLocally(db, item, signals, {
    allRepoItems,
    itemsByNumber,
    signalsByNumber,
    nowMs,
  });

  const summaryBody = [
    `【Challenger 熔断转交人工】#${item.number} 在第 ${entry.round}/${maxRounds} 轮仍存在未收敛质疑（commit \`${entry.headSha.slice(0, 7)}\`），已停止自动重审并转入 \`stage:human-gate\`。`,
    marker.summary ? `- **最新摘要**: ${marker.summary}` : '',
    '- **恢复方式**: 人工确认后移除 `stage:human-gate`（或更新 `Spec-Rev`）即可重置 Challenger 轮次计数。',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    await postGitHubComment(repo, item.number, summaryBody, ghOpts);
  } catch (err) {
    console.warn(`[ephemeral-specialist] failed to post circuit-break comment on ${repo}#${item.number}:`, err?.message || err);
  }

  updateSpecialistRoundEntry(
    db,
    roundKey,
    { status: 'completed', verdict: marker.verdict, circuitBroken: true, inHumanGate: true },
    nowMs
  );

  const cleanup = await cleanupFinishedSpecialistSession(adapter, {
    sessionId: entry.sessionId,
    cleanupPolicy,
    env,
    execFn,
    fetchFn,
  });

  appendSpecialistReceipt(
    db,
    {
      scopeKey,
      repo,
      issueNumber: item.number,
      subscriptionId: sub.id,
      unit: sub.unit || 'Challenger',
      verdict: marker.verdict,
      round: entry.round,
      maxRounds,
      headSha: entry.headSha,
      heterogeneityWarning,
      cleanupStatus: cleanup.cleanupStatus,
      status: 'circuit_broken',
      errorCode: 'circuit_broken',
      summary: marker.summary || 'Challenger circuit breaker escalated to stage:human-gate',
    },
    { nowMs, knownSecretValues: [entry.sessionId] }
  );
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

  let cachedOpenPrs = null;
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
      if (!item || item.kind === 'pr' || item.state !== 'open') continue;
      const issueNum = Number(item.number);
      const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
      const isHumanGate = item.stage === 'stage:human-gate' || itemLabels.has('stage:human-gate');
      const specRev = parseSpecRev(item.body).currentRev || '';

      syncSpecialistIssueReset(db, {
        scopeKey,
        issueNumber: issueNum,
        subscriptionId: sub.id,
        isHumanGate,
        specRev,
        nowMs,
      });

      const isTriggerMatch = item.stage === triggerStage || itemLabels.has(triggerStage);
      if (!isTriggerMatch) continue;
      if (
        isHumanGate ||
        item.stage === 'stage:blocked' ||
        itemLabels.has('stage:blocked') ||
        itemLabels.has('叫停') ||
        blockedIdentityNumbers.has(issueNum)
      ) {
        continue;
      }
      if (!dispatchEnabled) continue;

      const existingRounds = listRoundsForIssueSub(db, scopeKey, issueNum, sub.id);
      if (existingRounds.some((r) => Boolean(r.circuitBroken))) {
        addDeferred(issueNum, triggerStage);
        continue;
      }

      if (!scopedGh.ok) {
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: 0,
            maxRounds,
            heterogeneityWarning,
            status: 'github_account_auth_failed',
            errorCode: 'github_account_auth_failed',
            summary: scopedGh.authError,
          },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        results.push({ issueNumber: issueNum, status: 'github_account_auth_failed', deferredJudge: false });
        continue;
      }

      if (cachedOpenPrs === null && !openPrsError) {
        try {
          cachedOpenPrs = await fetchOpenPrsCached(repo, ghOpts);
        } catch (err) {
          openPrsError = cleanStr(err?.message || err || 'pr list failed');
          console.warn(`[ephemeral-specialist] failed to list open PRs for ${repo}:`, openPrsError);
        }
      }

      if (openPrsError) {
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: 0,
            maxRounds,
            heterogeneityWarning,
            status: 'pr_list_failed',
            errorCode: 'pr_list_failed',
            summary: openPrsError,
          },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        results.push({ issueNumber: issueNum, status: 'pr_list_failed', deferredJudge: false });
        continue;
      }

      const prMatch = findUniqueOpenPrForIssue(cachedOpenPrs, issueNum);
      if (!prMatch.ok) {
        const statusCode =
          prMatch.code === 'PR_AMBIGUOUS' || prMatch.code === 'PR_MULTI_ISSUE_LINKED'
            ? 'ambiguous_linked_prs'
            : 'no_linked_pr';
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: 0,
            maxRounds,
            heterogeneityWarning,
            status: statusCode,
            errorCode: statusCode,
            summary: prMatch.error || statusCode,
          },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        results.push({ issueNumber: issueNum, status: statusCode, deferredJudge: false });
        continue;
      }

      const pr = prMatch.pr;
      const headSha = cleanStr(pr.headRefOid || pr.head?.sha).toLowerCase();
      if (!SHA_40_RE.test(headSha)) {
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: 0,
            maxRounds,
            heterogeneityWarning,
            status: 'missing_head_sha',
            errorCode: 'missing_head_sha',
            summary: `PR #${pr.number} missing valid 40-char headRefOid`,
          },
          { nowMs, dedupeConsecutiveSkip: true }
        );
        results.push({ issueNumber: issueNum, status: 'missing_head_sha', deferredJudge: false });
        continue;
      }

      const roundKey = buildSpecialistRoundKey(scopeKey, issueNum, sub.id, headSha);
      const currentEntry = existingRounds.find((r) => r.key === roundKey) || null;

      if (currentEntry) {
        if (currentEntry.status === 'in_flight') {
          const events = eventsByNumber.get(issueNum) || db.listRepoEvents(scopeKey, issueNum);
          const marker = parseChallengerMarkerFromEvents(events, {
            issueNumber: issueNum,
            headSha,
            round: currentEntry.round,
          });
          if (marker) {
            if (marker.verdict === 'challenge' && Number(currentEntry.round) >= maxRounds) {
              await handleChallengerCircuitBreak({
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
              });
              addDeferred(issueNum, triggerStage);
              results.push({ issueNumber: issueNum, status: 'circuit_broken', deferredJudge: true });
              continue;
            }

            updateSpecialistRoundEntry(
              db,
              roundKey,
              { status: 'completed', verdict: marker.verdict, summary: marker.summary },
              nowMs
            );
            const cleanup = await cleanupFinishedSpecialistSession(adapter, {
              sessionId: currentEntry.sessionId,
              cleanupPolicy,
              env,
              execFn,
              fetchFn,
            });
            appendSpecialistReceipt(
              db,
              {
                scopeKey,
                repo,
                issueNumber: issueNum,
                subscriptionId: sub.id,
                unit: sub.unit || 'Challenger',
                verdict: marker.verdict,
                round: currentEntry.round,
                maxRounds,
                headSha,
                heterogeneityWarning,
                cleanupStatus: cleanup.cleanupStatus,
                status: 'completed',
                errorCode: cleanup.cleanupStatus === 'archive_failed' ? 'archive_failed' : '',
                summary: marker.summary || `Challenger ${marker.verdict}`,
              },
              { nowMs, knownSecretValues: [currentEntry.sessionId] }
            );
            results.push({ issueNumber: issueNum, status: 'completed', deferredJudge: false });
            continue;
          }

          if (nowMs >= Number(currentEntry.deadlineMs || 0)) {
            updateSpecialistRoundEntry(db, roundKey, { status: 'timed_out' }, nowMs);
            appendSpecialistReceipt(
              db,
              {
                scopeKey,
                repo,
                issueNumber: issueNum,
                subscriptionId: sub.id,
                unit: sub.unit || 'Challenger',
                round: currentEntry.round,
                maxRounds,
                headSha,
                heterogeneityWarning,
                status: 'timed_out',
                errorCode: 'timed_out',
                summary: 'Challenger review timed out; failing open to Judge.',
              },
              { nowMs, knownSecretValues: [currentEntry.sessionId] }
            );
            results.push({ issueNumber: issueNum, status: 'timed_out', deferredJudge: false });
            continue;
          }

          addDeferred(issueNum, triggerStage);
          results.push({ issueNumber: issueNum, status: 'in_flight', deferredJudge: true });
          continue;
        }

        // Terminal states ('completed', 'timed_out', 'failed'): fail-open to Judge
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
        deadlineMs: nowMs + specTimeoutMs,
        nowMs,
      });
      if (!claim.claimed) {
        if (claim.entry?.status === 'in_flight') addDeferred(issueNum, triggerStage);
        continue;
      }

      const roundNum = claim.entry.round;
      const remoteErr = resolveRemoteOrUnsupportedReason(sub, centerNodeId);
      if (remoteErr || !adapter || typeof adapter.createSession !== 'function') {
        const errCode = remoteErr || 'offline';
        updateSpecialistRoundEntry(db, roundKey, { status: 'failed', errorCode: errCode }, nowMs);
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: roundNum,
            maxRounds,
            headSha,
            heterogeneityWarning,
            status: 'failed',
            errorCode: errCode,
            summary: `Target host unavailable (${errCode}); failing open to Judge.`,
          },
          { nowMs }
        );
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: false });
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
        sessionId = normalizeConversationId(
          res?.sessionId || extractSessionIdFromOutput(String(res?.stdout || ''))
        );
        if (!sessionId || res?.ok === false) {
          throw Object.assign(new Error(cleanStr(res?.error || 'createSession returned empty sessionId')), {
            code: cleanStr(res?.code) || 'create_session_failed',
          });
        }
      } catch (err) {
        const errCode = classifyCreateSessionError(err);
        updateSpecialistRoundEntry(db, roundKey, { status: 'failed', errorCode: errCode }, nowMs);
        appendSpecialistReceipt(
          db,
          {
            scopeKey,
            repo,
            issueNumber: issueNum,
            subscriptionId: sub.id,
            unit: sub.unit || 'Challenger',
            round: roundNum,
            maxRounds,
            headSha,
            heterogeneityWarning,
            status: 'failed',
            errorCode: errCode,
            summary: sanitizeSpecialistText(err?.message || errCode),
          },
          { nowMs }
        );
        results.push({ issueNumber: issueNum, status: 'failed', deferredJudge: false });
        continue;
      }

      updateSpecialistRoundEntry(db, roundKey, { sessionId }, nowMs);
      recordSpecialistSessionOwnership(
        db,
        {
          sessionId,
          subscriptionId: sub.id,
          cleanupPolicy,
          scopeKey,
          number: issueNum,
        },
        nowMs
      );
      addDeferred(issueNum, triggerStage);
      results.push({ issueNumber: issueNum, status: 'in_flight', deferredJudge: true });
    }
  }

  return { deferredIssues, results };
}
