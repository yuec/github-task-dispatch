import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LIVENESS_GRACE_MS } from './agent-state.mjs';
import { extractLinkedIssueNumbers } from './channels/engine/anchoring.mjs';
import { resolveTaskThreadAnchor, syncControlProgressCardsForRepo } from './channels/channel-engine.mjs';
import {
  getDefaultDecisionOptions,
  pollControlChannels,
  pushControlEscalationsForRepo,
  sendControlChannelMessage,
  sendControlDecisionNotification,
} from './channels/index.mjs';
import { isEphemeralSpecialist, projectSpecialistConfig } from './ephemeral-specialist.mjs';
import {
  evaluateEphemeralSpecialistsForRepo,
  shouldDeferCandidateBySpecialist,
} from './ephemeral-specialist-runner.mjs';
import { parseSpecRevOrder } from './ephemeral-specialist-state.mjs';
import { executeDispatchTarget, sendDesktopNotification } from './dispatcher.mjs';
import {
  computeStrictPriorityBarrierRank,
  evaluateRepoDagFromDb,
  isDagDependencyGated,
  resolveItemStageValue,
  resolveStrictPriorityBarrier,
} from './dag.mjs';
import { extractItemSignals, normalizeLabels, STAGE_LABELS } from './factory-protocol.mjs';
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
import { buildLeaseTakeoverContext } from './lease-takeover.mjs';
import { resolveRepoApprovalPolicy } from './approval-mode.mjs';
import {
  DEFAULT_EPHEMERAL_SESSION_CLEANUP,
  normalizeConversationId,
  normalizeRepoSlug,
} from './config.mjs';
import { resolveActiveHostAdapter } from './hosts/index.mjs';
import { resolveScopeComponents } from './scope-key.mjs';
import {
  arbitrateSameSlotWatchdog,
  evaluateRetryRowEligibility,
  reapScopedExpiredOccupancy,
  reconcileSlotLifecycle,
  recordEffectiveSlotDispatch,
  shouldTrackDispatchOccupancy,
  skipDuplicateSameSlotCandidate,
  syncControlBlockedStageEpoch,
} from './slot-lifecycle.mjs';
import { evaluateStallAndOccupancyAlerts, resolveNoProgressAlertMs } from './stall-alerts.mjs';

function resolveOrchScope(itemOrConfig, fallbackRepo = null) {
  return (
    (itemOrConfig?.scope_key || itemOrConfig?.scopeKey ? resolveScopeComponents(itemOrConfig) : null) ||
    resolveScopeComponents(fallbackRepo) ||
    resolveScopeComponents(itemOrConfig)
  );
}
import { persistRepoHostProjectId } from './operations/session.mjs';
import {
  cleanupFinishedEphemeralSessions,
  syncEphemeralDeleteBaseline,
} from './ephemeral-cleanup.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import { classifyLeaseForSubscription, evaluateStaleCrossStageLeases } from './stale-lease-guard.mjs';
import { buildDispatchPrompt } from './prompt-builder.mjs';
import {
  DEFAULT_LEASE_MAX_RETRIES,
  DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES,
  acquireWatchdogBudgetLock,
  buildWatchdogDedupKey,
  buildWatchdogExhaustedAlert,
  buildWatchdogHandoffRelease,
  buildWatchdogInFlightEntry,
  classifyWatchdogDispatchOutcome,
  clearWatchdogDispatchOrigin,
  commitWatchdogRetryOutcome,
  hasWatchdogHandled,
  recordWatchdogDispatchOrigin,
  resolveLeaseMaxRetries,
  resolveLeaseNonce,
  resolveMaxTotalWatchdogRetries,
  resolveWatchdogBudgetState,
} from './rework-watchdog.mjs';
import {
  detectMisplacedPrWorkSignals,
  evaluateEventTriggers,
  evaluateExistingWakeDispatchPolicy,
  evaluateLabelTransition,
  getPriorityRank,
  isStageOwningSubscription,
  matchesAssigneeRule,
  matchesLabelCompoundRule,
  recordReworkCircuitBreak,
  resetReworkCounter,
  sortCandidatesByPriority,
} from './rule-engine.mjs';
import {
  buildWatchdogRecoverySummary,
  detectStalledActiveLeasesForItem,
  pruneLivenessObservations,
  resolveExplicitLivenessGraceMs,
} from './watchdog-liveness.mjs';

function buildOrchTakeoverOpts(item, repoSubs, nowMs) {
  if (!Array.isArray(repoSubs) || repoSubs.length === 0) return null;
  const ctx = buildLeaseTakeoverContext({ item, repoSubs, matchRuleFn: matchesLabelCompoundRule, classifyLeaseFn: classifyLeaseForSubscription, stageLabels: STAGE_LABELS, nowMs });
  return ctx ? { takeoverCtx: ctx } : null;
}

export {
  DEFAULT_LEASE_MAX_RETRIES,
  DEFAULT_LIVENESS_GRACE_MS,
  cleanupFinishedEphemeralSessions,
  syncEphemeralDeleteBaseline,
};
const LIVENESS_OBSERVATIONS_KV = 'lease_liveness_observations';
const DAG_ALERT_DEDUP_KV = 'dag_alert_dedup';
const PR_MISPLACED_WORK_ALERT_DEDUP_KV = 'pr_misplaced_work_alert_dedup';
const RETRY_DISPATCH_LIMIT = 15;
const RETRY_PAGE_SIZE = 15;
const RETRY_MAX_SCAN_PER_TICK = 150;
const RETRY_SCAN_CURSOR_KV = 'process_due_retries_cursor';

const SUPERSEDABLE_PENDING_STATUSES = new Set([
  'queued_busy',
  'claim_backoff',
  'unconfigured',
]);

function isPendingSupersedableRow(row) {
  if (!row) return false;
  if (SUPERSEDABLE_PENDING_STATUSES.has(row.status)) return true;
  return row.status === 'failed' && Number(row.next_retry_at || 0) > 0;
}

function persistSupersededWakeMarker(
  db,
  { subscription, item, scope, trig, reason = 'superseded_by_stage_rule', nowMs }
) {
  if (
    typeof db?.claimDispatchEvent !== 'function' ||
    typeof db?.updateDispatchStatus !== 'function'
  ) {
    return false;
  }
  const detail = `${reason}: wake_marker (${trig.agentId}:${trig.delivery}) suppressed by stage_rule`;
  const expectedReason = `wake:${trig.agentId}:${trig.delivery}`;
  const existingRows =
    typeof db?.listDispatchLogs === 'function'
      ? db
          .listDispatchLogs({
            subscriptionId: subscription.id,
            scopeKey: scope.scopeKey,
            number: item.number,
            eventKeyPrefix: trig.eventKey,
            limit: 100,
          })
          .filter(
            (row) =>
              row.event_key === trig.eventKey ||
              (row.event_key.startsWith(`${trig.eventKey}:`) &&
                (!row.rule_reason ||
                  row.rule_reason === expectedReason ||
                  (row.slot && row.event_key === `${trig.eventKey}:${row.slot}`)))
          )
      : [];
  if (existingRows.length > 0) {
    let updated = false;
    for (const row of existingRows) {
      if (!isPendingSupersedableRow(row)) continue;
      db.updateDispatchStatus(row.event_key, 'skipped', { detail, nextRetryAt: 0 }, nowMs);
      updated = true;
    }
    return updated;
  }
  const claimed = db.claimDispatchEvent({
    eventKey: trig.eventKey,
    subscriptionId: subscription.id,
    scopeKey: scope.scopeKey,
    gitHost: scope.gitHost,
    accountId: scope.accountId,
    repo: scope.repo,
    number: item.number,
    unit: String(subscription.unit || ''),
    slot: 'default',
    routeMode: String(subscription.routeMode || ''),
    ruleReason: reason,
    modelRequested: String(subscription.model || 'inherit'),
    promptPreview: String(trig.summary || ''),
    nowMs,
  });
  if (!claimed) return false;
  db.updateDispatchStatus(trig.eventKey, 'skipped', { detail, nextRetryAt: 0 }, nowMs);
  return true;
}

function buildSlotEventKey(baseEventKey, slot, multiSlot = false) {
  if (!multiSlot && (!slot || slot === 'default')) {
    return baseEventKey;
  }
  return `${baseEventKey}:${slot}`;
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
    maxTotalWatchdogRetries = DEFAULT_MAX_TOTAL_WATCHDOG_RETRIES,
    nowMs,
    execFn,
    notifyFn,
    fetchFn,
    secretsPath,
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
    dispatched,
    watchdogResults,
    watchdogEscalations,
    dispatchedSlotKeys = null,
  }
) {
  const itemScope = resolveOrchScope(item, sub);
  const repo = itemScope.repo;
  const scopeKey = itemScope.scopeKey;
  const unit = String(lease?.unit || sub.unit || '').trim() || sub.unit;
  const nonce = resolveLeaseNonce(lease);
  const dedupKey = buildWatchdogDedupKey({
    scopeKey,
    repo,
    number: item.number,
    subscriptionId: sub.id,
    unit,
    nonce,
  });
  if (hasWatchdogHandled(db, { dedupKey, scopeKey, number: item.number, subscriptionId: sub.id, slot, nonce })) {
    return;
  }
  const evKey = `watchdog:${sub.id}:${scopeKey}#${item.number}:${slot}:${nonce}:retry`;
  const budgetLock = acquireWatchdogBudgetLock(
    db,
    { scopeKey, repo, number: item.number, subscriptionId: sub.id, nonce },
    nowMs
  );
  if (!budgetLock.acquired) {
    const inFlightEntry = buildWatchdogInFlightEntry(db, {
      sub, itemScope, repo, number: item.number, slot, reason, evKey, maxRetries, maxTotalWatchdogRetries,
    });
    if (inFlightEntry) {
      dispatched.push(inFlightEntry);
      watchdogResults.push(inFlightEntry);
    }
    return;
  }

  try {
    const budgetState = resolveWatchdogBudgetState(db, {
      subscriptionId: sub.id,
      scope: itemScope,
      number: item.number,
      slot,
      nonce,
      dedupKey,
      evKey,
      maxRetries,
      maxTotalWatchdogRetries,
      nowMs,
    });
    if (budgetState.alreadyHandled) {
      return;
    }
    const { priorRetries, totalWatchdogRetries, visitExhausted, totalExhausted, attemptCtx } = budgetState;

  if (attemptCtx.isRecoveryPending || (!visitExhausted && !totalExhausted)) {
    if (!attemptCtx.isRecoveryPending && cfg.dispatchEnabled !== true) {
      db.upsertSubscriptionItem(
        sub.id,
        itemScope,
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
    const { isRecoveryPending, hasOriginRow, originRuleKey, prevEpoch, prevActive, prevWatchdog, expectedBaseEpoch, expectedBaseAt, dispatchTimestampMs, recoveryResult } = attemptCtx;
    const nextEpoch = Math.max(1, prevEpoch) + 1;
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
      totalWatchdogRetries,
      maxTotalWatchdogRetries,
    });

    let res = recoveryResult;
    let target = null;
    if (!isRecoveryPending) {
      db.releaseOccupancy({
        subscriptionId: sub.id,
        scopeKey,
        number: item.number,
        slot,
      });
      recordWatchdogDispatchOrigin(db, {
        subscriptionId: sub.id,
        scope: itemScope,
        number: item.number,
        originRuleKey,
        prevEpoch,
        prevActive,
        prevWatchdog,
        expectedBaseEpoch,
        expectedBaseAt,
      });

      const signalsForRecovery = {
        ...signals,
        activeLeases: { ...(signals?.activeLeases || {}) },
      };
      delete signalsForRecovery.activeLeases[slot];

      const { targets } = selectDispatchTargets(db, sub, item, signalsForRecovery, {
        nowMs,
        slotOverride: slot,
        repoSubs: subs,
      });
      target = targets[0];
      if (!target) {
        clearWatchdogDispatchOrigin(db, { subscriptionId: sub.id, scope: itemScope, number: item.number, originRuleKey });
        return;
      }

      const promptOverride = buildPromptWithWatchdogNotice(sub, item, signalsForRecovery, {
        slot: target.slot || slot,
        unit: target.unit || unit,
        triggerReason,
        eventKey: evKey,
        summary,
        cfg,
      });

      const useReadback = shouldUseClaimReadback(sub, target);
      res = await executeDispatchTarget(db, cfg, {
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
        env,
        hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
      });
    }

    const { postLog, inFlightClaimed, handled } = classifyWatchdogDispatchOutcome(db, evKey, res);

    let recordedTotalWatchdogRetries = totalWatchdogRetries;
    let retryCommitted = false;
    if (handled) {
      const handoff = buildWatchdogHandoffRelease({ reason, res, target, lease, number: item.number, slot, nonce, nowMs });
      if (handoff) {
        let commentRes = null;
        try {
          commentRes = await postGitHubComment(repo, item.number, handoff.body, {
            cfg, subscription: sub, member: handoff.leaseUnit, secretsPath, ...(execFn ? { execFn } : {}),
          });
        } catch (err) {
          // Best-effort GitHub release: local occupancy & watchdog retry must still proceed
          console.warn(
            `[watchdog] failed to release GitHub lease on ${repo}#${item.number} (unit=${handoff.leaseUnit}, slot=${slot}, nonce=${nonce}):`,
            err?.message || String(err || 'unknown error')
          );
        }
        if (commentRes) {
          db.upsertRepoEvents(itemScope, item.number, [handoff.buildEvent(commentRes, repo)]);
          const allSubs = (cfg?.subscriptions || subs || []).filter((s) => s && (s.scopeKey ? s.scopeKey === scopeKey : s.repo === repo));
          const refreshedSignals = extractItemSignals(item, db.listRepoEvents(itemScope, item.number, { limit: null }), nowMs, buildOrchTakeoverOpts(item, allSubs, nowMs));
          db.upsertRepoItem({ ...item, scopeKey, gitHost: itemScope.gitHost, accountId: itemScope.accountId, active_leases: refreshedSignals.activeLeases, has_human_override: refreshedSignals.hasHumanOverride }, nowMs);
        }
      }

      const effectiveDispatchTs = dispatchTimestampMs || Number(postLog?.updated_at || postLog?.created_at || 0);
      const commitOutcome = commitWatchdogRetryOutcome(db, {
        subscriptionId: sub.id,
        scope: itemScope,
        number: item.number,
        hasOriginRow,
        prevEpoch,
        nextEpoch,
        prevActive,
        prevWatchdog,
        expectedBaseEpoch,
        expectedBaseAt,
        dispatchTimestampMs: effectiveDispatchTs,
        originRuleKey,
        watchdogEntry: {
          dedupKey,
          scopeKey,
          gitHost: itemScope.gitHost,
          accountId: itemScope.accountId,
          repo,
          number: item.number,
          subscriptionId: sub.id,
          unit,
          slot,
          nonce,
          reason,
          action: 'retry',
          retryAttempt: attempt,
          conversationId: res.conversationId || postLog?.target_conversation_id || conv?.id || dispatchLog?.target_conversation_id || '',
          detail: summary,
        },
        nowMs,
      });
      recordedTotalWatchdogRetries = commitOutcome.totalWatchdogRetries;
      retryCommitted = commitOutcome.committed;
    } else if (!inFlightClaimed) {
      clearWatchdogDispatchOrigin(db, { subscriptionId: sub.id, scope: itemScope, number: item.number, originRuleKey });
    }

    const entry = {
      subscriptionId: sub.id,
      scopeKey,
      repo,
      number: item.number,
      watchdogReason: reason,
      watchdogAction: handled && retryCommitted ? 'retry' : inFlightClaimed || res.status === 'already_processed' ? 'already_processed' : 'retry',
      retryAttempt: attempt,
      maxRetries,
      totalWatchdogRetries: recordedTotalWatchdogRetries,
      maxTotalWatchdogRetries,
      ...res,
    };
    recordEffectiveSlotDispatch(db, dispatchedSlotKeys, {
      subscriptionId: sub.id, scopeKey, number: item.number, slot, res, triggerReason, eventKey: evKey, nowMs,
    });
    dispatched.push(entry);
    watchdogResults.push(entry);
    return;
  }

  // Exceeded maxRetries or maxTotalWatchdogRetries -> circuit breaker: terminal dispatch_log + single escalation alert
  const alreadyEscalated = db.hasActiveLeaseWatchdogEscalation({
    scopeKey,
    number: item.number,
    subscriptionId: sub.id,
    slot,
  });

  const { reasonLabel, limitDesc, branchHint, alertTitle, alertText } = buildWatchdogExhaustedAlert({
    sub, item, repo, unit, slot, nonce, reason, visitExhausted, totalExhausted,
    priorRetries, maxRetries, totalWatchdogRetries, maxTotalWatchdogRetries,
  });

  const recordedEsc = db.recordLeaseWatchdog(
    {
      dedupKey,
      scopeKey,
      gitHost: itemScope.gitHost,
      accountId: itemScope.accountId,
      repo,
      number: item.number,
      subscriptionId: sub.id,
      unit,
      slot,
      nonce,
      reason,
      action: alreadyEscalated ? 'superseded_escalated' : 'escalated',
      retryAttempt: priorRetries,
      conversationId: conv?.id || dispatchLog?.target_conversation_id || '',
      detail: alertText,
    },
    nowMs
  );

  if (alreadyEscalated || recordedEsc === false) {
    return;
  }

  db.releaseOccupancy({
    subscriptionId: sub.id,
    scopeKey,
    number: item.number,
    slot,
  });

  const exhaustedEventKey = `watchdog:${sub.id}:${scopeKey}#${item.number}:${slot}:${nonce}:exhausted`;
  const claimedTerminal = db.claimDispatchEvent({
    eventKey: exhaustedEventKey,
    subscriptionId: sub.id,
    scopeKey,
    gitHost: itemScope.gitHost,
    accountId: itemScope.accountId,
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
        detail: `租约看门狗熔断 (${reasonLabel}, ${limitDesc}, visit=${priorRetries}/${maxRetries}, total=${totalWatchdogRetries}/${maxTotalWatchdogRetries}, nonce=${nonce})`,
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
    itemScope,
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
      (s) => s.enabled !== false && (s.scopeKey ? s.scopeKey === scopeKey : s.repo === repo) && s.role === 'control'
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
    const escDedupKey = `esc:watchdog:${controlSub.id}:${scopeKey}#${item.number}:${slot}:${nonce}`;
    const anchor = resolveTaskThreadAnchor(db, {
      item,
      scopeKey,
      repo,
      number: item.number,
      subscriptionId: controlSub.id,
      provider: controlSub.humanChannel.provider,
      channelId: controlSub.humanChannel.channelId,
    });
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey,
      subscriptionId: controlSub.id,
      scopeKey,
      gitHost: itemScope.gitHost,
      accountId: itemScope.accountId,
      repo,
      number: item.number,
      stage: signals?.stage || item.stage || 'lease_watchdog_exhausted',
      eventMarker: nonce,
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
          issueNumber: item.number,
          item,
          stage: 'lease_watchdog_exhausted',
          allowSplit: true,
          options: getDefaultDecisionOptions('lease_watchdog_exhausted', {
            item,
            slot,
            branchHint,
          }),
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
      } catch (err) {
        if (!committedPrimary) {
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
  }

  if (controlSub && cfg.dispatchEnabled === true) {
    const ctrlTargets = selectDispatchTargets(db, controlSub, item, signals, {
      nowMs,
      force: true,
    }).targets;
    const ctrlTarget = ctrlTargets[0];
    if (ctrlTarget && ctrlTarget.status === 'ready') {
      const ctrlEventKey = `watchdog:control:${controlSub.id}:${scopeKey}#${item.number}:${slot}:${nonce}`;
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
        env,
        hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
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
    totalWatchdogRetries,
    maxTotalWatchdogRetries,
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
    totalWatchdogRetries,
    maxTotalWatchdogRetries,
    terminalDispatchEventKey: exhaustedEventKey,
    status: escEntry.status,
  });
  } finally {
    budgetLock.release();
  }
}

const PRIORITY_BARRIER_EXEMPT_ROLES = new Set(['control', 'planner', 'sensor', 'judge']);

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
  if (PRIORITY_BARRIER_EXEMPT_ROLES.has(role)) return false;
  return cand.signals?.stage === 'stage:work' && subscriptionTargetsStageWork(sub);
}

function isCandidateDagDependencyGated(cand) {
  if (!cand || !cand.item) return false;
  const sub = cand.subscription || cand.sub;
  const role = String(sub?.role || '').trim().toLowerCase();
  const stage = resolveItemStageValue(cand.item) || cand.signals?.stage || '';
  return isDagDependencyGated({
    kind: cand.item.kind === 'pr' ? 'pr' : 'issue',
    stage,
    role,
    customTargetsStageWork: subscriptionTargetsStageWork(sub),
  });
}

function resolveDagRoleForActiveRun(subs = [], { subscriptionId = '', unit = '' } = {}) {
  const cleanSubId = String(subscriptionId || '').trim();
  const unitLower = String(unit || '').trim().toLowerCase();
  const sub =
    (cleanSubId ? subs.find((s) => s.id === cleanSubId) : null) ||
    (unitLower ? subs.find((s) => subscriptionOwnsUnit(s, unitLower)) : null) ||
    (unitLower.startsWith('worker')
      ? subs.find((s) => String(s.role || '').trim().toLowerCase() === 'worker')
      : null) ||
    null;
  if (sub) {
    return {
      role: String(sub.role || '').trim().toLowerCase(),
      customTargetsStageWork: subscriptionTargetsStageWork(sub),
    };
  }
  if (unitLower.startsWith('worker')) return { role: 'worker', customTargetsStageWork: false };
  if (
    unitLower === 'control' ||
    unitLower === 'judge' ||
    unitLower === 'planner' ||
    unitLower === 'sensor'
  ) {
    return { role: unitLower, customTargetsStageWork: false };
  }
  return { role: '', customTargetsStageWork: false };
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
      '建议: 推荐由 Control 诊断并移除一条冗余 blocked_by 破环（下一同步周期将自动恢复 DAG Ready Queue 派发），或暂缓等待人工确认依赖顺序。',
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
      '处理策略: 已保留在途 Worker 与工作树不强杀；推荐保持在途 Worker 收尾、依赖单先行，也可暂停当前任务等待前置依赖合入或移除误挂 blocked_by。',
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
  const remediation = `推荐将 \`stage:work\` 与返工标记移至${targetIssueLabel}，并移除 PR #${prNum} 上的 \`stage:work\``;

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
    scopeKey = '',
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
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
    extra = {}, slackOnly = false,
  }
) {
  console.warn(`[dag] ${alertTitle}: ${alertText.replace(/\n+/g, ' | ')}`);
  const scope = resolveOrchScope(anchorItem, { scopeKey, repo });

  const controlSub =
    subs.find((s) => s.role === 'control') ||
    (cfg.subscriptions || []).find(
      (s) => s.enabled !== false && (s.scopeKey ? s.scopeKey === scope.scopeKey : s.repo === scope.repo) && s.role === 'control'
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
            scopeKey: scope.scopeKey,
            repo: scope.repo,
            number: resolvedIssueNumber,
            subscriptionId: controlSub.id,
            provider: controlSub.humanChannel.provider,
            channelId: controlSub.humanChannel.channelId,
          })
        : null;
    const claimedEsc = db.claimEscalationPush({
      dedupKey: escDedupKey,
      subscriptionId: controlSub.id,
      scopeKey: scope.scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo: scope.repo,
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
          options: getDefaultDecisionOptions(kind, { item: anchorItem, extra }),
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
            if (
              primaryRes?.ok !== false &&
              (kind === 'rework_limit_exceeded' || kind === 'github_identity_mismatch') &&
              resolvedIssueNumber > 0 &&
              (anchorItem?.stage === 'stage:blocked' ||
                (Array.isArray(anchorItem?.labels) && anchorItem.labels.includes('stage:blocked')))
            ) {
              const prevBlockedEpoch = db.getLabelEpoch(
                controlSub.id,
                scope.scopeKey,
                resolvedIssueNumber,
                'escalation:stage:blocked'
              );
              if (!prevBlockedEpoch.is_active) {
                db.setLabelEpoch(
                  controlSub.id,
                  scope,
                  resolvedIssueNumber,
                  'escalation:stage:blocked',
                  { isActive: true, epoch: Number(prevBlockedEpoch.epoch || 0) + 1 },
                  nowMs
                );
              }
            }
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
    } else if (slackOnly) {
      slackStatus = db.getEscalationPushByKey?.(escDedupKey)?.status === 'sent' ? 'sent' : 'deferred';
    }
  } else if (slackOnly) {
    slackStatus = 'skipped_no_channel';
  }

  if (controlSub && cfg.dispatchEnabled === true && anchorItem) {
    const ctrlSignals = extractItemSignals(anchorItem, db.listRepoEvents(scope, anchorItem.number), nowMs);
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
        env,
        hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
      });
      controlDispatchStatus = ctrlRes.status || '';
      syncControlBlockedStageEpoch(db, { controlSub, scope, anchorItem, kind, ctrlRes, nowMs });
    }
  }

  if (!slackOnly && typeof notifyFn === 'function') {
    try {
      await notifyFn(alertTitle, alertText);
    } catch {
      // notify failure must not abort tick
    }
  } else if (!slackOnly && cfg?.notifyDesktop !== false && !execFn && !process.env.NODE_TEST_CONTEXT) {
    await sendDesktopNotification(alertTitle, alertText);
  }

  return {
    ...(slackOnly ? { ok: slackStatus === 'sent' } : {}),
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
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
    identityAlerts = null,
  } = {}
) {
  const blockNum = Number(item.number);
  const itemScope = resolveOrchScope(item, sub || { repo });
  const effectiveSubs = Array.isArray(subs)
    ? subs
    : (cfg?.subscriptions || []).filter((s) => s && s.enabled !== false && (s.scopeKey ? s.scopeKey === itemScope.scopeKey : s.repo === repo));
  const itemList = Array.isArray(allRepoItems) && allRepoItems.length > 0 ? allRepoItems : [item];
  const itemMap =
    itemsByNumber instanceof Map
      ? itemsByNumber
      : new Map(itemList.map((it) => [Number(it.number), it]));

  await recordGithubIdentityMismatches(
    db,
    cfg,
    itemScope,
    [
      {
        dedupKey: `factory_lease:${itemScope.scopeKey}#${blockNum}:${target?.slot || 'default'}:${res.claimNonce || eventKey}`,
        scopeKey: itemScope.scopeKey,
        repo: itemScope.repo,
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
          env,
          hostAdapter,
          hostRegistry,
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
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
    circuitBreaks = [],
    circuitBreakEscalations = [],
  } = {}
) {
  const itemScope = resolveOrchScope(item, sub || repoConfig);
  const repo = itemScope.repo;
  const scopeKey = itemScope.scopeKey;
  const num = Number(item.number);
  const unit = String(sub.unit || sub.role || 'Worker').trim();

  db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: num });
  db.upsertSubscriptionItem(
    sub.id,
    itemScope,
    num,
    {
      pending_dispatch: 0,
      last_dispatch_action: 'rework_limit_exceeded',
      increment_unread: 1,
    },
    nowMs
  );
  db.supersedeLeaseWatchdog({ scopeKey, number: num, subscriptionId: sub.id }, nowMs);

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
      itemScope,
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
    `恢复说明: 推荐先复位返工计数并带明确根因打回重写（执行 "task release-slot --repo ${repo} --number ${num} --reset-rework" 并移除 stage:blocked），也可拆小退回 stage:plan 或暂缓由人工接管。`,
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
    env,
    hostAdapter,
    hostRegistry,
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
    maxTotalWatchdogRetries = undefined,
    instanceId = '',
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
  } = {}
) {
  const repoScope = resolveOrchScope(repoConfig);
  const repo = repoScope.repo;
  const scopeKey = repoScope.scopeKey;
  const rawRepoSubs = (cfg.subscriptions || []).filter(
    (s) => s && (s.scopeKey ? s.scopeKey === scopeKey : s.repo === repo)
  );
  const subs = rawRepoSubs.filter((s) => s.enabled !== false);
  if (subs.length === 0) {
    return {
      scopeKey,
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

  const maxRetries = resolveLeaseMaxRetries(cfg, repoConfig, maxLeaseRetries);
  const effectiveMaxTotalWatchdogRetries = resolveMaxTotalWatchdogRetries(
    cfg,
    repoConfig,
    maxTotalWatchdogRetries
  );
  const resolvedInstanceId = resolveSidecarInstanceId(db, instanceId);
  const claimTtlMinutes = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45));
  const explicitGraceMs = resolveExplicitLivenessGraceMs(cfg, livenessGraceMs);
  const convById = new Map();
  for (const c of Array.isArray(localConversations) ? localConversations : []) {
    const id = String(c?.id || c?.conversationId || '').trim();
    if (id) convById.set(id, c);
  }
  const rawObservations = db.getKv(LIVENESS_OBSERVATIONS_KV, {});
  const hasObservations = Boolean(rawObservations && typeof rawObservations === 'object' && Object.keys(rawObservations).length > 0);
  const observations =
    convById.size > 0 || hasObservations ? pruneLivenessObservations(rawObservations, nowMs) : null;

  const allRepoItems = db.listRepoItems({ scopeKey, limit: 300 });
  const itemsByNumber = new Map(allRepoItems.map((it) => [Number(it.number), it]));
  const eventsByNumber = new Map();
  const signalsByNumber = new Map();

  for (const item of allRepoItems) {
    const events = db.listRepoEvents(scopeKey, item.number, { limit: null });
    eventsByNumber.set(item.number, events);
    signalsByNumber.set(item.number, extractItemSignals(item, events, nowMs, buildOrchTakeoverOpts(item, rawRepoSubs, nowMs)));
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
        scopeKey,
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
        env,
        hostAdapter,
        hostRegistry,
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
  const storedMismatches = (db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {})[scopeKey] || {};
  for (const entry of Object.values(storedMismatches)) {
    const num = Number(entry?.number || 0);
    const current = itemsByNumber.get(num);
    if (num > 0 && entry?.blocked !== false && current?.stage === 'stage:blocked') {
      blockedIdentityNumbers.add(num);
    }
  }

  const dag = evaluateRepoDagFromDb(db, scopeKey, allRepoItems);
  const { lifecycleBySlot } = reconcileSlotLifecycle(db, {
    scopeKey, subs: rawRepoSubs, itemsByNumber, eventsByNumber, signalsByNumber, dag, convById,
    observations, dispatchEnabled: cfg.dispatchEnabled === true, nowMs, graceMs: explicitGraceMs, idleGraceSec: cfg?.leaseIdleGraceSec, hostAdapter,
    buildTakeoverOpts: (it) => buildOrchTakeoverOpts(it, rawRepoSubs, nowMs),
  });
  reapScopedExpiredOccupancy(db, scopeKey, nowMs, {
    lifecycleBySlot,
    noProgressAlertMs: resolveNoProgressAlertMs(cfg),
  });

  const activeOccupanciesForRepo = db.listActiveOccupancy({ scopeKey, nowMs });
  const activeOccupancyByNumber = new Map();
  for (const occ of activeOccupanciesForRepo) {
    const num = Number(occ.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    const list = activeOccupancyByNumber.get(num) || [];
    list.push(occ);
    activeOccupancyByNumber.set(num, list);
  }
  const activeOccupancyNumbers = new Set(activeOccupancyByNumber.keys());

  const specialistSubs = subs.filter((s) => isEphemeralSpecialist(s));
  const subsForEval = subs
    .filter((s) => !isEphemeralSpecialist(s))
    .map((sub) => ({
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

  const specialistGateResult = await evaluateEphemeralSpecialistsForRepo(db, cfg, repoConfig, {
    specialistSubs,
    residentSubs: subsForEval,
    allRepoItems,
    itemsByNumber,
    eventsByNumber,
    signalsByNumber,
    blockedIdentityNumbers,
    nowMs,
    execFn,
    fetchFn,
    secretsPath,
    env,
    hostAdapter,
    hostRegistry,
    dispatchEnabled: cfg.dispatchEnabled === true,
  });

  const dispatched = [];
  const candidates = [];
  const watchdogTasks = [];
  const circuitBreaks = [];
  const circuitBreakEscalations = [];

  for (const subForEval of subsForEval) {
    const sub = subForEval;
    const existingQueuedLogs = db
      .listQueuedBusyDispatches(sub.id, 100)
      .filter((l) => (l.scope_key ? l.scope_key === scopeKey : l.repo === repo));
    const queuedByNumber = new Map();
    for (const ql of existingQueuedLogs) {
      const list = queuedByNumber.get(ql.number) || [];
      list.push(ql);
      queuedByNumber.set(ql.number, list);
    }

    for (const item of allRepoItems) {
      const authItem = db.getRepoItem(scopeKey, item.number);
      if (
        authItem &&
        (String(authItem.stage || '') !== String(item.stage || '') ||
          String(authItem.state || '') !== String(item.state || '') ||
          String(authItem.body || '') !== String(item.body || '') ||
          Number(authItem.updated_at_ms || 0) !== Number(item.updated_at_ms || 0) ||
          JSON.stringify(normalizeLabels(authItem.labels ?? authItem.labels_json)) !==
            JSON.stringify(normalizeLabels(item.labels ?? item.labels_json)))
      ) {
        continue;
      }
      const events = eventsByNumber.get(item.number) || [];
      const signals = signalsByNumber.get(item.number) || {};
      const itemLabels = new Set(normalizeLabels(item.labels ?? item.labels_json));
      const cbBlocked = db.getLabelEpoch(sub.id, scopeKey, item.number, 'circuit_break_blocked');
      if (Boolean(cbBlocked?.is_active) && !itemLabels.has('stage:blocked')) {
        resetReworkCounter(db, {
          subscriptionId: sub.id,
          scopeKey,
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
          hostAdapter,
          hostRegistry,
          circuitBreaks,
          circuitBreakEscalations,
        });
        continue;
      }

      if (transition.exited || item.state !== 'open') {
        // Task left stage or closed: free worker occupancy immediately!
        db.releaseOccupancy({ subscriptionId: sub.id, scopeKey, number: item.number });
        db.upsertSubscriptionItem(sub.id, scopeKey, item.number, { pending_dispatch: 0 }, nowMs);
        db.supersedeLeaseWatchdog({ scopeKey, number: item.number, subscriptionId: sub.id }, nowMs);
        continue;
      }

      if (transition.active && transition.eventKey) {
        const currentEpochLog = db.getDispatchByEventKey(transition.eventKey);
        if (currentEpochLog?.status === 'circuit_broken') {
          continue;
        }
      }

      const effectiveStage = String(signals.stage || item.stage || '').trim();
      const suppressControlMergeQueue =
        resolveRepoApprovalPolicy(repoConfig).autoMergeLowRisk &&
        String(subForEval.role || '').trim().toLowerCase() === 'control' &&
        effectiveStage === 'stage:merge-queue';

      let transitionCand = null;
      if (transition.triggered) {
        if (!suppressControlMergeQueue) {
          const suppressedQueuedWakeLogs = (queuedByNumber.get(item.number) || []).filter(
            (ql) =>
              String(ql?.event_key || '').startsWith('wake:') ||
              String(ql?.rule_reason || '').startsWith('wake:')
          );
          transitionCand = {
            subscription: subForEval,
            item,
            signals,
            triggerReason: transition.reason,
            baseEventKey: transition.eventKey,
            isLabelTransition: true,
            transitionEpoch: transition.epoch,
            suppressedWakeTriggers: [],
            suppressedQueuedWakeLogs,
            summary:
              transition.reason === 'stage_enter' || transition.reason === 'stage_reentry'
                ? ''
                : `${signals.stage || 'rule'} matched (${transition.reason})`,
          };
          candidates.push(transitionCand);
        }
      } else if (matchesLabelCompoundRule(item, subForEval.rules)) {
        let pushedQueued = 0;
        if (queuedByNumber.has(item.number)) {
          // Re-attempt previously queued_busy slots when workers free up
          for (const ql of queuedByNumber.get(item.number)) {
            const qlReason = String(ql.rule_reason || '');
            if (
              suppressControlMergeQueue &&
              !qlReason.startsWith('wake:') &&
              !qlReason.startsWith('mention:') &&
              qlReason !== 'auto_merge_queue_blocked'
            ) {
              db.updateDispatchStatus(
                ql.event_key,
                'skipped',
                { detail: 'Retry skipped (suppressed by approvalMode auto-merge)', nextRetryAt: 0 },
                nowMs
              );
              continue;
            }
            const wakePolicy = evaluateExistingWakeDispatchPolicy({
              db,
              subscription: subForEval,
              item,
              scopeKey,
              row: ql,
              events,
            });
            if (wakePolicy.suppress) {
              if (cfg.dispatchEnabled === true) {
                db.updateDispatchStatus(
                  ql.event_key,
                  'skipped',
                  { detail: wakePolicy.detail, nextRetryAt: 0 },
                  nowMs
                );
              }
              continue;
            }
            if (wakePolicy.defer) {
              continue;
            }
            pushedQueued += 1;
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
        }
        if (subForEval.rules?.respectLeases !== false) {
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
                {
                  nowMs,
                  graceMs: explicitGraceMs,
                  idleGraceSec: cfg?.leaseIdleGraceSec,
                  hostAdapter,
                }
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
        scopeKey,
        item.number,
        'stage_rule_rework_base'
      );
      const evTriggers = evaluateEventTriggers(subForEval, item, events, {
        selfLogin: Array.from(selfLogins),
        minCreatedAtMs: Number(reworkBaseRow?.last_transition_at || 0),
      });
      const subRole = String(subForEval.role || '').trim().toLowerCase();
      const stageOwning = isStageOwningSubscription(subForEval);
      const matchesStageRule = matchesLabelCompoundRule(item, subForEval.rules);
      const stageRuleEpoch = Number(
        db.getLabelEpoch(subForEval.id, scopeKey, item.number, 'stage_rule')?.epoch || 0
      );
      for (const trig of evTriggers) {
        if (transition.triggered && !suppressControlMergeQueue && trig.kind === 'wake_marker') {
          if (transitionCand) {
            transitionCand.suppressedWakeTriggers.push(trig);
          }
          continue;
        }
        if (
          stageOwning &&
          subRole !== 'control' &&
          trig.kind === 'wake_marker' &&
          trig.delivery === 'rework' &&
          (matchesStageRule || stageRuleEpoch > 0)
        ) {
          if (cfg.dispatchEnabled === true) {
            persistSupersededWakeMarker(db, {
              subscription: subForEval,
              item,
              scope: repoScope,
              trig,
              nowMs,
            });
          }
          continue;
        }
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
    if (shouldDeferCandidateBySpecialist(cand, specialistGateResult, { db, specialistSubs, nowMs })) {
      continue;
    }
    const candRole = String(cand.subscription?.role || '').trim().toLowerCase();
    if (candRole !== 'control' && blockedIdentityNumbers.has(Number(cand.item.number))) {
      continue;
    }
    if (isCandidateDagDependencyGated(cand)) {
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
  const dispatchedSlotKeys = new Map();

  for (const cand of sorted) {
    if (cfg.dispatchEnabled !== true) {
      // Auto-dispatch disabled: record unread awareness only without firing agentapi
      db.upsertSubscriptionItem(
        cand.subscription.id,
        scopeKey,
        cand.item.number,
        {
          pending_dispatch: 1,
          last_dispatch_action: `${cand.triggerReason} (paused)`,
        },
        nowMs
      );
      continue;
    }

    if (shouldDeferCandidateBySpecialist(cand, specialistGateResult, { db, specialistSubs, nowMs })) {
      continue;
    }
    const freshItem = db.getRepoItem(scopeKey, cand.item.number) || cand.item;
    const itemChanged =
      freshItem !== cand.item &&
      (Number(freshItem.synced_at || 0) !== Number(cand.item.synced_at || 0) ||
        Number(freshItem.updated_at_ms || 0) !== Number(cand.item.updated_at_ms || 0) ||
        String(freshItem.stage || '') !== String(cand.item.stage || '') ||
        String(freshItem.state || '') !== String(cand.item.state || '') ||
        String(freshItem.body || '') !== String(cand.item.body || '') ||
        JSON.stringify(normalizeLabels(freshItem.labels ?? freshItem.labels_json)) !==
          JSON.stringify(normalizeLabels(cand.item.labels ?? cand.item.labels_json)));
    const freshSignals = itemChanged
      ? extractItemSignals(freshItem, db.listRepoEvents(scopeKey, cand.item.number, { limit: null }), nowMs, buildOrchTakeoverOpts(freshItem, rawRepoSubs, nowMs))
      : signalsByNumber.get(cand.item.number) || cand.signals;
    if (itemChanged) {
      signalsByNumber.set(cand.item.number, freshSignals);
    }
    const isEventTrigger =
      String(cand.triggerReason || '').startsWith('wake:') ||
      String(cand.triggerReason || '').startsWith('mention:');
    if (isEventTrigger) {
      if (freshItem.state !== 'open' || !matchesAssigneeRule(freshItem, cand.subscription.rules)) {
        continue;
      }
      const freshLabels = new Set(normalizeLabels(freshItem.labels ?? freshItem.labels_json));
      if ((cand.subscription.rules?.excludeLabels || []).some((ex) => freshLabels.has(ex))) {
        continue;
      }
    } else if (!matchesLabelCompoundRule(freshItem, cand.subscription.rules)) {
      continue;
    }
    if (
      itemChanged &&
      cand.item.kind !== 'pr' &&
      String(cand.subscription.role || '').toLowerCase() === 'judge' &&
      specialistSubs.some((sp) => {
        if (!sp || sp.enabled === false) return false;
        const trig = projectSpecialistConfig(sp.specialist).triggerStage || 'stage:judge';
        const freshLabels = new Set(normalizeLabels(freshItem.labels ?? freshItem.labels_json));
        return freshItem.stage === trig || freshLabels.has(trig);
      }) &&
      (String(freshItem.stage || '') !== String(cand.item.stage || '') ||
        parseSpecRevOrder(freshItem.body || '') !== parseSpecRevOrder(cand.item.body || ''))
    ) {
      continue;
    }

    const { targets, ignoredStaleLeases } = selectDispatchTargets(db, cand.subscription, freshItem, freshSignals, {
      nowMs,
      slotOverride: cand.slotOverride || '',
      repoSubs: rawRepoSubs,
    });

    const multiSlot = targets.length > 1;
    let shouldCommitEpoch = false;
    for (const target of targets) {
      if (skipDuplicateSameSlotCandidate(db, dispatchedSlotKeys, {
        subscriptionId: cand.subscription.id, scopeKey, number: cand.item.number, slot: target.slot, exactEventKey: cand.exactEventKey, nowMs,
      })) {
        continue;
      }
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
        trackOccupancy: shouldTrackDispatchOccupancy(cand.subscription, freshItem, freshSignals),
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
              const latestEvents = db.listRepoEvents(scopeKey, cand.item.number, { limit: null });
              const latestItem = db.getRepoItem(scopeKey, cand.item.number) || freshItem;
              signalsByNumber.set(
                cand.item.number,
                extractItemSignals(latestItem, latestEvents, ts, buildOrchTakeoverOpts(latestItem, rawRepoSubs, ts))
              );
            }
          : null,
        nowMs,
        execFn,
        notifyFn,
        env,
        hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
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
          env,
          hostAdapter,
          hostRegistry,
          identityAlerts,
        });
        blockedIdentityNumbers.add(blockNum);
      }
      recordEffectiveSlotDispatch(db, dispatchedSlotKeys, {
        subscriptionId: cand.subscription.id, scopeKey, number: cand.item.number, slot: target.slot, res, triggerReason: cand.triggerReason, eventKey: evKey, nowMs,
      });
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
        ...(ignoredStaleLeases?.length ? { ignoredStaleLeases } : {}),
      });
    }
    if (cand.isLabelTransition && shouldCommitEpoch) {
      db.setLabelEpoch(
        cand.subscription.id,
        scopeKey,
        cand.item.number,
        'stage_rule',
        { isActive: true, epoch: cand.transitionEpoch },
        nowMs
      );
      for (const trig of cand.suppressedWakeTriggers || []) {
        persistSupersededWakeMarker(db, {
          subscription: cand.subscription,
          item: freshItem,
          scope: repoScope,
          trig,
          nowMs,
        });
      }
      for (const ql of cand.suppressedQueuedWakeLogs || []) {
        const latest = db.getDispatchByEventKey(ql.event_key);
        if (isPendingSupersedableRow(latest)) {
          db.updateDispatchStatus(
            ql.event_key,
            'skipped',
            {
              detail: `superseded_by_stage_rule: queued wake (${ql.rule_reason || ql.event_key}) converged on ${cand.triggerReason}`,
              nextRetryAt: 0,
            },
            nowMs
          );
        }
      }
    }
  }

  const watchdogResults = [];
  const watchdogEscalations = [];
  const sortedWatchdogs = sortCandidatesByPriority(watchdogTasks);
  for (const task of sortedWatchdogs) {
    if (arbitrateSameSlotWatchdog(db, dispatchedSlotKeys, { task, scope: repoScope, nowMs })) {
      continue;
    }
    await handleWatchdogRecovery(db, cfg, subs, {
      ...task,
      maxRetries,
      maxTotalWatchdogRetries: effectiveMaxTotalWatchdogRetries,
      nowMs,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
      env,
      hostAdapter,
      hostRegistry,
      dispatched,
      watchdogResults,
      watchdogEscalations,
      dispatchedSlotKeys,
    });
  }

  const dependencyAlerts = [];
  const activeDagAlertKeys = new Set();
  const dagDedupStore = db.getKv(DAG_ALERT_DEDUP_KV, {});
  const repoDedupMap =
    dagDedupStore && typeof dagDedupStore === 'object' && dagDedupStore[scopeKey]
      ? { ...dagDedupStore[scopeKey] }
      : {};

  // 1. Cycle detection alerts to Control
  for (const cycle of dag.cycles) {
    const alertKey = `cycle:${scopeKey}:${cycle.signature}`;
    activeDagAlertKeys.add(alertKey);
    if (!repoDedupMap[alertKey]) {
      const anchorItem =
        cycle.numbers.map((n) => itemsByNumber.get(n)).find(Boolean) || null;
      const { title, text } = buildCycleAlertText(repo, cycle, itemsByNumber);
      const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
        scopeKey,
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
        env,
        hostAdapter,
        hostRegistry,
        extra: {
          numbers: cycle.numbers,
          edges: cycle.edges,
        },
      });
      repoDedupMap[alertKey] = nowMs;
      dependencyAlerts.push(alertEntry);
    }
  }

  // 2. Non-destructive warning when open blockers are dynamically added to an already-running DAG-gated task
  const allRepoSubs = [
    ...subsForEval,
    ...(Array.isArray(cfg.subscriptions) ? cfg.subscriptions : []).filter(
      (s) =>
        s &&
        !subsForEval.some((e) => e.id === s.id) &&
        (resolveOrchScope(s)?.scopeKey || s.repo) === scopeKey
    ),
  ];
  for (const item of allRepoItems) {
    if (item.state !== 'open' || item.kind === 'pr') continue;
    const num = Number(item.number);
    const depMeta = dag.metaByNumber.get(num);
    if (!depMeta || depMeta.dependencyState === 'ready' || depMeta.blockedByOpen.length === 0) {
      continue;
    }
    const signals = signalsByNumber.get(num) || {};
    const itemStage = resolveItemStageValue(item) || signals.stage || '';
    const itemKind = item.kind === 'pr' ? 'pr' : 'issue';
    const gatedUnits = [];
    let hasGatedRunning = false;

    const activeRuns = [
      ...((activeOccupancyByNumber.get(num) || []).map((occ) => ({
        subscriptionId: occ?.subscription_id,
        unit: String(occ?.unit || '').trim(),
        requireUnit: false,
      }))),
      ...Object.values(signals.activeLeases || {}).map((lease) => ({
        subscriptionId: lease?.subscriptionId,
        unit: String(lease?.unit || '').trim(),
        requireUnit: true,
      })),
    ];
    for (const run of activeRuns) {
      if (run.requireUnit && !run.unit) continue;
      const { role, customTargetsStageWork } = resolveDagRoleForActiveRun(allRepoSubs, {
        subscriptionId: run.subscriptionId,
        unit: run.unit,
      });
      if (isDagDependencyGated({ kind: itemKind, stage: itemStage, role, customTargetsStageWork })) {
        hasGatedRunning = true;
        if (run.unit) gatedUnits.push(run.unit);
      }
    }

    if (!hasGatedRunning) continue;

    const blockerSig = depMeta.blockedByOpen.map((b) => `${b.repo}#${b.number}`).join(',');
    const alertKey = `inflight:${scopeKey}#${num}:${blockerSig}`;
    activeDagAlertKeys.add(alertKey);
    if (!repoDedupMap[alertKey]) {
      const activeUnits = Array.from(new Set(gatedUnits));
      const { title, text } = buildInflightDependencyAlertText(
        repo,
        item,
        depMeta.blockedByOpen,
        activeUnits
      );
      const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
        scopeKey,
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
        env,
        hostAdapter,
        hostRegistry,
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
        [scopeKey]: repoDedupMap,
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
    prMisplacedDedupStore[scopeKey]
      ? { ...prMisplacedDedupStore[scopeKey] }
      : {};

  for (const item of allRepoItems) {
    if (item.state !== 'open' || item.kind !== 'pr') continue;
    const num = Number(item.number);
    const events = eventsByNumber.get(num) || [];
    const detection = detectMisplacedPrWorkSignals(item, events, subsForEval, {
      isWakeConsumed: (ev, marker) =>
        subsForEval.some((s) =>
          db.hasProcessedDispatchForPrefix(
            `wake:${s.id}:${scopeKey}#${num}:${ev.event_uid}:${marker.agentId}:${marker.delivery}`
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
    const alertKey = `pr_misplaced_work:${scopeKey}#${num}:${fingerprint}`;
    const { title, text } = buildPrMisplacedWorkAlertText(
      repo,
      item,
      detection,
      linkedIssueNumbers
    );

    const alertEntry = await emitControlDependencyAlert(db, cfg, subsForEval, {
      scopeKey,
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
      env,
      hostAdapter,
      hostRegistry,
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
        [scopeKey]: repoPrMisplacedDedupMap,
      },
      nowMs
    );
  }

  const sendSlackOnlyAlert = ({ kind = 'stale_cross_stage_lease', number, alertKey, alertTitle, alertText }) =>
    emitControlDependencyAlert(db, cfg, subs, {
      scopeKey, repo, kind, alertKey, anchorItem: null,
      alertTitle, alertText, nowMs, execFn, fetchFn, secretsPath, env,
      hostAdapter, hostRegistry, slackOnly: true, extra: { number },
    });
  await evaluateStaleCrossStageLeases({
    db, scopeKey, repo, items: allRepoItems, signalsByNumber, subs, lifecycleBySlot, nowMs, onAlert: sendSlackOnlyAlert,
  });
  await evaluateStallAndOccupancyAlerts({
    db, cfg, scopeKey, repo, items: allRepoItems, eventsByNumber, signalsByNumber, subs,
    lifecycleBySlot, specialistGateResult, specialistSubs, dag, convById, observations,
    graceMs: explicitGraceMs, idleGraceSec: cfg?.leaseIdleGraceSec, hostAdapter,
    dispatchEnabled: cfg.dispatchEnabled === true, nowMs, onAlert: sendSlackOnlyAlert,
  });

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

function parseRetryRow(row) {
  let fallbackAttempts = [];
  try {
    fallbackAttempts = row?.fallback_attempts_json ? JSON.parse(row.fallback_attempts_json) : [];
  } catch {
    fallbackAttempts = [];
  }
  return { ...row, fallback_attempts: Array.isArray(fallbackAttempts) ? fallbackAttempts : [] };
}

function fetchPendingRetryPage(db, nowMs, { cursor = null, maxCursor = null, limit = RETRY_PAGE_SIZE, fallbackLimit = RETRY_PAGE_SIZE, seenEventKeys } = {}) {
  if (typeof db?.conn?.prepare === 'function') {
    const where = ["status = 'failed'", 'next_retry_at > 0', 'next_retry_at <= ?', "event_key NOT LIKE 'ch:%'", 'number > 0'];
    const params = [nowMs];
    if (cursor) {
      where.push('(next_retry_at > ? OR (next_retry_at = ? AND id > ?))');
      params.push(cursor.nextRetryAt, cursor.nextRetryAt, cursor.id);
    }
    if (maxCursor) {
      where.push('(next_retry_at < ? OR (next_retry_at = ? AND id <= ?))');
      params.push(maxCursor.nextRetryAt, maxCursor.nextRetryAt, maxCursor.id);
    }
    params.push(limit);
    const rows = db.conn
      .prepare(`SELECT * FROM dispatch_log WHERE ${where.join(' AND ')} ORDER BY next_retry_at ASC, id ASC LIMIT ?`)
      .all(...params)
      .map(parseRetryRow);
    return { rows, exhausted: rows.length < limit };
  }
  const rawRows = typeof db?.listPendingRetries === 'function' ? db.listPendingRetries(nowMs, fallbackLimit) : [];
  const rows = seenEventKeys ? rawRows.filter((r) => !seenEventKeys.has(r.event_key)) : rawRows;
  return { rows, exhausted: rawRows.length < fallbackLimit };
}

/**
 * Re-attempt failed dispatches whose backoff timer has elapsed.
 */
export async function processDueRetries(
  db,
  cfg,
  { nowMs = Date.now(), execFn = null, notifyFn = null, fetchFn, authLogin = '', instanceId = '', secretsPath = '', env = process.env, hostAdapter = null, hostRegistry = undefined } = {}
) {
  if (cfg.dispatchEnabled !== true) return [];
  const results = [];
  const resolvedInstanceId = resolveSidecarInstanceId(db, instanceId);
  const claimTtlMinutes = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45));
  let mismatchStore = db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {};

  const hasKeysetConn = typeof db?.conn?.prepare === 'function';
  const rawCursor = hasKeysetConn && typeof db?.getKv === 'function' ? db.getKv(RETRY_SCAN_CURSOR_KV, null) : null;
  const initialCursor =
    rawCursor && Number(rawCursor.nextRetryAt) > 0 && Number.isFinite(Number(rawCursor.id))
      ? { nextRetryAt: Number(rawCursor.nextRetryAt), id: Number(rawCursor.id) }
      : null;

  const seenEventKeys = new Set();
  let scannedRows = 0;
  let actualDispatchAttempts = 0;
  let phase = 1;
  let pageCursor = initialCursor;
  let fallbackLimit = RETRY_PAGE_SIZE;
  let nextPersistCursor = null;

  while (scannedRows < RETRY_MAX_SCAN_PER_TICK && actualDispatchAttempts < RETRY_DISPATCH_LIMIT) {
    const pageLimit = Math.min(RETRY_PAGE_SIZE, RETRY_MAX_SCAN_PER_TICK - scannedRows);
    const { rows: page, exhausted } = fetchPendingRetryPage(db, nowMs, {
      cursor: pageCursor,
      maxCursor: phase === 2 ? initialCursor : null,
      limit: pageLimit,
      fallbackLimit,
      seenEventKeys,
    });

    let lastRowInPage = null;
    for (const row of page) {
      if (seenEventKeys.has(row.event_key)) continue;
      seenEventKeys.add(row.event_key);
      scannedRows += 1;
      lastRowInPage = row;
      if (hasKeysetConn && Number(row.next_retry_at || 0) > 0 && Number.isFinite(Number(row.id))) {
        pageCursor = { nextRetryAt: Number(row.next_retry_at), id: Number(row.id) };
      }

      if (String(row.event_key || '').startsWith('ch:') || Number(row.number || 0) <= 0) continue;
      const sub = (cfg.subscriptions || []).find((s) => s.id === row.subscription_id && s.enabled !== false);
      const rowScopeKey = row.scope_key || sub?.scopeKey || resolveOrchScope({ repo: row.repo })?.scopeKey || row.repo;
      const item = db.getRepoItem(rowScopeKey, row.number);
      if (!sub || !item || item.state !== 'open' || !matchesAssigneeRule(item, sub.rules)) {
        db.updateDispatchStatus(row.event_key, 'skipped', { detail: 'Retry skipped (closed, disabled, or outside territory)', nextRetryAt: 0 }, nowMs);
        continue;
      }
      const subRole = String(sub.role || '').trim().toLowerCase();
      const retryGate = evaluateRetryRowEligibility(db, { row, sub, item, rowScopeKey });
      if (!retryGate.eligible) {
        db.updateDispatchStatus(row.event_key, 'skipped', { detail: retryGate.detail, nextRetryAt: 0 }, nowMs);
        continue;
      }
      const retryReason = retryGate.retryReason;
      const rowRepoCfg = (cfg.repos || []).find((r) => (r.scopeKey ? r.scopeKey === rowScopeKey : r.repo === row.repo));
      if (subRole === 'control' && resolveRepoApprovalPolicy(rowRepoCfg).autoMergeLowRisk && item.stage === 'stage:merge-queue' && !retryReason.startsWith('wake:') && !retryReason.startsWith('mention:') && retryReason !== 'auto_merge_queue_blocked') {
        db.updateDispatchStatus(row.event_key, 'skipped', { detail: 'Retry skipped (suppressed by approvalMode auto-merge)', nextRetryAt: 0 }, nowMs);
        continue;
      }
      const repoMismatches = mismatchStore[rowScopeKey] && typeof mismatchStore[rowScopeKey] === 'object' ? Object.values(mismatchStore[rowScopeKey]) : [];
      if (subRole !== 'control' && item.stage === 'stage:blocked' && repoMismatches.some((m) => Number(m?.number) === Number(item.number) && m?.blocked !== false)) {
        db.updateDispatchStatus(row.event_key, 'skipped', { detail: 'Retry skipped (blocked by github_identity_mismatch)', nextRetryAt: 0 }, nowMs);
        continue;
      }
      const rowAllRepoSubs = (cfg.subscriptions || []).filter((s) => s && (s.scopeKey ? s.scopeKey === rowScopeKey : s.repo === row.repo));
      if (shouldDeferCandidateBySpecialist({ subscription: sub, item }, null, { db, specialistSubs: rowAllRepoSubs.filter((s) => isEphemeralSpecialist(s)), nowMs })) {
        continue;
      }
      const events = db.listRepoEvents(rowScopeKey, row.number, { limit: null });
      const wakePolicy = evaluateExistingWakeDispatchPolicy({ db, subscription: sub, item, scopeKey: rowScopeKey, row, events });
      if (wakePolicy.suppress) {
        db.updateDispatchStatus(row.event_key, 'skipped', { detail: wakePolicy.detail, nextRetryAt: 0 }, nowMs);
        continue;
      }
      if (wakePolicy.defer) continue;
      const signals = extractItemSignals(item, events, nowMs, buildOrchTakeoverOpts(item, rowAllRepoSubs, nowMs));
      if (isCandidateDagDependencyGated({ subscription: sub, item, signals })) {
        const depMeta = evaluateRepoDagFromDb(db, rowScopeKey).metaByNumber.get(Number(item.number));
        if (depMeta && depMeta.dependencyState !== 'ready') continue;
      }
      const { targets, ignoredStaleLeases } = selectDispatchTargets(db, sub, item, signals, { nowMs, slotOverride: row.slot, force: false, repoSubs: rowAllRepoSubs });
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
        trackOccupancy: shouldTrackDispatchOccupancy(sub, item, signals),
        secretsPath,
        beforeDispatch: async ({ subscription: subArg, target: targetArg, item: itemArg, nowMs: ts }) => {
          const scopedAuth = await verifyTargetScopedGithubAuth(db, cfg, { repo: row.repo, subscription: subArg, target: targetArg, secretsPath, execFn, nowMs: ts });
          if (!scopedAuth.ok) return scopedAuth;
          if (!useReadback) return { ok: true };
          return claimAndVerifyLeaseWithReadback(db, {
            subscription: subArg, target: targetArg, item: itemArg,
            authLogin: scopedAuth.accountId ? scopedAuth.expectedLogin : authLogin,
            accountId: scopedAuth.accountId, expectedLogin: scopedAuth.expectedLogin,
            cfg, secretsPath, instanceId: resolvedInstanceId, ttlMinutes: claimTtlMinutes, nowMs: ts, execFn,
          });
        },
        onDispatchAbort: useReadback ? (claimRes, { reason, nowMs: ts }) => releaseClaimedLeaseOnAbort(db, claimRes, { reason, nowMs: ts, execFn }) : null,
        nowMs, execFn, notifyFn, env, hostAdapter,
        ...(hostRegistry ? { hostRegistry } : {}),
      });
      if (res.code === 'github_account_auth_failed') {
        console.warn(`[github-auth] failed closed on retry for ${row.repo}#${row.number} (${res.accountId || target.unit}): ${res.reason || res.detail || res.code}`);
      } else if (res.code === 'github_identity_mismatch') {
        await handleClaimLeaseIdentityMismatch(db, cfg, {
          repo: row.repo, sub, target, item, res, eventKey: row.event_key,
          signalsByNumber: new Map([[Number(item.number), signals]]),
          nowMs, execFn, notifyFn, fetchFn, secretsPath,
        });
        mismatchStore = db.getKv(GITHUB_IDENTITY_MISMATCH_KV, {}) || {};
      }
      results.push({ eventKey: row.event_key, repo: row.repo, number: row.number, ...res, ...(ignoredStaleLeases?.length ? { ignoredStaleLeases } : {}) });
      if (res.status !== 'skipped_leased' && res.status !== 'skipped_occupied' && res.status !== 'already_processed') {
        actualDispatchAttempts += 1;
      }
      if (actualDispatchAttempts >= RETRY_DISPATCH_LIMIT || scannedRows >= RETRY_MAX_SCAN_PER_TICK) break;
    }

    if (actualDispatchAttempts >= RETRY_DISPATCH_LIMIT || scannedRows >= RETRY_MAX_SCAN_PER_TICK) {
      if (!exhausted || (phase === 1 && initialCursor) || actualDispatchAttempts >= RETRY_DISPATCH_LIMIT) {
        nextPersistCursor = pageCursor;
      }
      break;
    }
    if (exhausted) {
      if (hasKeysetConn && phase === 1 && initialCursor) {
        phase = 2;
        pageCursor = null;
        continue;
      }
      nextPersistCursor = null;
      break;
    }
    if (!hasKeysetConn) fallbackLimit += RETRY_PAGE_SIZE;
    else if (!lastRowInPage) break;
  }

  if (hasKeysetConn && typeof db?.setKv === 'function' && (nextPersistCursor !== null || initialCursor !== null)) {
    db.setKv(RETRY_SCAN_CURSOR_KV, nextPersistCursor, nowMs);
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
  const repoScope = resolveOrchScope(repoConfig, { repo: warningInfo?.repo });
  const repo = String(repoScope?.repo || repoConfig?.repo || warningInfo?.repo || '').trim();
  const warningText = String(warningInfo?.warning || '').trim();
  if (!repo || !warningText) return;

  const alertTitle = `[GitHub Projects 同步告警] ${repo}`;
  const controlSub =
    (cfg?.subscriptions || []).find(
      (s) => s.enabled !== false && (s.scopeKey ? s.scopeKey === repoScope.scopeKey : s.repo === repo) && s.role === 'control'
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
    hostRegistry = undefined,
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
        repoCfg.scopeKey || repoCfg,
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
      env,
      hostAdapter,
      hostRegistry,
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
    env,
    hostAdapter,
    hostRegistry,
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
          env,
          hostAdapter,
          hostRegistry,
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
