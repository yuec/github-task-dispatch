import crypto from 'node:crypto';
import { selectActiveControlChannelSubs } from '../../config.mjs';
import { resolveScopeComponents } from '../../scope-key.mjs';
import { extractItemSignals } from '../../factory-protocol.mjs';
import { redactSensitiveText } from '../../github-projects.mjs';
import { getChannelProvider } from '../registry.mjs';
import { getChannelSecret } from '../secret-store.mjs';
import { extractLinkedIssueNumbers, isSharedTaskThread, resolveTaskThreadAnchor } from './anchoring.mjs';
import { resolveThreadHumanTargetMessageIds, trySetReactionState } from './assistant-state.mjs';
import { getDefaultDecisionOptions, resolveDecisionSplitLabel } from './decision-options.mjs';
import {
  clearHumanGateSuppressedEpoch,
  evaluateHumanGateEscalationState,
} from './human-gate-suppression.mjs';
import { sendControlChannelMessage } from './messaging.mjs';

export const PROGRESS_CARD_STAGES = new Set([
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:human-gate',
  'stage:blocked',
  'stage:done',
]);

export const ESCALATION_STAGES = new Set(['stage:human-gate', 'stage:blocked', 'stage:done']);
export const DECISION_SPLIT_STAGES = new Set(['stage:human-gate', 'stage:blocked']);

/**
 * Send an independent human-decision notification (human-gate, blocked, or DAG/guardrail alert).
 * When the task currently shares a multi-task thread (>= 2 tasks), splits into a new 1:1 decision
 * thread for this task only and posts a lightweight single-line reference in the origin thread.
 */
export async function sendControlDecisionNotification(
  db,
  cfg,
  {
    subscription,
    channelId = '',
    anchor = null,
    repo = '',
    issueNumber = 0,
    item = null,
    stage = '',
    splitSummary = '',
    text = '',
    allowSplit = true,
    options = [],
    decisionRequest = false,
    noDecision = false,
    nowMs = Date.now(),
    fetchFn,
    secretsPath = '',
    onPrimarySent = null,
  } = {}
) {
  const num = Number(issueNumber || item?.number || 0);
  const targetChannel = String(channelId || subscription?.humanChannel?.channelId || '').trim();
  const originChannelId = String(anchor?.channel_id || targetChannel).trim();
  const originThreadId = String(anchor?.thread_id || '').trim();

  const shouldSplit =
    Boolean(allowSplit) &&
    Number.isFinite(num) &&
    num > 0 &&
    Boolean(originThreadId) &&
    isSharedTaskThread(db, {
      subscriptionId: subscription?.id || '',
      provider: subscription?.humanChannel?.provider || '',
      channelId: originChannelId,
      threadId: originThreadId,
    });

  const sentRes = await sendControlChannelMessage(db, cfg, {
    subscriptionId: subscription.id,
    channelId: targetChannel,
    threadId: shouldSplit ? '' : originThreadId,
    ignoreExistingAnchor: shouldSplit,
    originThreadId: shouldSplit ? originThreadId : '',
    repo,
    ...(num > 0 ? { issueNumber: num, ...(item ? { item } : {}) } : {}),
    anchorInherited: shouldSplit ? false : Boolean(anchor?.inherited),
    anchorOwnerNumber: shouldSplit ? num : anchor?.inheritedFromNumber || num,
    threadFromAnchor: shouldSplit ? false : Boolean(originThreadId),
    source: 'escalation_push',
    stage,
    decisionRequest,
    noDecision,
    options,
    text,
    nowMs,
    fetchFn,
    secretsPath,
  });

  const finalThreadId = String(
    sentRes.anchoredThreadId || sentRes.threadId || sentRes.messageId || ''
  ).trim();

  if (typeof onPrimarySent === 'function') {
    onPrimarySent(sentRes, {
      splitApplied: shouldSplit,
      originThreadId: shouldSplit ? originThreadId : '',
      finalThreadId,
    });
  }

  let splitNoticeSent = false;
  let splitNoticeMessageId = '';
  if (shouldSplit && originThreadId) {
    let permalink = '';
    try {
      const provider = getChannelProvider(subscription?.humanChannel?.provider);
      const secret = subscription?.humanChannel?.accountId
        ? getChannelSecret(subscription.humanChannel.accountId, secretsPath)
        : null;
      const targetMsgId = String(sentRes.messageId || finalThreadId || '').trim();
      if (
        provider &&
        typeof provider.getMessagePermalink === 'function' &&
        secret &&
        targetMsgId
      ) {
        const permRes = await provider.getMessagePermalink(secret, {
          channelId: sentRes.channelId || targetChannel,
          messageId: targetMsgId,
          fetchFn,
        });
        permalink = String(permRes?.permalink || '').trim();
      }
    } catch {
      // permalink lookup is best-effort
    }

    const kindLabel = item?.kind === 'pr' ? 'PR' : 'Issue';
    const summaryLabel = resolveDecisionSplitLabel(stage, splitSummary);
    const noticeText = `[决策已分流] ${kindLabel} #${num} (${summaryLabel}) -> 请在独立 1:1 线程处理${
      permalink ? ` | ${permalink}` : ''
    }`;
    try {
      const noticeRes = await sendControlChannelMessage(db, cfg, {
        subscriptionId: subscription.id,
        channelId: originChannelId,
        threadId: originThreadId,
        updateAnchor: false,
        repo,
        issueNumber: num,
        stage,
        source: 'decision_split_notice',
        text: noticeText,
        nowMs,
        fetchFn,
        secretsPath,
      });
      splitNoticeSent = Boolean(noticeRes?.ok);
      splitNoticeMessageId = String(noticeRes?.messageId || '').trim();
    } catch {
      // split notice is best-effort after 1:1 thread creation & dedup commit
    }
  }

  return {
    ...sentRes,
    finalThreadId,
    splitApplied: shouldSplit,
    originThreadId: shouldSplit ? originThreadId : '',
    splitNoticeSent,
    splitNoticeMessageId,
  };
}

/**
 * Format a human-readable escalation notification message for a GitHub task stage.
 */
export function formatControlEscalationMessage(item, signals = {}, events = []) {
  const stage = String(signals?.stage || item?.stage || '').trim();
  const kindLabel = item?.kind === 'pr' ? 'PR' : 'Issue';
  const repoSlug = String(item?.repo || '').trim();
  const num = Number(item?.number || 0);

  let headline = `[状态更新] ${kindLabel} ${repoSlug} #${num}`;
  if (stage === 'stage:human-gate') {
    headline = `[需要人工审批] ${kindLabel} ${repoSlug} #${num}`;
  } else if (stage === 'stage:blocked') {
    headline = `[任务已阻塞] ${kindLabel} ${repoSlug} #${num}`;
  } else if (stage === 'stage:done') {
    headline = `[任务已完成] ${kindLabel} ${repoSlug} #${num}`;
  }

  const title = String(item?.title || '').trim() || `#${num}`;
  const url = String(item?.html_url || (repoSlug && num ? `https://github.com/${repoSlug}/issues/${num}` : '')).trim();

  let reasonText = '';
  if (Array.isArray(events) && events.length > 0) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const cleaned = String(events[i]?.body || '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) {
        reasonText = cleaned;
        break;
      }
    }
  }
  if (!reasonText && Array.isArray(signals?.humanOverrides) && signals.humanOverrides.length > 0) {
    reasonText = String(signals.humanOverrides[signals.humanOverrides.length - 1]?.excerpt || '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (reasonText.length > 200) {
    reasonText = `${reasonText.slice(0, 197)}...`;
  }

  let nextStep = '待 Control 诊断上下文后补充定制选项；可先按下方默认选项回复或等待 Control 跟进。';
  if (stage === 'stage:human-gate') {
    nextStep = '请按下方编号选项回复审批或合并意见（也可补充具体说明），Control 将自动跟进。';
  } else if (stage === 'stage:blocked') {
    nextStep = '任务当前受阻，请按下方推荐选项回复处理指令，Control 将自动跟进。';
  } else if (stage === 'stage:done') {
    nextStep = '任务已完结；如需补充说明或后续操作，可直接在本 Thread 回复。';
  }

  const lines = [headline, `标题: ${title}`];
  if (url) {
    lines.push(`链接: ${url}`);
  }
  if (reasonText) {
    lines.push(`原因/进展: ${reasonText}`);
  } else if (stage === 'stage:blocked' || (stage !== 'stage:human-gate' && stage !== 'stage:done')) {
    lines.push('原因/进展: 未知阻塞原因（待 Control 诊断上下文后补充定制选项）');
  }
  lines.push(`下一步: ${nextStep}`);
  return lines.join('\n');
}

/**
 * Push stage escalation messages (`stage:human-gate`, `stage:blocked`, `stage:done`)
 * for repository tasks to all active Control subscriptions with escalation enabled.
 */
export async function pushControlEscalationsForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = null,
    eventsByNumber = null,
    signalsByNumber = null,
    nowMs = Date.now(),
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const repoScope = resolveScopeComponents(repoConfig);
  const repo = repoScope?.repo || String(repoConfig?.repo || '').trim();
  const scopeKey = repoScope?.scopeKey || '';
  if (!db || !repo || !scopeKey) return [];

  const controlSubs = selectActiveControlChannelSubs(cfg, { scopeKey, repo }).filter(
    (s) => s.humanChannel?.notifyOnEscalation !== false
  );
  if (controlSubs.length === 0) {
    return [];
  }

  const items = Array.isArray(allRepoItems)
    ? allRepoItems
    : db.listRepoItems({ scopeKey, limit: null });
  if (items.length === 0) {
    return [];
  }
  const prsByScopeCache = new Map();
  const autoMergedKeys = new Set(
    Object.values((typeof db.getKv === 'function' && db.getKv('auto_merge_queue_state', null)) || {})
      .filter((v) => v?.scopeKey && Number(v.issueNumber) > 0 && ((v.status === 'in_flight' && (nowMs - Number(v.startedAt || v.updatedAt || 0)) < 300_000) ||
        (v.status === 'merged' && (Number(v.notifiedAt || 0) > 0 || Number(v.receiptSentAt || 0) > 0 || (v.partial ? (Number(v.delivery?.slackSentAt || 0) > 0 || Boolean(v.delivery?.slackError)) : (!v.skipReceipt && Boolean(v.receiptPending || v.receiptClaimToken || v.receiptError)))))))
      .map((v) => `${v.scopeKey}#${Number(v.issueNumber)}`)
  );

  const itemsByRepoNum = new Map();
  for (const item of items) {
    const keyRepo = String(item?.repo || repo).trim();
    const keyNum = Number(item?.number || 0);
    if (keyRepo && Number.isFinite(keyNum) && keyNum > 0) {
      const key = `${keyRepo}#${keyNum}`;
      if (!itemsByRepoNum.has(key)) {
        itemsByRepoNum.set(key, item);
      }
    }
  }

  const results = [];
  for (const sub of controlSubs) {
    for (const item of items) {
      const itemScope = (item.scope_key || item.scopeKey ? resolveScopeComponents(item) : null) || repoScope;
      const itemScopeKey = itemScope.scopeKey;
      const itemRepo = String(item.repo || itemScope.repo || repo).trim();
      const num = Number(item.number || 0);
      if (!itemRepo || !Number.isFinite(num) || num <= 0) continue;

      const events =
        eventsByNumber?.get?.(num) ?? db.listRepoEvents(itemScopeKey, num);
      const signals =
        signalsByNumber?.get?.(num) ?? extractItemSignals(item, events, nowMs);
      const stage = String(signals?.stage || item?.stage || '').trim();

      for (const s of ESCALATION_STAGES) {
        const ruleKey = `escalation:${s}`;
        const eligible = stage === s && (item.state === 'open' || s === 'stage:done');
        const prev = db.getLabelEpoch(sub.id, itemScopeKey, num, ruleKey);

        if (!eligible) {
          if (prev.is_active) {
            db.setLabelEpoch(sub.id, itemScope, num, ruleKey, { isActive: false, epoch: prev.epoch }, nowMs);
          }
          if (s === 'stage:human-gate') {
            clearHumanGateSuppressedEpoch(db, sub.id, itemScope, num, nowMs);
          }
          continue;
        }

        let nextEpoch = Number(prev.epoch || 0) + 1;
        let escalationEvents = events;
        if (s === 'stage:human-gate') {
          const gateState = evaluateHumanGateEscalationState({
            db,
            subId: sub.id,
            itemScope,
            item,
            items,
            fallbackEvents: events,
            prevEpoch: prev,
            nowMs,
            prsByScopeCache,
          });
          if (gateState.action === 'skip') continue;
          nextEpoch = gateState.nextEpoch;
          escalationEvents = gateState.events;
        } else if (prev.is_active || (s === 'stage:done' && autoMergedKeys.has(`${itemScopeKey}#${num}`))) {
          continue;
        }

        if (item.kind === 'pr' && s === 'stage:done') {
          const linkedNumbers = extractLinkedIssueNumbers(item);
          const shouldDedupeDone =
            linkedNumbers.length > 0 &&
            linkedNumbers.some((linkedNum) => {
              const linkedItem =
                itemsByRepoNum.get(`${itemRepo}#${linkedNum}`) ??
                (typeof db.getRepoItem === 'function' ? db.getRepoItem(itemScopeKey, linkedNum) : null);
              if (!linkedItem) return false;
              if (String(linkedItem.state || '').trim().toLowerCase() === 'closed') {
                return true;
              }
              const linkedEvents =
                eventsByNumber?.get?.(linkedNum) ??
                (typeof db.listRepoEvents === 'function' ? db.listRepoEvents(itemScopeKey, linkedNum) : []);
              const linkedSignals =
                signalsByNumber?.get?.(linkedNum) ??
                extractItemSignals(linkedItem, linkedEvents, nowMs);
              const linkedStage = String(linkedSignals?.stage || linkedItem?.stage || '').trim();
              if (linkedStage === 'stage:done') {
                return true;
              }
              const linkedEpoch =
                typeof db.getLabelEpoch === 'function'
                  ? db.getLabelEpoch(sub.id, itemScopeKey, linkedNum, 'escalation:stage:done')
                  : null;
              return Boolean(linkedEpoch?.is_active) || autoMergedKeys.has(`${itemScopeKey}#${linkedNum}`);
            });
          if (shouldDedupeDone) {
            continue;
          }
        }

        const eventMarker = String(item.updated_at_iso || item.updated_at_ms || `e${nextEpoch}`);
        const dedupKey = `esc:${sub.id}:${itemScopeKey}#${num}:${s}:e${nextEpoch}:${eventMarker}`;

        const claimed = db.claimEscalationPush({
          dedupKey,
          subscriptionId: sub.id,
          scopeKey: itemScopeKey,
          gitHost: itemScope.gitHost,
          accountId: itemScope.accountId,
          repo: itemRepo,
          number: num,
          stage: s,
          eventMarker,
          channelId: sub.humanChannel.channelId,
          nowMs,
        });
        if (!claimed) {
          continue;
        }

        const anchor = resolveTaskThreadAnchor(db, {
          item,
          scopeKey: itemScopeKey,
          repo: itemRepo,
          number: num,
          subscriptionId: sub.id,
          provider: sub.humanChannel.provider,
          channelId: sub.humanChannel.channelId,
        });

        let committedPrimary = false;
        try {
          const res = await sendControlDecisionNotification(db, cfg, {
            subscription: sub,
            channelId: sub.humanChannel.channelId,
            anchor,
            repo: itemRepo,
            issueNumber: num,
            item,
            stage: s,
            allowSplit: DECISION_SPLIT_STAGES.has(s),
            options:
              s === 'stage:human-gate' || s === 'stage:blocked'
                ? getDefaultDecisionOptions(s, { item, signals })
                : [],
            text: formatControlEscalationMessage(item, signals, escalationEvents),
            nowMs,
            fetchFn,
            secretsPath,
            onPrimarySent: (primaryRes, { finalThreadId }) => {
              committedPrimary = true;
              db.updateEscalationPushStatus(
                dedupKey,
                'sent',
                {
                  channelId: primaryRes.channelId,
                  threadId: finalThreadId,
                  messageId: primaryRes.messageId,
                },
                nowMs
              );
              db.setLabelEpoch(sub.id, itemScope, num, ruleKey, { isActive: true, epoch: nextEpoch }, nowMs);
              if (s === 'stage:human-gate') {
                clearHumanGateSuppressedEpoch(db, sub.id, itemScope, num, nowMs, nextEpoch);
              }
            },
          });
          const finalThreadId = String(
            res.finalThreadId || res.anchoredThreadId || res.threadId || res.messageId || ''
          ).trim();
          if (!committedPrimary) {
            db.updateEscalationPushStatus(
              dedupKey,
              'sent',
              {
                channelId: res.channelId,
                threadId: finalThreadId,
                messageId: res.messageId,
              },
              nowMs
            );
            db.setLabelEpoch(sub.id, itemScope, num, ruleKey, { isActive: true, epoch: nextEpoch }, nowMs);
            if (s === 'stage:human-gate') {
              clearHumanGateSuppressedEpoch(db, sub.id, itemScope, num, nowMs, nextEpoch);
            }
          }
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: s,
            status: 'sent',
            dedupKey,
            channelId: res.channelId,
            threadId: finalThreadId,
            messageId: res.messageId,
            splitApplied: Boolean(res.splitApplied),
            ...(res.originThreadId ? { originThreadId: res.originThreadId } : {}),
            ...(res.splitNoticeMessageId ? { splitNoticeMessageId: res.splitNoticeMessageId } : {}),
          });
        } catch (err) {
          const detail = String(err?.message || err || 'Escalation push failed').trim();
          if (!committedPrimary) {
            db.updateEscalationPushStatus(dedupKey, 'failed', { detail }, nowMs);
          }
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: s,
            status: 'failed',
            dedupKey,
            error: detail,
          });
        }
      }
    }
  }

  return results;
}

function sanitizeSlackDiagnosticText(raw = '') {
  return redactSensitiveText(String(raw || ''))
    .replace(/https?:\/\/(?:files|downloads)\.slack\.com\/[^\s>|"']*/gi, '[REDACTED_URL]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatSlackFallbackReason(err) {
  const parts = [];
  const code = String(err?.slackError || '').trim();
  if (code) {
    parts.push(code);
  }
  const metaMsgs = Array.isArray(err?.slackMessages)
    ? err.slackMessages
    : Array.isArray(err?.responseMetadata?.messages)
      ? err.responseMetadata.messages
      : [];
  const cleanedMeta = metaMsgs.map((m) => sanitizeSlackDiagnosticText(m)).filter(Boolean);
  if (cleanedMeta.length > 0) {
    parts.push(cleanedMeta.join('; '));
  } else {
    const cleanMsg = sanitizeSlackDiagnosticText(err?.message || '');
    if (cleanMsg && cleanMsg !== code) {
      parts.push(cleanMsg);
    }
  }
  const combined = parts.join(': ').trim();
  return combined.length > 300 ? `${combined.slice(0, 297)}...` : combined;
}

function isSlackBlockFallbackError(err) {
  const code = String(err?.slackError || '').trim();
  if (code) {
    return (
      code === 'invalid_blocks' ||
      code === 'invalid_blocks_format' ||
      code === 'unknown_block_type' ||
      code === 'invalid_arguments'
    );
  }
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('invalid_blocks') ||
    msg.includes('unknown_block_type') ||
    msg.includes('invalid_blocks_format')
  );
}

function getLatestCleanEventExcerpt(events = []) {
  if (!Array.isArray(events) || events.length === 0) return '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const cleaned = String(events[i]?.body || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\u00b7/g, '|')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    }
  }
  return '';
}

/**
 * Build Slack Block Kit primary/fallback progress card payloads and a deterministic state hash.
 */
export function buildTaskProgressCardPayload(item, signals = {}, events = []) {
  const rawStage = String(signals?.stage || item?.stage || '').trim();
  const stage = rawStage || (item?.state === 'closed' ? 'stage:done' : 'stage:plan');
  const kindLabel = item?.kind === 'pr' ? 'PR' : 'Issue';
  const repoSlug = String(item?.repo || '').trim();
  const num = Number(item?.number || 0);
  const rawTitle = String(item?.title || `#${num}`)
    .replace(/\u00b7/g, '|')
    .replace(/\s+/g, ' ')
    .trim();
  const shortTitle = rawTitle.length > 120 ? `${rawTitle.slice(0, 117)}...` : rawTitle;

  const activeLeases = signals?.activeLeases && typeof signals.activeLeases === 'object' ? signals.activeLeases : {};
  const activeUnits = Object.values(activeLeases)
    .map((l) => String(l?.unit || '').trim())
    .filter(Boolean);
  const unitSummary = Array.from(new Set(activeUnits)).join(', ');
  const detailText = getLatestCleanEventExcerpt(events);

  const steps = [
    { id: 'plan', stage: 'stage:plan', label: '方案规划' },
    ...(stage === 'stage:sensor' ? [{ id: 'sensor', stage: 'stage:sensor', label: '巡检分析' }] : []),
    { id: 'work', stage: 'stage:work', label: '研发实现' },
    { id: 'judge', stage: 'stage:judge', label: '审查验收' },
    ...(stage === 'stage:human-gate' ? [{ id: 'human-gate', stage: 'stage:human-gate', label: '人工审批' }] : []),
    ...(stage === 'stage:blocked' ? [{ id: 'blocked', stage: 'stage:blocked', label: '阻塞处理' }] : []),
    { id: 'done', stage: 'stage:done', label: '任务完成' },
  ];

  const activeIndex = Math.max(
    0,
    steps.findIndex((s) => s.stage === stage)
  );
  const stepEntries = steps.map((step, idx) => {
    let status = 'pending';
    if (stage === 'stage:done') {
      status = 'complete';
    } else if (stage === 'stage:blocked') {
      if (step.stage === 'stage:blocked') status = 'error';
      else if (idx < activeIndex) status = 'complete';
      else status = 'pending';
    } else if (idx < activeIndex) {
      status = 'complete';
    } else if (idx === activeIndex) {
      status = 'in_progress';
    }
    return { ...step, status };
  });

  const currentStep = stepEntries[activeIndex] || stepEntries[0];
  const fallbackText = `[任务进度] ${kindLabel} ${repoSlug} #${num} | ${currentStep.label} (${stage}) | ${shortTitle}`;

  const primaryBlocks = [
    {
      type: 'plan',
      title: `${kindLabel} ${repoSlug} #${num}: ${shortTitle}`,
      tasks: stepEntries.map((s, idx) => {
        const isCurrent = idx === activeIndex;
        const taskTitle = isCurrent
          ? `${s.label} (${stage})${unitSummary ? ` - ${unitSummary}` : ''}`
          : s.label;
        const taskObj = {
          task_id: s.id,
          title: taskTitle,
          status: s.status,
        };
        if (isCurrent && detailText) {
          taskObj.details = {
            type: 'rich_text',
            elements: [
              {
                type: 'rich_text_section',
                elements: [{ type: 'text', text: detailText }],
              },
            ],
          };
        }
        return taskObj;
      }),
    },
  ];

  const statusMarker = (status) => {
    if (status === 'complete') return '[x]';
    if (status === 'error') return '[!]';
    if (status === 'in_progress') return '[>]';
    return '[ ]';
  };

  const fallbackMetaText = [
    `当前阶段: ${currentStep.label} (${stage})`,
    unitSummary ? `执行者: ${unitSummary}` : '',
    detailText ? `进展: ${detailText}` : '',
  ]
    .filter(Boolean)
    .join(' | ');

  const fallbackBlocks = [
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: [
            `*${kindLabel} ${repoSlug} #${num}* - ${shortTitle}`,
            stepEntries.map((s) => `${statusMarker(s.status)} ${s.label}`).join(' | '),
            fallbackMetaText,
          ].join('\n'),
        },
      ],
    },
  ];

  const stateHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        primaryFormat: 'plan_v2',
        repo: repoSlug,
        number: num,
        stage,
        state: String(item?.state || ''),
        isMerged: Boolean(item?.is_merged),
        title: shortTitle,
        unitSummary,
        detailText,
      })
    )
    .digest('hex')
    .slice(0, 24);

  return {
    stage,
    fallbackText,
    primaryBlocks,
    fallbackBlocks,
    stateHash,
  };
}

/**
 * Create or update anchored Slack progress cards for repository tasks and sync terminal reactions.
 */
export async function syncControlProgressCardsForRepo(
  db,
  cfg,
  repoConfig,
  {
    allRepoItems = null,
    eventsByNumber = null,
    signalsByNumber = null,
    escalations = [],
    nowMs = Date.now(),
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const repoScope = resolveScopeComponents(repoConfig);
  const repo = repoScope?.repo || String(repoConfig?.repo || '').trim();
  const scopeKey = repoScope?.scopeKey || '';
  if (!db || !repo || !scopeKey) return [];

  const controlSubs = selectActiveControlChannelSubs(cfg, { scopeKey, repo });
  if (controlSubs.length === 0) return [];

  const items = Array.isArray(allRepoItems) ? allRepoItems : db.listRepoItems({ scopeKey, limit: 300 });
  if (items.length === 0) return [];

  const newlyEscalatedKeys = new Set(
    (Array.isArray(escalations) ? escalations : [])
      .filter((e) => e && e.status === 'sent')
      .map((e) => `${e.subscriptionId}::${e.repo}#${e.number}`)
  );

  const results = [];
  for (const sub of controlSubs) {
    const ch = sub.humanChannel || {};
    const provider = getChannelProvider(ch.provider);
    const secret = ch.accountId ? getChannelSecret(ch.accountId, secretsPath) : null;
    if (!provider || typeof provider.sendMessage !== 'function' || !secret) {
      continue;
    }
    const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
    const knownUsers =
      typeof db.listChannelUsers === 'function'
        ? db.listChannelUsers(ch.accountId, { includeBots: true })
        : [];

    for (const item of items) {
      const itemScope = (item.scope_key || item.scopeKey ? resolveScopeComponents(item) : null) || repoScope;
      const itemScopeKey = itemScope.scopeKey;
      const itemRepo = String(item.repo || itemScope.repo || repo).trim();
      const num = Number(item.number || 0);
      if (!itemRepo || !Number.isFinite(num) || num <= 0) continue;

      const anchor =
        typeof db.getTaskChannelThread === 'function'
          ? db.getTaskChannelThread({
              scopeKey: itemScopeKey,
              repo: itemRepo,
              number: num,
              subscriptionId: sub.id,
              provider: provider.id,
              channelId: ch.channelId,
            })
          : null;
      if (!anchor || !anchor.thread_id) {
        continue;
      }
      if (item.kind === 'pr' && typeof db.getTaskChannelThread === 'function') {
        const linkedNums = extractLinkedIssueNumbers(item);
        const sharesParentThread = linkedNums.some((linkedNum) => {
          const parentAnchor = db.getTaskChannelThread({
            scopeKey: itemScopeKey,
            repo: itemRepo,
            number: linkedNum,
            subscriptionId: sub.id,
            provider: provider.id,
            channelId: ch.channelId,
          });
          return Boolean(
            parentAnchor?.thread_id &&
              parentAnchor.thread_id === anchor.thread_id &&
              parentAnchor.channel_id === anchor.channel_id
          );
        });
        if (sharesParentThread) {
          continue;
        }
      }

      const events = eventsByNumber?.get?.(num) ?? db.listRepoEvents(itemScopeKey, num);
      const signals = signalsByNumber?.get?.(num) ?? extractItemSignals(item, events, nowMs);
      const rawStage = String(signals?.stage || item?.stage || '').trim();
      const effectiveStage =
        rawStage || (item.state === 'closed' && anchor.progress_message_id ? 'stage:done' : '');
      if (!PROGRESS_CARD_STAGES.has(effectiveStage)) {
        continue;
      }

      const existingMsgId = String(anchor.progress_message_id || '').trim();
      const existingHash = String(anchor.progress_state_hash || '').trim();

      if (!existingMsgId) {
        if (newlyEscalatedKeys.has(`${sub.id}::${itemRepo}#${num}`)) {
          continue;
        }
        if (typeof db.listChannelMessages === 'function') {
          const threadMsgs = db.listChannelMessages({
            subscriptionId: sub.id,
            provider: provider.id,
            channelId: anchor.channel_id,
            threadId: anchor.thread_id,
            limit: 20,
          });
          if (
            threadMsgs.length > 0 &&
            threadMsgs.every((m) => m.is_bot && (m.raw?.source === 'escalation_push' || m.raw?.source === 'auto_merge_receipt'))
          ) {
            continue;
          }
        }
      }

      const card = buildTaskProgressCardPayload(
        item,
        { ...signals, stage: effectiveStage },
        events
      );
      if (existingMsgId && existingHash === card.stateHash) {
        continue;
      }

      if (existingMsgId && typeof provider.updateMessage !== 'function') {
        continue;
      }

      const dispatchCard = async (blocks) => {
        if (existingMsgId) {
          return await provider.updateMessage(secret, {
            channelId: anchor.channel_id,
            messageId: existingMsgId,
            text: card.fallbackText,
            blocks,
            knownUsers,
            fetchFn,
          });
        }
        return await provider.sendMessage(secret, {
          channelId: anchor.channel_id,
          threadId: anchor.thread_id,
          text: card.fallbackText,
          blocks,
          knownUsers,
          fetchFn,
        });
      };

      let res = null;
      let usedFallbackBlocks = false;
      let fallbackReason = '';
      try {
        try {
          res = await dispatchCard(card.primaryBlocks);
        } catch (primaryErr) {
          if (isSlackBlockFallbackError(primaryErr)) {
            usedFallbackBlocks = true;
            fallbackReason = formatSlackFallbackReason(primaryErr);
            res = await dispatchCard(card.fallbackBlocks);
          } else {
            throw primaryErr;
          }
        }
      } catch (err) {
        if (existingMsgId && err?.slackError === 'message_not_found') {
          if (typeof db.clearTaskChannelThreadProgress === 'function') {
            db.clearTaskChannelThreadProgress(
              { scopeKey: itemScopeKey, repo: itemRepo, number: num, subscriptionId: sub.id },
              nowMs
            );
          }
          results.push({
            subscriptionId: sub.id,
            repo: itemRepo,
            number: num,
            stage: effectiveStage,
            status: 'cleared_missing_message',
          });
          continue;
        }
        const safeErr = sanitizeSlackDiagnosticText(err?.message || err || 'Progress card sync failed');
        const slackMessages = Array.isArray(err?.slackMessages)
          ? err.slackMessages
          : Array.isArray(err?.responseMetadata?.messages)
            ? err.responseMetadata.messages.map((m) => sanitizeSlackDiagnosticText(m)).filter(Boolean)
            : [];
        results.push({
          subscriptionId: sub.id,
          repo: itemRepo,
          number: num,
          stage: effectiveStage,
          status: 'failed',
          error: safeErr || 'Progress card sync failed',
          ...(err?.slackError ? { slackError: String(err.slackError) } : {}),
          ...(slackMessages.length > 0 ? { slackMessages } : {}),
        });
        continue;
      }

      const persistedMsgId = String(res?.messageId || existingMsgId || '').trim();
      if (persistedMsgId && typeof db.updateTaskChannelThreadProgress === 'function') {
        db.updateTaskChannelThreadProgress(
          {
            scopeKey: itemScopeKey,
            repo: itemRepo,
            number: num,
            subscriptionId: sub.id,
            progressMessageId: persistedMsgId,
            progressStateHash: card.stateHash,
          },
          nowMs
        );
      }

      if (!existingMsgId && persistedMsgId && typeof db.upsertChannelMessages === 'function') {
        db.upsertChannelMessages(sub.id, provider.id, anchor.channel_id, [
          {
            messageId: persistedMsgId,
            threadId: anchor.thread_id,
            channelId: anchor.channel_id,
            senderId: account?.accountId || 'bot',
            senderName: account?.accountName || sub.unit,
            botId: account?.botId || '',
            isBot: true,
            direction: 'outbound',
            text: card.fallbackText,
            attachments: [],
            createdAtMs: nowMs,
            raw: {
              source: 'progress_card',
              repo: itemRepo,
              issueNumber: num,
              usedFallbackBlocks,
              ...(fallbackReason ? { fallbackReason } : {}),
            },
          },
        ]);
      }

      if (effectiveStage === 'stage:done' || effectiveStage === 'stage:blocked') {
        const targetEmoji = effectiveStage === 'stage:done' ? 'white_check_mark' : 'warning';
        const humanTargets = resolveThreadHumanTargetMessageIds(db, {
          subscriptionId: sub.id,
          providerId: provider.id,
          channelId: anchor.channel_id,
          threadId: anchor.thread_id,
        });
        const reactionTargets =
          humanTargets.length > 0 ? humanTargets : [anchor.thread_id];
        await trySetReactionState({
          provider,
          secret,
          account,
          subscription: sub,
          channelId: anchor.channel_id,
          messageIds: reactionTargets,
          removeReaction: 'eyes',
          addReaction: targetEmoji,
          fetchFn,
        });
      }

      results.push({
        subscriptionId: sub.id,
        repo: itemRepo,
        number: num,
        stage: effectiveStage,
        status: existingMsgId ? 'updated' : 'created',
        channelId: anchor.channel_id,
        threadId: anchor.thread_id,
        messageId: persistedMsgId,
        usedFallbackBlocks,
        fallbackReason,
        stateHash: card.stateHash,
      });
    }
  }

  return results;
}
