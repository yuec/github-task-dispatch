import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { normalizeGithubLogin, resolveScopedGithubAccount } from './config.mjs';
import { resolveScopeComponents } from './scope-key.mjs';
import {
  extractItemSignals,
  HUMAN_OVERRIDE_RE,
  parseLeaseRecords,
  parseWakeMarkers,
} from './factory-protocol.mjs';
import { updateGithubItemLabels } from './github-sync.mjs';

export const GITHUB_IDENTITY_MISMATCH_KV = 'github_identity_mismatches';

export const STAGE_LABELS_TO_CLEAR_ON_BLOCK = [
  'stage:spec',
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:human-gate',
  'stage:merge-queue',
];

function cleanLogin(raw = '') {
  return normalizeGithubLogin(String(raw || '').trim().replace(/^@+/, ''));
}

function resolveExpectedAccount(cfg, { repo = null, subscription = null, member = null } = {}) {
  try {
    const account = resolveScopedGithubAccount(cfg, { repo, subscription, member });
    if (!account) return null;
    const expectedLogin = cleanLogin(account.login);
    if (!expectedLogin) return null;
    return { accountId: account.id, expectedLogin };
  } catch {
    return null;
  }
}

/**
 * Fast-path check: returns true only if the repo or any enabled subscription/member
 * explicitly binds a `githubAccountId`, keeping unbound setups zero-overhead.
 */
export function hasAnyScopedGithubBinding(cfg, repoConfig, subs = null) {
  if (String(repoConfig?.githubAccountId || '').trim()) return true;
  const repoSlugLower = String(repoConfig?.repo || '').trim().toLowerCase();
  const list = Array.isArray(subs)
    ? subs
    : (cfg?.subscriptions || []).filter(
        (s) => s && s.enabled !== false && String(s.repo || '').trim().toLowerCase() === repoSlugLower
      );
  for (const sub of list) {
    if (String(sub?.githubAccountId || '').trim()) return true;
    for (const m of sub?.poolMembers || []) {
      if (String(m?.githubAccountId || '').trim()) return true;
    }
  }
  return false;
}

const VERDICT_MARKER_RE =
  /<!--\s*(?:factory:verdict|judge:verdict|verdict|factory:judge)\b(?:\s*:|\s+[^>]*-->|\s*-->)/i;

function extractCommentUnitMarker(body = '') {
  const text = String(body || '').trim();
  if (!text) return '';
  const prefixMatch = text.match(/^(?:<!--[\s\S]*?-->\s*)*【([^】]+)】/);
  if (prefixMatch) {
    return String(prefixMatch[1] || '').trim();
  }
  const markers = parseWakeMarkers(text);
  for (const m of markers) {
    if (m.fromUnit) return String(m.fromUnit).trim();
  }
  return '';
}

function hasJudgeVerdictOrWakeSignature(body = '', judgeSub = null) {
  const text = String(body || '');
  if (!text) return false;
  if (VERDICT_MARKER_RE.test(text)) return true;
  const markers = parseWakeMarkers(text);
  if (markers.length === 0) return false;
  const judgeWakeIds = new Set(
    (Array.isArray(judgeSub?.rules?.wakeAgentIds) && judgeSub.rules.wakeAgentIds.length > 0
      ? judgeSub.rules.wakeAgentIds
      : ['judge']
    )
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  return markers.some((m) => {
    if (m.fromUnit) {
      return unitBelongsToSubscription(judgeSub, m.fromUnit);
    }
    return Boolean(m.agentId && !judgeWakeIds.has(m.agentId));
  });
}

function findMatchingJudgeDispatchLog(ev, judgeSub, dispatchLogs = []) {
  if (!ev || !Array.isArray(dispatchLogs) || dispatchLogs.length === 0) return null;
  const body = String(ev?.body || '');
  const meta = ev?.metadata && typeof ev.metadata === 'object' ? ev.metadata : {};
  const metaConvId = String(meta.targetConversationId || meta.conversationId || '').trim();
  const metaDeliveryId = String(meta.deliveryId || '').trim();
  const metaEventKey = String(meta.dispatchEventKey || meta.eventKey || '').trim();
  const metaSubId = String(meta.subscriptionId || '').trim();
  const metaUnit = String(meta.unit || '').trim();

  for (const log of dispatchLogs) {
    if (!log) continue;
    const convId = String(log.target_conversation_id || '').trim();
    const deliveryId = String(log.delivery_id || '').trim();
    const eventKey = String(log.event_key || '').trim();

    if (metaEventKey && eventKey && metaEventKey === eventKey) return log;
    if (metaDeliveryId && deliveryId && metaDeliveryId === deliveryId) return log;
    if (metaConvId && convId && metaConvId === convId) return log;
    if (eventKey && body.includes(eventKey)) return log;
    if (deliveryId && deliveryId.length >= 4 && body.includes(deliveryId)) return log;
    if (convId && convId.length >= 6 && body.includes(convId)) return log;
  }

  if (
    (metaSubId && metaSubId === judgeSub?.id) ||
    (metaUnit && unitBelongsToSubscription(judgeSub, metaUnit))
  ) {
    return dispatchLogs[0];
  }

  return null;
}

function findMatchingMember(sub, unitOrMember = '') {
  const needle = String(unitOrMember || '').trim().toLowerCase();
  if (!needle || !Array.isArray(sub?.poolMembers)) return null;
  return (
    sub.poolMembers.find(
      (m) =>
        m &&
        (String(m.memberId || '').trim().toLowerCase() === needle ||
          String(m.unit || '').trim().toLowerCase() === needle)
    ) || null
  );
}

function unitBelongsToSubscription(sub, unitName = '') {
  const needle = String(unitName || '').trim().toLowerCase();
  if (!needle || !sub) return false;
  if (String(sub.unit || '').trim().toLowerCase() === needle) return true;
  return Boolean(findMatchingMember(sub, needle));
}

function isJudgeLikeSubscription(sub) {
  if (!sub || sub.enabled === false) return false;
  if (sub.role === 'judge') return true;
  if (sub.role === 'custom') {
    const all = Array.isArray(sub.rules?.allLabels) ? sub.rules.allLabels : [];
    const any = Array.isArray(sub.rules?.anyLabels) ? sub.rules.anyLabels : [];
    return all.includes('stage:judge') || any.includes('stage:judge');
  }
  return false;
}

function isAuthorRoleSubscription(sub) {
  if (!sub || sub.enabled === false) return false;
  return sub.role === 'worker' || sub.role === 'sensor';
}

function findOwningSubscriptionForLease(subs, lease) {
  const subId = String(lease?.subscriptionId || '').trim();
  if (subId) {
    const byId = subs.find((s) => s.id === subId);
    if (byId) return byId;
  }
  const unitLower = String(lease?.unit || '').trim().toLowerCase();
  if (unitLower) {
    const byUnit = subs.find((s) => unitBelongsToSubscription(s, unitLower));
    if (byUnit) return byUnit;
    if (unitLower.startsWith('worker')) {
      const workerSub = subs.find((s) => s.role === 'worker');
      if (workerSub) return workerSub;
    }
  }
  return subs.length === 1 ? subs[0] : null;
}

/**
 * Inspect synced open items, events, leases, and dispatch logs for a repository
 * and detect any actor `author_login` mismatch against explicit `githubAccountId` bindings.
 */
export function detectGithubIdentityMismatchesForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = [],
    eventsByNumber = new Map(),
    signalsByNumber = new Map(),
    subs = null,
  } = {}
) {
  const scope = resolveScopeComponents(repoConfig);
  const repo = String(scope?.repo || repoConfig?.repo || '').trim();
  const scopeKey = String(scope?.scopeKey || repoConfig?.scopeKey || '').trim();
  if (!repo || !scopeKey) return [];
  const enabledSubs = Array.isArray(subs)
    ? subs
    : (cfg?.subscriptions || []).filter((s) => s && s.enabled !== false && s.scopeKey === scopeKey);

  if (!hasAnyScopedGithubBinding(cfg, repoConfig, enabledSubs)) {
    return [];
  }

  const subsById = new Map(enabledSubs.map((s) => [s.id, s]));
  const judgeSubs = enabledSubs.filter(isJudgeLikeSubscription);
  const mismatches = [];
  const seenKeys = new Set();

  const pushMismatch = (entry) => {
    const key = `${entry.number}:${entry.actionType}:${entry.entityUid}:${entry.expectedLogin.toLowerCase()}:${entry.actualLogin.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    mismatches.push({ ...entry, scopeKey, dedupKey: key });
  };

  for (const item of allRepoItems) {
    if (!item || item.state !== 'open') continue;
    const num = Number(item.number);
    const kind = item.kind === 'pr' ? 'pr' : 'issue';
    const events = eventsByNumber.get(num) ?? (db ? db.listRepoEvents(scopeKey, num) : []);
    const signals = signalsByNumber.get(num) ?? extractItemSignals(item, events);

    // 1. factory:lease comment author assertion
    for (const [slot, lease] of Object.entries(signals?.activeLeases || {})) {
      if (!lease) continue;
      const actualLogin = cleanLogin(lease.githubUser);
      if (!actualLogin) continue;
      const owningSub = findOwningSubscriptionForLease(enabledSubs, lease);
      if (!owningSub && !String(repoConfig?.githubAccountId || '').trim()) continue;
      const expected = resolveExpectedAccount(cfg, {
        repo: repoConfig,
        subscription: owningSub,
        member: lease.unit || null,
      });
      if (!expected) continue;
      if (actualLogin.toLowerCase() !== expected.expectedLogin.toLowerCase()) {
        pushMismatch({
          repo,
          number: num,
          kind,
          actionType: 'factory_lease',
          entityUid: String(lease.commentId || `lease:${slot}:${lease.nonce || 'none'}`),
          slot,
          unit: String(lease.unit || owningSub?.unit || '').trim(),
          role: String(owningSub?.role || '').trim(),
          subscriptionId: String(owningSub?.id || '').trim(),
          accountId: expected.accountId,
          expectedLogin: expected.expectedLogin,
          actualLogin,
        });
      }
    }

    // 2. PR author assertion (linked via Closes/Fixes #N or PR's own worker/sensor lease/dispatch)
    if (kind === 'pr') {
      const actualPrAuthor = cleanLogin(item.author_login);
      if (actualPrAuthor) {
        const linkedNums = extractLinkedIssueNumbers(item);
        const authorBindings = [];

        const collectAuthorBindingsForItem = (targetNum) => {
          const targetEvents =
            eventsByNumber.get(targetNum) ?? (db ? db.listRepoEvents(scopeKey, targetNum) : []);
          const leaseRecords = parseLeaseRecords(targetEvents).filter((r) => r.status === 'active');
          for (const lr of leaseRecords) {
            const sub = findOwningSubscriptionForLease(enabledSubs, lr);
            if (!isAuthorRoleSubscription(sub)) continue;
            const exp = resolveExpectedAccount(cfg, {
              repo: repoConfig,
              subscription: sub,
              member: lr.unit || null,
            });
            if (exp) {
              authorBindings.push({
                ...exp,
                sub,
                unit: lr.unit || sub.unit,
              });
            }
          }
          if (db && typeof db.listDispatchLogs === 'function') {
            const logs = db
              .listDispatchLogs({ scopeKey, number: targetNum, limit: 20 })
              .filter((l) => l && ['sent', 'started', 'completed'].includes(l.status));
            for (const log of logs) {
              const sub = subsById.get(log.subscription_id);
              if (!isAuthorRoleSubscription(sub)) continue;
              const exp = resolveExpectedAccount(cfg, {
                repo: repoConfig,
                subscription: sub,
                member: log.unit || null,
              });
              if (exp) {
                authorBindings.push({
                  ...exp,
                  sub,
                  unit: log.unit || sub.unit,
                });
              }
            }
          }
        };

        for (const ln of linkedNums) {
          collectAuthorBindingsForItem(ln);
        }
        collectAuthorBindingsForItem(num);

        if (authorBindings.length > 0) {
          const matchesAnyExpected = authorBindings.some(
            (b) => b.expectedLogin.toLowerCase() === actualPrAuthor.toLowerCase()
          );
          if (!matchesAnyExpected) {
            const primary = authorBindings[0];
            pushMismatch({
              repo,
              number: num,
              kind: 'pr',
              actionType: 'pr_author',
              entityUid: `pr:${num}`,
              unit: String(primary.unit || primary.sub?.unit || '').trim(),
              role: String(primary.sub?.role || '').trim(),
              subscriptionId: String(primary.sub?.id || '').trim(),
              accountId: primary.accountId,
              expectedLogin: primary.expectedLogin,
              actualLogin: actualPrAuthor,
              ...(linkedNums.length > 0 ? { linkedIssueNumbers: linkedNums } : {}),
            });
          }
        }
      }
    }

    // 3. Judge Review / acceptance comment assertion
    const labels = Array.isArray(signals?.labels) ? signals.labels : [];
    const inJudgeStage =
      signals?.stage === 'stage:judge' ||
      signals?.stage === 'stage:merge-queue' ||
      item.stage === 'stage:judge' ||
      item.stage === 'stage:merge-queue' ||
      labels.includes('stage:judge') ||
      labels.includes('stage:merge-queue');

    for (const judgeSub of judgeSubs) {
      const dispatchLogs =
        db && typeof db.listDispatchLogs === 'function'
          ? db
              .listDispatchLogs({ scopeKey, number: num, subscriptionId: judgeSub.id, limit: 20 })
              .filter((l) => l && ['sent', 'started', 'completed'].includes(l.status))
          : [];
      const hasJudgeDispatch = dispatchLogs.length > 0;
      const earliestJudgeDispatchAtMs = hasJudgeDispatch
        ? Math.min(...dispatchLogs.map((l) => Number(l.created_at || 0)).filter((t) => t > 0))
        : 0;

      for (const ev of events) {
        const actualAuthor = cleanLogin(ev?.author_login);
        if (!actualAuthor) continue;
        const body = String(ev?.body || '');
        if (HUMAN_OVERRIDE_RE.test(body)) continue;

        const commentUnit = extractCommentUnitMarker(body);
        if (commentUnit) {
          if (!unitBelongsToSubscription(judgeSub, commentUnit)) {
            continue;
          }
          const exp = resolveExpectedAccount(cfg, {
            repo: repoConfig,
            subscription: judgeSub,
            member: commentUnit,
          });
          if (exp && actualAuthor.toLowerCase() !== exp.expectedLogin.toLowerCase()) {
            pushMismatch({
              repo,
              number: num,
              kind,
              actionType: ev.event_type === 'review' ? 'judge_review' : 'judge_comment',
              entityUid: String(ev.event_uid || `event:${num}`),
              unit: commentUnit,
              role: judgeSub.role,
              subscriptionId: judgeSub.id,
              accountId: exp.accountId,
              expectedLogin: exp.expectedLogin,
              actualLogin: actualAuthor,
            });
          }
          continue;
        }

        const hasVerdictOrWake = hasJudgeVerdictOrWakeSignature(body, judgeSub);
        const matchedDispatchLog = findMatchingJudgeDispatchLog(ev, judgeSub, dispatchLogs);
        if (!hasVerdictOrWake && !matchedDispatchLog) continue;
        if (hasVerdictOrWake && !matchedDispatchLog && !hasJudgeDispatch && !inJudgeStage) continue;

        const evMs = Number(ev.created_at_ms || 0);
        if (
          !matchedDispatchLog &&
          hasJudgeDispatch &&
          Number.isFinite(earliestJudgeDispatchAtMs) &&
          earliestJudgeDispatchAtMs > 0 &&
          evMs > 0 &&
          evMs < earliestJudgeDispatchAtMs
        ) {
          continue;
        }

        const expectedCandidates = [];
        const targetLog = matchedDispatchLog || (dispatchLogs.length > 0 ? dispatchLogs[0] : null);
        if (targetLog) {
          const exp = resolveExpectedAccount(cfg, {
            repo: repoConfig,
            subscription: judgeSub,
            member: targetLog.unit || null,
          });
          if (exp) expectedCandidates.push({ ...exp, unit: targetLog.unit || judgeSub.unit });
        } else if (judgeSub.routeMode === 'pool' && Array.isArray(judgeSub.poolMembers) && judgeSub.poolMembers.length > 0) {
          for (const m of judgeSub.poolMembers) {
            const exp = resolveExpectedAccount(cfg, {
              repo: repoConfig,
              subscription: judgeSub,
              member: m,
            });
            if (exp) expectedCandidates.push({ ...exp, unit: m.unit || judgeSub.unit });
          }
        }
        if (expectedCandidates.length === 0) {
          const exp = resolveExpectedAccount(cfg, {
            repo: repoConfig,
            subscription: judgeSub,
          });
          if (exp) expectedCandidates.push({ ...exp, unit: judgeSub.unit });
        }
        if (expectedCandidates.length === 0) continue;

        const matched = expectedCandidates.some(
          (c) => c.expectedLogin.toLowerCase() === actualAuthor.toLowerCase()
        );
        if (!matched) {
          const primary = expectedCandidates[0];
          pushMismatch({
            repo,
            number: num,
            kind,
            actionType: ev.event_type === 'review' ? 'judge_review' : 'judge_comment',
            entityUid: String(ev.event_uid || `${ev.event_type || 'event'}:${num}`),
            unit: String(primary.unit || judgeSub.unit || '').trim(),
            role: judgeSub.role,
            subscriptionId: judgeSub.id,
            accountId: primary.accountId,
            expectedLogin: primary.expectedLogin,
            actualLogin: actualAuthor,
          });
        }
      }
    }
  }

  return mismatches;
}

function buildIdentityMismatchAlertText(m) {
  const kindLabel = m.kind === 'pr' ? 'PR' : 'Issue';
  const actionLabelMap = {
    pr_author: 'PR 创建作者',
    judge_review: 'Judge Review',
    judge_comment: 'Judge 验收评论',
    factory_lease: 'factory:lease 认领评论',
  };
  const actionLabel = actionLabelMap[m.actionType] || m.actionType;
  return {
    title: `[身份回读硬断言告警] ${m.repo} #${m.number}`,
    text: [
      `[身份回读硬断言告警] ${kindLabel} ${m.repo} #${m.number} 检测到账号串号 (${actionLabel})`,
      `角色/工位: ${m.unit || m.role || 'scoped'} (account=${m.accountId})`,
      `预期账号: @${m.expectedLogin} | 实际账号: @${m.actualLogin}`,
      `处置: 已自动标记 stage:blocked 并拦截后续验收与合入；推荐切换正确绑定账号（"$GTD github exec --account ${m.accountId} -- <gh|git> ..."）重跑后解除 stage:blocked，或暂停自动派发核查账号配置。`,
    ].join('\n'),
  };
}

export function markItemBlockedLocally(db, item, signals, nowMs) {
  const prevLabels = Array.isArray(signals?.labels)
    ? signals.labels
    : Array.isArray(item?.labels)
      ? item.labels
      : [];
  const filteredLabels = prevLabels.filter(
    (l) => !STAGE_LABELS_TO_CLEAR_ON_BLOCK.includes(l) && l !== 'stage:blocked'
  );
  const nextLabels = [...filteredLabels, 'stage:blocked'];
  const saved = db.upsertRepoItem(
    {
      ...item,
      labels: nextLabels,
      stage: 'stage:blocked',
    },
    nowMs
  );
  const itemScope = resolveScopeComponents(item);
  const updatedEvents = db.listRepoEvents(itemScope?.scopeKey || item.repo, item.number);
  const updatedSignals = extractItemSignals(saved || { ...item, labels: nextLabels }, updatedEvents, nowMs);
  return {
    savedItem: saved || { ...item, labels: nextLabels, stage: 'stage:blocked' },
    updatedSignals,
  };
}

/**
 * Run identity readback hard assertions for a repository, record audit alerts,
 * apply `stage:blocked` protection (remotely best-effort + locally guaranteed), and emit Control alerts.
 */
export async function recordGithubIdentityMismatches(
  db,
  cfg,
  repoOrScope,
  mismatches,
  {
    allRepoItems = [],
    itemsByNumber = null,
    signalsByNumber = new Map(),
    nowMs = Date.now(),
    execFn = null,
    secretsPath = '',
    onAlert = null,
  } = {}
) {
  const blockedNumbers = new Set(mismatches.map((m) => Number(m.number)).filter((n) => n > 0));
  if (!Array.isArray(mismatches) || mismatches.length === 0) {
    return { mismatches: [], blockedNumbers, alerts: [] };
  }
  const scope =
    (repoOrScope && typeof repoOrScope === 'object' ? resolveScopeComponents(repoOrScope) : null) ||
    resolveScopeComponents(
      (cfg?.repos || []).find((r) => r.scopeKey === repoOrScope || r.repo === repoOrScope) || {
        ...(mismatches[0]?.scopeKey ? { scopeKey: mismatches[0].scopeKey } : {}),
        repo: String(repoOrScope || ''),
      }
    );
  const repo = scope?.repo || String(repoOrScope || '');
  const scopeKey = scope?.scopeKey || '';

  const allStore = db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {};
  const repoStore =
    allStore && typeof allStore === 'object' && allStore[scopeKey] && typeof allStore[scopeKey] === 'object'
      ? { ...allStore[scopeKey] }
      : {};

  const itemMap =
    itemsByNumber instanceof Map
      ? itemsByNumber
      : new Map(allRepoItems.map((it) => [Number(it.number), it]));
  const alerts = [];
  let storeChanged = false;
  const remotelyBlockedInTick = new Set();

  for (const m of mismatches) {
    const existing = repoStore[m.dedupKey];
    const item = itemMap.get(Number(m.number)) || db.getRepoItem(scopeKey, Number(m.number));
    const signals = signalsByNumber.get(Number(m.number));

    if (item && (item.stage !== 'stage:blocked' || !existing)) {
      const { savedItem, updatedSignals } = markItemBlockedLocally(db, item, signals, nowMs);
      itemMap.set(Number(m.number), savedItem);
      const idx = allRepoItems.findIndex((it) => Number(it.number) === Number(m.number));
      if (idx >= 0) allRepoItems[idx] = savedItem;
      signalsByNumber.set(Number(m.number), updatedSignals);
    }

    if (!existing) {
      const { title, text } = buildIdentityMismatchAlertText(m);
      console.warn(`[identity-audit] ${title}: ${text.replace(/\n+/g, ' | ')}`);

      if (!remotelyBlockedInTick.has(m.number)) {
        remotelyBlockedInTick.add(m.number);
        try {
          await updateGithubItemLabels(repo, m.number, {
            addLabels: ['stage:blocked'],
            removeLabels: STAGE_LABELS_TO_CLEAR_ON_BLOCK,
            cfg,
            secretsPath,
            ...(execFn ? { execFn } : {}),
          });
        } catch (err) {
          console.warn(
            `[identity-audit] failed to add stage:blocked label on ${repo}#${m.number}:`,
            err?.message || String(err || 'unknown error')
          );
        }
      }

      repoStore[m.dedupKey] = {
        ...m,
        scopeKey,
        gitHost: scope?.gitHost || 'github.com',
        accountId: scope?.accountId || 'default',
        message: text,
        detectedAt: nowMs,
        blocked: true,
      };
      storeChanged = true;

      if (typeof onAlert === 'function') {
        const alertEntry = await onAlert({
          mismatch: m,
          anchorItem: itemMap.get(Number(m.number)) || item || null,
          alertTitle: title,
          alertText: text,
        });
        if (alertEntry) alerts.push(alertEntry);
      }
    }
  }

  if (storeChanged) {
    db.setKv(
      GITHUB_IDENTITY_MISMATCH_KV,
      {
        ...(allStore && typeof allStore === 'object' ? allStore : {}),
        [scopeKey]: repoStore,
      },
      nowMs
    );
  }

  return { mismatches, blockedNumbers, alerts };
}

/**
 * Enforce GitHub identity readback assertions across all open items in `repo`:
 * when a mismatch is detected for a scoped subscription/member, emit a non-sensitive
 * audit alert, persist it cleanly, and mark the affected PR/issue `stage:blocked`
 * locally and remotely (best-effort) so downstream Judge/Merge-Queue/Workers halt.
 */
export async function enforceGithubIdentityAudit(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = [],
    eventsByNumber = new Map(),
    signalsByNumber = new Map(),
    subs = [],
    nowMs = Date.now(),
    execFn = null,
    secretsPath = '',
    onAlert = null,
  } = {}
) {
  const mismatches = detectGithubIdentityMismatchesForRepo(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    subs,
  });
  return recordGithubIdentityMismatches(db, cfg, repoConfig, mismatches, {
    allRepoItems,
    signalsByNumber,
    nowMs,
    execFn,
    secretsPath,
    onAlert,
  });
}
