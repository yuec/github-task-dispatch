import fs from 'node:fs';
import path from 'node:path';
import { runMergeQueueCliCommand } from '../cli/merge-queue.mjs';
import { buildSingleAccountBlockedMessage, resolveRepoApprovalPolicy } from './approval-mode.mjs';
import { resolveTaskThreadAnchor } from './channels/engine/anchoring.mjs';
import { getDefaultDecisionOptions, sendControlChannelMessage, sendControlDecisionNotification } from './channels/index.mjs';
import { isThinClientConfig } from './cluster/discovery-config.mjs';
import { normalizeRepoSlug } from './config.mjs';
import { executeDispatchTarget } from './dispatcher.mjs';
import { extractItemSignals, normalizeLabels } from './factory-protocol.mjs';
import { runGh } from './github-sync.mjs';
import { parseGhApiHttpOutput } from './github-sync-helpers.mjs';
import { BLOCKING_ISSUE_LABELS, evaluateHighRiskFiles } from './merge-queue-gates.mjs';
import { runImmediateKvTx } from './pending-rebinds-store.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import { buildDispatchPrompt } from './prompt-builder.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

export const AUTO_MERGE_QUEUE_STATE_KV = 'auto_merge_queue_state';

const DEFAULT_STALE_IN_FLIGHT_MS = 5 * 60_000;
const MAX_STATE_ENTRIES = 200;
const SHA_40_RE = /^[0-9a-f]{40}$/;

const SILENT_TRANSIENT_CODES = new Set([
  'CI_CHECKS_PENDING',
  'ISSUE_HAS_OPEN_BLOCKERS',
  'ISSUE_BLOCKED_BY_LABEL',
  'AUTO_MERGE_IN_FLIGHT',
  'AUTO_MERGE_ALREADY_MERGED',
]);

function isTransientGateFailure(code, data = {}) {
  if (SILENT_TRANSIENT_CODES.has(code)) return true;
  if (code === 'PR_NOT_READY') return String(data?.readinessReason || '').toUpperCase() === 'UNKNOWN';
  return false;
}

function makeStateKey(scopeKey, issueNumber, headRefOid = '') {
  return `${scopeKey}|#${issueNumber}|${headRefOid || ''}`;
}

function isFreshInFlight(entry, nowMs, staleMs) {
  return Boolean(entry && entry.status === 'in_flight' && (nowMs - Number(entry.startedAt || entry.updatedAt || 0)) < staleMs);
}

function hasActiveReceiptClaim(entry, nowMs, staleMs) {
  return Boolean(
    entry && entry.status === 'merged' && !entry.partial && !entry.skipReceipt &&
    !(Number(entry.receiptSentAt || 0) > 0) && entry.receiptClaimToken &&
    (nowMs - Number(entry.receiptClaimedAt || 0)) < staleMs
  );
}

function hasActiveOccupancy(entry, nowMs, staleMs) {
  return isFreshInFlight(entry, nowMs, staleMs) || hasActiveReceiptClaim(entry, nowMs, staleMs);
}

function readStateMap(db) {
  const raw = typeof db?.getKv === 'function' ? db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {}) : {};
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function pruneStateMap(map, { nowMs = Date.now(), staleMs = DEFAULT_STALE_IN_FLIGHT_MS, protectedKeys = [] } = {}) {
  const entries = Object.entries(map || {}).filter(([, val]) => val && typeof val === 'object');
  if (entries.length <= MAX_STATE_ENTRIES) return Object.fromEntries(entries);
  const protectedSet = new Set((Array.isArray(protectedKeys) ? protectedKeys : []).filter(Boolean));
  const byUpdatedDesc = (a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0);
  const active = entries.filter(([, val]) => hasActiveOccupancy(val, nowMs, staleMs));
  const keptProtected = entries.filter(([k, val]) => protectedSet.has(k) && !hasActiveOccupancy(val, nowMs, staleMs));
  const terminal = entries.filter(([k, val]) => !protectedSet.has(k) && !hasActiveOccupancy(val, nowMs, staleMs) && val.status !== 'in_flight').sort(byUpdatedDesc);
  const expired = entries.filter(([k, val]) => !protectedSet.has(k) && val.status === 'in_flight' && !isFreshInFlight(val, nowMs, staleMs)).sort(byUpdatedDesc);
  return Object.fromEntries([...active, ...keptProtected, ...terminal, ...expired].slice(0, MAX_STATE_ENTRIES));
}

function updateStateTx(db, { nowMs, staleMs = DEFAULT_STALE_IN_FLIGHT_MS, protectedKeys = [] }, mutator) {
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const raw = getKv(AUTO_MERGE_QUEUE_STATE_KV, {});
    const current = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    const extraProtected = [];
    const outcome = mutator(current, (k) => extraProtected.push(k));
    setKv(AUTO_MERGE_QUEUE_STATE_KV, pruneStateMap(current, { nowMs, staleMs, protectedKeys: [...protectedKeys, ...extraProtected] }), nowMs);
    return outcome;
  });
}

function findIssueEntries(stateMap, scopeKey, issueNumber) {
  return Object.entries(stateMap || {}).filter(
    ([, val]) => val && typeof val === 'object' && val.scopeKey === scopeKey && Number(val.issueNumber) === issueNumber
  );
}

function cleanupIssueInFlight(state, scopeKey, issueNumber, { keepKey = '', nowMs, staleMs, all = false } = {}) {
  for (const [key, val] of findIssueEntries(state, scopeKey, issueNumber)) {
    if (key === keepKey || val.status !== 'in_flight') continue;
    if (all || !isFreshInFlight(val, nowMs, staleMs)) delete state[key];
  }
}

function getChannelRequirements(cfg, controlSub) {
  const ch = controlSub?.humanChannel;
  const slackCanReceipt = Boolean(controlSub && ch?.enabled && ch.provider && ch.accountId && ch.channelId);
  const slackCanAlert = Boolean(slackCanReceipt && ch.notifyOnEscalation !== false);
  const controlCanWake = Boolean(controlSub && cfg?.dispatchEnabled === true);
  return { slackCanReceipt, slackCanAlert, controlCanWake };
}

function computeDeliveryPlan(prevEntry, code, { slackCanAlert, controlCanWake }) {
  const same = prevEntry?.delivery && typeof prevEntry.delivery === 'object' && String(prevEntry.delivery.code || '') === String(code || '');
  const delivery = same ? { ...prevEntry.delivery } : { code: String(code || ''), slackSentAt: 0, slackError: '', controlSentAt: 0, controlError: '' };
  const needSlack = slackCanAlert && !(Number(delivery.slackSentAt || 0) > 0);
  const needControl = controlCanWake && !(Number(delivery.controlSentAt || 0) > 0);
  const anyChannel = slackCanAlert || controlCanWake;
  const allSent = anyChannel && (!slackCanAlert || Number(delivery.slackSentAt || 0) > 0) && (!controlCanWake || Number(delivery.controlSentAt || 0) > 0);
  return { delivery, needSlack, needControl, allSent };
}

function inspectIssueLocalState(stateMap, scopeKey, issueNumber, nowMs, staleMs, reqs) {
  const entries = findIssueEntries(stateMap, scopeKey, issueNumber);
  const mergedPair = entries.find(([, v]) => v.status === 'merged');
  if (mergedPair) {
    const [key, entry] = mergedPair;
    if (entry.partial === true) {
      const plan = computeDeliveryPlan(entry, entry.code, reqs);
      return (plan.needSlack || plan.needControl) ? { action: 'retry_partial_notify', key, entry, ...plan } : { action: 'skip', reason: 'already_merged' };
    }
    if (reqs.slackCanReceipt && !entry.skipReceipt && !(Number(entry.receiptSentAt || 0) > 0)) {
      return hasActiveReceiptClaim(entry, nowMs, staleMs)
        ? { action: 'skip', reason: 'receipt_in_flight' }
        : { action: 'retry_merged_receipt', key, entry };
    }
    return { action: 'skip', reason: 'already_merged' };
  }
  if (entries.some(([, v]) => isFreshInFlight(v, nowMs, staleMs))) return { action: 'skip', reason: 'in_flight' };
  const staleWithPr = entries
    .filter(([, v]) => v.status === 'in_flight' && !isFreshInFlight(v, nowMs, staleMs) && Number(v.prNumber) > 0)
    .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))[0];
  return staleWithPr ? { action: 'recheck_stale_in_flight', key: staleWithPr[0], entry: staleWithPr[1] } : { action: 'run' };
}

function detectPluginRepoByPackageJson(localPath = '') {
  const clean = String(localPath || '').trim();
  if (!clean) return false;
  const pkgPath = path.join(clean, 'package.json');
  try {
    if (!fs.existsSync(pkgPath)) return false;
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'))?.name === 'github-task-dispatch';
  } catch {
    return false;
  }
}

function findControlSubscription(cfg, { slug, scopeKey }) {
  const cleanSlug = normalizeRepoSlug(slug).toLowerCase();
  const subs = Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : [];
  return subs.find(
    (s) => s && s.enabled !== false && s.role === 'control' &&
      (!scopeKey || !s.scopeKey || s.scopeKey === scopeKey) &&
      (!cleanSlug || normalizeRepoSlug(s.repo || '').toLowerCase() === cleanSlug)
  ) || null;
}

function buildMergedReceiptText({ slug, issueNumber, prNumber, mergedSha, specRev, isPluginRepo }) {
  const lines = [
    `[Auto Merge Queue] ${slug} #${issueNumber} (PR #${prNumber}) 已自动合入 main`,
    `- mergedSha: \`${mergedSha}\``,
    `- Spec-Rev: \`${specRev || 'unknown'}\` | Issue #${issueNumber}: \`stage:done\``,
    isPluginRepo
      ? '- 宿主同步: 已自动合入，待本机同步安装（需由 Control 执行本机同步与插件安装，Sidecar 不自动构建安装）'
      : '- 宿主同步: 非插件仓库，无需本机插件同步安装',
  ];
  return lines.join('\n');
}

function buildBlockedAlertText({ slug, issueNumber, prNumber, headRefOid, code, error, partial, mergedSha, isPluginRepo }) {
  const prTag = prNumber ? ` (PR #${prNumber})` : '';
  const shaTag = headRefOid ? ` | head=${headRefOid.slice(0, 7)}` : '';
  return [
    partial ? `[Auto Merge Queue 异常收尾] ${slug} #${issueNumber}${prTag} 已合入但后续步骤失败` : `[Auto Merge Queue 阻断] ${slug} #${issueNumber}${prTag} 无法自动合入`,
    `- 状态码: \`${code || 'UNKNOWN'}\`${shaTag}`,
    ...(mergedSha ? [`- mergedSha: \`${mergedSha}\``] : []),
    ...(partial && isPluginRepo ? ['- 宿主同步: 已自动合入，待本机同步安装'] : []),
    ...(error ? [`- 详情: ${String(error).slice(0, 300)}`] : []),
  ].join('\n');
}

async function sendMergedSlackReceipt(db, cfg, { controlSub, scopeKey, slug, issueNumber, item, text, nowMs, fetchFn, secretsPath }) {
  const ch = controlSub?.humanChannel;
  if (!controlSub || !ch?.enabled || !ch.provider || !ch.accountId || !ch.channelId) return { ok: false, skipped: true, error: 'no_slack_channel' };
  try {
    const anchor = resolveTaskThreadAnchor(db, { item, scopeKey, repo: slug, number: issueNumber, subscriptionId: controlSub.id, provider: ch.provider, channelId: ch.channelId });
    const res = await sendControlChannelMessage(db, cfg, {
      subscriptionId: controlSub.id, channelId: ch.channelId, threadId: anchor?.thread_id || '',
      repo: slug, issueNumber, item, noDecision: true, source: 'auto_merge_receipt', text, nowMs, fetchFn, secretsPath,
    });
    return res?.ok === false ? { ok: false, error: String(res.error || 'Slack receipt returned ok=false') } : { ok: true, res };
  } catch (err) {
    return { ok: false, error: String(err?.message || err || 'Slack receipt failed') };
  }
}

function recordEscalationSent(db, escDedupKey, ch, res, meta, nowMs) {
  db.updateEscalationPushStatus(escDedupKey, 'sent', {
    channelId: res.channelId || ch.channelId,
    threadId: String(meta?.finalThreadId || res.finalThreadId || res.anchoredThreadId || res.threadId || res.messageId || '').trim(),
    messageId: res.messageId || '',
  }, nowMs);
}

async function wakeControlOnBlocked(db, cfg, {
  controlSub, scope, item, issueNumber, headRefOid, code, partial, alertText,
  needSlack = true, needControl = true, nowMs, fetchFn, secretsPath, execFn, notifyFn, env, hostAdapter, hostRegistry,
}) {
  const { scopeKey, gitHost, accountId, repo } = scope;
  const signals = extractItemSignals(item, [], nowMs);
  const shaPart = headRefOid || 'none';
  const ch = controlSub?.humanChannel;
  let slackSent = false;
  let slackError = '';
  let controlSent = false;
  let controlError = '';

  if (needSlack && ch?.enabled && ch.notifyOnEscalation !== false && ch.channelId) {
    const escDedupKey = `esc:auto_merge:${controlSub.id}:${scopeKey}#${issueNumber}:${shaPart}:${code}`;
    const anchor = resolveTaskThreadAnchor(db, { item, scopeKey, repo, number: issueNumber, subscriptionId: controlSub.id, provider: ch.provider, channelId: ch.channelId });
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey, subscriptionId: controlSub.id, scopeKey, gitHost, accountId, repo, number: issueNumber,
      stage: 'auto_merge_queue_blocked', eventMarker: `${shaPart}:${code}`, channelId: ch.channelId,
      threadId: anchor?.thread_id || '', retryCooldownMs: 0, nowMs,
    });
    if (claimedEsc) {
      let committedPrimary = false;
      try {
        const sentRes = await sendControlDecisionNotification(db, cfg, {
          subscription: controlSub, channelId: ch.channelId, anchor, repo, issueNumber, item,
          stage: 'auto_merge_queue_blocked', allowSplit: true,
          options: getDefaultDecisionOptions('auto_merge_queue_blocked', { item, issueNumber, partial, extra: { partial } }),
          text: alertText, nowMs, fetchFn, secretsPath,
          onPrimarySent: (primaryRes, meta) => {
            committedPrimary = true;
            slackSent = true;
            recordEscalationSent(db, escDedupKey, ch, primaryRes, meta, nowMs);
          },
        });
        if (!committedPrimary) {
          if (sentRes?.ok !== false) {
            slackSent = true;
            recordEscalationSent(db, escDedupKey, ch, sentRes, null, nowMs);
          } else {
            slackError = String(sentRes?.error || 'Slack alert returned ok=false');
            db.updateEscalationPushStatus(escDedupKey, 'failed', { detail: slackError }, nowMs);
          }
        }
      } catch (err) {
        slackError = String(err?.message || err || 'Auto-merge alert failed');
        if (!committedPrimary) db.updateEscalationPushStatus(escDedupKey, 'failed', { detail: slackError }, nowMs);
      }
    } else {
      const existingEsc = db.getEscalationPushByKey?.(escDedupKey);
      if (existingEsc?.status === 'sent') slackSent = true;
      else slackError = String(existingEsc?.detail || existingEsc?.status || 'escalation_not_claimed');
    }
  }

  if (needControl && controlSub && cfg?.dispatchEnabled === true) {
    try {
      const ctrlTarget = selectDispatchTargets(db, controlSub, item, signals, { nowMs, force: true }).targets[0];
      if (ctrlTarget && ctrlTarget.status === 'ready') {
        const ctrlEventKey = `auto_merge:control:${controlSub.id}:${scopeKey}#${issueNumber}:${shaPart}:${code}`;
        const ctrlPrompt = buildDispatchPrompt({
          subscription: controlSub, item, signals, slot: ctrlTarget.slot || 'default',
          unit: ctrlTarget.unit || controlSub.unit, triggerReason: 'auto_merge_queue_blocked',
          eventKey: ctrlEventKey, summary: alertText, cfg,
        });
        const dispRes = await executeDispatchTarget(db, cfg, {
          subscription: controlSub, target: ctrlTarget, item, signals, triggerReason: 'auto_merge_queue_blocked',
          eventKey: ctrlEventKey, promptOverride: ctrlPrompt, ignoreCooldown: true, trackOccupancy: false,
          scheduleRetry: false, nowMs, execFn, notifyFn, env, hostAdapter, ...(hostRegistry ? { hostRegistry } : {}),
        });
        controlSent = dispRes?.dispatched === true || ['already_processed', 'pending_pane', 'notified'].includes(dispRes?.status);
        if (!controlSent) controlError = String(dispRes?.detail || dispRes?.reason || dispRes?.status || 'control_dispatch_failed');
      } else {
        controlError = String(ctrlTarget?.reason || 'control_target_not_ready');
      }
    } catch (err) {
      controlError = String(err?.message || err || 'control_dispatch_error');
    }
  }

  if (typeof notifyFn === 'function') {
    try {
      await notifyFn(`[Auto Merge Queue] ${repo} #${issueNumber}`, alertText);
    } catch (err) {
      return { slackSent, slackError, controlSent, controlError, desktopNotifyError: String(err?.message || err || 'notify failed') };
    }
  }
  return { slackSent, slackError, controlSent, controlError };
}

async function recheckPrAndIssueState({ cfg, repoConfig, scope, slug, issueNumber, prNumber, secretsPath, execFn }) {
  const ghOpts = { cfg, accountId: repoConfig.githubAccountId || scope.accountId || '', secretsPath, execFn };
  let prState = '';
  let mergedSha = '';
  let headRefOid = '';
  let prError = '';
  if (prNumber) {
    try {
      const { stdout } = await runGh(['pr', 'view', String(prNumber), '--repo', slug, '--json', 'mergeCommit,state,headRefOid'], ghOpts);
      const parsed = JSON.parse(stdout || '{}');
      mergedSha = String(parsed?.mergeCommit?.oid || '').trim();
      headRefOid = String(parsed?.headRefOid || '').trim();
      prState = String(parsed?.state || '').trim().toUpperCase();
    } catch (err) {
      prError = String(err?.message || err || '');
    }
  } else {
    prError = 'missing_pr_number';
  }

  let issueDone = false;
  let issueError = '';
  if (issueNumber) {
    try {
      const { stdout } = await runGh(['api', '-i', `/repos/${slug}/issues/${issueNumber}`], ghOpts);
      const res = parseGhApiHttpOutput(stdout);
      if (res.status < 400 && res.data && typeof res.data === 'object') {
        const labels = normalizeLabels(res.data.labels || []);
        issueDone = String(res.data.state || '').toLowerCase() === 'closed' || labels.includes('stage:done');
      } else {
        issueError = `issue_http_${res.status}`;
      }
    } catch (err) {
      issueError = String(err?.message || err || '');
    }
  }

  const validSha = SHA_40_RE.test(mergedSha) ? mergedSha : '';
  const prMerged = !prError && prState === 'MERGED' && Boolean(validSha);
  const contradictory = !prError && prState === 'MERGED' && !validSha;
  const error = prError || (contradictory ? 'PR reported MERGED without valid 40-char mergeCommit.oid' : '') || issueError;
  return {
    merged: prMerged,
    mergedSha: prMerged ? validSha : '',
    headRefOid,
    issueDone,
    prMerged,
    ...(error ? { error } : {}),
  };
}

function selectAutoMergeCandidates(allRepoItems = []) {
  return (Array.isArray(allRepoItems) ? allRepoItems : [])
    .filter((item) => {
      if (!item || item.kind !== 'issue' || String(item.state || '').toLowerCase() !== 'open') return false;
      const labels = normalizeLabels(item.labels);
      if (item.stage !== 'stage:merge-queue' && !labels.includes('stage:merge-queue')) return false;
      return !labels.some((l) => BLOCKING_ISSUE_LABELS.has(l));
    })
    .sort((a, b) => (Number(a.priority_rank ?? 99) - Number(b.priority_rank ?? 99)) || (Number(a.number) - Number(b.number)));
}

function applyDeliveryOutcomeToEntry(entry, outcome, nowMs, reqs) {
  const delivery = entry.delivery && typeof entry.delivery === 'object'
    ? { ...entry.delivery }
    : { code: String(entry.code || ''), slackSentAt: 0, slackError: '', controlSentAt: 0, controlError: '' };
  if (outcome.slackSent) {
    delivery.slackSentAt = nowMs;
    delivery.slackError = '';
  } else if (outcome.slackError) {
    delivery.slackSentAt = 0;
    delivery.slackError = outcome.slackError;
  }
  if (outcome.controlSent) {
    delivery.controlSentAt = nowMs;
    delivery.controlError = '';
  } else if (outcome.controlError) {
    delivery.controlSentAt = 0;
    delivery.controlError = outcome.controlError;
  }
  const anyChannel = reqs.slackCanAlert || reqs.controlCanWake;
  const allSent = anyChannel && (!reqs.slackCanAlert || delivery.slackSentAt > 0) && (!reqs.controlCanWake || delivery.controlSentAt > 0);
  return { ...entry, delivery, notifiedAt: allSent ? (Number(entry.notifiedAt || 0) || nowMs) : 0, updatedAt: nowMs };
}

function recordMergedEntry(state, scopeKey, issueNumber, fields, { nowMs, staleMs, keepKey }) {
  cleanupIssueInFlight(state, scopeKey, issueNumber, { keepKey, nowMs, staleMs, all: true });
  const prev = state[keepKey] && typeof state[keepKey] === 'object' ? state[keepKey] : {};
  const existingMerged = prev.status === 'merged';
  const nextPartial = existingMerged && prev.partial === false ? false : Boolean(fields.partial);
  state[keepKey] = {
    ...prev,
    scopeKey,
    issueNumber,
    prNumber: fields.prNumber ?? prev.prNumber ?? null,
    headRefOid: fields.headRefOid ?? prev.headRefOid ?? '',
    status: 'merged',
    code: nextPartial ? String(fields.code ?? prev.code ?? '') : '',
    mergedSha: String(fields.mergedSha || prev.mergedSha || ''),
    specRev: String(fields.specRev || prev.specRev || ''),
    lastError: nextPartial ? String(fields.lastError ?? prev.lastError ?? '') : '',
    partial: nextPartial,
    ownerToken: '',
    skipReceipt: Boolean(fields.skipReceipt ?? prev.skipReceipt),
    receiptPending: Boolean(fields.receiptPending),
    receiptSentAt: Number(prev.receiptSentAt || 0),
    receiptError: String(prev.receiptError || ''),
    ...(fields.delivery ? { delivery: fields.delivery } : prev.delivery ? { delivery: prev.delivery } : {}),
    notifiedAt: existingMerged ? Number(prev.notifiedAt || 0) : Number(fields.notifiedAt || prev.notifiedAt || 0),
    startedAt: Number(prev.startedAt || fields.startedAt || nowMs),
    updatedAt: nowMs,
  };
  return state[keepKey];
}

/**
 * Evaluate and execute low-risk auto-merge queue items for a single repository.
 */
export async function evaluateAutoMergeQueueForRepo(db, cfg, repoConfig, {
  allRepoItems = [], maxPerTick = 1, staleInFlightMs = DEFAULT_STALE_IN_FLIGHT_MS, noSync = true,
  secretsPath = '', fetchFn, execFn = null, env = process.env, nowMs = Date.now(), hostAdapter, hostRegistry, notifyFn,
  shouldAbortFn = null, getRuntimeConfigFn = null,
} = {}) {
  void noSync; // auto-merge always enforces sync: false
  if (!repoConfig || repoConfig.enabled === false || !resolveRepoApprovalPolicy(repoConfig).autoMergeLowRisk) {
    return { processed: 0, merged: 0, blocked: 0, silent: 0, skippedReason: 'disabled' };
  }
  const scope = resolveScopeComponents(repoConfig);
  if (!scope?.scopeKey || !scope?.repo) {
    return { processed: 0, merged: 0, blocked: 0, silent: 0, skippedReason: 'invalid_scope' };
  }

  const { scopeKey, repo: slug } = scope;
  const checkRuntimeEligible = () => {
    if (typeof shouldAbortFn === 'function' && shouldAbortFn()) return { ok: false, code: 'AUTO_MERGE_ABORTED' };
    if (typeof getRuntimeConfigFn === 'function') {
      const liveCfg = getRuntimeConfigFn();
      if (!liveCfg || isThinClientConfig(liveCfg)) return { ok: false, code: 'AUTO_MERGE_ABORTED' };
      const liveRepo = (Array.isArray(liveCfg.repos) ? liveCfg.repos : []).find(
        (r) => r && resolveScopeComponents(r)?.scopeKey === scopeKey
      );
      if (!liveRepo || liveRepo.enabled === false || !resolveRepoApprovalPolicy(liveRepo).autoMergeLowRisk) {
        return { ok: false, code: 'AUTO_MERGE_DISABLED' };
      }
      return { ok: true, cfg: liveCfg, repoConfig: liveRepo };
    }
    return { ok: true, cfg, repoConfig };
  };
  const limit = Math.max(1, Number(maxPerTick) || 1);
  const staleMs = Math.max(1000, Number(staleInFlightMs) || DEFAULT_STALE_IN_FLIGHT_MS);
  const controlSub = findControlSubscription(cfg, { slug, scopeKey });
  const reqs = getChannelRequirements(cfg, controlSub);
  const isPluginRepo = detectPluginRepoByPackageJson(repoConfig.localPath);
  const candidates = selectAutoMergeCandidates(allRepoItems);

  let processed = 0;
  let merged = 0;
  let blocked = 0;
  let silent = 0;

  const deliverAndPersistReceipt = async (key, item, entry) => {
    const claimToken = `${nowMs}:${Math.random().toString(36).slice(2, 10)}`;
    const claimed = updateStateTx(db, { nowMs, staleMs, protectedKeys: [key] }, (state, protect) => {
      const cur = state[key];
      if (!cur || cur.status !== 'merged' || cur.partial || cur.skipReceipt) return false;
      if (Number(cur.receiptSentAt || 0) > 0 || hasActiveReceiptClaim(cur, nowMs, staleMs)) return false;
      protect(key);
      state[key] = { ...cur, receiptClaimToken: claimToken, receiptClaimedAt: nowMs, updatedAt: nowMs };
      return true;
    });
    if (!claimed) return;

    const text = buildMergedReceiptText({
      slug, issueNumber: entry.issueNumber, prNumber: entry.prNumber, mergedSha: entry.mergedSha, specRev: entry.specRev || '', isPluginRepo,
    });
    let sent = { ok: false, error: 'receipt_failed' };
    try {
      sent = await sendMergedSlackReceipt(db, cfg, { controlSub, scopeKey, slug, issueNumber: entry.issueNumber, item, text, nowMs, fetchFn, secretsPath });
    } catch (err) {
      sent = { ok: false, error: String(err?.message || err || 'receipt_failed') };
    }
    updateStateTx(db, { nowMs, staleMs, protectedKeys: [key] }, (state, protect) => {
      const cur = state[key];
      if (!cur || cur.status !== 'merged' || cur.partial) return;
      if (cur.receiptClaimToken !== claimToken || Number(cur.receiptSentAt || 0) > 0) return;
      protect(key);
      state[key] = sent.ok
        ? { ...cur, receiptSentAt: nowMs, receiptError: '', receiptClaimToken: '', receiptClaimedAt: 0, receiptPending: false, notifiedAt: Number(cur.notifiedAt || 0) || nowMs, updatedAt: nowMs }
        : { ...cur, receiptError: sent.error || 'receipt_failed', receiptClaimToken: '', receiptClaimedAt: 0, receiptPending: true, updatedAt: nowMs };
    });
  };

  const deliverAndPersistBlocked = async (key, item, entry, { expectedStatus, expectedCode, needSlack, needControl }) => {
    const alertText = buildBlockedAlertText({
      slug, issueNumber: entry.issueNumber, prNumber: entry.prNumber, headRefOid: entry.headRefOid,
      code: entry.code, error: entry.lastError, partial: Boolean(entry.partial), mergedSha: entry.mergedSha, isPluginRepo,
    });
    const wakeOut = await wakeControlOnBlocked(db, cfg, {
      controlSub, scope, item, issueNumber: entry.issueNumber, headRefOid: entry.headRefOid,
      code: entry.code, partial: Boolean(entry.partial), alertText, needSlack, needControl,
      nowMs, fetchFn, secretsPath, execFn, notifyFn, env, hostAdapter, hostRegistry,
    });
    updateStateTx(db, { nowMs, staleMs, protectedKeys: [key] }, (state) => {
      const cur = state[key];
      if (!cur || cur.status !== expectedStatus || String(cur.code || '') !== String(expectedCode || '')) return;
      state[key] = applyDeliveryOutcomeToEntry(cur, wakeOut, nowMs, reqs);
    });
  };

  for (const item of candidates) {
    if (merged >= limit || !checkRuntimeEligible().ok) break;
    const issueNumber = Number(item.number);
    const localPlan = inspectIssueLocalState(readStateMap(db), scopeKey, issueNumber, nowMs, staleMs, reqs);
    if (localPlan.action === 'skip') continue;

    if (localPlan.action === 'retry_merged_receipt') {
      processed += 1;
      await deliverAndPersistReceipt(localPlan.key, item, localPlan.entry);
      continue;
    }
    if (localPlan.action === 'retry_partial_notify') {
      processed += 1;
      await deliverAndPersistBlocked(localPlan.key, item, localPlan.entry, {
        expectedStatus: 'merged', expectedCode: localPlan.entry.code, needSlack: localPlan.needSlack, needControl: localPlan.needControl,
      });
      continue;
    }
    if (localPlan.action === 'recheck_stale_in_flight') {
      const stale = localPlan.entry;
      const check = await recheckPrAndIssueState({ cfg, repoConfig, scope, slug, issueNumber, prNumber: stale.prNumber, secretsPath, execFn });
      if (!checkRuntimeEligible().ok) break;
      if (check.merged) {
        processed += 1;
        const head = stale.headRefOid || check.headRefOid || '';
        const key = makeStateKey(scopeKey, issueNumber, head);
        const rec = updateStateTx(db, { nowMs, staleMs, protectedKeys: [key] }, (state, protect) => {
          if (findIssueEntries(state, scopeKey, issueNumber).some(([, v]) => v.status === 'merged')) return null;
          protect(key);
          return recordMergedEntry(state, scopeKey, issueNumber, {
            prNumber: stale.prNumber, headRefOid: head, mergedSha: check.mergedSha, partial: false,
            skipReceipt: !check.issueDone, receiptPending: Boolean(reqs.slackCanReceipt && check.issueDone), startedAt: stale.startedAt,
          }, { nowMs, staleMs, keepKey: key });
        });
        if (rec && !rec.skipReceipt && reqs.slackCanReceipt && !(Number(rec.receiptSentAt || 0) > 0)) await deliverAndPersistReceipt(key, item, rec);
        continue;
      }
      if (!check.error) updateStateTx(db, { nowMs, staleMs }, (state) => { cleanupIssueInFlight(state, scopeKey, issueNumber, { nowMs, staleMs }); });
    }

    const preGate = checkRuntimeEligible();
    if (!preGate.ok) break;
    processed += 1;
    const claimToken = `${nowMs}:${Math.random().toString(36).slice(2, 10)}`;
    let claimedByThisRun = false;
    let startedAt = nowMs;
    const res = await runMergeQueueCliCommand({
      db, cfg: preGate.cfg,
      flags: {
        repo: slug, number: String(issueNumber), sync: false, notify: false,
        ...(scopeKey ? { 'scope-key': scopeKey } : {}),
        ...(preGate.repoConfig.localPath ? { 'local-path': preGate.repoConfig.localPath } : {}),
      },
      env, execFn, secretsPath, blockSingleAccount: !resolveRepoApprovalPolicy(preGate.repoConfig).allowSingleAccount,
      onBeforeMerge: ({ prNumber, headRefOid, singleAccountMode, approvalPolicy, files, filesTruncated }) => {
        const liveGate = checkRuntimeEligible();
        if (!liveGate.ok) return { ok: false, code: liveGate.code, error: 'Auto-merge runtime eligibility lost' };
        const livePolicy = resolveRepoApprovalPolicy(liveGate.repoConfig);
        if (!livePolicy.allowSingleAccount && singleAccountMode) {
          return { ok: false, code: 'AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED', error: buildSingleAccountBlockedMessage(prNumber) };
        }
        if (approvalPolicy?.mode !== livePolicy.mode) {
          if (livePolicy.requireHumanApprovedMarker || (!Array.isArray(files) && approvalPolicy?.autoMergeNonFloorControlled && !livePolicy.autoMergeNonFloorControlled)) {
            return { ok: false, code: 'AUTO_MERGE_DISABLED', error: 'Auto-merge approval policy tightened mid-run' };
          }
          const filesRecheck = evaluateHighRiskFiles({ files, truncated: filesTruncated, approvalMode: livePolicy.mode });
          if (!filesRecheck.ok) return filesRecheck;
        }
        return updateStateTx(db, { nowMs, staleMs, protectedKeys: [makeStateKey(scopeKey, issueNumber, headRefOid)] }, (state) => {
          const entries = findIssueEntries(state, scopeKey, issueNumber);
          if (entries.some(([, v]) => v.status === 'merged')) return { ok: false, code: 'AUTO_MERGE_ALREADY_MERGED' };
          if (entries.some(([, v]) => isFreshInFlight(v, nowMs, staleMs))) return { ok: false, code: 'AUTO_MERGE_IN_FLIGHT' };
          const key = makeStateKey(scopeKey, issueNumber, headRefOid);
          cleanupIssueInFlight(state, scopeKey, issueNumber, { keepKey: key, nowMs, staleMs });
          if (!Object.prototype.hasOwnProperty.call(state, key)) {
            const activeCount = Object.values(state).filter((v) => hasActiveOccupancy(v, nowMs, staleMs)).length;
            if (activeCount >= MAX_STATE_ENTRIES) {
              return { ok: false, code: 'AUTO_MERGE_IN_FLIGHT', error: 'Auto-merge state capacity full of active occupancies; deferring claim' };
            }
          }
          const prev = state[key] && typeof state[key] === 'object' ? state[key] : {};
          startedAt = nowMs;
          claimedByThisRun = true;
          state[key] = {
            ...prev, scopeKey, issueNumber, prNumber, headRefOid, status: 'in_flight', code: '', mergedSha: '',
            ownerToken: claimToken, notifiedAt: Number(prev.notifiedAt || 0), startedAt, updatedAt: nowMs,
          };
          return { ok: true };
        });
      },
    });

    const data = res?.data || {};
    const code = String(data.code || '');
    const prNumber = data.prNumber ?? null;
    const headRefOid = String(data.headRefOid || '');
    const stateKey = makeStateKey(scopeKey, issueNumber, headRefOid);

    if (res?.ok === true) {
      merged += 1;
      const saved = updateStateTx(db, { nowMs, staleMs, protectedKeys: [stateKey] }, (state) =>
        recordMergedEntry(state, scopeKey, issueNumber, {
          prNumber, headRefOid, mergedSha: String(data.mergedSha || ''), specRev: data.specRev || '', partial: false,
          receiptPending: reqs.slackCanReceipt, startedAt,
        }, { nowMs, staleMs, keepKey: stateKey })
      );
      if (reqs.slackCanReceipt && !(Number(saved.receiptSentAt || 0) > 0)) await deliverAndPersistReceipt(stateKey, item, saved);
      continue;
    }

    if (data.partial === true) {
      merged += 1;
      const partialRes = updateStateTx(db, { nowMs, staleMs, protectedKeys: [stateKey] }, (state) => {
        if (findIssueEntries(state, scopeKey, issueNumber).some(([, v]) => v.status === 'merged' && v.partial === false && v.mergedSha)) {
          return { needSlack: false, needControl: false, entry: null };
        }
        const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
        const plan = computeDeliveryPlan(prev, code, reqs);
        const entry = recordMergedEntry(state, scopeKey, issueNumber, {
          prNumber, headRefOid, mergedSha: String(data.mergedSha || ''), code, lastError: String(data.error || '').slice(0, 300),
          partial: true, delivery: plan.delivery, notifiedAt: plan.allSent ? (Number(prev.notifiedAt || 0) || nowMs) : 0, startedAt,
        }, { nowMs, staleMs, keepKey: stateKey });
        return { needSlack: plan.needSlack, needControl: plan.needControl, entry };
      });
      if (partialRes.entry && (partialRes.needSlack || partialRes.needControl)) {
        await deliverAndPersistBlocked(stateKey, item, partialRes.entry, {
          expectedStatus: 'merged', expectedCode: code, needSlack: partialRes.needSlack, needControl: partialRes.needControl,
        });
      }
      continue;
    }

    if (code === 'PR_MERGE_FAILED') {
      const race = await recheckPrAndIssueState({ cfg, repoConfig, scope, slug, issueNumber, prNumber, secretsPath, execFn });
      if (race.merged) {
        merged += 1;
        updateStateTx(db, { nowMs, staleMs, protectedKeys: [stateKey] }, (state) => {
          if (findIssueEntries(state, scopeKey, issueNumber).some(([, v]) => v.status === 'merged' && v.mergedSha)) {
            cleanupIssueInFlight(state, scopeKey, issueNumber, { nowMs, staleMs, all: true });
            return;
          }
          recordMergedEntry(state, scopeKey, issueNumber, {
            prNumber, headRefOid, mergedSha: race.mergedSha, partial: false, skipReceipt: true, startedAt,
          }, { nowMs, staleMs, keepKey: stateKey });
        });
        continue;
      }
    }

    if (code === 'AUTO_MERGE_ABORTED' || code === 'AUTO_MERGE_DISABLED' || !checkRuntimeEligible().ok) {
      if (claimedByThisRun) {
        updateStateTx(db, { nowMs, staleMs }, (state) => {
          cleanupIssueInFlight(state, scopeKey, issueNumber, { nowMs, staleMs, all: true });
        });
      }
      silent += 1;
      break;
    }

    if (isTransientGateFailure(code, data)) {
      silent += 1;
      continue;
    }

    const txRes = updateStateTx(db, { nowMs, staleMs, protectedKeys: [stateKey] }, (state) => {
      const entries = findIssueEntries(state, scopeKey, issueNumber);
      if (entries.some(([, v]) => v.status === 'merged')) return { applied: false };
      const conflict = entries.some(([, v]) =>
        v.status === 'in_flight' && (!claimedByThisRun ? isFreshInFlight(v, nowMs, staleMs) : Boolean(v.ownerToken && v.ownerToken !== claimToken))
      );
      if (conflict) return { applied: false };
      cleanupIssueInFlight(state, scopeKey, issueNumber, { keepKey: stateKey, nowMs, staleMs, all: claimedByThisRun });
      if (!Object.prototype.hasOwnProperty.call(state, stateKey)) {
        const activeCount = Object.values(state).filter((v) => hasActiveOccupancy(v, nowMs, staleMs)).length;
        if (activeCount >= MAX_STATE_ENTRIES) return { applied: false };
      }
      const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
      const plan = computeDeliveryPlan(prev.status === 'blocked' && String(prev.code || '') === code ? prev : null, code, reqs);
      const entry = {
        ...prev, scopeKey, issueNumber, prNumber, headRefOid, status: 'blocked', code, mergedSha: '', partial: false,
        lastError: String(data.error || '').slice(0, 300), ownerToken: '', delivery: plan.delivery,
        notifiedAt: plan.allSent ? (Number(prev.notifiedAt || 0) || nowMs) : 0, startedAt: Number(prev.startedAt || startedAt), updatedAt: nowMs,
      };
      state[stateKey] = entry;
      return { applied: true, needSlack: plan.needSlack, needControl: plan.needControl, entry };
    });
    if (!txRes.applied) continue;

    blocked += 1;
    if (txRes.needSlack || txRes.needControl) {
      await deliverAndPersistBlocked(stateKey, item, txRes.entry, {
        expectedStatus: 'blocked', expectedCode: code, needSlack: txRes.needSlack, needControl: txRes.needControl,
      });
    }
  }

  const candidateIssueNums = new Set(candidates.map((c) => Number(c.number)));
  const offQueueItemsByNum = new Map();
  for (const it of Array.isArray(allRepoItems) ? allRepoItems : []) {
    if (it && it.kind === 'issue' && Number(it.number) > 0) offQueueItemsByNum.set(Number(it.number), it);
  }
  const resolveOffQueueItem = (issueNum, specRev = '') =>
    offQueueItemsByNum.get(issueNum) ||
    (typeof db?.getRepoItem === 'function' ? db.getRepoItem(scopeKey, issueNum) : null) || {
      scope_key: scopeKey, repo: slug, number: issueNum, kind: 'issue',
      title: `Issue #${issueNum}`, body: specRev ? `Spec-Rev: ${specRev}` : '', labels: [],
    };
  const offQueueEntries = Object.entries(readStateMap(db))
    .filter(([, e]) => e && typeof e === 'object' && e.scopeKey === scopeKey && e.status === 'merged' && !candidateIssueNums.has(Number(e.issueNumber)))
    .sort((a, b) => Number(a[1].issueNumber) - Number(b[1].issueNumber));
  for (const [key, entry] of offQueueEntries) {
    if (!checkRuntimeEligible().ok) break;
    const issueNum = Number(entry.issueNumber);
    if (!Number.isFinite(issueNum) || issueNum <= 0) continue;
    if (entry.partial === true) {
      const plan = computeDeliveryPlan(entry, entry.code, reqs);
      if (!plan.needSlack && !plan.needControl) continue;
      processed += 1;
      await deliverAndPersistBlocked(key, resolveOffQueueItem(issueNum, entry.specRev), entry, {
        expectedStatus: 'merged', expectedCode: entry.code, needSlack: plan.needSlack, needControl: plan.needControl,
      });
    } else if (reqs.slackCanReceipt && !entry.skipReceipt && !(Number(entry.receiptSentAt || 0) > 0) && !hasActiveReceiptClaim(entry, nowMs, staleMs)) {
      processed += 1;
      await deliverAndPersistReceipt(key, resolveOffQueueItem(issueNum, entry.specRev), entry);
    }
  }

  return { processed, merged, blocked, silent };
}

/**
 * Execute one non-blocking auto-merge queue pass across all repos with auto-merge approvalMode enabled.
 */
export async function runAutoMergeQueueTick(db, cfg, {
  nowMs = Date.now(), maxPerTick = 1, staleInFlightMs = DEFAULT_STALE_IN_FLIGHT_MS, secretsPath = '',
  fetchFn = globalThis.fetch, execFn = null, env = process.env, hostAdapter = null,
  hostRegistry = undefined, notifyFn = null, shouldAbortFn = null, getRuntimeConfigFn = null,
} = {}) {
  if (!db || !cfg) return [];
  const results = [];
  for (const rawRepoConfig of Array.isArray(cfg.repos) ? cfg.repos : []) {
    if (typeof shouldAbortFn === 'function' && shouldAbortFn()) break;
    let scope = null;
    try {
      if (!rawRepoConfig || rawRepoConfig.enabled === false || !resolveRepoApprovalPolicy(rawRepoConfig).autoMergeLowRisk) continue;
      scope = resolveScopeComponents(rawRepoConfig);
      if (!scope?.scopeKey) continue;
      let activeCfg = cfg;
      let activeRepo = rawRepoConfig;
      if (typeof getRuntimeConfigFn === 'function') {
        activeCfg = getRuntimeConfigFn();
        if (!activeCfg || isThinClientConfig(activeCfg)) break;
        activeRepo = (Array.isArray(activeCfg.repos) ? activeCfg.repos : []).find(
          (r) => r && resolveScopeComponents(r)?.scopeKey === scope.scopeKey
        );
        if (!activeRepo || activeRepo.enabled === false || !resolveRepoApprovalPolicy(activeRepo).autoMergeLowRisk) continue;
      }
      const allRepoItems = typeof db.listRepoItems === 'function'
        ? db.listRepoItems({ scopeKey: scope.scopeKey, state: 'open', stage: 'stage:merge-queue', kind: 'issue', limit: null })
        : [];
      const res = await evaluateAutoMergeQueueForRepo(db, activeCfg, activeRepo, {
        allRepoItems, maxPerTick, staleInFlightMs, noSync: true, secretsPath, fetchFn, execFn, env,
        nowMs, hostAdapter, hostRegistry, notifyFn, shouldAbortFn, getRuntimeConfigFn,
      });
      results.push({ repo: scope.repo, scopeKey: scope.scopeKey, ...res });
    } catch (err) {
      const repoLabel = scope?.repo || String(rawRepoConfig?.repo || '');
      const scopeLabel = scope?.scopeKey || String(rawRepoConfig?.scopeKey || '');
      const msg = String(err?.message || err || 'auto-merge queue repo failed');
      console.error(`[auto-merge-queue] ${repoLabel || scopeLabel || 'unknown'} failed:`, msg);
      results.push({ repo: repoLabel, scopeKey: scopeLabel, processed: 0, merged: 0, blocked: 0, silent: 0, error: msg });
    }
  }
  return results;
}
