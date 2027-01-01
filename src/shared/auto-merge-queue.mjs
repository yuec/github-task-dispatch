import fs from 'node:fs';
import path from 'node:path';
import { runMergeQueueCliCommand } from '../cli/merge-queue.mjs';
import { resolveTaskThreadAnchor } from './channels/engine/anchoring.mjs';
import {
  getDefaultDecisionOptions,
  sendControlChannelMessage,
  sendControlDecisionNotification,
} from './channels/index.mjs';
import { normalizeRepoSlug } from './config.mjs';
import { executeDispatchTarget } from './dispatcher.mjs';
import { extractItemSignals, normalizeLabels } from './factory-protocol.mjs';
import { runGh } from './github-sync.mjs';
import { BLOCKING_ISSUE_LABELS } from './merge-queue-gates.mjs';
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

function isTransientGateFailure(code, errorText = '') {
  if (SILENT_TRANSIENT_CODES.has(code)) return true;
  if (code === 'PR_NOT_READY' && /\bis UNKNOWN\b/i.test(String(errorText || ''))) return true;
  return false;
}

function makeStateKey(scopeKey, issueNumber, headRefOid = '') {
  return `${scopeKey}|#${issueNumber}|${headRefOid || ''}`;
}

function readStateMap(db) {
  const raw = typeof db?.getKv === 'function' ? db.getKv(AUTO_MERGE_QUEUE_STATE_KV, {}) : {};
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function pruneStateMap(map) {
  const entries = Object.entries(map || {}).filter(([, val]) => val && typeof val === 'object');
  if (entries.length <= MAX_STATE_ENTRIES) return Object.fromEntries(entries);
  const inFlight = entries.filter(([, val]) => val.status === 'in_flight');
  const rest = entries
    .filter(([, val]) => val.status !== 'in_flight')
    .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0));
  const room = Math.max(0, MAX_STATE_ENTRIES - inFlight.length);
  return Object.fromEntries([...inFlight, ...rest.slice(0, room)]);
}

function updateStateTx(db, nowMs, mutator) {
  return runImmediateKvTx(db, ({ getKv, setKv }) => {
    const raw = getKv(AUTO_MERGE_QUEUE_STATE_KV, {});
    const current = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    const outcome = mutator(current);
    setKv(AUTO_MERGE_QUEUE_STATE_KV, pruneStateMap(current), nowMs);
    return outcome;
  });
}

function findIssueEntries(stateMap, scopeKey, issueNumber) {
  return Object.entries(stateMap || {}).filter(
    ([, val]) => val && typeof val === 'object' && val.scopeKey === scopeKey && Number(val.issueNumber) === issueNumber
  );
}

function shouldSkipIssueLocally(stateMap, scopeKey, issueNumber, nowMs, staleMs) {
  const entries = findIssueEntries(stateMap, scopeKey, issueNumber);
  for (const [, entry] of entries) {
    if (entry.status === 'merged') return 'already_merged';
    if (entry.status === 'in_flight') {
      const age = nowMs - Number(entry.startedAt || entry.updatedAt || 0);
      if (age < staleMs) return 'in_flight';
    }
  }
  return '';
}

function detectPluginRepoByPackageJson(localPath = '') {
  const clean = String(localPath || '').trim();
  if (!clean) return false;
  const pkgPath = path.join(clean, 'package.json');
  try {
    if (!fs.existsSync(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg?.name === 'github-task-dispatch';
  } catch {
    return false;
  }
}

function findControlSubscription(cfg, { slug, scopeKey }) {
  const cleanSlug = normalizeRepoSlug(slug).toLowerCase();
  const subs = Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : [];
  return (
    subs.find(
      (s) =>
        s &&
        s.enabled !== false &&
        s.role === 'control' &&
        (!scopeKey || !s.scopeKey || s.scopeKey === scopeKey) &&
        (!cleanSlug || normalizeRepoSlug(s.repo || '').toLowerCase() === cleanSlug)
    ) || null
  );
}

function buildMergedReceiptText({ slug, issueNumber, prNumber, mergedSha, specRev, isPluginRepo }) {
  const lines = [
    `[Auto Merge Queue] ${slug} #${issueNumber} (PR #${prNumber}) 已自动合入 main`,
    `- mergedSha: \`${mergedSha}\``,
    `- Spec-Rev: \`${specRev || 'unknown'}\` | Issue #${issueNumber}: \`stage:done\``,
  ];
  if (isPluginRepo) {
    lines.push('- 宿主同步: 已自动合入，待本机同步安装（需由 Control 执行本机同步与插件安装，Sidecar 不自动构建安装）');
  } else {
    lines.push('- 宿主同步: 非插件仓库，无需本机插件同步安装');
  }
  return lines.join('\n');
}

function buildBlockedAlertText({ slug, issueNumber, prNumber, headRefOid, code, error, partial, mergedSha, isPluginRepo }) {
  const prTag = prNumber ? ` (PR #${prNumber})` : '';
  const shaTag = headRefOid ? ` | head=${headRefOid.slice(0, 7)}` : '';
  const lines = [
    partial
      ? `[Auto Merge Queue 异常收尾] ${slug} #${issueNumber}${prTag} 已合入但后续步骤失败`
      : `[Auto Merge Queue 阻断] ${slug} #${issueNumber}${prTag} 无法自动合入`,
    `- 状态码: \`${code || 'UNKNOWN'}\`${shaTag}`,
    ...(mergedSha ? [`- mergedSha: \`${mergedSha}\``] : []),
    ...(partial && isPluginRepo ? ['- 宿主同步: 已自动合入，待本机同步安装'] : []),
    ...(error ? [`- 详情: ${String(error).slice(0, 300)}`] : []),
  ];
  return lines.join('\n');
}

async function sendMergedSlackReceipt(db, cfg, { controlSub, scopeKey, slug, issueNumber, item, text, nowMs, fetchFn, secretsPath }) {
  const ch = controlSub?.humanChannel;
  if (!controlSub || !ch?.enabled || !ch.provider || !ch.accountId || !ch.channelId) return null;
  const anchor = resolveTaskThreadAnchor(db, {
    item,
    scopeKey,
    repo: slug,
    number: issueNumber,
    subscriptionId: controlSub.id,
    provider: ch.provider,
    channelId: ch.channelId,
  });
  return sendControlChannelMessage(db, cfg, {
    subscriptionId: controlSub.id,
    channelId: ch.channelId,
    threadId: anchor?.thread_id || '',
    repo: slug,
    issueNumber,
    item,
    noDecision: true,
    source: 'auto_merge_receipt',
    text,
    nowMs,
    fetchFn,
    secretsPath,
  });
}

async function wakeControlOnBlocked(
  db,
  cfg,
  {
    controlSub,
    scope,
    item,
    issueNumber,
    headRefOid,
    code,
    partial,
    alertText,
    nowMs,
    fetchFn,
    secretsPath,
    execFn,
    notifyFn,
    env,
    hostAdapter,
    hostRegistry,
  }
) {
  const { scopeKey, gitHost, accountId, repo } = scope;
  const signals = extractItemSignals(item, [], nowMs);
  const shaPart = headRefOid || 'none';
  const ch = controlSub?.humanChannel;

  if (ch?.enabled && ch.notifyOnEscalation !== false && ch.channelId) {
    const escDedupKey = `esc:auto_merge:${controlSub.id}:${scopeKey}#${issueNumber}:${shaPart}:${code}`;
    const anchor = resolveTaskThreadAnchor(db, {
      item,
      scopeKey,
      repo,
      number: issueNumber,
      subscriptionId: controlSub.id,
      provider: ch.provider,
      channelId: ch.channelId,
    });
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey,
      subscriptionId: controlSub.id,
      scopeKey,
      gitHost,
      accountId,
      repo,
      number: issueNumber,
      stage: 'auto_merge_queue_blocked',
      eventMarker: `${shaPart}:${code}`,
      channelId: ch.channelId,
      threadId: anchor?.thread_id || '',
      nowMs,
    });
    if (claimedEsc) {
      let committedPrimary = false;
      try {
        const sentRes = await sendControlDecisionNotification(db, cfg, {
          subscription: controlSub,
          channelId: ch.channelId,
          anchor,
          repo,
          issueNumber,
          item,
          stage: 'auto_merge_queue_blocked',
          allowSplit: true,
          options: getDefaultDecisionOptions('auto_merge_queue_blocked', {
            item,
            issueNumber,
            partial,
            extra: { partial },
          }),
          text: alertText,
          nowMs,
          fetchFn,
          secretsPath,
          onPrimarySent: (primaryRes, meta) => {
            committedPrimary = true;
            db.updateEscalationPushStatus(
              escDedupKey,
              'sent',
              {
                channelId: primaryRes.channelId || ch.channelId,
                threadId: String(meta?.finalThreadId || primaryRes.anchoredThreadId || primaryRes.threadId || primaryRes.messageId || '').trim(),
                messageId: primaryRes.messageId || '',
              },
              nowMs
            );
          },
        });
        if (!committedPrimary) {
          db.updateEscalationPushStatus(
            escDedupKey,
            'sent',
            {
              channelId: sentRes.channelId || ch.channelId,
              threadId: String(sentRes.finalThreadId || sentRes.anchoredThreadId || sentRes.threadId || sentRes.messageId || '').trim(),
              messageId: sentRes.messageId || '',
            },
            nowMs
          );
        }
      } catch (err) {
        if (!committedPrimary) {
          db.updateEscalationPushStatus(escDedupKey, 'failed', { detail: String(err?.message || err || 'Auto-merge alert failed') }, nowMs);
        }
      }
    }
  }

  if (controlSub && cfg?.dispatchEnabled === true) {
    const ctrlTargets = selectDispatchTargets(db, controlSub, item, signals, { nowMs, force: true }).targets;
    const ctrlTarget = ctrlTargets[0];
    if (ctrlTarget && ctrlTarget.status === 'ready') {
      const ctrlEventKey = `auto_merge:control:${controlSub.id}:${scopeKey}#${issueNumber}:${shaPart}:${code}`;
      const ctrlPrompt = buildDispatchPrompt({
        subscription: controlSub,
        item,
        signals,
        slot: ctrlTarget.slot || 'default',
        unit: ctrlTarget.unit || controlSub.unit,
        triggerReason: 'auto_merge_queue_blocked',
        eventKey: ctrlEventKey,
        summary: alertText,
        cfg,
      });
      await executeDispatchTarget(db, cfg, {
        subscription: controlSub,
        target: ctrlTarget,
        item,
        signals,
        triggerReason: 'auto_merge_queue_blocked',
        eventKey: ctrlEventKey,
        promptOverride: ctrlPrompt,
        ignoreCooldown: true,
        trackOccupancy: false,
        scheduleRetry: false,
        nowMs,
        execFn,
        notifyFn,
        env,
        hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
      });
    }
  }

  if (typeof notifyFn === 'function') {
    try {
      await notifyFn(`[Auto Merge Queue] ${repo} #${issueNumber}`, alertText);
    } catch (err) {
      return { desktopNotifyError: String(err?.message || err || 'notify failed') };
    }
  }
}

async function recheckPrMergedAfterRace({ cfg, repoConfig, scope, slug, prNumber, secretsPath, execFn }) {
  if (!prNumber) return { merged: false, mergedSha: '' };
  try {
    const { stdout } = await runGh(
      ['pr', 'view', String(prNumber), '--repo', slug, '--json', 'mergeCommit,state'],
      { cfg, accountId: repoConfig.githubAccountId || scope.accountId || '', secretsPath, execFn }
    );
    const parsed = JSON.parse(stdout || '{}');
    const mergedSha = String(parsed?.mergeCommit?.oid || '').trim();
    if (String(parsed?.state || '').toUpperCase() === 'MERGED' && SHA_40_RE.test(mergedSha)) {
      return { merged: true, mergedSha };
    }
  } catch (err) {
    return { merged: false, mergedSha: '', error: String(err?.message || err || '') };
  }
  return { merged: false, mergedSha: '' };
}

function selectAutoMergeCandidates(allRepoItems = []) {
  return (Array.isArray(allRepoItems) ? allRepoItems : [])
    .filter((item) => {
      if (!item || item.kind !== 'issue') return false;
      if (String(item.state || '').toLowerCase() !== 'open') return false;
      const labels = normalizeLabels(item.labels);
      if (item.stage !== 'stage:merge-queue' && !labels.includes('stage:merge-queue')) return false;
      if (labels.some((l) => BLOCKING_ISSUE_LABELS.has(l))) return false;
      return true;
    })
    .sort((a, b) => (Number(a.priority_rank ?? 99) - Number(b.priority_rank ?? 99)) || (Number(a.number) - Number(b.number)));
}

/**
 * Evaluate and execute low-risk auto-merge queue items for a single repository.
 */
export async function evaluateAutoMergeQueueForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = [],
    maxPerTick = 1,
    staleInFlightMs = DEFAULT_STALE_IN_FLIGHT_MS,
    noSync = true,
    secretsPath = '',
    fetchFn,
    execFn = null,
    env = process.env,
    nowMs = Date.now(),
    hostAdapter,
    hostRegistry,
    notifyFn,
  } = {}
) {
  if (!repoConfig || repoConfig.enabled === false || repoConfig.autoMergeQueue !== true) {
    return { processed: 0, merged: 0, blocked: 0, silent: 0, skippedReason: 'disabled' };
  }

  const scope = resolveScopeComponents(repoConfig);
  if (!scope?.scopeKey || !scope?.repo) {
    return { processed: 0, merged: 0, blocked: 0, silent: 0, skippedReason: 'invalid_scope' };
  }

  const { scopeKey, repo: slug } = scope;
  const limit = Math.max(1, Number(maxPerTick) || 1);
  const staleMs = Math.max(1000, Number(staleInFlightMs) || DEFAULT_STALE_IN_FLIGHT_MS);
  const effectiveNoSync = noSync !== false;
  const controlSub = findControlSubscription(cfg, { slug, scopeKey });
  const isPluginRepo = detectPluginRepoByPackageJson(repoConfig.localPath);
  const candidates = selectAutoMergeCandidates(allRepoItems);

  let processed = 0;
  let merged = 0;
  let blocked = 0;
  let silent = 0;

  for (const item of candidates) {
    if (processed >= limit) break;
    const issueNumber = Number(item.number);
    const initialState = readStateMap(db);
    if (shouldSkipIssueLocally(initialState, scopeKey, issueNumber, nowMs, staleMs)) {
      continue;
    }

    processed += 1;
    let startedAt = nowMs;
    const res = await runMergeQueueCliCommand({
      db,
      cfg,
      flags: {
        repo: slug,
        number: String(issueNumber),
        sync: !effectiveNoSync,
        notify: false,
        ...(scopeKey ? { 'scope-key': scopeKey } : {}),
        ...(repoConfig.localPath ? { 'local-path': repoConfig.localPath } : {}),
      },
      env,
      execFn,
      secretsPath,
      blockSingleAccount: repoConfig.autoMergeAllowSingleAccount !== true,
      onBeforeMerge: ({ prNumber, headRefOid }) =>
        updateStateTx(db, nowMs, (state) => {
          const skipReason = shouldSkipIssueLocally(state, scopeKey, issueNumber, nowMs, staleMs);
          if (skipReason === 'already_merged') return { ok: false, code: 'AUTO_MERGE_ALREADY_MERGED' };
          if (skipReason === 'in_flight') return { ok: false, code: 'AUTO_MERGE_IN_FLIGHT' };
          const key = makeStateKey(scopeKey, issueNumber, headRefOid);
          const prev = state[key] && typeof state[key] === 'object' ? state[key] : {};
          startedAt = nowMs;
          state[key] = {
            ...prev,
            scopeKey,
            issueNumber,
            prNumber,
            headRefOid,
            status: 'in_flight',
            code: '',
            mergedSha: '',
            notifiedAt: Number(prev.notifiedAt || 0),
            startedAt,
            updatedAt: nowMs,
          };
          return { ok: true };
        }),
    });

    const data = res?.data || {};
    const code = String(data.code || '');
    const prNumber = data.prNumber ?? null;
    const headRefOid = String(data.headRefOid || '');
    const stateKey = makeStateKey(scopeKey, issueNumber, headRefOid);

    if (res?.ok === true) {
      merged += 1;
      const mergedSha = String(data.mergedSha || '');
      updateStateTx(db, nowMs, (state) => {
        const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
        state[stateKey] = {
          ...prev,
          scopeKey,
          issueNumber,
          prNumber,
          headRefOid,
          status: 'merged',
          code: '',
          mergedSha,
          partial: false,
          notifiedAt: nowMs,
          startedAt: Number(prev.startedAt || startedAt),
          updatedAt: nowMs,
        };
      });
      const receiptText = buildMergedReceiptText({
        slug,
        issueNumber,
        prNumber,
        mergedSha,
        specRev: data.specRev || '',
        isPluginRepo,
      });
      await sendMergedSlackReceipt(db, cfg, {
        controlSub,
        scopeKey,
        slug,
        issueNumber,
        item,
        text: receiptText,
        nowMs,
        fetchFn,
        secretsPath,
      });
      continue;
    }

    if (data.partial === true) {
      merged += 1;
      const mergedSha = String(data.mergedSha || '');
      const shouldNotify = updateStateTx(db, nowMs, (state) => {
        const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
        const already = prev.status === 'merged' && prev.code === code && Number(prev.notifiedAt || 0) > 0;
        state[stateKey] = {
          ...prev,
          scopeKey,
          issueNumber,
          prNumber,
          headRefOid,
          status: 'merged',
          code,
          mergedSha,
          partial: true,
          notifiedAt: Number(prev.notifiedAt || 0) || nowMs,
          startedAt: Number(prev.startedAt || startedAt),
          updatedAt: nowMs,
        };
        return !already;
      });
      if (shouldNotify && controlSub) {
        const alertText = buildBlockedAlertText({
          slug,
          issueNumber,
          prNumber,
          headRefOid,
          code,
          error: data.error,
          partial: true,
          mergedSha,
          isPluginRepo,
        });
        await wakeControlOnBlocked(db, cfg, {
          controlSub,
          scope,
          item,
          issueNumber,
          headRefOid,
          code,
          partial: true,
          alertText,
          nowMs,
          fetchFn,
          secretsPath,
          execFn,
          notifyFn,
          env,
          hostAdapter,
          hostRegistry,
        });
      }
      continue;
    }

    if (code === 'PR_MERGE_FAILED') {
      const race = await recheckPrMergedAfterRace({ cfg, repoConfig, scope, slug, prNumber, secretsPath, execFn });
      if (race.merged) {
        merged += 1;
        updateStateTx(db, nowMs, (state) => {
          const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
          state[stateKey] = {
            ...prev,
            scopeKey,
            issueNumber,
            prNumber,
            headRefOid,
            status: 'merged',
            code: '',
            mergedSha: race.mergedSha,
            partial: false,
            startedAt: Number(prev.startedAt || startedAt),
            updatedAt: nowMs,
          };
        });
        continue;
      }
    }

    if (isTransientGateFailure(code, data.error)) {
      silent += 1;
      continue;
    }

    blocked += 1;
    const shouldNotify = updateStateTx(db, nowMs, (state) => {
      const prev = state[stateKey] && typeof state[stateKey] === 'object' ? state[stateKey] : {};
      const already = prev.status === 'blocked' && prev.code === code && Number(prev.notifiedAt || 0) > 0;
      state[stateKey] = {
        ...prev,
        scopeKey,
        issueNumber,
        prNumber,
        headRefOid,
        status: 'blocked',
        code,
        mergedSha: '',
        notifiedAt: Number(prev.notifiedAt || 0) || nowMs,
        startedAt: Number(prev.startedAt || startedAt),
        updatedAt: nowMs,
      };
      return !already;
    });

    if (shouldNotify && controlSub) {
      const alertText = buildBlockedAlertText({
        slug,
        issueNumber,
        prNumber,
        headRefOid,
        code,
        error: data.error,
        partial: false,
        mergedSha: '',
        isPluginRepo,
      });
      await wakeControlOnBlocked(db, cfg, {
        controlSub,
        scope,
        item,
        issueNumber,
        headRefOid,
        code,
        partial: false,
        alertText,
        nowMs,
        fetchFn,
        secretsPath,
        execFn,
        notifyFn,
        env,
        hostAdapter,
        hostRegistry,
      });
    }
  }

  return { processed, merged, blocked, silent };
}
