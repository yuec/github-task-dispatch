import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHostAdapters } from '../shared/hosts/index.mjs';
import { normalizeConversationId, normalizeRepoSlug } from '../shared/config.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { resolveScopedGithubAccountStrict } from '../shared/github-accounts.mjs';
import { checkGhAuth, getGhAuthCacheEntry } from '../shared/github-sync.mjs';
import { resolveTaskThreadAnchor } from '../shared/channels/index.mjs';
import { matchesLabelCompoundRule } from '../shared/rule-engine.mjs';
import {
  detectHostConversationFromEnv,
  detectWorkspaceContext as detectWorkspaceContextShared,
  getIdentifyNonceResult,
  normalizeIdentifyNonce,
  resolveLocalPathForRepo as resolveLocalPathForRepoShared,
} from '../shared/operations.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
export const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
export const APP_URI = 'ui://task-dispatch/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const APP_ONLY_META = { ui: { visibility: ['app'] } };
export const READ_ONLY_TOOL = Object.freeze({ readOnlyHint: true, openWorldHint: true });

export function readBuiltAppHtml() {
  const override = process.env.GITHUB_TASK_DISPATCH_APP_HTML?.trim();
  const target = override ? path.resolve(override) : DIST_APP_HTML;
  if (fs.existsSync(target)) {
    return fs.readFileSync(target, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>GitHub Task Dispatch UI not built yet</h3><p>Run <code>npm run build</code> in <code>${PLUGIN_ROOT}</code>.</p></body></html>`;
}

export function extractMetaConversationId(extra, hostAdapter) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  if (!meta) return '';
  if (hostAdapter) {
    const fromHost = normalizeConversationId(hostAdapter.extractMetaConversationId(meta) || '');
    if (fromHost) return fromHost;
  }
  for (const adapter of getHostAdapters()) {
    if (hostAdapter && adapter.id === hostAdapter.id) continue;
    const fromAdapter = normalizeConversationId(adapter.extractMetaConversationId(meta) || '');
    if (fromAdapter) return fromAdapter;
  }
  const candidates = [
    meta.conversationId,
    meta.threadId,
    meta.chatId,
    meta.sessionId,
    meta['com.anthropic.claude/conversationId'],
    meta['claude/sessionId'],
    meta['openai/conversationId'],
    meta['openai/threadId'],
  ];
  for (const raw of candidates) {
    const convId = normalizeConversationId(raw || '');
    if (convId) return convId;
  }
  return '';
}

export function extractCallConversationId(extra, argConvId = '', hostAdapter = null) {
  const explicit = normalizeConversationId(argConvId);
  if (explicit) return explicit;
  const fromMeta = extractMetaConversationId(extra, hostAdapter);
  if (fromMeta) return fromMeta;
  return detectHostConversationFromEnv(process.env).conversationId;
}

export function buildScopedExtra(extra, args, hostAdapter = null) {
  const argConvId = normalizeConversationId(args?.conversationId || '');
  const metaConvId = extractMetaConversationId(extra, hostAdapter);
  const identifyNonce = normalizeIdentifyNonce(args?.identifyNonce || '');
  if (!argConvId && !identifyNonce) {
    return extra;
  }
  const baseObj = extra && typeof extra === 'object' ? extra : {};
  const cloned = Object.assign(Object.create(Object.getPrototypeOf(baseObj)), baseObj);
  const nextMeta =
    baseObj._meta && typeof baseObj._meta === 'object' ? { ...baseObj._meta } : {};
  if (argConvId && !metaConvId) {
    nextMeta.conversationId = argConvId;
  }
  cloned._meta = nextMeta;
  if (identifyNonce) {
    cloned._gtdIdentifyNonce = identifyNonce;
  }
  return cloned;
}

export function resolveCallConversationIdentity(db, extra, argConvId = '', hostAdapter = null) {
  const explicit = extractCallConversationId(extra, argConvId, hostAdapter);
  const identifyNonce = normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
  const identifiedSession = identifyNonce ? getIdentifyNonceResult(db, identifyNonce) : null;
  const convId = explicit || normalizeConversationId(identifiedSession?.conversationId || '');
  return { convId, identifyNonce, identifiedSession };
}

export async function collectCallWorkspacePaths({ workspacePath = '', extra = null, server = null } = {}) {
  const candidatePaths = [];
  if (workspacePath && String(workspacePath).trim()) {
    candidatePaths.push(String(workspacePath).trim());
  }
  const meta = extra?._meta;
  if (Array.isArray(meta?.workspacePaths)) {
    candidatePaths.push(...meta.workspacePaths);
  } else if (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim()) {
    candidatePaths.push(meta.workspacePath.trim());
  }
  if (candidatePaths.length === 0 && server) {
    try {
      if (server.server.getClientCapabilities?.()?.roots) {
        const rootsRes = await Promise.race([
          server.server.listRoots(),
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ]);
        const roots = Array.isArray(rootsRes?.roots) ? rootsRes.roots : [];
        for (const r of roots) {
          if (typeof r?.uri === 'string' && r.uri.startsWith('file://')) {
            try {
              candidatePaths.push(fileURLToPath(r.uri));
            } catch {
              // ignore malformed file URI
            }
          }
        }
      }
    } catch {
      // ignore if host does not support roots
    }
  }
  return Array.from(new Set(candidatePaths.map((p) => String(p || '').trim()).filter(Boolean)));
}

export function findConfiguredRepoSlug(cfg, rawRepo) {
  const key = String(rawRepo || '').trim();
  if (!key) return '';
  const parsedScope = parseScopeKey(key);
  if (parsedScope) {
    return (
      (cfg?.repos || []).find(
        (r) => (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === parsedScope.scopeKey
      )?.repo || ''
    );
  }
  const slug = normalizeRepoSlug(key);
  if (!slug) return '';
  const lower = slug.toLowerCase();
  const matches = (cfg?.repos || []).filter((r) => String(r?.repo || '').toLowerCase() === lower);
  if (matches.length >= 2) {
    throw new Error(
      `Ambiguous repository "${slug}" matches ${matches.length} configured scopes (${matches.map((m) => m.scopeKey).join(', ')}); specify scopeKey`
    );
  }
  return matches[0]?.repo || '';
}

export async function detectWorkspaceContext(
  db,
  {
    workspacePath = '',
    extra = null,
    conversationId = '',
    allowGlobalFallback = false,
    hostAdapter = null,
    server = null,
  } = {}
) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  const hasExplicitPaths = Boolean(
    (workspacePath && String(workspacePath).trim()) ||
      (Array.isArray(meta?.workspacePaths) && meta.workspacePaths.length > 0) ||
      (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim())
  );
  const convId = normalizeConversationId(
    conversationId || extractCallConversationId(extra, '', hostAdapter)
  );
  const hostPaths = hasExplicitPaths
    ? await collectCallWorkspacePaths({ workspacePath, extra, server })
    : [];
  return detectWorkspaceContextShared(db, {
    workspacePath,
    hostPaths,
    conversationId: convId,
    allowGlobalFallback,
  });
}

export async function resolveLocalPathForRepo(
  db,
  cfg,
  repoSlug,
  { scopeKey = '', explicitLocalPath = '', extra = null, server = null } = {}
) {
  const hostPaths = await collectCallWorkspacePaths({ extra, server });
  return resolveLocalPathForRepoShared(db, cfg, repoSlug, {
    scopeKey,
    explicitLocalPath,
    hostPaths,
  });
}

export function jsonToolResponse(payload, summaryText = '') {
  const text = summaryText || JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  };
}

export async function resolveAuthLogin(db, { cfg = null, repo = '' } = {}) {
  if (cfg && repo) {
    try {
      const scoped = resolveScopedGithubAccountStrict(cfg, { repo });
      if (scoped) {
        const scopedAuth = await checkGhAuth({ db, cfg, accountId: scoped.id });
        if (scopedAuth?.ok && scopedAuth.login) {
          return scopedAuth.login;
        }
        return scoped.login || '';
      }
    } catch {
      return '';
    }
  }
  let authLogin = getGhAuthCacheEntry(db)?.login || '';
  if (!authLogin) {
    try {
      const auth = await checkGhAuth({ db, nowMs: Date.now() });
      if (auth?.ok && auth.login) {
        authLogin = auth.login;
      }
    } catch {
      // non-fatal
    }
  }
  return authLogin;
}

function isTaskWithStage(task, stageLabel) {
  if (!task || task.state !== 'open' || task.is_merged) return false;
  if (String(task.stage || '').trim() === stageLabel) return true;
  return Array.isArray(task.labels) && task.labels.includes(stageLabel);
}

function pickPreferredEpochRow(rows, subMap, anchoredSubId = '') {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (anchoredSubId) {
    const anchored = rows.find((r) => r.subscription_id === anchoredSubId);
    if (anchored) return anchored;
  }
  const control = rows.find((r) => subMap.get(r.subscription_id)?.role === 'control');
  return control || rows[0];
}

function subscriptionStrictlyRequiresLabel(sub, task, targetLabel) {
  if (!sub || sub.enabled === false) return false;
  const rules = sub.rules;
  if (!rules || typeof rules !== 'object') return false;

  const excludeLabels = Array.isArray(rules.excludeLabels)
    ? rules.excludeLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  if (excludeLabels.includes(targetLabel)) return false;

  const allLabels = Array.isArray(rules.allLabels)
    ? rules.allLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];
  const anyLabels = Array.isArray(rules.anyLabels)
    ? rules.anyLabels.map((l) => String(l || '').trim()).filter(Boolean)
    : [];

  const requiresInAll = allLabels.includes(targetLabel);
  const requiresInAny = anyLabels.length > 0 && anyLabels.every((l) => l === targetLabel);
  if (!requiresInAll && !requiresInAny) return false;

  const baseLabels = Array.isArray(task?.labels) ? task.labels : [];
  const withTargetLabels = baseLabels.includes(targetLabel)
    ? baseLabels
    : [...baseLabels, targetLabel];
  const withoutTargetLabels = baseLabels.filter((l) => l !== targetLabel);

  return (
    matchesLabelCompoundRule({ ...task, state: 'open', labels: withTargetLabels }, rules) &&
    !matchesLabelCompoundRule({ ...task, state: 'open', labels: withoutTargetLabels }, rules)
  );
}

function isThreadBaselineOwnedByOtherStage(db, anchoredThread, stageLabel, baselineTs) {
  if (!anchoredThread?.thread_id || typeof db?.listChannelMessages !== 'function') return false;
  const msgs = db.listChannelMessages({
    subscriptionId: anchoredThread.subscription_id,
    provider: anchoredThread.provider,
    channelId: anchoredThread.channel_id,
    threadId: anchoredThread.thread_id,
    createdAtMs: baselineTs,
    limit: 100,
  });
  const taskNum = Number(anchoredThread.number || 0);
  const atBaseline = (Array.isArray(msgs) ? msgs : []).filter((m) => {
    if (!m || m.direction !== 'outbound' || Number(m.created_at_ms || 0) !== baselineTs) {
      return false;
    }
    const msgNum = Number(m.raw?.targetIssueNumber || m.raw?.issueNumber || 0);
    return !(taskNum > 0 && msgNum > 0 && msgNum !== taskNum);
  });
  if (atBaseline.length === 0) return false;
  const hasSameOrNeutral = atBaseline.some((m) => {
    const msgStage = String(m.raw?.stage || '').trim();
    return msgStage === stageLabel || (!msgStage && Boolean(m.raw?.decisionRequest));
  });
  if (hasSameOrNeutral) return false;
  return atBaseline.some((m) => {
    const msgStage = String(m.raw?.stage || '').trim();
    return Boolean(msgStage && msgStage !== stageLabel);
  });
}

function resolveStageEnteredAt(
  db,
  { task, repoSubs, subMap, anchoredSubId = '', anchoredThread = null, stageLabel }
) {
  const escRuleKey = `escalation:${stageLabel}`;
  let epochEnteredAt = 0;
  let hasActiveEsc = false;
  let lastEscExitAt = 0;

  if (typeof db?.listLabelEpochsForItem === 'function' && repoSubs.length > 0) {
    const repoSubIds = repoSubs.map((s) => s.id).filter(Boolean);
    const taskScopeKey = task.scope_key || resolveScopeComponents(task)?.scopeKey || '';
    if (repoSubIds.length > 0 && taskScopeKey) {
      const rows = db.listLabelEpochsForItem(taskScopeKey, task.number, {
        subscriptionIds: repoSubIds,
        ruleKeys: [escRuleKey, 'stage_rule'],
      });
      if (Array.isArray(rows) && rows.length > 0) {
        const escRows = rows.filter((r) => r.rule_key === escRuleKey);
        const activeEsc = pickPreferredEpochRow(
          escRows.filter((r) => Boolean(r.is_active)),
          subMap,
          anchoredSubId
        );
        if (activeEsc) {
          hasActiveEsc = true;
          const ts = Number(activeEsc.last_transition_at || 0);
          epochEnteredAt = Number.isFinite(ts) && ts > 0 ? ts : 0;
        } else {
          for (const r of escRows) {
            if (!r.is_active && Number(r.epoch || 0) > 0) {
              const ts = Number(r.last_transition_at || 0);
              if (Number.isFinite(ts) && ts > lastEscExitAt) {
                lastEscExitAt = ts;
              }
            }
          }
          const activeStageRules = rows.filter((r) => {
            if (r.rule_key !== 'stage_rule' || !r.is_active) return false;
            const ts = Number(r.last_transition_at || 0);
            if (!Number.isFinite(ts) || ts <= 0) return false;
            if (lastEscExitAt > 0 && ts <= lastEscExitAt) return false;
            const sub = subMap.get(r.subscription_id);
            return subscriptionStrictlyRequiresLabel(sub, task, stageLabel);
          });
          const chosenStageRule = pickPreferredEpochRow(activeStageRules, subMap, anchoredSubId);
          if (chosenStageRule) {
            const ts = Number(chosenStageRule.last_transition_at || 0);
            epochEnteredAt = Number.isFinite(ts) && ts > 0 ? ts : 0;
          }
        }
      }
    }
  }

  const minRoundTs = !hasActiveEsc && lastEscExitAt > 0 ? lastEscExitAt : 0;
  let threadBaselineAt = 0;
  if (
    anchoredThread &&
    !anchoredThread.inherited &&
    Number(anchoredThread.number) === Number(task.number)
  ) {
    const rawBaseline = Number(anchoredThread.decision_baseline_at || 0);
    if (
      Number.isFinite(rawBaseline) &&
      rawBaseline > 0 &&
      rawBaseline > Math.max(epochEnteredAt, minRoundTs) &&
      !isThreadBaselineOwnedByOtherStage(db, anchoredThread, stageLabel, rawBaseline)
    ) {
      threadBaselineAt = rawBaseline;
    }
  }

  let channelDecisionAt = 0;
  if (
    anchoredThread?.thread_id &&
    typeof db?.getLatestExplicitDecisionAtForThread === 'function'
  ) {
    const rawChannelDecision = db.getLatestExplicitDecisionAtForThread({
      subscriptionId: anchoredThread.subscription_id,
      provider: anchoredThread.provider,
      channelId: anchoredThread.channel_id,
      threadId: anchoredThread.thread_id,
      targetIssueNumber: task.number,
      afterMs: minRoundTs,
      allowQuickRepliesAfterMs: epochEnteredAt > 0 ? epochEnteredAt : 0,
      stage: stageLabel,
    });
    if (Number.isFinite(rawChannelDecision) && rawChannelDecision > 0) {
      channelDecisionAt = rawChannelDecision;
    }
  }

  return Math.max(epochEnteredAt, threadBaselineAt, channelDecisionAt);
}

function resolveTaskAnchoredHumanChannelThread(db, task, repoSubs) {
  const channelSubs = repoSubs.filter((s) =>
    Boolean(s?.humanChannel?.enabled !== false && s?.humanChannel?.provider && s?.humanChannel?.channelId)
  );
  const candidates = [];
  for (const sub of channelSubs) {
    const anchor = resolveTaskThreadAnchor(db, {
      item: task,
      scopeKey: task.scope_key || sub.scopeKey || '',
      repo: task.repo,
      number: task.number,
      subscriptionId: sub.id,
      provider: sub.humanChannel.provider,
      channelId: sub.humanChannel.channelId,
    });
    if (anchor?.thread_id && anchor.channel_id === sub.humanChannel.channelId) {
      candidates.push({ sub, anchor });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const roleDiff = Number(b.sub.role === 'control') - Number(a.sub.role === 'control');
    if (roleDiff !== 0) return roleDiff;
    return (
      Number(b.anchor.updated_at || b.anchor.created_at || 0) -
      Number(a.anchor.updated_at || a.anchor.created_at || 0)
    );
  });
  return candidates[0].anchor;
}

export function attachDecisionStateToTasks(db, cfg, tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const subsByRepo = new Map();
  for (const sub of cfg?.subscriptions || []) {
    const key = sub?.scopeKey || resolveScopeComponents(sub)?.scopeKey || sub?.repo || '';
    if (!key) continue;
    const list = subsByRepo.get(key) || [];
    list.push(sub);
    subsByRepo.set(key, list);
  }

  return tasks.map((task) => {
    const inHumanGate = isTaskWithStage(task, 'stage:human-gate');
    const inBlocked = isTaskWithStage(task, 'stage:blocked');
    if (!inHumanGate && !inBlocked) return task;

    const taskScopeKey = task.scope_key || resolveScopeComponents(task)?.scopeKey || task.repo;
    const repoSubs = subsByRepo.get(taskScopeKey) || [];
    const subMap = new Map(repoSubs.map((s) => [s.id, s]));
    const anchoredThread = resolveTaskAnchoredHumanChannelThread(db, task, repoSubs);
    const anchoredSubId = String(anchoredThread?.subscription_id || '').trim();
    const roundCtx = { task, repoSubs, subMap, anchoredSubId, anchoredThread };

    const humanGateEnteredAt = inHumanGate
      ? resolveStageEnteredAt(db, { ...roundCtx, stageLabel: 'stage:human-gate' })
      : undefined;
    const blockedEnteredAt = inBlocked
      ? resolveStageEnteredAt(db, { ...roundCtx, stageLabel: 'stage:blocked' })
      : undefined;
    const lastHumanReplyAt =
      anchoredThread?.thread_id && typeof db?.getLatestHumanReplyAtForThread === 'function'
        ? db.getLatestHumanReplyAtForThread({
            subscriptionId: anchoredThread.subscription_id,
            provider: anchoredThread.provider,
            channelId: anchoredThread.channel_id,
            threadId: anchoredThread.thread_id,
            targetIssueNumber: task.number,
          })
        : 0;
    return {
      ...task,
      ...(inHumanGate ? { humanGateEnteredAt } : {}),
      ...(inBlocked ? { blockedEnteredAt } : {}),
      lastHumanReplyAt,
    };
  });
}
