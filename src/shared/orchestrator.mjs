import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVENESS_GRACE_MS,
  isConversationRunStateBusy,
  isConversationRunStateInactive,
  parseLivenessTimestampMs,
  resolveLivenessGraceMs,
} from './agent-state.mjs';
import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { resolveTaskThreadAnchor, syncControlProgressCardsForRepo } from './channels/channel-engine.mjs';
import {
  pollControlChannels,
  pushControlEscalationsForRepo,
  sendControlChannelMessage,
  sendControlDecisionNotification,
} from './channels/index.mjs';
import { executeDispatchTarget, sendDesktopNotification } from './dispatcher.mjs';
import {
  computeStrictPriorityBarrierRank,
  evaluateRepoDagFromDb,
  resolveStrictPriorityBarrier,
} from './dag.mjs';
import { extractItemSignals, normalizeLabels, parseLeaseRecords } from './factory-protocol.mjs';
import {
  normalizeScopedGithubAuthError,
  resolveScopedGithubAccountStrict,
} from './github-accounts.mjs';
import { syncRepoGithubProject } from './github-projects.mjs';
import {
  checkGhAuth,
  getGhAuthCacheEntry,
  postGitHubComment,
  syncRepo,
  updateGithubItemLabels,
} from './github-sync.mjs';
import {
  enforceGithubIdentityAudit,
  GITHUB_IDENTITY_MISMATCH_KV,
  markItemBlockedLocally,
  recordGithubIdentityMismatches,
  STAGE_LABELS_TO_CLEAR_ON_BLOCK,
} from './identity-audit.mjs';
import {
  claimAndVerifyLeaseWithReadback,
  releaseClaimedLeaseOnAbort,
  resolveSidecarInstanceId,
  shouldUseClaimReadback,
} from './lease-claim.mjs';
import {
  DEFAULT_EPHEMERAL_SESSION_CLEANUP,
  normalizeConversationId,
  normalizeEphemeralSessionCleanup,
  normalizeRepoSlug,
} from './config.mjs';
import { resolveActiveHostAdapter } from './hosts/index.mjs';
import { collectProtectedSessionIds, persistRepoHostProjectId } from './operations/session.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import { buildDispatchPrompt } from './prompt-builder.mjs';
import {
  detectMisplacedPrWorkSignals,
  evaluateEventTriggers,
  evaluateLabelTransition,
  getPriorityRank,
  matchesAssigneeRule,
  matchesLabelCompoundRule,
  recordReworkCircuitBreak,
  resetReworkCounter,
  sortCandidatesByPriority,
} from './rule-engine.mjs';

export { DEFAULT_LIVENESS_GRACE_MS };
export const DEFAULT_LEASE_MAX_RETRIES = 2;
const LIVENESS_OBSERVATIONS_KV = 'lease_liveness_observations';
const DAG_ALERT_DEDUP_KV = 'dag_alert_dedup';
const PR_MISPLACED_WORK_ALERT_DEDUP_KV = 'pr_misplaced_work_alert_dedup';
const EPHEMERAL_CLEANUP_LOG_KV = 'ephemeral_session_cleanups';
const EPHEMERAL_DELETE_CUTOFF_KV = 'ephemeral_session_delete_cutoff';
const MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES = 2000;
const DEFAULT_EPHEMERAL_CLEANUP_BATCH = 20;

function buildSlotEventKey(baseEventKey, slot, multiSlot = false) {
  if (!multiSlot && (!slot || slot === 'default')) {
    return baseEventKey;
  }
  return `${baseEventKey}:${slot}`;
}

function resolveLeaseMaxRetries(cfg, repoConfig, explicitMaxRetries) {
  for (const candidate of [
    explicitMaxRetries,
    cfg?.leases?.maxRetries,
    cfg?.leaseMaxRetries,
    repoConfig?.leases?.maxRetries,
  ]) {
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      const n = Number(candidate);
      if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
    }
  }
  const localPath = String(repoConfig?.localPath || '').trim();
  if (localPath) {
    const factoryRel =
      String(repoConfig?.factoryConfigPath || 'factory/config.json').trim() ||
      'factory/config.json';
    const localFile = path.join(path.resolve(localPath), factoryRel);
    try {
      if (fs.existsSync(localFile)) {
        const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8'));
        const n = Number(parsed?.leases?.maxRetries);
        if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
      }
    } catch {
      // ignore local factory/config.json parse errors
    }
  }
  return DEFAULT_LEASE_MAX_RETRIES;
}

function buildWatchdogDedupKey({ repo, number, subscriptionId, unit, nonce }) {
  const cleanUnit = String(unit || 'unknown').trim() || 'unknown';
  const cleanNonce = String(nonce || 'no-nonce').trim() || 'no-nonce';
  return `watchdog:${repo}#${number}:${subscriptionId}:${cleanUnit}:${cleanNonce}`;
}

function resolveLeaseNonce(lease) {
  return String(
    lease?.nonce || lease?.commentId || lease?.expiresAt || lease?.acquiredAt || 'no-nonce'
  ).trim();
}

function subscriptionOwnsUnit(sub, unitLower) {
  if (!unitLower) return false;
  if (String(sub?.unit || '').trim().toLowerCase() === unitLower) return true;
  if (Array.isArray(sub?.poolMembers)) {
    return sub.poolMembers.some(
      (m) => String(m?.unit || '').trim().toLowerCase() === unitLower
    );
  }
  return false;
}

function subscriptionMatchesLease(sub, lease, matchingSubsForItem = []) {
  const leaseUnitLower = String(lease?.unit || '').trim().toLowerCase();
  if (!leaseUnitLower) {
    return matchingSubsForItem[0]?.id === sub.id;
  }
  if (subscriptionOwnsUnit(sub, leaseUnitLower)) {
    return true;
  }
  const claimedByOther = matchingSubsForItem.some(
    (other) => other.id !== sub.id && subscriptionOwnsUnit(other, leaseUnitLower)
  );
  if (claimedByOther) return false;
  if (sub.role === 'worker' && leaseUnitLower.startsWith('worker')) {
    return true;
  }
  return matchingSubsForItem.length === 1;
}

function findDispatchedEphemeralLog(db, subscriptionId, repo, number, slot, leaseUnit = '') {
  const logs = db.listDispatchLogs({ subscriptionId, repo, number, limit: 40 });
  const targetSlot = String(slot || 'default').trim() || 'default';
  const matching = logs.filter(
    (l) =>
      l &&
      ['sent', 'started', 'queued'].includes(l.status) &&
      l.route_mode === 'ephemeral' &&
      Boolean(String(l.target_conversation_id || '').trim()) &&
      (String(l.slot || 'default').trim() || 'default') === targetSlot
  );
  if (matching.length === 0) return null;
  const cleanUnit = String(leaseUnit || '').trim().toLowerCase();
  if (cleanUnit) {
    const byUnit = matching.find(
      (l) => String(l.unit || '').trim().toLowerCase() === cleanUnit
    );
    if (byUnit) return byUnit;
    // Never cross-match a different pool member's ephemeral session to this lease unit
    return matching.find((l) => !String(l.unit || '').trim()) || null;
  }
  return matching[0];
}

function isOwnLeaseEvent(ev, nonce) {
  const body = String(ev?.body || '');
  if (!body.includes('factory:lease')) return false;
  const records = parseLeaseRecords([ev]);
  return records.some((r) => String(r?.nonce || '').trim() === nonce);
}

function hasProgressSinceDispatch(item, events, allRepoItems, dispatchedAtMs, nonce) {
  for (const ev of Array.isArray(events) ? events : []) {
    const ts = Number(ev?.created_at_ms || 0);
    if (!Number.isFinite(ts) || ts <= dispatchedAtMs) continue;
    if (isOwnLeaseEvent(ev, nonce)) continue;
    return true;
  }
  const issueNum = Number(item?.number || 0);
  if (issueNum > 0) {
    const refRe = new RegExp(`(?:^|[^0-9])#${issueNum}(?:$|[^0-9])`);
    for (const candidate of Array.isArray(allRepoItems) ? allRepoItems : []) {
      if (!candidate || candidate.kind !== 'pr') continue;
      if (Number(candidate.number) === issueNum) continue;
      if (candidate.state !== 'open' && !candidate.is_merged) continue;
      if (Number(candidate.updated_at_ms || 0) < dispatchedAtMs) continue;
      const text = `${candidate.title || ''}\n${candidate.body || ''}`;
      if (refRe.test(text)) return true;
    }
  }
  return false;
}

function buildWatchdogRecoverySummary({ reason, lease, conv, unit, slot, nonce, attempt, maxRetries }) {
  const detail =
    reason === 'session_dead'
      ? `会话疑似异常退出 (conversation=${conv?.id || ''}, runState=${conv?.runState || ''})`
      : `租约已过期 (expiresAt=${lease?.expiresAt || ''})`;
  return `上次租约超时/中断，先检查遗留 worktree 与未提交改动 (${detail}, unit=${unit}, slot=${slot}, nonce=${nonce}, retry=${attempt}/${maxRetries})`;
}

function buildPromptWithWatchdogNotice(
  subscription,
  item,
  signals,
  { slot, unit, triggerReason, eventKey, summary, cfg = null }
) {
  if (!subscription?.promptTemplate || !subscription.promptTemplate.trim()) {
    return '';
  }
  if (subscription.promptTemplate.includes('{{summary}}')) {
    return '';
  }
  const base = buildDispatchPrompt({
    subscription,
    item,
    signals,
    slot,
    unit,
    triggerReason,
    eventKey,
    summary,
    cfg,
  });
  const noticeLine = `[Watchdog Notice] ${summary}`;
  return `${base}\n\n${noticeLine}`;
}

function pruneLivenessObservations(mapObj, nowMs) {
  const out = {};
  const maxAgeMs = 24 * 60 * 60_000;
  for (const [k, v] of Object.entries(mapObj || {})) {
    if (v && Number(v.updatedAt || 0) + maxAgeMs > nowMs) {
      out[k] = v;
    }
  }
  return out;
}

function detectStalledActiveLeasesForItem(
  db,
  sub,
  item,
  signals,
  events,
  allRepoItems,
  convById,
  observations,
  { nowMs, graceMs }
) {
  if (convById.size === 0) return [];
  const activeLeases = signals?.activeLeases || {};
  const stalled = [];

  for (const [slot, lease] of Object.entries(activeLeases)) {
    if (!lease) continue;
    const unit = String(lease.unit || sub.unit || '').trim() || sub.unit;
    const nonce = resolveLeaseNonce(lease);
    const dedupKey = buildWatchdogDedupKey({
      repo: item.repo,
      number: item.number,
      subscriptionId: sub.id,
      unit,
      nonce,
    });
    if (db.hasLeaseWatchdogHandled(dedupKey)) continue;

    const dispatchLog = findDispatchedEphemeralLog(
      db,
      sub.id,
      item.repo,
      item.number,
      slot,
      lease.unit || ''
    );
    if (!dispatchLog) continue;

    const convId = String(dispatchLog.target_conversation_id || '').trim();
    const conv = convById.get(convId);
    if (!conv) continue;

    const obsKey = `${convId}:${nonce}`;
    const prevObs = observations[obsKey] || null;
    if (isConversationRunStateBusy(conv.runState)) {
      observations[obsKey] = { lastBusyAt: nowMs, firstInactiveAt: 0, updatedAt: nowMs };
      continue;
    }
    if (!isConversationRunStateInactive(conv.runState)) {
      continue;
    }

    const leaseActivityMs = Math.max(
      Date.parse(lease.acquiredAt || '') || 0,
      Date.parse(lease.createdAt || '') || 0
    );
    const dispatchedAtMs = Math.max(Number(dispatchLog.updated_at || 0), leaseActivityMs);
    if (dispatchedAtMs <= 0 || nowMs - dispatchedAtMs < graceMs) {
      continue;
    }

    const updateTimeMs = parseLivenessTimestampMs(conv.updateTime);
    let inactiveSinceMs = dispatchedAtMs;
    if (updateTimeMs > 0) {
      inactiveSinceMs = Math.max(dispatchedAtMs, updateTimeMs);
    } else if (prevObs && Number(prevObs.lastBusyAt || 0) > 0) {
      const firstInactiveAt =
        Number(prevObs.firstInactiveAt || 0) > 0 ? Number(prevObs.firstInactiveAt) : nowMs;
      observations[obsKey] = {
        lastBusyAt: Number(prevObs.lastBusyAt),
        firstInactiveAt,
        updatedAt: nowMs,
      };
      inactiveSinceMs = Math.max(dispatchedAtMs, firstInactiveAt);
    }

    if (nowMs - inactiveSinceMs < graceMs) {
      continue;
    }

    if (hasProgressSinceDispatch(item, events, allRepoItems, dispatchedAtMs, nonce)) {
      continue;
    }

    stalled.push({ slot, lease, conv, dispatchLog });
  }

  return stalled;
}

async function handleWatchdogRecovery(
  db,
  cfg,
  subs,
  {
    sub,
    item,
    signals,
    lease,
    slot,
    reason,
    conv = null,
    dispatchLog = null,
    maxRetries,
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    dispatched,
    watchdogResults,
    watchdogEscalations,
  }
) {
  const repo = item.repo;
  const unit = String(lease?.unit || sub.unit || '').trim() || sub.unit;
  const nonce = resolveLeaseNonce(lease);
  const dedupKey = buildWatchdogDedupKey({
    repo,
    number: item.number,
    subscriptionId: sub.id,
    unit,
    nonce,
  });
  if (db.hasLeaseWatchdogHandled(dedupKey)) {
    return;
  }

  const priorRetries = db.countActiveLeaseWatchdogRetries({
    repo,
    number: item.number,
    subscriptionId: sub.id,
    slot,
  });

  if (priorRetries < maxRetries) {
    if (cfg.dispatchEnabled !== true) {
      db.upsertSubscriptionItem(
        sub.id,
        repo,
        item.number,
        {
          pending_dispatch: 1,
          last_dispatch_action: `${reason}_retry_pending (paused)`,
        },
        nowMs
      );
      return;
    }

    const attempt = priorRetries + 1;
    db.releaseOccupancy({
      subscriptionId: sub.id,
      repo,
      number: item.number,
      slot,
    });

    const prevEpochRow = db.getLabelEpoch(sub.id, repo, item.number, 'stage_rule');
    const nextEpoch = Math.max(1, Number(prevEpochRow?.epoch || 0)) + 1;
    const baseEventKey = `rule:${sub.id}:${repo}#${item.number}:e${nextEpoch}`;
    const isBestOf2 = Boolean(
      sub.rules?.bestOf2Enabled && signals?.isBestOf2 && !signals?.hasWinner
    );
    const evKey = buildSlotEventKey(baseEventKey, slot, isBestOf2);
    const triggerReason = reason === 'session_dead' ? 'session_dead_retry' : 'lease_expired_retry';
    const summary = buildWatchdogRecoverySummary({
      reason,
      lease,
      conv,
      unit,
      slot,
      nonce,
      attempt,
      maxRetries,
    });

    const signalsForRecovery = {
      ...signals,
      activeLeases: { ...(signals?.activeLeases || {}) },
    };
    delete signalsForRecovery.activeLeases[slot];

    const { targets } = selectDispatchTargets(db, sub, item, signalsForRecovery, {
      nowMs,
      slotOverride: slot,
    });
    const target = targets[0];
    if (!target) return;

    const promptOverride = buildPromptWithWatchdogNotice(sub, item, signalsForRecovery, {
      slot: target.slot || slot,
      unit: target.unit || unit,
      triggerReason,
      eventKey: evKey,
      summary,
      cfg,
    });

    const useReadback = shouldUseClaimReadback(sub, target);
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals: signalsForRecovery,
      triggerReason,
      eventKey: evKey,
      summary,
      promptOverride,
      ignoreCooldown: true,
      secretsPath,
      beforeDispatch: async ({ subscription: subArg, target: targetArg }) => {
        const scopedAuth = await verifyTargetScopedGithubAuth(db, cfg, {
          repo,
          subscription: subArg,
          target: targetArg,
          secretsPath,
          execFn,
          nowMs,
        });
        if (!scopedAuth.ok) {
          return scopedAuth;
        }
        if (useReadback) {
          return {
            ok: true,
            accountId: scopedAuth.accountId,
            expectedLogin: scopedAuth.expectedLogin,
          };
        }
        return { ok: true };
      },
      nowMs,
      execFn,
      notifyFn,
    });

    const handled =
      res.dispatched === true ||
      Boolean(res.deliveryId) ||
      res.status === 'sent' ||
      res.status === 'notified' ||
      res.status === 'pending_pane' ||
      res.status === 'queued_busy' ||
      res.status === 'unconfigured' ||
      res.status === 'unconfirmed' ||
      res.status === 'already_processed' ||
      (res.status === 'failed' && Number(res.nextRetryAt || 0) > 0);

    if (handled) {
      const leaseUnit = String(lease?.unit || '').trim();
      const dispatchedUnit = String(res?.unit || target.unit || '').trim();
      const handedOffToOtherUnit =
        reason === 'session_dead' &&
        (res.dispatched === true ||
          res.status === 'sent' ||
          res.status === 'notified' ||
          res.status === 'pending_pane') &&
        leaseUnit &&
        dispatchedUnit &&
        leaseUnit.toLowerCase() !== dispatchedUnit.toLowerCase();

      if (handedOffToOtherUnit) {
        const releasePayload = {
          issue: Number(item.number),
          slot,
          unit: leaseUnit,
          nonce,
          status: 'released',
        };
        const releaseBody = `<!-- factory:lease ${JSON.stringify(releasePayload)} -->\n【${leaseUnit}】释放租约 (slot=${slot})：watchdog session_dead handoff to ${dispatchedUnit}`;
        let commentRes = null;
        try {
          commentRes = await postGitHubComment(repo, item.number, releaseBody, {
            cfg,
            subscription: sub,
            member: leaseUnit,
            secretsPath,
            ...(execFn ? { execFn } : {}),
          });
        } catch (err) {
          // Best-effort GitHub release: local occupancy & watchdog retry must still proceed
          console.warn(
            `[watchdog] failed to release GitHub lease on ${repo}#${item.number} (unit=${leaseUnit}, slot=${slot}, nonce=${nonce}):`,
            err?.message || String(err || 'unknown error')
          );
        }
        if (commentRes) {
          const releaseEvent = {
            event_uid: commentRes?.id
              ? `comment:${commentRes.id}`
              : `watchdog-release:${repo}#${item.number}:${slot}:${nonce}:${nowMs}`,
            event_type: 'comment',
            author_login: commentRes?.user?.login || 'watchdog',
            body: releaseBody,
            created_at_iso: commentRes?.created_at || new Date(nowMs).toISOString(),
            created_at_ms: nowMs,
          };
          db.upsertRepoEvents(repo, item.number, [releaseEvent]);
          const refreshedEvents = db.listRepoEvents(repo, item.number);
          const refreshedSignals = extractItemSignals(item, refreshedEvents, nowMs);
          db.upsertRepoItem(
            {
              ...item,
              active_leases: refreshedSignals.activeLeases,
              has_human_override: refreshedSignals.hasHumanOverride,
            },
            nowMs
          );
        }
      }

      db.setLabelEpoch(
        sub.id,
        repo,
        item.number,
        'stage_rule',
        { isActive: true, epoch: nextEpoch },
        nowMs
      );
      db.recordLeaseWatchdog(
        {
          dedupKey,
          repo,
          number: item.number,
          subscriptionId: sub.id,
          unit,
          slot,
          nonce,
          reason,
          action: 'retry',
          retryAttempt: attempt,
          conversationId: res.conversationId || dispatchLog?.target_conversation_id || '',
          detail: summary,
        },
        nowMs
      );
    }

    const entry = {
      subscriptionId: sub.id,
      repo,
      number: item.number,
      watchdogReason: reason,
      watchdogAction: 'retry',
      retryAttempt: attempt,
      maxRetries,
      ...res,
    };
    dispatched.push(entry);
    watchdogResults.push(entry);
    return;
  }

  // Exceeded maxRetries -> circuit breaker: terminal dispatch_log + single escalation alert
  const alreadyEscalated = db.hasActiveLeaseWatchdogEscalation({
    repo,
    number: item.number,
    subscriptionId: sub.id,
    slot,
  });

  const reasonLabel = reason === 'session_dead' ? '会话疑似异常退出' : '租约过期未释放';
  const branchHint =
    sub.role === 'sensor'
      ? `sensor/issue-${item.number}`
      : `work/issue-${item.number}${slot !== 'default' ? `-${slot}` : ''}`;
  const kindLabel = item.kind === 'pr' ? 'PR' : 'Issue';
  const alertTitle = `[租约看门狗熔断] ${repo} #${item.number}`;
  const alertLines = [
    `[租约看门狗熔断告警] ${kindLabel} ${repo} #${item.number}`,
    `标题: ${item.title || `#${item.number}`}`,
    `角色/槽位: ${unit} (slot=${slot}, nonce=${nonce})`,
    `原因: ${reasonLabel}，已重派 ${priorRetries} 次仍未闭环（上限 ${maxRetries} 次），已停止自动重派。`,
    `建议: 请人工检查遗留 worktree / 分支（${branchHint}）与对话状态后介入处理。`,
  ];
  if (item.html_url) {
    alertLines.push(`链接: ${item.html_url}`);
  }
  const alertText = alertLines.join('\n');

  db.recordLeaseWatchdog(
    {
      dedupKey,
      repo,
      number: item.number,
      subscriptionId: sub.id,
      unit,
      slot,
      nonce,
      reason,
      action: alreadyEscalated ? 'superseded_escalated' : 'escalated',
      retryAttempt: priorRetries,
      conversationId: dispatchLog?.target_conversation_id || '',
      detail: alertText,
    },
    nowMs
  );

  if (alreadyEscalated) {
    return;
  }

  db.releaseOccupancy({
    subscriptionId: sub.id,
    repo,
    number: item.number,
    slot,
  });

  const exhaustedEventKey = `watchdog:${sub.id}:${repo}#${item.number}:${slot}:${nonce}:exhausted`;
  const claimedTerminal = db.claimDispatchEvent({
    eventKey: exhaustedEventKey,
    subscriptionId: sub.id,
    repo,
    number: item.number,
    unit,
    slot,
    routeMode: sub.routeMode || 'ephemeral',
    ruleReason: reason === 'session_dead' ? 'session_dead_exhausted' : 'lease_expired_exhausted',
    modelRequested: sub.model || 'inherit',
    promptPreview: alertText,
    nowMs,
  });
  if (claimedTerminal || db.getDispatchByEventKey(exhaustedEventKey)) {
    db.updateDispatchStatus(
      exhaustedEventKey,
      'failed',
      {
        detail: `租约看门狗熔断 (${reasonLabel}, retries=${priorRetries}/${maxRetries}, nonce=${nonce})`,
        targetConversationId: dispatchLog?.target_conversation_id || '',
        retryCount: priorRetries,
        nextRetryAt: 0,
        promptPreview: alertText,
      },
      nowMs
    );
  }

  db.upsertSubscriptionItem(
    sub.id,
    repo,
    item.number,
    {
      pending_dispatch: 1,
      last_dispatch_action: 'lease_watchdog_exhausted',
      increment_unread: 1,
    },
    nowMs
  );

  const controlSub =
    subs.find((s) => s.role === 'control') ||
    (cfg.subscriptions || []).find(
      (s) => s.enabled !== false && s.repo === repo && s.role === 'control'
    ) ||
    null;

  let slackStatus = '';
  let slackMessageId = '';
  let slackThreadId = '';
  let slackChannelId = '';
  let controlDispatchStatus = '';

  if (
    controlSub?.humanChannel?.enabled &&
    controlSub.humanChannel.notifyOnEscalation !== false &&
    controlSub.humanChannel.channelId
  ) {
    const escDedupKey = `esc:watchdog:${controlSub.id}:${repo}#${item.number}:${slot}:${nonce}`;
    const anchor = resolveTaskThreadAnchor(db, {
      item,
      repo,
      number: item.number,
      subscriptionId: controlSub.id,
      provider: controlSub.humanChannel.provider,
      channelId: controlSub.humanChannel.channelId,
    });
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey,
      subscriptionId: controlSub.id,
      repo,
      number: item.number,
      stage: signals?.stage || item.stage || 'lease_watchdog_exhausted',
      eventMarker: nonce,
      channelId: controlSub.humanChannel.channelId,
      threadId: anchor?.thread_id || '',
      nowMs,
    });
    if (claimedEsc) {
      try {
        const sentRes = await sendControlChannelMessage(db, cfg, {
          subscriptionId: controlSub.id,
          channelId: controlSub.humanChannel.channelId,
          threadId: anchor?.thread_id || '',
          repo,
          issueNumber: item.number,
          item,
          anchorInherited: Boolean(anchor?.inherited),
          anchorOwnerNumber: anchor?.inheritedFromNumber || item.number,
          threadFromAnchor: Boolean(anchor?.thread_id),
          source: 'escalation_push',
          text: alertText,
          fetchFn,
          secretsPath,
        });
        slackStatus = 'sent';
        slackChannelId = sentRes.channelId || controlSub.humanChannel.channelId;
        slackThreadId = String(
          sentRes.anchoredThreadId || sentRes.threadId || sentRes.messageId || ''
        ).trim();
        slackMessageId = sentRes.messageId || '';
        db.updateEscalationPushStatus(
          escDedupKey,
          'sent',
          {
            channelId: slackChannelId,
            threadId: slackThreadId,
            messageId: slackMessageId,
          },
          nowMs
        );
      } catch (err) {
        slackStatus = 'failed';
        db.updateEscalationPushStatus(
          escDedupKey,
          'failed',
          { detail: String(err?.message || err || 'Watchdog escalation send failed') },
          nowMs
        );
      }
    }
  }

  if (controlSub && cfg.dispatchEnabled === true) {
    const ctrlTargets = selectDispatchTargets(db, controlSub, item, signals, {
      nowMs,
      force: true,
    }).targets;
    const ctrlTarget = ctrlTargets[0];
    if (ctrlTarget && ctrlTarget.status === 'ready') {
      const ctrlEventKey = `watchdog:control:${controlSub.id}:${repo}#${item.number}:${slot}:${nonce}`;
      const ctrlPrompt = buildDispatchPrompt({
        subscription: controlSub,
        item,
        signals,
        slot,
        unit: ctrlTarget.unit || controlSub.unit,
        triggerReason: 'lease_watchdog_exhausted',
        eventKey: ctrlEventKey,
        summary: alertText,
      });
      const ctrlRes = await executeDispatchTarget(db, cfg, {
        subscription: controlSub,
        target: ctrlTarget,
        item,
        signals,
        triggerReason: 'lease_watchdog_exhausted',
        eventKey: ctrlEventKey,
        promptOverride: ctrlPrompt,
        ignoreCooldown: true,
        trackOccupancy: false,
        scheduleRetry: false,
        nowMs,
        execFn,
        notifyFn,
      });
      controlDispatchStatus = ctrlRes.status || '';
    }
  }

  if (typeof notifyFn === 'function') {
    try {
      await notifyFn(alertTitle, alertText);
    } catch {
      // notify failure must not abort watchdog
    }
  } else if (cfg?.notifyDesktop !== false && !execFn && !process.env.NODE_TEST_CONTEXT) {
    await sendDesktopNotification(alertTitle, alertText);
  }

  const escEntry = {
    subscriptionId: controlSub?.id || sub.id,
    sourceSubscriptionId: sub.id,
    repo,
    number: item.number,
    stage: signals?.stage || item.stage || '',
    kind: 'lease_watchdog_exhausted',
    reason,
    unit,
    slot,
    nonce,
    retries: priorRetries,
    maxRetries,
    terminalDispatchEventKey: exhaustedEventKey,
    status: slackStatus || controlDispatchStatus || 'recorded',
    ...(slackChannelId ? { channelId: slackChannelId } : {}),
    ...(slackThreadId ? { threadId: slackThreadId } : {}),
    ...(slackMessageId ? { messageId: slackMessageId } : {}),
  };
  watchdogEscalations.push(escEntry);
  watchdogResults.push({
    subscriptionId: sub.id,
    repo,
    number: item.number,
    watchdogReason: reason,
    watchdogAction: 'escalated',
    retries: priorRetries,
    maxRetries,
    terminalDispatchEventKey: exhaustedEventKey,
    status: escEntry.status,
  });
}

const NON_WORKER_DAG_ROLES = new Set(['control', 'planner', 'sensor', 'judge']);

function subscriptionTargetsStageWork(sub) {
  const all = Array.isArray(sub?.rules?.allLabels) ? sub.rules.allLabels : [];
  const any = Array.isArray(sub?.rules?.anyLabels) ? sub.rules.anyLabels : [];
  return all.includes('stage:work') || any.includes('stage:work');
}

function isWorkCandidateForDagGate(cand) {
  if (!cand || !cand.item || cand.item.kind === 'pr') return false;
  const sub = cand.subscription || cand.sub;
  const role = String(sub?.role || '').trim().toLowerCase();
  if (role === 'worker') return true;
  if (NON_WORKER_DAG_ROLES.has(role)) return false;
  return cand.signals?.stage === 'stage:work' && subscriptionTargetsStageWork(sub);
}

function buildCycleAlertText(repo, cycle, itemsByNumber) {
  const numsText = cycle.numbers.map((n) => `#${n}`).join(' <-> ');
  const edgeLines = cycle.edges.map((e) => {
    const item = itemsByNumber.get(e.issue);
    const title = item?.title ? ` (${item.title})` : '';
    return `- #${e.issue}${title} blocked_by #${e.blockedBy}`;
  });
  return {
    title: `[DAG 循环依赖告警] ${repo} (${numsText})`,
    text: [
      `[DAG 循环依赖告警] 仓库 ${repo} 检测到循环依赖，相关任务已暂停自动派发:`,
      `涉及 Issue: ${numsText}`,
      ...edgeLines,
      '建议: 请在 GitHub 解除上述循环 blocked_by 依赖边，下一同步周期将自动恢复 DAG Ready Queue 派发。',
    ].join('\n'),
  };
}

function buildInflightDependencyAlertText(repo, item, blockedByOpen, activeUnits = []) {
  const blockersText = blockedByOpen
    .map((b) => `#${b.number}${b.title ? ` (${b.title})` : ''}`)
    .join(', ');
  const unitInfo = activeUnits.length > 0 ? ` | 执行中: ${activeUnits.join(', ')}` : '';
  return {
    title: `[DAG 在途依赖变更告警] ${repo} #${item.number}`,
    text: [
      `[DAG 在途依赖变更告警] Issue ${repo} #${item.number}${unitInfo}`,
      `标题: ${item.title || `#${item.number}`}`,
      `新增未满足前置依赖 (blocked_by): ${blockersText}`,
      '处理策略: 已按安全约定保留当前运行中 Worker 与工作树不强杀，请人工决策是否继续或暂停。',
      ...(item.html_url ? [`链接: ${item.html_url}`] : []),
    ].join('\n'),
  };
}

function buildPrMisplacedWorkAlertText(repo, item, detection, linkedIssueNumbers = []) {
  const prNum = Number(item.number);
  const reasons = [];
  if (detection.hasStageWorkLabel) {
    reasons.push('标签 `stage:work`');
  }
  if (detection.misplacedWakeMarkers.length > 0) {
    const wakeTags = Array.from(
      new Set(
        detection.misplacedWakeMarkers.map((m) => `<!-- wake:${m.agentId}:${m.delivery} -->`)
      )
    );
    reasons.push(`未消费唤醒标记 ${wakeTags.join(', ')}`);
  }

  const linkedText =
    linkedIssueNumbers.length > 0
      ? linkedIssueNumbers.map((n) => `#${n}`).join(', ')
      : '未识别到（请检查 PR 正文 Closes/Fixes/Resolves #N 或标题 (#N)）';
  const targetIssueLabel =
    linkedIssueNumbers.length > 0 ? `关联 Issue #${linkedIssueNumbers[0]}` : '对应关联 Issue';
  const remediation = `请将 \`stage:work\` 与返工标记移至${targetIssueLabel}，并移除 PR #${prNum} 上的 \`stage:work\``;

  return {
    title: `[PR 错贴告警] ${repo} PR #${prNum}`,
    text: [
      `[PR 错贴告警] PR ${repo} #${prNum} 检测到错贴的工作流标记（未命中任何启用的 PR Worker 订阅，已拒绝静默丢弃或隐式转发）`,
      `PR 标题: ${item.title || `#${prNum}`}`,
      `错贴内容: ${reasons.join(' | ')}`,
      `关联 Issue: ${linkedText}`,
      `修复指引: ${remediation}（任务生命周期标签与返工唤醒一律以关联 Issue 为唯一真相源，PR 仅承载评审正文）。`,
      ...(item.html_url ? [`链接: ${item.html_url}`] : []),
    ].join('\n'),
  };
}

async function emitControlDependencyAlert(
  db,
  cfg,
  subs,
  {
    repo,
    kind,
    alertKey,
    anchorItem = null,
    alertTitle,
    alertText,
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    extra = {},
  }
) {
  console.warn(`[dag] ${alertTitle}: ${alertText.replace(/\n+/g, ' | ')}`);

  const controlSub =
    subs.find((s) => s.role === 'control') ||
    (cfg.subscriptions || []).find(
      (s) => s.enabled !== false && s.repo === repo && s.role === 'control'
    ) ||
    null;

  let slackStatus = '';
  let slackChannelId = '';
  let slackThreadId = '';
  let slackMessageId = '';
  let splitApplied = false;
  let originThreadId = '';
  let splitNoticeMessageId = '';
  let controlDispatchStatus = '';

  if (
    controlSub?.humanChannel?.enabled &&
    controlSub.humanChannel.notifyOnEscalation !== false &&
    controlSub.humanChannel.channelId
  ) {
    const anchorNumber = Number(anchorItem?.number || 0);
    const escDedupKey = `esc:dag:${controlSub.id}:${alertKey}`;
    const resolvedIssueNumber =
      anchorNumber > 0
        ? anchorNumber
        : Number(extra?.number) > 0
          ? Math.trunc(Number(extra.number))
          : 0;
    const anchor =
      resolvedIssueNumber > 0
        ? resolveTaskThreadAnchor(db, {
            item: anchorItem,
            repo,
            number: resolvedIssueNumber,
            subscriptionId: controlSub.id,
            provider: controlSub.humanChannel.provider,
            channelId: controlSub.humanChannel.channelId,
          })
        : null;
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey,
      subscriptionId: controlSub.id,
      repo,
      number: resolvedIssueNumber,
      stage: kind,
      eventMarker: alertKey,
      channelId: controlSub.humanChannel.channelId,
      threadId: anchor?.thread_id || '',
      nowMs,
    });
    if (claimedEsc) {
      let committedPrimary = false;
      try {
        const sentRes = await sendControlDecisionNotification(db, cfg, {
          subscription: controlSub,
          channelId: controlSub.humanChannel.channelId,
          anchor,
          repo,
          issueNumber: resolvedIssueNumber,
          item: anchorItem,
          stage: kind,
          allowSplit: resolvedIssueNumber > 0,
          text: alertText,
          nowMs,
          fetchFn,
          secretsPath,
          onPrimarySent: (primaryRes, meta) => {
            committedPrimary = true;
            slackStatus = 'sent';
            slackChannelId = primaryRes.channelId || controlSub.humanChannel.channelId;
            slackThreadId = String(
              meta?.finalThreadId ||
                primaryRes.anchoredThreadId ||
                primaryRes.threadId ||
                primaryRes.messageId ||
                ''
            ).trim();
            slackMessageId = primaryRes.messageId || '';
            splitApplied = Boolean(meta?.splitApplied);
            originThreadId = String(meta?.originThreadId || '').trim();
            db.updateEscalationPushStatus(
              escDedupKey,
              'sent',
              {
                channelId: slackChannelId,
                threadId: slackThreadId,
                messageId: slackMessageId,
              },
              nowMs
            );
          },
        });
        if (!committedPrimary) {
          slackStatus = 'sent';
          slackChannelId = sentRes.channelId || controlSub.humanChannel.channelId;
          slackThreadId = String(
            sentRes.finalThreadId || sentRes.anchoredThreadId || sentRes.threadId || sentRes.messageId || ''
          ).trim();
          slackMessageId = sentRes.messageId || '';
          splitApplied = Boolean(sentRes.splitApplied);
          originThreadId = String(sentRes.originThreadId || '').trim();
          db.updateEscalationPushStatus(
            escDedupKey,
            'sent',
            {
              channelId: slackChannelId,
              threadId: slackThreadId,
              messageId: slackMessageId,
            },
            nowMs
          );
        }
        splitNoticeMessageId = String(sentRes.splitNoticeMessageId || '').trim();
      } catch (err) {
        if (!committedPrimary) {
          slackStatus = 'failed';
          db.updateEscalationPushStatus(
            escDedupKey,
            'failed',
            { detail: String(err?.message || err || 'DAG Control alert send failed') },
            nowMs
          );
        }
      }
    }
  }

  if (controlSub && cfg.dispatchEnabled === true && anchorItem) {
    const ctrlSignals = extractItemSignals(anchorItem, db.listRepoEvents(repo, anchorItem.number), nowMs);
    const ctrlTargets = selectDispatchTargets(db, controlSub, anchorItem, ctrlSignals, {
      nowMs,
      force: true,
    }).targets;
    const ctrlTarget = ctrlTargets[0];
    if (ctrlTarget && ctrlTarget.status === 'ready') {
      const ctrlEventKey = `dag:control:${controlSub.id}:${alertKey}`;
      const ctrlPrompt = buildDispatchPrompt({
        subscription: controlSub,
        item: anchorItem,
        signals: ctrlSignals,
        slot: 'default',
        unit: ctrlTarget.unit || controlSub.unit,
        triggerReason: kind,
        eventKey: ctrlEventKey,
        summary: alertText,
      });
      const ctrlRes = await executeDispatchTarget(db, cfg, {
        subscription: controlSub,
        target: ctrlTarget,
        item: anchorItem,
        signals: ctrlSignals,
        triggerReason: kind,
        eventKey: ctrlEventKey,
        promptOverride: ctrlPrompt,
        ignoreCooldown: true,
        trackOccupancy: false,
        scheduleRetry: false,
        nowMs,
        execFn,
        notifyFn,
      });
      controlDispatchStatus = ctrlRes.status || '';
    }
  }

  if (typeof notifyFn === 'function') {
    try {
      await notifyFn(alertTitle, alertText);
    } catch {
      // notify failure must not abort tick
    }
  } else if (cfg?.notifyDesktop !== false && !execFn && !process.env.NODE_TEST_CONTEXT) {
    await sendDesktopNotification(alertTitle, alertText);
  }

  return {
    subscriptionId: controlSub?.id || '',
    repo,
    kind,
    alertKey,
    title: alertTitle,
    message: alertText,
    status: slackStatus || controlDispatchStatus || 'recorded',
    ...(slackChannelId ? { channelId: slackChannelId } : {}),
    ...(slackThreadId ? { threadId: slackThreadId } : {}),
    ...(slackMessageId ? { messageId: slackMessageId } : {}),
    ...(splitApplied ? { splitApplied: true, originThreadId } : {}),
    ...(splitNoticeMessageId ? { splitNoticeMessageId } : {}),
    ...extra,
  };
}

async function handleClaimLeaseIdentityMismatch(
  db,
  cfg,
  {
    repo,
    sub,
    target,
    item,
    res,
    eventKey,
    allRepoItems = [],
    itemsByNumber = null,
    signalsByNumber = new Map(),
    subs = null,
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    fetchFn,
    secretsPath = '',
    identityAlerts = null,
  } = {}
) {
  const blockNum = Number(item.number);
  const effectiveSubs = Array.isArray(subs)
    ? subs
    : (cfg?.subscriptions || []).filter((s) => s && s.enabled !== false && s.repo === repo);
  const itemList = Array.isArray(allRepoItems) && allRepoItems.length > 0 ? allRepoItems : [item];
  const itemMap =
    itemsByNumber instanceof Map
      ? itemsByNumber
      : new Map(itemList.map((it) => [Number(it.number), it]));

  await recordGithubIdentityMismatches(
    db,
    cfg,
    repo,
    [
      {
        dedupKey: `factory_lease:${repo}#${blockNum}:${target?.slot || 'default'}:${res.claimNonce || eventKey}`,
        repo,
        number: blockNum,
        kind: item.kind === 'pr' ? 'pr' : 'issue',
        actionType: 'factory_lease',
        entityUid: String(res.claimNonce || eventKey),
        slot: String(target?.slot || 'default'),
        unit: String(target?.unit || sub?.unit || ''),
        role: String(sub?.role || ''),
        subscriptionId: String(sub?.id || ''),
        accountId: String(res.accountId || ''),
        expectedLogin: String(res.expectedLogin || ''),
        actualLogin: String(res.actualLogin || ''),
      },
    ],
    {
      allRepoItems: itemList,
      itemsByNumber: itemMap,
      signalsByNumber,
      nowMs,
      execFn,
      secretsPath,
      onAlert: async ({ mismatch, anchorItem, alertTitle, alertText }) => {
        const entry = await emitControlDependencyAlert(db, cfg, effectiveSubs, {
          repo,
          kind: 'github_identity_mismatch',
          alertKey: mismatch.dedupKey,
          anchorItem,
          alertTitle,
          alertText,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          secretsPath,
          extra: {
            number: mismatch.number,
            actionType: mismatch.actionType,
            accountId: mismatch.accountId,
            expectedLogin: mismatch.expectedLogin,
            actualLogin: mismatch.actualLogin,
            unit: mismatch.unit,
            role: mismatch.role,
          },
        });
        if (Array.isArray(identityAlerts)) {
          identityAlerts.push(entry);
        }
        return entry;
      },
    }
  );
  return blockNum;
}

async function handleReworkCircuitBreak(
  db,
  cfg,
  subs,
  {
    repoConfig,
    sub,
    item,
    signals,
    transition,
    allRepoItems = [],
    itemsByNumber = null,
    signalsByNumber = new Map(),
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    fetchFn,
    secretsPath = '',
    circuitBreaks = [],
    circuitBreakEscalations = [],
  } = {}
) {
  const repo = item.repo;
  const num = Number(item.number);
  const unit = String(sub.unit || sub.role || 'Worker').trim();

  db.releaseOccupancy({ subscriptionId: sub.id, repo, number: num });
  db.upsertSubscriptionItem(
    sub.id,
    repo,
    num,
    {
      pending_dispatch: 0,
      last_dispatch_action: 'rework_limit_exceeded',
      increment_unread: 1,
    },
    nowMs
  );
  db.supersedeLeaseWatchdog({ repo, number: num, subscriptionId: sub.id }, nowMs);

  const { claimed } = recordReworkCircuitBreak(db, sub, item, transition, nowMs);
  if (!claimed) {
    return null;
  }

  let scopedAccount = null;
  let accountResolveError = '';
  try {
    scopedAccount = resolveScopedGithubAccountStrict(cfg, {
      repo: repoConfig,
      subscription: sub,
    });
  } catch (err) {
    accountResolveError = String(err?.message || err || 'scoped github account resolution failed').trim();
    console.warn(
      `[rework-circuit-breaker] failed to resolve scoped GitHub account for ${repo}#${num} (${sub.id}):`,
      accountResolveError
    );
  }

  const ghOpts = {
    cfg,
    secretsPath,
    ...(scopedAccount?.id ? { accountId: scopedAccount.id } : {}),
    ...(execFn ? { execFn } : {}),
  };

  let labelUpdateOk = false;
  let labelUpdateError = accountResolveError;
  if (!accountResolveError) {
    try {
      await updateGithubItemLabels(repo, num, {
        addLabels: ['stage:blocked'],
        removeLabels: STAGE_LABELS_TO_CLEAR_ON_BLOCK,
        ...ghOpts,
      });
      labelUpdateOk = true;
    } catch (err) {
      labelUpdateError = String(err?.message || err || 'gh label update failed').trim();
      console.warn(
        `[rework-circuit-breaker] failed to add stage:blocked label on ${repo}#${num} (${sub.id}):`,
        labelUpdateError
      );
    }
  }

  const { savedItem, updatedSignals } = markItemBlockedLocally(db, item, signals, nowMs);
  if (itemsByNumber instanceof Map) {
    itemsByNumber.set(num, savedItem);
  }
  const idx = allRepoItems.findIndex((it) => Number(it.number) === num);
  if (idx >= 0) {
    allRepoItems[idx] = savedItem;
  }
  signalsByNumber.set(num, updatedSignals);

  if (labelUpdateOk) {
    db.setLabelEpoch(
      sub.id,
      repo,
      num,
      'circuit_break_blocked',
      { isActive: true, epoch: transition.epoch },
      nowMs
    );
  }

  const kindLabel = item.kind === 'pr' ? 'PR' : 'Issue';
  const alertTitle = `[返工熔断告警] ${repo} #${num}`;
  const alertLines = [
    `[返工熔断告警] ${kindLabel} ${repo} #${num} 已触发 maxRework 硬熔断`,
    `标题: ${item.title || `#${num}`}`,
    `角色/订阅: ${unit} (${sub.id})`,
    `原因: rework_limit_exceeded（返工 ${transition.reworkCount} 次 > 上限 ${transition.maxRework} 次, epoch=e${transition.epoch}），已停止自动派发并${labelUpdateOk ? '标记 stage:blocked' : '在本地标记阻塞（远端标签同步失败，请人工检查）'}。`,
    `恢复说明: 请人工定位根因并处理后，执行 "task release-slot --repo ${repo} --number ${num} --reset-rework"（或移除 stage:blocked 并切回目标 stage 标签）以重新入队。`,
  ];
  if (labelUpdateError) {
    alertLines.push(`标签告警: ${labelUpdateError}`);
  }
  if (item.html_url) {
    alertLines.push(`链接: ${item.html_url}`);
  }
  const alertText = alertLines.join('\n');

  let commentPosted = false;
  let commentError = '';
  if (!accountResolveError) {
    const commentBody = [
      `【Factory 熔断器】${unit} 返工轮次达到上限（\`reworkCount=${transition.reworkCount} > maxRework=${transition.maxRework}\`, \`epoch=e${transition.epoch}\`），已触发 \`rework_limit_exceeded\` 硬熔断并转入 \`stage:blocked\`，等待人工介入。`,
      '',
      '- **触发事件**: `' + transition.eventKey + '`',
      '- **恢复步骤**: 请先核查历次 `rc:*` 归因标签或需求拆分粒度并解决阻塞；处理完毕后执行 `task release-slot --repo ' + repo + ' --number ' + num + ' --reset-rework`（或移除 `stage:blocked` 并切换回目标 `stage:*` 标签）即可恢复自动调度。',
      ...(labelUpdateError ? [`- **标签同步告警**: \`${labelUpdateError}\``] : []),
    ].join('\n');
    try {
      await postGitHubComment(repo, num, commentBody, ghOpts);
      commentPosted = true;
    } catch (err) {
      commentError = String(err?.message || err || 'gh comment failed').trim();
      console.warn(
        `[rework-circuit-breaker] failed to post circuit-break comment on ${repo}#${num} (${sub.id}):`,
        commentError
      );
    }
  }

  db.updateDispatchStatus(
    transition.eventKey,
    'circuit_broken',
    {
      detail: labelUpdateError
        ? `返工熔断 (${transition.reworkCount}/${transition.maxRework}); stage:blocked 远端补打失败: ${labelUpdateError}`
        : `返工熔断 (${transition.reworkCount}/${transition.maxRework}); 已补打 stage:blocked`,
      nextRetryAt: 0,
      promptPreview: alertText,
    },
    nowMs
  );

  const alertEntry = await emitControlDependencyAlert(db, cfg, subs, {
    repo,
    kind: 'rework_limit_exceeded',
    alertKey: `rework:${sub.id}:${repo}#${num}:e${transition.epoch}`,
    anchorItem: savedItem,
    alertTitle,
    alertText,
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    extra: {
      number: num,
      subscriptionId: sub.id,
      unit,
      epoch: transition.epoch,
      reworkCount: transition.reworkCount,
      maxRework: transition.maxRework,
      eventKey: transition.eventKey,
      labelUpdateOk,
      ...(labelUpdateError ? { labelUpdateError } : {}),
      commentPosted,
      ...(commentError ? { commentError } : {}),
    },
  });
  circuitBreakEscalations.push(alertEntry);

  const resultEntry = {
    subscriptionId: sub.id,
    repo,
    number: num,
    unit,
    epoch: transition.epoch,
    reworkCount: transition.reworkCount,
    maxRework: transition.maxRework,
    reason: transition.reason,
    eventKey: transition.eventKey,
    status: 'circuit_broken',
    labelUpdateOk,
    ...(labelUpdateError ? { labelUpdateError } : {}),
    commentPosted,
    ...(commentError ? { commentError } : {}),
  };
  circuitBreaks.push(resultEntry);
  return resultEntry;
}

/**
 * Process all subscriptions for one repo against synced Layer 1 items/events,
 * returning dispatch results. Works identically in daemon ticks and unit/integration tests.
 */
export async function evaluateAndDispatchRepo(
  db,
  cfg,
  repoConfig,
  {
    authLogin = '',
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    fetchFn,
    secretsPath = '',
    localConversations = [],
    livenessGraceMs = undefined,
    maxLeaseRetries = undefined,
    instanceId = '',
  } = {}
) {
  const repo = repoConfig.repo;
  const subs = (cfg.subscriptions || []).filter((s) => s.enabled !== false && s.repo === repo);
  if (subs.length === 0) {
    return {
      repo,
      dispatched: [],
      skipped: [],
      escalations: [],
      progressUpdates: [],
      watchdog: [],
      circuitBreaks: [],
      dependencyAlerts: [],
      prMisplacedWorkAlerts: [],
      deferredByDependency: [],
      deferredByPriorityBarrier: [],
    };
  }

  // Reap expired local occupancies first
  db.reapExpiredOccupancy(nowMs);

  const maxRetries = resolveLeaseMaxRetries(cfg, repoConfig, maxLeaseRetries);
  const resolvedInstanceId = resolveSidecarInstanceId(db, instanceId);
  const claimTtlMinutes = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45));
  const effectiveGraceMs = resolveLivenessGraceMs(cfg, livenessGraceMs);
  const convById = new Map();
  for (const c of Array.isArray(localConversations) ? localConversations : []) {
    const id = String(c?.id || c?.conversationId || '').trim();
    if (id) convById.set(id, c);
  }
  const observations =
    convById.size > 0
      ? pruneLivenessObservations(db.getKv(LIVENESS_OBSERVATIONS_KV, {}), nowMs)
      : null;

  const allRepoItems = db.listRepoItems({ repo, limit: 300 });
  const itemsByNumber = new Map(allRepoItems.map((it) => [Number(it.number), it]));
  const eventsByNumber = new Map();
  const signalsByNumber = new Map();

  for (const item of allRepoItems) {
    const events = db.listRepoEvents(repo, item.number);
    eventsByNumber.set(item.number, events);
    signalsByNumber.set(item.number, extractItemSignals(item, events, nowMs));
  }

  const identityAlerts = [];
  const identityAudit = await enforceGithubIdentityAudit(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    subs,
    nowMs,
    execFn,
    secretsPath,
    onAlert: async ({ mismatch, anchorItem, alertTitle, alertText }) => {
      const entry = await emitControlDependencyAlert(db, cfg, subs, {
        repo,
        kind: 'github_identity_mismatch',
        alertKey: mismatch.dedupKey,
        anchorItem,
        alertTitle,
        alertText,
        nowMs,
        execFn,
        notifyFn,
        fetchFn,
        secretsPath,
        extra: {
          number: mismatch.number,
          actionType: mismatch.actionType,
          accountId: mismatch.accountId,
          expectedLogin: mismatch.expectedLogin,
          actualLogin: mismatch.actualLogin,
          unit: mismatch.unit,
          role: mismatch.role,
        },
      });
      identityAlerts.push(entry);
      return entry;
    },
  });
  for (const it of allRepoItems) {
    itemsByNumber.set(Number(it.number), it);
  }
  const blockedIdentityNumbers = new Set(identityAudit.blockedNumbers);
  const storedMismatches = (db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {})[repo] || {};
  for (const entry of Object.values(storedMismatches)) {
    const num = Number(entry?.number || 0);
    const current = itemsByNumber.get(num);
    if (num > 0 && entry?.blocked !== false && current?.stage === 'stage:blocked') {
      blockedIdentityNumbers.add(num);
    }
  }

  const dag = evaluateRepoDagFromDb(db, repo, allRepoItems);
  const activeOccupanciesForRepo = db.listActiveOccupancy({ repo, nowMs });
  const activeOccupancyByNumber = new Map();
  for (const occ of activeOccupanciesForRepo) {
    const num = Number(occ.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    const list = activeOccupancyByNumber.get(num) || [];
    list.push(occ);
    activeOccupancyByNumber.set(num, list);
  }
  const activeOccupancyNumbers = new Set(activeOccupancyByNumber.keys());

  const subsForEval = subs.map((sub) => ({
    ...sub,
    rules: {
      ...sub.rules,
      allowSelfWakeMarkers:
        repoConfig.allowSelfWakeMarkers !== false && sub.rules?.allowSelfWakeMarkers !== false,
    },
  }));
  const matchingLeaseSubsByNumber = new Map();
  for (const item of allRepoItems) {
    if (item.state !== 'open') continue;
    const matched = subsForEval.filter(
      (s) => s.rules?.respectLeases !== false && matchesLabelCompoundRule(item, s.rules)
    );
    if (matched.length > 0) {
      matchingLeaseSubsByNumber.set(item.number, matched);
    }
  }

  const dispatched = [];
  const candidates = [];
  const watchdogTasks = [];
  const circuitBreaks = [];
  const circuitBreakEscalations = [];

  for (const subForEval of subsForEval) {
    const sub = subForEval;
    const existingQueuedLogs = db
      .listQueuedBusyDispatches(sub.id, 100)
      .filter((l) => l.repo === repo);
    const queuedByNumber = new Map();
    for (const ql of existingQueuedLogs) {
      const list = queuedByNumber.get(ql.number) || [];
      list.push(ql);
      queuedByNumber.set(ql.number, list);
    }

    for (const item of allRepoItems) {
      const events = eventsByNumber.get(item.number) || [];
      const signals = signalsByNumber.get(item.number) || {};
      const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
      const cbBlocked = db.getLabelEpoch(sub.id, repo, item.number, 'circuit_break_blocked');
      if (Boolean(cbBlocked?.is_active) && !itemLabels.has('stage:blocked')) {
        resetReworkCounter(db, {
          subscriptionId: sub.id,
          repo,
          number: item.number,
          nowMs,
        });
      }

      const transition = evaluateLabelTransition(db, subForEval, item, nowMs, {
        commitEnter: false,
      });

      if (transition.circuitBroken) {
        await handleReworkCircuitBreak(db, cfg, subsForEval, {
          repoConfig,
          sub: subForEval,
          item,
          signals,
          transition,
          allRepoItems,
          itemsByNumber,
          signalsByNumber,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          secretsPath,
          circuitBreaks,
          circuitBreakEscalations,
        });
        continue;
      }

      if (transition.exited || item.state !== 'open') {
        // Task left stage or closed: free worker occupancy immediately!
        db.releaseOccupancy({ subscriptionId: sub.id, repo, number: item.number });
        db.upsertSubscriptionItem(sub.id, repo, item.number, { pending_dispatch: 0 }, nowMs);
        db.supersedeLeaseWatchdog({ repo, number: item.number, subscriptionId: sub.id }, nowMs);
        continue;
      }

      if (transition.active && transition.eventKey) {
        const currentEpochLog = db.getDispatchByEventKey(transition.eventKey);
        if (currentEpochLog?.status === 'circuit_broken') {
          continue;
        }
      }

      if (transition.triggered) {
        candidates.push({
          subscription: subForEval,
          item,
          signals,
          triggerReason: transition.reason,
          baseEventKey: transition.eventKey,
          isLabelTransition: true,
          transitionEpoch: transition.epoch,
          summary:
            transition.reason === 'stage_enter' || transition.reason === 'stage_reentry'
              ? ''
              : `${signals.stage || 'rule'} matched (${transition.reason})`,
        });
      } else if (matchesLabelCompoundRule(item, subForEval.rules)) {
        if (queuedByNumber.has(item.number)) {
          // Re-attempt previously queued_busy slots when workers free up
          for (const ql of queuedByNumber.get(item.number)) {
            candidates.push({
              subscription: subForEval,
              item,
              signals,
              triggerReason: ql.rule_reason || 'queued_retry',
              baseEventKey: ql.event_key,
              slotOverride: ql.slot,
              exactEventKey: ql.event_key,
              summary: `Retrying queued task (${signals.stage || 'rule'})`,
            });
          }
        } else if (subForEval.rules?.respectLeases !== false) {
          const matchingSubs = matchingLeaseSubsByNumber.get(item.number) || [subForEval];
          for (const expiredLease of signals.expiredLeases || []) {
            const slot = String(expiredLease.slot || 'default').trim() || 'default';
            if (signals.activeLeases?.[slot]) continue;
            if (!subscriptionMatchesLease(subForEval, expiredLease, matchingSubs)) continue;
            watchdogTasks.push({
              sub: subForEval,
              item,
              signals,
              lease: expiredLease,
              slot,
              reason: 'lease_expired',
            });
          }

          if (convById.size > 0 && observations) {
            const activeForSub = {};
            for (const [slot, activeLease] of Object.entries(signals.activeLeases || {})) {
              if (subscriptionMatchesLease(subForEval, activeLease, matchingSubs)) {
                activeForSub[slot] = activeLease;
              }
            }
            if (Object.keys(activeForSub).length > 0) {
              const stalledList = detectStalledActiveLeasesForItem(
                db,
                subForEval,
                item,
                { ...signals, activeLeases: activeForSub },
                events,
                allRepoItems,
                convById,
                observations,
                { nowMs, graceMs: effectiveGraceMs }
              );
              for (const stalled of stalledList) {
                watchdogTasks.push({
                  sub: subForEval,
                  item,
                  signals,
                  lease: stalled.lease,
                  slot: stalled.slot,
                  reason: 'session_dead',
                  conv: stalled.conv,
                  dispatchLog: stalled.dispatchLog,
                });
              }
            }
          }
        }
      }

      // Check explicit <!-- wake:<agentId>:<delivery> --> and @mention events
      const selfLogins = new Set();
      const subSelfLogin = resolveScopedLoginCached(db, cfg, {
        repo: repoConfig,
        subscription: subForEval,
        defaultAuthLogin: authLogin,
      });
      if (subSelfLogin) selfLogins.add(subSelfLogin);
      for (const member of subForEval.poolMembers || []) {
        if (!member || member.enabled === false) continue;
        const memberLogin = resolveScopedLoginCached(db, cfg, {
          repo: repoConfig,
          subscription: subForEval,
          member,
          defaultAuthLogin: authLogin,
        });
        if (memberLogin) selfLogins.add(memberLogin);
      }
      const reworkBaseRow = db.getLabelEpoch(
        subForEval.id,
        repo,
        item.number,
        'stage_rule_rework_base'
      );
      const evTriggers = evaluateEventTriggers(subForEval, item, events, {
        selfLogin: Array.from(selfLogins),
        minCreatedAtMs: Number(reworkBaseRow?.last_transition_at || 0),
      });
      for (const trig of evTriggers) {
        if (db.hasProcessedDispatchForPrefix(trig.eventKey)) {
          continue;
        }
        candidates.push({
          subscription: subForEval,
          item,
          signals,
          triggerReason: trig.kind === 'wake_marker' ? `wake:${trig.agentId}:${trig.delivery}` : `mention:@${trig.mentionHandle}`,
          baseEventKey: trig.eventKey,
          summary: trig.summary,
        });
      }
    }
  }

  if (observations) {
    db.setKv(LIVENESS_OBSERVATIONS_KV, observations, nowMs);
  }

  // DAG Ready-Queue gating & optional strictPriorityBarrier BEFORE priority sorting
  const deferredByDependency = [];
  const deferredByPriorityBarrier = [];
  const readyCandidates = [];

  for (const cand of candidates) {
    const candRole = String(cand.subscription?.role || '').trim().toLowerCase();
    if (candRole !== 'control' && blockedIdentityNumbers.has(Number(cand.item.number))) {
      continue;
    }
    if (isWorkCandidateForDagGate(cand)) {
      const depMeta = dag.metaByNumber.get(Number(cand.item.number)) || {
        dependencyState: 'ready',
        blockedByOpen: [],
      };
      if (depMeta.dependencyState !== 'ready') {
        deferredByDependency.push({
          subscriptionId: cand.subscription.id,
          repo,
          number: cand.item.number,
          dependencyState: depMeta.dependencyState,
          blockedByOpen: depMeta.blockedByOpen,
        });
        continue;
      }
    }
    readyCandidates.push(cand);
  }

  const strictBarrierEnabled = resolveStrictPriorityBarrier(cfg, repoConfig);
  const barrierRank = strictBarrierEnabled
    ? computeStrictPriorityBarrierRank(allRepoItems, dag.metaByNumber, activeOccupancyNumbers)
    : null;

  const dispatchCandidates = [];
  for (const cand of readyCandidates) {
    if (
      strictBarrierEnabled &&
      barrierRank !== null &&
      isWorkCandidateForDagGate(cand) &&
      getPriorityRank(cand.item) > barrierRank
    ) {
      deferredByPriorityBarrier.push({
        subscriptionId: cand.subscription.id,
        repo,
        number: cand.item.number,
        priorityRank: getPriorityRank(cand.item),
        barrierRank,
      });
      continue;
    }
    dispatchCandidates.push(cand);
  }

  // Sort globally by P0 > P1 > P2 > P3 then oldest updated first
  const sorted = sortCandidatesByPriority(dispatchCandidates);

  for (const cand of sorted) {
    if (cfg.dispatchEnabled !== true) {
      // Auto-dispatch disabled: record unread awareness only without firing agentapi
      db.upsertSubscriptionItem(
        cand.subscription.id,
        cand.item.repo,
        cand.item.number,
        {
          pending_dispatch: 1,
          last_dispatch_action: `${cand.triggerReason} (paused)`,
        },
        nowMs
      );
      continue;
    }

    const freshItem = db.getRepoItem(repo, cand.item.number) || cand.item;
    const freshSignals = signalsByNumber.get(cand.item.number) || cand.signals;
    if (!matchesAssigneeRule(freshItem, cand.subscription.rules)) {
      continue;
    }

    const { targets } = selectDispatchTargets(
      db,
      cand.subscription,
      freshItem,
      freshSignals,
      {
        nowMs,
        slotOverride: cand.slotOverride || '',
      }
    );

    const multiSlot = targets.length > 1;
    let shouldCommitEpoch = false;
    for (const target of targets) {
      const evKey =
        cand.exactEventKey ||
        buildSlotEventKey(cand.baseEventKey, target.slot, multiSlot);
      const useReadback = shouldUseClaimReadback(cand.subscription, target);
      const res = await executeDispatchTarget(db, cfg, {
        subscription: cand.subscription,
        target,
        item: freshItem,
        signals: freshSignals,
        triggerReason: cand.triggerReason,
        eventKey: evKey,
        summary: cand.summary,
        secretsPath,
        beforeDispatch: async ({ subscription: subArg, target: targetArg, item: itemArg, nowMs: ts }) => {
          const scopedAuth = await verifyTargetScopedGithubAuth(db, cfg, {
            repo,
            subscription: subArg,
            target: targetArg,
            secretsPath,
            execFn,
            nowMs: ts,
          });
          if (!scopedAuth.ok) {
            return scopedAuth;
          }
          if (!useReadback) {
            return { ok: true };
          }
          const claimRes = await claimAndVerifyLeaseWithReadback(db, {
            subscription: subArg,
            target: targetArg,
            item: itemArg,
            authLogin: scopedAuth.accountId ? scopedAuth.expectedLogin : authLogin,
            accountId: scopedAuth.accountId,
            expectedLogin: scopedAuth.expectedLogin,
            cfg,
            secretsPath,
            instanceId: resolvedInstanceId,
            ttlMinutes: claimTtlMinutes,
            nowMs: ts,
            execFn,
          });
          if (claimRes.refreshedSignals) {
            signalsByNumber.set(cand.item.number, claimRes.refreshedSignals);
          }
          return claimRes;
        },
        onDispatchAbort: useReadback
          ? async (claimRes, { reason, nowMs: ts }) => {
              await releaseClaimedLeaseOnAbort(db, claimRes, { reason, nowMs: ts, execFn });
              const latestEvents = db.listRepoEvents(repo, cand.item.number);
              const latestItem = db.getRepoItem(repo, cand.item.number) || freshItem;
              signalsByNumber.set(
                cand.item.number,
                extractItemSignals(latestItem, latestEvents, ts)
              );
            }
          : null,
        nowMs,
        execFn,
        notifyFn,
      });
      if (res.code === 'github_account_auth_failed') {
        console.warn(
          `[github-auth] failed closed for ${repo}#${cand.item.number} (${res.accountId || res.unit}): ${res.reason || res.detail || res.code}`
        );
      } else if (res.code === 'github_identity_mismatch') {
        const blockNum = await handleClaimLeaseIdentityMismatch(db, cfg, {
          repo,
          sub: cand.subscription,
          target,
          item: freshItem,
          res,
          eventKey: evKey,
          allRepoItems,
          itemsByNumber,
          signalsByNumber,
          subs: subsForEval,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          secretsPath,
          identityAlerts,
        });
        blockedIdentityNumbers.add(blockNum);
      }
      if (
        res.dispatched === true ||
        Boolean(res.deliveryId) ||
        res.status === 'sent' ||
        res.status === 'notified' ||
        res.status === 'pending_pane' ||
        res.status === 'queued_busy' ||
        res.status === 'unconfirmed' ||
        res.status === 'already_processed' ||
        (res.status === 'failed' && Number(res.nextRetryAt || 0) > 0)
      ) {
        shouldCommitEpoch = true;
      }
      dispatched.push({
        subscriptionId: cand.subscription.id,
        repo,
        number: cand.item.number,
        ...res,
      });
    }
    if (cand.isLabelTransition && shouldCommitEpoch) {
      db.setLabelEpoch(
        cand.subscription.id,
        cand.item.repo,
        cand.item.number,
        'stage_rule',
        { isActive: true, epoch: cand.transitionEpoch },
        nowMs
      );
    }
  }

  const watchdogResults = [];
  const watchdogEscalations = [];
  const sortedWatchdogs = sortCandidatesByPriority(watchdogTasks);
  for (const task of sortedWatchdogs) {
    await handleWatchdogRecovery(db, cfg, subsForEval, {
      ...task,
      maxRetries,
      nowMs,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
      dispatched,
      watchdogResults,
      watchdogEscalations,
    });
  }

  const dependencyAlerts = [];
  const activeDagAlertKeys = new Set();
  const dagDedupStore = db.getKv(DAG_ALERT_DEDUP_KV, {});
  const repoDedupMap =
    dagDedupStore && typeof dagDedupStore === 'object' && dagDedupStore[repo]
      ? { ...dagDedupStore[repo] }
      : {};

  // 1. Cycle detection alerts to Control
  for (const cycle of dag.cycles) {
    const alertKey = `cycle:${repo}:${cycle.signature}`;
    activeDagAlertKeys.add(alertKey);
    if (!repoDedupMap[alertKey]) {
      const anchorItem =
        cycle.numbers.map((n) => itemsByNumber.get(n)).find(Boolean) || null;
      const { title, text } = buildCycleAlertText(repo, cycle, itemsByNumber);
      const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
        repo,
        kind: 'dependency_cycle',
        alertKey,
        anchorItem,
        alertTitle: title,
        alertText: text,
        nowMs,
        execFn,
        notifyFn,
        fetchFn,
        secretsPath,
        extra: {
          numbers: cycle.numbers,
          edges: cycle.edges,
        },
      });
      repoDedupMap[alertKey] = nowMs;
      dependencyAlerts.push(alertEntry);
    }
  }

  // 2. Non-destructive warning when open blockers are dynamically added to an already-running Worker task
  for (const item of allRepoItems) {
    if (item.state !== 'open' || item.kind === 'pr') continue;
    const num = Number(item.number);
    const depMeta = dag.metaByNumber.get(num);
    if (!depMeta || depMeta.dependencyState === 'ready' || depMeta.blockedByOpen.length === 0) {
      continue;
    }
    const signals = signalsByNumber.get(num) || {};
    const leaseUnits = Object.values(signals.activeLeases || {})
      .map((l) => String(l?.unit || '').trim())
      .filter(Boolean);
    const occList = activeOccupancyByNumber.get(num) || [];
    const occUnits = occList.map((o) => String(o.unit || '').trim()).filter(Boolean);
    const isRunning = leaseUnits.length > 0 || occList.length > 0;
    if (!isRunning) continue;

    const blockerSig = depMeta.blockedByOpen.map((b) => `${b.repo}#${b.number}`).join(',');
    const alertKey = `inflight:${repo}#${num}:${blockerSig}`;
    activeDagAlertKeys.add(alertKey);
    if (!repoDedupMap[alertKey]) {
      const activeUnits = Array.from(new Set([...leaseUnits, ...occUnits]));
      const { title, text } = buildInflightDependencyAlertText(
        repo,
        item,
        depMeta.blockedByOpen,
        activeUnits
      );
      const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
        repo,
        kind: 'inflight_dependency_added',
        alertKey,
        anchorItem: item,
        alertTitle: title,
        alertText: text,
        nowMs,
        execFn,
        notifyFn,
        fetchFn,
        secretsPath,
        extra: {
          number: num,
          blockedByOpen: depMeta.blockedByOpen,
          activeUnits,
        },
      });
      repoDedupMap[alertKey] = nowMs;
      dependencyAlerts.push(alertEntry);
    }
  }

  // Prune cleared DAG alerts so a resolved cycle or dependency re-alerts if re-introduced later
  let dedupChanged = dependencyAlerts.length > 0;
  for (const existingKey of Object.keys(repoDedupMap)) {
    if (!activeDagAlertKeys.has(existingKey)) {
      delete repoDedupMap[existingKey];
      dedupChanged = true;
    }
  }
  if (dedupChanged) {
    db.setKv(
      DAG_ALERT_DEDUP_KV,
      {
        ...(dagDedupStore && typeof dagDedupStore === 'object' ? dagDedupStore : {}),
        [repo]: repoDedupMap,
      },
      nowMs
    );
  }

  // 3. Fail-loud alert when open PR carries stage:work or wake:worker/wake:coder with no matching PR worker subscription
  const prMisplacedWorkAlerts = [];
  const activePrMisplacedKeys = new Set();
  const prMisplacedDedupStore = db.getKv(PR_MISPLACED_WORK_ALERT_DEDUP_KV, {});
  const repoPrMisplacedDedupMap =
    prMisplacedDedupStore &&
    typeof prMisplacedDedupStore === 'object' &&
    prMisplacedDedupStore[repo]
      ? { ...prMisplacedDedupStore[repo] }
      : {};

  for (const item of allRepoItems) {
    if (item.state !== 'open' || item.kind !== 'pr') continue;
    const num = Number(item.number);
    const events = eventsByNumber.get(num) || [];
    const detection = detectMisplacedPrWorkSignals(item, events, subsForEval, {
      isWakeConsumed: (ev, marker) =>
        subsForEval.some((s) =>
          db.hasProcessedDispatchForPrefix(
            `wake:${s.id}:${repo}#${num}:${ev.event_uid}:${marker.agentId}:${marker.delivery}`
          )
        ),
    });
    if (!detection) continue;

    for (const key of detection.activeKeys) {
      activePrMisplacedKeys.add(key);
    }

    const unalertedKeys = detection.activeKeys.filter((key) => !repoPrMisplacedDedupMap[key]);
    if (unalertedKeys.length === 0) continue;

    const linkedIssueNumbers = extractLinkedIssueNumbers(item);
    const fingerprint = createHash('sha256')
      .update([...unalertedKeys].sort().join('|'), 'utf8')
      .digest('hex')
      .slice(0, 12);
    const alertKey = `pr_misplaced_work:${repo}#${num}:${fingerprint}`;
    const { title, text } = buildPrMisplacedWorkAlertText(
      repo,
      item,
      detection,
      linkedIssueNumbers
    );

    const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
      repo,
      kind: 'pr_misplaced_work',
      alertKey,
      anchorItem: item,
      alertTitle: title,
      alertText: text,
      nowMs,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
      extra: {
        number: num,
        prNumber: num,
        hasStageWorkLabel: detection.hasStageWorkLabel,
        wakeMarkers: detection.misplacedWakeMarkers,
        linkedIssueNumbers,
        fingerprint,
      },
    });

    for (const key of unalertedKeys) {
      repoPrMisplacedDedupMap[key] = nowMs;
    }
    prMisplacedWorkAlerts.push(alertEntry);
  }

  let prMisplacedDedupChanged = prMisplacedWorkAlerts.length > 0;
  for (const existingKey of Object.keys(repoPrMisplacedDedupMap)) {
    if (!activePrMisplacedKeys.has(existingKey)) {
      delete repoPrMisplacedDedupMap[existingKey];
      prMisplacedDedupChanged = true;
    }
  }
  if (prMisplacedDedupChanged) {
    db.setKv(
      PR_MISPLACED_WORK_ALERT_DEDUP_KV,
      {
        ...(prMisplacedDedupStore && typeof prMisplacedDedupStore === 'object'
          ? prMisplacedDedupStore
          : {}),
        [repo]: repoPrMisplacedDedupMap,
      },
      nowMs
    );
  }

  const escalations = await pushControlEscalationsForRepo(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    nowMs,
    fetchFn,
    secretsPath,
  });

  const combinedEscalations = [
    ...escalations,
    ...watchdogEscalations,
    ...circuitBreakEscalations,
    ...dependencyAlerts,
    ...prMisplacedWorkAlerts,
    ...identityAlerts,
  ];

  const progressUpdates = await syncControlProgressCardsForRepo(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    escalations: combinedEscalations,
    nowMs,
    fetchFn,
    secretsPath,
  });

  return {
    repo,
    dispatched,
    escalations: combinedEscalations,
    progressUpdates,
    watchdog: watchdogResults,
    circuitBreaks,
    dependencySummary: dag.summary,
    dependencyAlerts,
    prMisplacedWorkAlerts,
    identityMismatches: identityAudit.mismatches,
    identityAlerts,
    deferredByDependency,
    deferredByPriorityBarrier,
  };
}

/**
 * Re-attempt failed dispatches whose backoff timer has elapsed.
 */
export async function processDueRetries(
  db,
  cfg,
  {
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    fetchFn,
    authLogin = '',
    instanceId = '',
    secretsPath = '',
  } = {}
) {
  if (cfg.dispatchEnabled !== true) return [];
  const due = db.listPendingRetries(nowMs, 15);
  const results = [];
  const resolvedInstanceId = resolveSidecarInstanceId(db, instanceId);
  const claimTtlMinutes = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45));
  let mismatchStore = db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {};

  for (const row of due) {
    if (String(row.event_key || '').startsWith('ch:') || Number(row.number || 0) <= 0) {
      continue;
    }
    const sub = (cfg.subscriptions || []).find((s) => s.id === row.subscription_id && s.enabled !== false);
    const item = db.getRepoItem(row.repo, row.number);
    if (!sub || !item || item.state !== 'open' || !matchesAssigneeRule(item, sub.rules)) {
      db.updateDispatchStatus(row.event_key, 'skipped', { detail: 'Retry skipped (closed, disabled, or outside territory)', nextRetryAt: 0 }, nowMs);
      continue;
    }
    const subRole = String(sub.role || '').trim().toLowerCase();
    const repoMismatches = mismatchStore[row.repo] && typeof mismatchStore[row.repo] === 'object'
      ? Object.values(mismatchStore[row.repo])
      : [];
    const itemIdentityBlocked =
      subRole !== 'control' &&
      item.stage === 'stage:blocked' &&
      repoMismatches.some((m) => Number(m?.number) === Number(item.number) && m?.blocked !== false);
    if (itemIdentityBlocked) {
      db.updateDispatchStatus(
        row.event_key,
        'skipped',
        { detail: 'Retry skipped (blocked by github_identity_mismatch)', nextRetryAt: 0 },
        nowMs
      );
      continue;
    }
    const events = db.listRepoEvents(row.repo, row.number);
    const signals = extractItemSignals(item, events, nowMs);
    if (isWorkCandidateForDagGate({ subscription: sub, item, signals })) {
      const dag = evaluateRepoDagFromDb(db, row.repo);
      const depMeta = dag.metaByNumber.get(Number(item.number));
      if (depMeta && depMeta.dependencyState !== 'ready') {
        continue;
      }
    }
    const { targets } = selectDispatchTargets(db, sub, item, signals, {
      nowMs,
      slotOverride: row.slot,
      force: false,
    });
    const target = targets[0];
    if (!target) continue;

    const useReadback = shouldUseClaimReadback(sub, target);
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals,
      triggerReason: row.rule_reason || 'retry',
      eventKey: row.event_key,
      ignoreCooldown: true,
      secretsPath,
      beforeDispatch: async ({ subscription: subArg, target: targetArg, item: itemArg, nowMs: ts }) => {
        const scopedAuth = await verifyTargetScopedGithubAuth(db, cfg, {
          repo: row.repo,
          subscription: subArg,
          target: targetArg,
          secretsPath,
          execFn,
          nowMs: ts,
        });
        if (!scopedAuth.ok) {
          return scopedAuth;
        }
        if (!useReadback) {
          return { ok: true };
        }
        return claimAndVerifyLeaseWithReadback(db, {
          subscription: subArg,
          target: targetArg,
          item: itemArg,
          authLogin: scopedAuth.accountId ? scopedAuth.expectedLogin : authLogin,
          accountId: scopedAuth.accountId,
          expectedLogin: scopedAuth.expectedLogin,
          cfg,
          secretsPath,
          instanceId: resolvedInstanceId,
          ttlMinutes: claimTtlMinutes,
          nowMs: ts,
          execFn,
        });
      },
      onDispatchAbort: useReadback
        ? (claimRes, { reason, nowMs: ts }) =>
            releaseClaimedLeaseOnAbort(db, claimRes, { reason, nowMs: ts, execFn })
        : null,
      nowMs,
      execFn,
      notifyFn,
    });
    if (res.code === 'github_account_auth_failed') {
      console.warn(
        `[github-auth] failed closed on retry for ${row.repo}#${row.number} (${res.accountId || target.unit}): ${res.reason || res.detail || res.code}`
      );
    } else if (res.code === 'github_identity_mismatch') {
      await handleClaimLeaseIdentityMismatch(db, cfg, {
        repo: row.repo,
        sub,
        target,
        item,
        res,
        eventKey: row.event_key,
        signalsByNumber: new Map([[Number(item.number), signals]]),
        nowMs,
        execFn,
        notifyFn,
        fetchFn,
        secretsPath,
      });
      mismatchStore = db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {};
    }
    results.push({ eventKey: row.event_key, repo: row.repo, number: row.number, ...res });
  }

  return results;
}

async function notifyProjectSyncWarning(
  db,
  cfg,
  repoConfig,
  warningInfo,
  { execFn = null, notifyFn = null, fetchFn, secretsPath = '' } = {}
) {
  const repo = String(repoConfig?.repo || warningInfo?.repo || '').trim();
  const warningText = String(warningInfo?.warning || '').trim();
  if (!repo || !warningText) return;

  const alertTitle = `[GitHub Projects 同步告警] ${repo}`;
  const controlSub =
    (cfg?.subscriptions || []).find(
      (s) => s.enabled !== false && s.repo === repo && s.role === 'control'
    ) || null;

  if (
    controlSub?.humanChannel?.enabled &&
    controlSub.humanChannel.notifyOnEscalation !== false &&
    controlSub.humanChannel.channelId
  ) {
    try {
      await sendControlChannelMessage(db, cfg, {
        subscriptionId: controlSub.id,
        channelId: controlSub.humanChannel.channelId,
        repo,
        source: 'project_sync_warning',
        text: warningText,
        fetchFn,
        secretsPath,
      });
    } catch {
      // Channel warning failure must never block dispatch or polling
    }
  }

  if (typeof notifyFn === 'function') {
    try {
      await notifyFn(alertTitle, warningText);
    } catch {
      // notify failure must not abort tick
    }
  } else if (cfg?.notifyDesktop !== false && !execFn && !process.env.NODE_TEST_CONTEXT) {
    try {
      await sendDesktopNotification(alertTitle, warningText);
    } catch {
      // desktop notify failure must not abort tick
    }
  }
}

function collectBoundRepoConversationIds(cfg, repoSlug) {
  const controlIds = [];
  const perRoleIds = [];
  const poolMemberIds = [];
  const seen = new Set();
  const pushUnique = (target, rawId) => {
    const convId = normalizeConversationId(rawId);
    if (!convId || seen.has(convId)) return;
    seen.add(convId);
    target.push(convId);
  };

  for (const sub of cfg?.subscriptions || []) {
    if (!sub || sub.enabled === false || sub.repo !== repoSlug) continue;
    const mode = String(sub.routeMode || '').trim();
    if (mode === 'pool') {
      for (const member of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (!member || member.enabled === false || member.windowMode === 'ephemeral') continue;
        pushUnique(poolMemberIds, member.conversationId);
      }
      continue;
    }
    if (mode === 'ephemeral' || mode === 'notify-only') continue;
    if (mode === 'per-role' || sub.role === 'control') {
      pushUnique(sub.role === 'control' ? controlIds : perRoleIds, sub.conversationId);
    }
  }

  return [...controlIds, ...perRoleIds, ...poolMemberIds];
}

async function backfillMissingRepoHostProjectIds(
  cfg,
  {
    enabledRepos = [],
    localConversations = undefined,
    localConversationsFetched = false,
    hostAdapter = null,
    env = process.env,
    fetchFn,
    configPath = '',
  } = {}
) {
  const pendingTargets = [];
  for (const repoCfg of enabledRepos) {
    if (!repoCfg || String(repoCfg.hostProjectId || '').trim()) continue;
    const boundConvIds = collectBoundRepoConversationIds(cfg, repoCfg.repo);
    if (boundConvIds.length > 0) {
      pendingTargets.push({ repoCfg, boundConvIds });
    }
  }
  const initialSnapshot = Array.isArray(localConversations) ? localConversations : [];
  if (pendingTargets.length === 0) {
    return {
      sessionsSnapshot: initialSnapshot,
      backfilled: [],
      effectiveProjectIdByRepo: new Map(),
    };
  }

  let sessionsSnapshot = initialSnapshot;
  const hasSnapshot =
    localConversationsFetched === true ||
    (Array.isArray(localConversations) && localConversations.length > 0);

  if (!hasSnapshot) {
    let effectiveAdapter = hostAdapter;
    if (!effectiveAdapter) {
      try {
        effectiveAdapter = resolveActiveHostAdapter(env);
      } catch {
        effectiveAdapter = null;
      }
    }
    const canProbeApi =
      effectiveAdapter?.capabilities?.livenessProbe === 'api' &&
      typeof effectiveAdapter?.listSessions === 'function' &&
      (typeof effectiveAdapter?.isActiveInEnv !== 'function' || effectiveAdapter.isActiveInEnv(env));
    if (canProbeApi) {
      try {
        const res = await effectiveAdapter.listSessions({
          background: true,
          pageSize: 100,
          timeoutMs: 1500,
          env,
          ...(fetchFn ? { fetchFn } : {}),
        });
        if (res?.available && Array.isArray(res.sessions)) {
          sessionsSnapshot = res.sessions;
        }
      } catch {
        // Non-fatal: retry on next tick
      }
    }
  }

  if (sessionsSnapshot.length === 0) {
    return {
      sessionsSnapshot,
      backfilled: [],
      effectiveProjectIdByRepo: new Map(),
    };
  }

  const projectIdByConvId = new Map();
  for (const sess of sessionsSnapshot) {
    const id = normalizeConversationId(sess?.id || sess?.conversationId || '');
    const projId = String(sess?.projectId || '').trim();
    if (id && projId && !projectIdByConvId.has(id)) {
      projectIdByConvId.set(id, projId);
    }
  }

  const backfilled = [];
  const effectiveProjectIdByRepo = new Map();
  for (const { repoCfg, boundConvIds } of pendingTargets) {
    if (String(repoCfg.hostProjectId || '').trim()) continue;
    let matchedProjectId = '';
    let matchedConvId = '';
    for (const convId of boundConvIds) {
      const projId = projectIdByConvId.get(convId);
      if (projId) {
        matchedProjectId = projId;
        matchedConvId = convId;
        break;
      }
    }
    if (!matchedProjectId) continue;

    const persisted = await persistRepoHostProjectId(repoCfg.repo, matchedProjectId, {
      configPath,
      onlyIfEmpty: true,
    });
    if (persisted) {
      effectiveProjectIdByRepo.set(repoCfg.repo, matchedProjectId);
      backfilled.push({
        repo: repoCfg.repo,
        conversationId: matchedConvId,
        hostProjectId: matchedProjectId,
        persisted,
      });
    }
  }

  return { sessionsSnapshot, backfilled, effectiveProjectIdByRepo };
}

/**
 * Full orchestrator cycle used by the Sidecar daemon:
 * 1. Check gh auth (cached);
 * 2. Sync each enabled repo once via ETag-aware poller;
 * 3. Evaluate & dispatch across all isolated subscriptions;
 * 4. Incrementally mirror enabled GitHub Projects v2 boards (one-way, hash-deduped, non-blocking);
 * 5. Process due failed retries;
 * 6. Poll control channels (unless includeChannels=false);
 * 7. Update sidecar_heartbeat KV.
 */
export async function runTickOnce(
  db,
  cfg,
  {
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    skipSync = false,
    skipProjectSync = false,
    includeChannels = true,
    fetchFn,
    secretsPath = '',
    localConversations = undefined,
    localConversationsFetched = false,
    hostAdapter = null,
    env = process.env,
    configPath = '',
    livenessGraceMs = undefined,
    maxLeaseRetries = undefined,
    projectScopeBackoffMs = undefined,
    projectRateLimitBackoffMs = undefined,
  } = {}
) {
  const enabledRepos = (cfg.repos || []).filter((r) => r.enabled !== false);
  const backfillRes = await backfillMissingRepoHostProjectIds(cfg, {
    enabledRepos,
    localConversations,
    localConversationsFetched,
    hostAdapter,
    env,
    fetchFn,
    configPath,
  });
  const effectiveLocalConversations = backfillRes.sessionsSnapshot;
  const hasUnboundRepo =
    enabledRepos.length === 0 ||
    enabledRepos.some((r) => !String(r?.githubAccountId || '').trim());
  const auth = hasUnboundRepo
    ? await resolveAuthCached(db, { nowMs, execFn })
    : { ok: true, login: '', name: '', error: '' };
  const syncResults = [];
  const dispatchResults = [];
  const projectSyncResults = [];
  let lastError = '';
  let anyScopedAuthFailed = false;

  if (!auth.ok && hasUnboundRepo) {
    lastError = auth.error || 'GitHub CLI not authenticated';
  }

  for (const rawRepoCfg of enabledRepos) {
    const backfilledProjectId = backfillRes.effectiveProjectIdByRepo.get(rawRepoCfg.repo);
    const repoCfg = backfilledProjectId
      ? { ...rawRepoCfg, hostProjectId: backfilledProjectId }
      : rawRepoCfg;
    let repoAccount = null;
    let repoAuthOk = auth.ok;
    let repoAuthLogin = auth.login || '';
    let repoScopedError = '';
    let repoScopedCode = '';

    try {
      repoAccount = resolveScopedGithubAccountStrict(cfg, { repo: repoCfg });
    } catch (err) {
      const norm = normalizeScopedGithubAuthError(err);
      repoAuthOk = false;
      repoAuthLogin = '';
      repoScopedError = norm.message;
      repoScopedCode = 'github_account_auth_failed';
      anyScopedAuthFailed = true;
    }

    if (repoAccount) {
      const scopedAuth = await checkGhAuth({
        db,
        cfg,
        secretsPath,
        accountId: repoAccount.id,
        ...(execFn ? { execFn } : {}),
        nowMs,
      });
      if (scopedAuth.ok) {
        repoAuthOk = true;
        repoAuthLogin = scopedAuth.login || repoAccount.login || '';
      } else {
        repoAuthOk = false;
        repoAuthLogin = '';
        repoScopedError =
          scopedAuth.error || `GitHub account "${repoAccount.id}" authentication failed`;
        repoScopedCode = 'github_account_auth_failed';
        anyScopedAuthFailed = true;
      }
    }

    if (!repoAuthOk && repoScopedError) {
      db.upsertRepoSyncState(
        repoCfg.repo,
        {
          last_error: repoScopedError,
          last_error_transient: 0,
        },
        nowMs
      );
      syncResults.push({
        repo: repoCfg.repo,
        accountId: repoAccount?.id || String(repoCfg.githubAccountId || ''),
        code: repoScopedCode || 'github_account_auth_failed',
        error: repoScopedError,
      });
      if (!lastError) {
        lastError = `${repoCfg.repo}: ${repoScopedError}`;
      }
      console.warn(`[github-auth] ${repoCfg.repo}: ${repoScopedError}`);
    } else if (!skipSync && repoAuthOk) {
      const sRes = await syncRepo(db, repoCfg, {
        authLogin: repoAuthLogin,
        cfg,
        secretsPath,
        ...(repoAccount ? { accountId: repoAccount.id } : {}),
        nowMs,
        ...(execFn ? { execFn } : {}),
      });
      syncResults.push(sRes);
      if (sRes.code === 'github_account_auth_failed') {
        anyScopedAuthFailed = true;
      }
      if (sRes.error && !lastError) {
        lastError = `${repoCfg.repo}: ${sRes.error}`;
      }
    }

    const dRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      authLogin: repoAuthLogin || auth.login || '',
      nowMs,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
      localConversations: effectiveLocalConversations,
      livenessGraceMs,
      maxLeaseRetries,
    });
    dispatchResults.push(...dRes.dispatched);
    const failedScopedDispatch = dRes.dispatched.find(
      (d) => d.code === 'github_account_auth_failed'
    );
    if (failedScopedDispatch) {
      anyScopedAuthFailed = true;
      if (!lastError) {
        lastError = `${repoCfg.repo}: ${failedScopedDispatch.reason || failedScopedDispatch.code}`;
      }
    }

    if (
      !skipProjectSync &&
      repoAuthOk &&
      repoCfg.githubProject?.enabled &&
      repoCfg.githubProject?.projectId
    ) {
      try {
        const pRes = await syncRepoGithubProject(db, repoCfg, {
          cfg,
          secretsPath,
          ...(repoAccount ? { accountId: repoAccount.id } : {}),
          nowMs,
          ...(execFn ? { execFn } : {}),
          ...(projectScopeBackoffMs !== undefined ? { scopeBackoffMs: projectScopeBackoffMs } : {}),
          ...(projectRateLimitBackoffMs !== undefined
            ? { rateLimitBackoffMs: projectRateLimitBackoffMs }
            : {}),
          onWarning: async (warningInfo) => {
            await notifyProjectSyncWarning(db, cfg, repoCfg, warningInfo, {
              execFn,
              notifyFn,
              fetchFn,
              secretsPath,
            });
          },
        });
        projectSyncResults.push(pRes);
      } catch (projErr) {
        const projCode =
          projErr?.code === 'github_account_auth_failed' ||
          projErr?.code === 'GITHUB_ACCOUNT_NOT_FOUND'
            ? 'github_account_auth_failed'
            : '';
        if (projCode) anyScopedAuthFailed = true;
        projectSyncResults.push({
          ok: false,
          skipped: false,
          repo: repoCfg.repo,
          ...(projCode ? { code: projCode } : {}),
          error: String(projErr?.message || projErr || 'GitHub Project sync failed'),
          warned: false,
          warning: '',
        });
      }
    }
  }

  const retryResults = await processDueRetries(db, cfg, {
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    authLogin: auth.login,
    secretsPath,
  });
  for (const r of retryResults) {
    if (r?.code === 'github_account_auth_failed') {
      anyScopedAuthFailed = true;
      if (!lastError) {
        lastError = `${r.repo || 'retry'}: ${r.reason || r.code}`;
      }
    }
  }
  const channelResults =
    includeChannels === false
      ? []
      : await pollControlChannels(db, cfg, {
          nowMs,
          fetchFn,
          execFn,
          notifyFn,
          secretsPath,
        });

  let sessionCleanup = {
    skipped: true,
    reason: 'not_run',
    mode: cfg?.ephemeralSessionCleanup || DEFAULT_EPHEMERAL_SESSION_CLEANUP,
    capability: 'none',
    processed: 0,
    cleanedCount: 0,
    notFoundCount: 0,
    busyCount: 0,
    unsupportedCount: 0,
    errorCount: 0,
    results: [],
  };
  try {
    sessionCleanup = await cleanupFinishedEphemeralSessions(db, cfg, {
      nowMs,
      hostAdapter,
      localConversations: effectiveLocalConversations,
      env,
      fetchFn,
      execFn,
    });
  } catch (cleanupErr) {
    console.warn(
      '[session-cleanup] unexpected error:',
      cleanupErr?.message || String(cleanupErr || 'unknown error')
    );
    sessionCleanup = {
      ...sessionCleanup,
      skipped: false,
      reason: 'error',
      errorCount: 1,
      error: String(cleanupErr?.message || cleanupErr || 'unknown error'),
    };
  }

  const activeOccupancies = db.listActiveOccupancy({ nowMs }).length;
  const effectiveAuthOk = (hasUnboundRepo ? auth.ok : true) && !anyScopedAuthFailed;

  db.setKv(
    'sidecar_heartbeat',
    {
      pid: process.pid,
      running: true,
      status: effectiveAuthOk ? (lastError ? 'degraded' : 'ok') : 'auth_error',
      dispatchEnabled: Boolean(cfg.dispatchEnabled),
      authLogin: auth.login || '',
      lastTickAt: nowMs,
      syncedRepos: enabledRepos.map((r) => r.repo),
      activeOccupancies,
      lastError,
      updatedAt: nowMs,
    },
    nowMs
  );

  return {
    auth,
    syncResults,
    dispatchResults,
    projectSyncResults,
    retryResults,
    channelResults,
    activeOccupancies,
    backfilledHostProjectIds: backfillRes.backfilled,
    sessionCleanup,
    lastError,
  };
}

function trimEphemeralCleanupStore(store, maxEntries = MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES) {
  const entries = Object.entries(store || {}).filter(([, val]) => val && typeof val === 'object');
  if (entries.length <= maxEntries) return Object.fromEntries(entries);
  entries.sort((a, b) => Number(b[1]?.cleanedAt || 0) - Number(a[1]?.cleanedAt || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function isItemTerminalForSubscription(item, sub) {
  if (!item) return false;
  const labels = new Set(normalizeLabels(item.labels ?? item.labels_json));
  if (
    item.state !== 'open' ||
    Boolean(item.is_merged) ||
    item.stage === 'stage:done' ||
    labels.has('stage:done')
  ) {
    return true;
  }
  if (!sub || sub.enabled === false) {
    return true;
  }
  return !matchesLabelCompoundRule(item, sub.rules);
}

function computeEphemeralDeleteFinishedAtMs(db, entry, item) {
  const epochRow =
    entry?.subscriptionId && entry?.repo && Number(entry?.number) > 0
      ? db.getLabelEpoch(entry.subscriptionId, entry.repo, entry.number, 'stage_rule')
      : null;
  const labelExitedAtMs =
    epochRow &&
    !Number(epochRow.is_active) &&
    Number(epochRow.last_transition_at || 0) >= Number(entry?.updatedAt || 0)
      ? Number(epochRow.last_transition_at)
      : 0;
  // Never let post-closure item.updated_at_ms refreshes (e.g. comments or label edits on a closed issue)
  // override a known stage-exit timestamp.
  if (labelExitedAtMs > 0) {
    return Math.max(Number(entry?.updatedAt || 0), labelExitedAtMs);
  }
  return Math.max(Number(entry?.updatedAt || 0), Number(item?.updated_at_ms || 0));
}

/**
 * Snapshot pre-cutoff historical terminal ephemeral sessions into `kv_store` when entering
 * `delete` mode so later `item.updated_at_ms` bumps on old issues cannot re-qualify them.
 */
export function syncEphemeralDeleteBaseline(
  db,
  cfg,
  {
    nowMs = Date.now(),
    cutoffMs = 0,
    includeCutoffEquality = false,
    persist = true,
    ignoreStored = false,
  } = {}
) {
  let mode;
  try {
    mode = normalizeEphemeralSessionCleanup(cfg?.ephemeralSessionCleanup, {
      fallback: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
    });
  } catch {
    mode = DEFAULT_EPHEMERAL_SESSION_CLEANUP;
  }

  if (mode !== 'delete') {
    if (persist && db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null)) {
      db.setKv(EPHEMERAL_DELETE_CUTOFF_KV, null, nowMs);
    }
    return { cutoffMs: 0, baselineIds: [] };
  }

  const configuredUpdatedAt = Number(cutoffMs || cfg?.ephemeralSessionCleanupUpdatedAt || 0);
  const stored = db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null);
  let deleteCutoffMs = 0;
  if (Number.isFinite(configuredUpdatedAt) && configuredUpdatedAt > 0) {
    deleteCutoffMs = Math.floor(configuredUpdatedAt);
  } else {
    const storedTs = Number(stored?.cutoffMs || 0);
    deleteCutoffMs =
      Number.isFinite(storedTs) && storedTs > 0 ? Math.floor(storedTs) : Math.floor(nowMs);
  }

  if (
    !ignoreStored &&
    stored &&
    Number(stored.cutoffMs || 0) === deleteCutoffMs &&
    Array.isArray(stored.baselineIds)
  ) {
    return {
      cutoffMs: deleteCutoffMs,
      baselineIds: stored.baselineIds.map((id) => normalizeConversationId(id)).filter(Boolean),
    };
  }

  const subById = new Map((cfg?.subscriptions || []).filter(Boolean).map((s) => [s.id, s]));
  const rawSessions =
    typeof db.listEphemeralDispatchSessions === 'function'
      ? db.listEphemeralDispatchSessions({ limit: 2000 })
      : [];
  const baselineIds = [];
  const seen = new Set();
  for (const entry of rawSessions) {
    const sessionId = normalizeConversationId(entry?.conversationId || '');
    if (!sessionId || seen.has(sessionId)) continue;
    const item = entry.repo && entry.number > 0 ? db.getRepoItem(entry.repo, entry.number) : null;
    const sub = entry.subscriptionId ? subById.get(entry.subscriptionId) || null : null;
    if (!isItemTerminalForSubscription(item, sub)) continue;
    const finishedAtMs = computeEphemeralDeleteFinishedAtMs(db, entry, item);
    const isHistorical = includeCutoffEquality
      ? finishedAtMs <= deleteCutoffMs
      : finishedAtMs < deleteCutoffMs;
    if (isHistorical) {
      seen.add(sessionId);
      baselineIds.push(sessionId);
      if (baselineIds.length >= MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES) break;
    }
  }

  if (persist) {
    db.setKv(
      EPHEMERAL_DELETE_CUTOFF_KV,
      { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds },
      nowMs
    );
  }
  return { cutoffMs: deleteCutoffMs, baselineIds };
}

/**
 * Safely archive or delete finished ephemeral sessions at the end of a Sidecar tick or on demand.
 */
export async function cleanupFinishedEphemeralSessions(
  db,
  cfg,
  {
    nowMs = Date.now(),
    hostAdapter = null,
    localConversations = undefined,
    env = process.env,
    fetchFn,
    execFn = null,
    timeoutMs = 5000,
    maxPerTick = DEFAULT_EPHEMERAL_CLEANUP_BATCH,
    repo = '',
    mode: explicitMode = undefined,
    dryRun = false,
  } = {}
) {
  const rawRepo = String(repo || '').trim();
  let scopedSlug = '';
  if (rawRepo) {
    scopedSlug = normalizeRepoSlug(rawRepo);
    if (!scopedSlug) {
      throw new Error(`Invalid repository slug: ${rawRepo}`);
    }
  }

  let mode;
  if (explicitMode !== undefined) {
    const cleanExplicit = String(explicitMode ?? '').trim().toLowerCase();
    if (cleanExplicit !== 'archive' && cleanExplicit !== 'delete') {
      throw new Error(
        `Invalid cleanup mode "${explicitMode}" (must be one of: archive, delete)`
      );
    }
    mode = cleanExplicit;
  } else {
    try {
      mode = normalizeEphemeralSessionCleanup(cfg?.ephemeralSessionCleanup, {
        fallback: DEFAULT_EPHEMERAL_SESSION_CLEANUP,
      });
    } catch {
      mode = DEFAULT_EPHEMERAL_SESSION_CLEANUP;
    }
  }

  const baseSummary = {
    ok: true,
    dryRun: Boolean(dryRun),
    skipped: false,
    reason: '',
    mode,
    repo: scopedSlug,
    host: '',
    capability: 'none',
    candidateCount: 0,
    excludedCount: 0,
    protectedCount: 0,
    activeTaskCount: 0,
    baselineProtectedCount: 0,
    alreadyCleanedCount: 0,
    candidates: [],
    processed: 0,
    cleanedCount: 0,
    notFoundCount: 0,
    busyCount: 0,
    unsupportedCount: 0,
    errorCount: 0,
    results: [],
  };

  if (!dryRun && explicitMode === undefined && mode !== 'delete' && db.getKv(EPHEMERAL_DELETE_CUTOFF_KV, null)) {
    db.setKv(EPHEMERAL_DELETE_CUTOFF_KV, null, nowMs);
  }

  if (mode === 'keep') {
    return { ...baseSummary, skipped: true, reason: 'keep_policy' };
  }

  let adapter = hostAdapter;
  if (!adapter) {
    try {
      adapter = resolveActiveHostAdapter(env);
    } catch {
      adapter = null;
    }
  }
  const capability = adapter?.capabilities?.sessionCleanup || 'none';
  baseSummary.host = adapter?.id || '';
  baseSummary.capability = capability;

  if (!adapter || capability === 'none') {
    return { ...baseSummary, ok: false, skipped: true, reason: 'unsupported_host', capability };
  }

  if (!hostAdapter && typeof adapter.isActiveInEnv === 'function' && !adapter.isActiveInEnv(env)) {
    return { ...baseSummary, ok: false, skipped: true, reason: 'host_inactive', capability };
  }

  if (mode === 'delete' && (capability !== 'archive-and-delete' || typeof adapter.deleteSession !== 'function')) {
    console.warn(
      `[session-cleanup] host "${adapter.id}" does not support deleteSession (capability=${capability}); skipping auto-delete`
    );
    return {
      ...baseSummary,
      ok: false,
      skipped: true,
      reason: 'unsupported_delete',
      capability,
      unsupportedCount: 1,
    };
  }

  if (mode === 'archive' && typeof adapter.archiveSession !== 'function') {
    console.warn(
      `[session-cleanup] host "${adapter.id}" does not support archiveSession (capability=${capability}); skipping auto-archive`
    );
    return {
      ...baseSummary,
      ok: false,
      skipped: true,
      reason: 'unsupported_archive',
      capability,
      unsupportedCount: 1,
    };
  }

  const isPolicyDelete = cfg?.ephemeralSessionCleanup === 'delete';
  let deleteCutoffMs = 0;
  let baselineSet = new Set();
  let baselineChanged = false;
  if (mode === 'delete') {
    const baselineCfg = isPolicyDelete
      ? cfg
      : {
          ...cfg,
          ephemeralSessionCleanup: 'delete',
          ephemeralSessionCleanupUpdatedAt: nowMs,
        };
    const baseline = syncEphemeralDeleteBaseline(db, baselineCfg, {
      nowMs,
      ...(isPolicyDelete ? {} : { cutoffMs: nowMs, includeCutoffEquality: true, ignoreStored: true }),
      persist: !dryRun && isPolicyDelete,
    });
    deleteCutoffMs = baseline.cutoffMs;
    baselineSet = new Set(baseline.baselineIds);
  }

  const rawSessions =
    typeof db.listEphemeralDispatchSessions === 'function'
      ? db.listEphemeralDispatchSessions({ ...(scopedSlug ? { repo: scopedSlug } : {}), limit: 500 })
      : [];
  if (rawSessions.length === 0) {
    return { ...baseSummary, skipped: !dryRun, reason: 'no_candidates', capability };
  }

  const protectedIds = collectProtectedSessionIds(db, cfg, { nowMs });
  const subById = new Map((cfg?.subscriptions || []).filter(Boolean).map((s) => [s.id, s]));
  const convById = new Map();
  for (const conv of Array.isArray(localConversations) ? localConversations : []) {
    const id = normalizeConversationId(conv?.id || conv?.conversationId || '');
    if (id) convById.set(id, conv);
  }

  const prevCleanupStore = db.getKv(EPHEMERAL_CLEANUP_LOG_KV, {});
  const cleanupStore =
    prevCleanupStore && typeof prevCleanupStore === 'object' && !Array.isArray(prevCleanupStore)
      ? { ...prevCleanupStore }
      : {};
  let storeChanged = false;

  const candidates = [];
  let excludedCount = 0;
  let protectedCount = 0;
  let activeTaskCount = 0;
  let baselineProtectedCount = 0;
  let alreadyCleanedCount = 0;

  for (const entry of rawSessions) {
    const sessionId = normalizeConversationId(entry?.conversationId || '');
    if (!sessionId) continue;

    const prevRecord = cleanupStore[sessionId];
    if (
      prevRecord &&
      (prevRecord.status === 'deleted' ||
        prevRecord.status === 'not_found' ||
        prevRecord.status === 'archived')
    ) {
      alreadyCleanedCount += 1;
      continue;
    }

    if (protectedIds.has(sessionId)) {
      excludedCount += 1;
      protectedCount += 1;
      continue;
    }

    const item = entry.repo && entry.number > 0 ? db.getRepoItem(entry.repo, entry.number) : null;
    const sub = entry.subscriptionId ? subById.get(entry.subscriptionId) || null : null;
    if (!isItemTerminalForSubscription(item, sub)) {
      excludedCount += 1;
      activeTaskCount += 1;
      continue;
    }

    if (mode === 'delete') {
      if (baselineSet.has(sessionId)) {
        excludedCount += 1;
        baselineProtectedCount += 1;
        continue;
      }
      const finishedAtMs = computeEphemeralDeleteFinishedAtMs(db, entry, item);
      const isBeforeCutoff = isPolicyDelete
        ? finishedAtMs < deleteCutoffMs
        : finishedAtMs <= deleteCutoffMs;
      if (isBeforeCutoff) {
        baselineSet.add(sessionId);
        if (!dryRun && isPolicyDelete) baselineChanged = true;
        excludedCount += 1;
        baselineProtectedCount += 1;
        continue;
      }
    }

    candidates.push({
      conversationId: sessionId,
      repo: String(entry.repo || ''),
      subscriptionId: String(entry.subscriptionId || ''),
      unit: String(entry.unit || ''),
      slot: String(entry.slot || 'default'),
      number: Number(entry.number || 0),
      updatedAt: Number(entry.updatedAt || 0),
    });
  }

  if (dryRun) {
    return {
      ...baseSummary,
      ok: true,
      dryRun: true,
      skipped: false,
      reason: candidates.length === 0 ? 'no_candidates' : '',
      candidateCount: candidates.length,
      excludedCount,
      protectedCount,
      activeTaskCount,
      baselineProtectedCount,
      alreadyCleanedCount,
      candidates,
    };
  }

  if (candidates.length === 0) {
    if (baselineChanged && mode === 'delete' && deleteCutoffMs > 0) {
      const trimmedBaseline = Array.from(baselineSet).slice(-MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES);
      db.setKv(
        EPHEMERAL_DELETE_CUTOFF_KV,
        { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds: trimmedBaseline },
        nowMs
      );
    }
    return {
      ...baseSummary,
      skipped: true,
      reason: 'no_candidates',
      excludedCount,
      protectedCount,
      activeTaskCount,
      baselineProtectedCount,
      alreadyCleanedCount,
    };
  }

  const limit = Math.max(1, Math.min(200, Math.floor(Number(maxPerTick) || DEFAULT_EPHEMERAL_CLEANUP_BATCH)));
  const batch = candidates.slice(0, limit);
  const results = [];
  let processed = 0;
  let cleanedCount = 0;
  let notFoundCount = 0;
  let busyCount = 0;
  let unsupportedCount = 0;
  let errorCount = 0;

  for (const entry of batch) {
    const sessionId = entry.conversationId;
    processed += 1;

    const snapConv = convById.get(sessionId);
    if (snapConv && isConversationRunStateBusy(snapConv.runState)) {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: 'snapshot' });
      continue;
    }

    if (typeof adapter.getSessionStatus !== 'function') {
      unsupportedCount += 1;
      console.warn(`[session-cleanup] host "${adapter.id}" missing getSessionStatus; skipping`);
      results.push({ conversationId: sessionId, status: 'unsupported', ok: false, phase: 'status' });
      break;
    }

    const statusRes = await adapter.getSessionStatus({
      sessionId,
      env,
      ...(fetchFn ? { fetchFn } : {}),
      ...(execFn ? { execFn } : {}),
      timeoutMs,
    });
    const probeStatus = String(statusRes?.status || (statusRes?.ok ? 'idle' : 'error'));
    if (probeStatus === 'busy') {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: 'status' });
      continue;
    }
    if (probeStatus === 'not_found') {
      notFoundCount += 1;
      cleanupStore[sessionId] = {
        status: 'not_found',
        mode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'not_found', ok: true, phase: 'status' });
      continue;
    }
    if (probeStatus === 'archived' && mode === 'archive') {
      cleanedCount += 1;
      cleanupStore[sessionId] = {
        status: 'archived',
        mode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'archived', ok: true, phase: 'status' });
      continue;
    }
    if (probeStatus === 'unsupported') {
      unsupportedCount += 1;
      console.warn(
        `[session-cleanup] host "${adapter.id}" getSessionStatus unsupported for ${sessionId}: ${statusRes?.error || 'unsupported'}`
      );
      results.push({
        conversationId: sessionId,
        status: 'unsupported',
        ok: false,
        phase: 'status',
        error: statusRes?.error || '',
      });
      break;
    }
    if (probeStatus === 'error' || !statusRes?.ok) {
      errorCount += 1;
      console.warn(
        `[session-cleanup] getSessionStatus failed for ${sessionId} (${adapter.id}): ${statusRes?.error || probeStatus}`
      );
      results.push({
        conversationId: sessionId,
        status: 'error',
        ok: false,
        phase: 'status',
        error: statusRes?.error || '',
      });
      continue;
    }

    const actionRes =
      mode === 'delete'
        ? await adapter.deleteSession({
            sessionId,
            env,
            ...(fetchFn ? { fetchFn } : {}),
            ...(execFn ? { execFn } : {}),
            timeoutMs,
          })
        : await adapter.archiveSession({
            sessionId,
            env,
            ...(fetchFn ? { fetchFn } : {}),
            ...(execFn ? { execFn } : {}),
            timeoutMs,
          });

    const actionStatus = String(
      actionRes?.status || (actionRes?.ok ? (mode === 'delete' ? 'deleted' : 'archived') : 'error')
    );
    if (actionStatus === 'archived' || actionStatus === 'deleted') {
      cleanedCount += 1;
      cleanupStore[sessionId] = {
        status: actionStatus,
        mode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: actionStatus, ok: true, phase: mode });
    } else if (actionStatus === 'not_found') {
      notFoundCount += 1;
      cleanupStore[sessionId] = {
        status: 'not_found',
        mode,
        repo: entry.repo,
        number: entry.number,
        cleanedAt: nowMs,
      };
      storeChanged = true;
      results.push({ conversationId: sessionId, status: 'not_found', ok: true, phase: mode });
    } else if (actionStatus === 'busy') {
      busyCount += 1;
      results.push({ conversationId: sessionId, status: 'busy', ok: false, phase: mode });
    } else if (actionStatus === 'unsupported') {
      unsupportedCount += 1;
      console.warn(
        `[session-cleanup] host "${adapter.id}" ${mode} unsupported for ${sessionId}: ${actionRes?.error || 'unsupported'}`
      );
      results.push({
        conversationId: sessionId,
        status: 'unsupported',
        ok: false,
        phase: mode,
        error: actionRes?.error || '',
      });
      break;
    } else {
      errorCount += 1;
      console.warn(
        `[session-cleanup] ${mode} failed for ${sessionId} (${adapter.id}): ${actionRes?.error || actionStatus}`
      );
      results.push({
        conversationId: sessionId,
        status: 'error',
        ok: false,
        phase: mode,
        error: actionRes?.error || '',
      });
    }
  }

  if (storeChanged) {
    db.setKv(EPHEMERAL_CLEANUP_LOG_KV, trimEphemeralCleanupStore(cleanupStore), nowMs);
  }
  if (baselineChanged && mode === 'delete' && deleteCutoffMs > 0) {
    const trimmedBaseline = Array.from(baselineSet).slice(-MAX_EPHEMERAL_CLEANUP_LOG_ENTRIES);
    db.setKv(
      EPHEMERAL_DELETE_CUTOFF_KV,
      { cutoffMs: deleteCutoffMs, updatedAt: nowMs, baselineIds: trimmedBaseline },
      nowMs
    );
  }

  return {
    ...baseSummary,
    ok: errorCount === 0 && unsupportedCount === 0,
    skipped: false,
    reason: '',
    candidateCount: candidates.length,
    excludedCount,
    protectedCount,
    activeTaskCount,
    baselineProtectedCount,
    alreadyCleanedCount,
    candidates: batch,
    processed,
    cleanedCount,
    notFoundCount,
    busyCount,
    unsupportedCount,
    errorCount,
    results,
  };
}

function resolveScopedLoginCached(
  db,
  cfg,
  { repo = null, subscription = null, member = null, defaultAuthLogin = '' } = {}
) {
  try {
    const account = resolveScopedGithubAccountStrict(cfg, { repo, subscription, member });
    if (!account) return defaultAuthLogin;
    const cached = getGhAuthCacheEntry(db, account.id);
    return String(cached?.login || account.login || '').trim();
  } catch {
    return '';
  }
}

async function verifyTargetScopedGithubAuth(
  db,
  cfg,
  { repo, subscription, target = null, secretsPath = '', execFn = null, nowMs = Date.now() } = {}
) {
  let account = null;
  try {
    account = resolveScopedGithubAccountStrict(cfg, {
      repo,
      subscription,
      member: target?.unit || null,
    });
  } catch (err) {
    const norm = normalizeScopedGithubAuthError(err);
    return {
      ok: false,
      accountId: String(err?.accountId || '').trim(),
      code: 'github_account_auth_failed',
      status: 'failed',
      reason: norm.message,
      detail: norm.message,
    };
  }
  if (!account) {
    return { ok: true, accountId: '', expectedLogin: '', account: null };
  }
  const authRes = await checkGhAuth({
    db,
    cfg,
    secretsPath,
    accountId: account.id,
    ...(execFn ? { execFn } : {}),
    nowMs,
  });
  if (!authRes.ok) {
    const msg = authRes.error || `GitHub account "${account.id}" authentication failed`;
    return {
      ok: false,
      accountId: account.id,
      code: 'github_account_auth_failed',
      status: 'failed',
      reason: msg,
      detail: msg,
    };
  }
  return {
    ok: true,
    accountId: account.id,
    expectedLogin: String(authRes.login || account.login || '').trim(),
    account,
  };
}

async function resolveAuthCached(db, { nowMs = Date.now(), execFn = null } = {}) {
  return checkGhAuth({
    db,
    nowMs,
    ...(execFn ? { execFn } : {}),
  });
}
