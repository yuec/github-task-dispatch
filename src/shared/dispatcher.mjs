import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { promisify } from 'node:util';
import {
  QUOTA_ERROR_RE,
  extractSessionIdFromOutput,
  getDefaultHostRegistry,
  isQuotaOrCapacityError,
} from './hosts/index.mjs';
import { failDispatchBeforeSend, resolveDispatchRouteTarget } from './dispatch-routing.mjs';
import {
  DELIVERY_DETAILS,
  classifyDeliveryError,
  classifyDeliveryResult,
  formatUnconfirmedDetail,
  trackHostDelivery,
} from './host-delivery.mjs';
import { normalizeScopedGithubAuthError, resolveScopedGithubAccountStrict } from './github-accounts.mjs';
import { getRememberedRepoLocalPath } from './workspace.mjs';
import { buildDispatchPrompt } from './prompt-builder.mjs';
import { resolveScopeComponents } from './scope-key.mjs';

function resolveDispatchScope(item, subscription) {
  return (
    (item?.scope_key || item?.scopeKey ? resolveScopeComponents(item) : null) ||
    resolveScopeComponents(subscription) ||
    resolveScopeComponents(item)
  );
}

const execFileAsync = promisify(execFile);

export const AUTO_RETRY_DELAYS_MS = [15_000, 60_000, 180_000];
export const MAX_AUTO_RETRIES = AUTO_RETRY_DELAYS_MS.length;
export { QUOTA_ERROR_RE, isQuotaOrCapacityError };

export function parseNewConversationId(output = '') {
  return extractSessionIdFromOutput(output);
}

export function buildModelTryChain(primaryModel = 'inherit', fallbackModels = [], cfg = null) {
  const rawPrimary = String(primaryModel || cfg?.defaultModel || 'inherit').trim() || 'inherit';
  const rawFallbacks = [
    ...(Array.isArray(fallbackModels) ? fallbackModels : []),
    ...(Array.isArray(cfg?.defaultFallbackModels) ? cfg.defaultFallbackModels : []),
  ]
    .map((m) => String(m || '').trim())
    .filter(Boolean);

  const chain = [];
  const seen = new Set();
  chain.push(rawPrimary);
  seen.add(rawPrimary);

  for (const fb of rawFallbacks) {
    if (fb === 'inherit' || seen.has(fb)) continue;
    seen.add(fb);
    chain.push(fb);
  }
  return chain;
}

export function scheduleFailedDispatchRetry(
  db,
  eventKey,
  detail = '',
  { retryable = true, targetConversationId = undefined, fallbackAttempts = undefined, nowMs = Date.now() } = {}
) {
  const prev = db.getDispatchByEventKey(eventKey);
  const curRetries = Number(prev?.retry_count || 0);
  const cleanDetail = String(detail || '').trim();
  if (!retryable || curRetries >= MAX_AUTO_RETRIES) {
    db.updateDispatchStatus(
      eventKey,
      'failed',
      {
        detail: cleanDetail || (retryable ? 'Dispatch failed (max retries reached)' : 'Dispatch failed'),
        targetConversationId,
        fallbackAttempts,
        retryCount: curRetries,
        nextRetryAt: 0,
      },
      nowMs
    );
    return { scheduled: false, retryCount: curRetries, nextRetryAt: 0 };
  }

  const delayMs = AUTO_RETRY_DELAYS_MS[curRetries];
  const nextCount = curRetries + 1;
  const nextRetryAt = Number(nowMs) + delayMs;
  const annotated = cleanDetail
    ? `${cleanDetail} (retry ${nextCount}/${MAX_AUTO_RETRIES} in ${Math.round(delayMs / 1000)}s)`
    : `Dispatch failed (retry ${nextCount}/${MAX_AUTO_RETRIES} in ${Math.round(delayMs / 1000)}s)`;

  db.updateDispatchStatus(
    eventKey,
    'failed',
    {
      detail: annotated,
      targetConversationId,
      fallbackAttempts,
      retryCount: nextCount,
      nextRetryAt,
    },
    nowMs
  );
  return { scheduled: true, retryCount: nextCount, nextRetryAt };
}

export async function sendDesktopNotification(title, body, { execFn = execFileAsync } = {}) {
  if (process.env.GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT === '1') {
    return false;
  }
  try {
    if (platform() === 'darwin') {
      await execFn('osascript', [
        '-e',
        `display notification ${JSON.stringify(String(body || ''))} with title ${JSON.stringify(String(title || ''))}`,
      ]);
      return true;
    }
    await execFn('notify-send', [String(title || ''), String(body || '')]);
    return true;
  } catch {
    return false;
  }
}

async function invokeDispatchAbort(onDispatchAbort, preDispatchResult, reason, nowMs) {
  if (typeof onDispatchAbort !== 'function' || !preDispatchResult?.ok) return;
  try {
    await onDispatchAbort(preDispatchResult, { reason, nowMs });
  } catch {
    // Best-effort lease cleanup on failed dispatch
  }
}

export async function executeDispatchTarget(
  db,
  cfg,
  {
    subscription,
    target,
    item,
    signals = {},
    triggerReason = 'stage_rule',
    eventKey,
    summary = '',
    ignoreCooldown = false,
    force = false,
    dryRun = false,
    trackOccupancy = true,
    scheduleRetry = true,
    reopenClaimed = false,
    promptOverride = '',
    beforeDispatch = null,
    onDispatchAbort = null,
    controlNodeId = undefined,
    env = process.env,
    hostRegistry = getDefaultHostRegistry(), hostAdapter: hostAdapterOverride = null,
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
  }
) {
  if (!subscription || !item || !target) {
    throw new Error('Missing subscription, item, or target');
  }

  const slot = target.slot || 'default';
  const unit = target.unit || subscription.unit;
  const routeMode = target.routeMode || subscription.routeMode || 'per-role';
  const effectiveEventKey =
    eventKey ||
    `manual:${subscription.id}:${item.repo}#${item.number}:${slot}:${nowMs}:${Math.random().toString(36).slice(2, 6)}`;

  let scopedAccount = null;
  let scopedAuthErr = null;
  if (cfg) {
    try {
      scopedAccount = resolveScopedGithubAccountStrict(cfg, {
        repo: item.repo,
        subscription,
        member: target.memberId || unit,
      });
    } catch (err) {
      scopedAuthErr = normalizeScopedGithubAuthError(err);
    }
  }

  const modelChain = buildModelTryChain(target.model ?? subscription.model, target.fallbackModels ?? subscription.fallbackModels, cfg);
  const effectiveControlNodeId =
    controlNodeId !== undefined
      ? String(controlNodeId || '').trim()
      : String(db?.getClusterState?.()?.centerNodeId || '').trim();
  const routeDecision = resolveDispatchRouteTarget({
    cfg,
    subscription,
    target,
    controlNodeId: effectiveControlNodeId,
    db,
    env,
    hostRegistry, hostAdapter: hostAdapterOverride,
  });
  const { targetNodeId, targetHostId } = routeDecision;
  const isRemoteNodeTarget = Boolean(
    targetNodeId && effectiveControlNodeId && targetNodeId !== effectiveControlNodeId
  );
  const prompt = promptOverride
    ? String(promptOverride)
    : buildDispatchPrompt({
        subscription, item, signals, slot, unit, triggerReason, eventKey: effectiveEventKey, summary, cfg,
        githubAccountId: isRemoteNodeTarget ? '' : scopedAccount?.id || '',
        forRemote: isRemoteNodeTarget,
      });
  const isCliRoute = routeMode !== 'active-pane' && routeMode !== 'notify-only';
  const isRevokedTarget = Boolean(routeDecision.revoked || target.status === 'failed');
  const revokedDetail = routeDecision.revoked
    ? 'target_node_revoked'
    : String(target.reason || 'target_node_revoked').trim();

  if (dryRun) {
    return {
      dispatched: false,
      dryRun: true,
      status: isRevokedTarget ? 'failed' : target.status,
      ...(isRevokedTarget ? { code: 'target_node_revoked', reason: revokedDetail, detail: revokedDetail } : {}),
      ...(!isRevokedTarget && target.reason ? { reason: target.reason } : {}),
      routeMode,
      targetNodeId,
      targetHostId,
      ...(isCliRoute
        ? {
            effectiveRouteMode: routeDecision.effectiveRouteMode,
            ...(routeDecision.degradedReason ? { degradedReason: routeDecision.degradedReason } : {}),
          }
        : {}),
      unit,
      slot,
      conversationId: target.conversationId || '',
      modelChain,
      eventKey: effectiveEventKey,
      prompt,
    };
  }

  const prevLog = db.getDispatchByEventKey(effectiveEventKey);
  if (
    prevLog &&
    (prevLog.status === 'unconfirmed' ||
      (prevLog.delivery_id && ['queued', 'started'].includes(prevLog.status)))
  ) {
    return {
      dispatched: false,
      status: 'already_processed',
      previousStatus: prevLog.status,
      detail: prevLog.detail,
      deliveryId: prevLog.delivery_id || '',
      conversationId: prevLog.target_conversation_id,
      eventKey: effectiveEventKey,
    };
  }

  // Handle non-ready scheduling outcomes
  if (target.status === 'skipped_leased' || target.status === 'skipped_occupied') {
    return {
      dispatched: false,
      status: target.status,
      reason: target.reason,
      slot,
      unit,
      eventKey: effectiveEventKey,
    };
  }

  if (target.status === 'queued_busy' || target.status === 'unconfigured') {
    const scope = resolveDispatchScope(item, subscription);
    const claimed = db.claimDispatchEvent({
      eventKey: effectiveEventKey,
      subscriptionId: subscription.id,
      scopeKey: scope.scopeKey,
      gitHost: scope.gitHost,
      accountId: scope.accountId,
      repo: scope.repo,
      number: item.number,
      unit,
      slot,
      routeMode,
      targetNodeId,
      targetHostId,
      ruleReason: triggerReason,
      modelRequested: modelChain[0] || 'inherit',
      promptPreview: prompt,
      nowMs,
    });
    if (claimed || force) {
      db.updateDispatchStatus(
        effectiveEventKey,
        target.status,
        {
          detail: target.reason || target.status,
          unit,
          slot,
          routeMode,
          targetNodeId,
          targetHostId,
          promptPreview: prompt,
        },
        nowMs
      );
    }
    return {
      dispatched: false,
      status: target.status,
      reason: target.reason,
      slot,
      unit,
      eventKey: effectiveEventKey,
    };
  }

  const dispatchScope = resolveDispatchScope(item, subscription);

  // Cooldown guard
  if (!ignoreCooldown && !force) {
    const cooldownMs = Math.max(0, Number(subscription.cooldownSec ?? 20)) * 1000;
    if (cooldownMs > 0) {
      const lastAt = db.getLastDispatchedAtForSubscription(subscription.id, dispatchScope.scopeKey, item.number);
      if (lastAt && nowMs - lastAt < cooldownMs) {
        return {
          dispatched: false,
          status: 'cooldown',
          reason: `cooldown (${Math.ceil((lastAt + cooldownMs - nowMs) / 1000)}s remaining)`,
          slot,
          unit,
          eventKey: effectiveEventKey,
        };
      }
    }
  }

  // Claim atomically unless already queued_busy or forced retry
  if (prevLog) {
    const allowedReopen =
      force ||
      prevLog.status === 'queued_busy' ||
      prevLog.status === 'failed' ||
      prevLog.status === 'unconfigured' ||
      prevLog.status === 'claim_backoff' ||
      (reopenClaimed && prevLog.status === 'claimed');
    if (!allowedReopen) {
      return {
        dispatched: false,
        status: 'already_processed',
        reason: `event already processed (${prevLog.status})`,
        eventKey: effectiveEventKey,
      };
    }
    db.updateDispatchStatus(
      effectiveEventKey,
      'claimed',
      {
        deliveryId: '',
        targetNodeId,
        targetHostId,
        claimedNodeId: '',
        claimedHostId: '',
        unit,
        slot,
        routeMode,
        promptPreview: prompt,
      },
      nowMs
    );
  } else {
    const claimed = db.claimDispatchEvent({
      eventKey: effectiveEventKey,
      subscriptionId: subscription.id,
      scopeKey: dispatchScope.scopeKey,
      gitHost: dispatchScope.gitHost,
      accountId: dispatchScope.accountId,
      repo: dispatchScope.repo,
      number: item.number,
      unit,
      slot,
      routeMode,
      targetNodeId,
      targetHostId,
      ruleReason: triggerReason,
      modelRequested: modelChain[0] || 'inherit',
      promptPreview: prompt,
      nowMs,
    });
    if (!claimed) {
      return {
        dispatched: false,
        status: 'already_processed',
        reason: 'claim race lost',
        eventKey: effectiveEventKey,
      };
    }
  }

  const runExec =
    execFn ||
    ((bin, args, opts = {}) =>
      execFileAsync(bin, args, { encoding: 'utf8', timeout: 30_000, ...opts }));

  const notifyRunner =
    notifyFn || ((t, b) => sendDesktopNotification(t, b, { execFn: runExec }));

  let preDispatchResult = null;
  if (isRevokedTarget) {
    return failDispatchBeforeSend(db, effectiveEventKey, {
      code: 'target_node_revoked',
      detail: revokedDetail,
      unit,
      slot,
      routeMode,
      targetNodeId,
      targetHostId,
      prompt,
      nowMs,
    });
  }
  if (scopedAuthErr) {
    return failDispatchBeforeSend(db, effectiveEventKey, {
      code: 'github_account_auth_failed',
      detail: `github_account_auth_failed: ${scopedAuthErr.message}`,
      accountId: scopedAuthErr.accountId || '',
      unit,
      slot,
      routeMode,
      targetNodeId,
      targetHostId,
      prompt,
      nowMs,
    });
  }
  if (typeof beforeDispatch === 'function') {
    preDispatchResult = await beforeDispatch({
      subscription,
      target,
      item,
      signals,
      slot,
      unit,
      routeMode,
      eventKey: effectiveEventKey,
      nowMs,
    });
    if (preDispatchResult && preDispatchResult.ok === false) {
      const backoffStatus = preDispatchResult.status || 'claim_backoff';
      const backoffDetail = String(
        preDispatchResult.reason || preDispatchResult.detail || backoffStatus
      ).trim();
      db.updateDispatchStatus(
        effectiveEventKey,
        backoffStatus,
        {
          detail: backoffDetail,
          unit,
          slot,
          routeMode,
          promptPreview: prompt,
          retryCount: 0,
          nextRetryAt: 0,
        },
        nowMs
      );
      return {
        dispatched: false,
        status: backoffStatus,
        ...(preDispatchResult.code ? { code: preDispatchResult.code } : {}),
        ...(preDispatchResult.accountId ? { accountId: preDispatchResult.accountId } : {}),
        ...(preDispatchResult.expectedLogin ? { expectedLogin: preDispatchResult.expectedLogin } : {}),
        ...(preDispatchResult.actualLogin ? { actualLogin: preDispatchResult.actualLogin } : {}),
        reason: backoffDetail,
        detail: backoffDetail,
        routeMode,
        unit,
        slot,
        eventKey: effectiveEventKey,
        ...(preDispatchResult.claimNonce ? { claimNonce: preDispatchResult.claimNonce } : {}),
        ...(preDispatchResult.holder ? { holder: preDispatchResult.holder } : {}),
        ...(preDispatchResult.remoteAssignees
          ? { remoteAssignees: preDispatchResult.remoteAssignees }
          : {}),
      };
    }
  }

  // notify-only mode
  if (routeMode === 'notify-only') {
    if (cfg?.notifyDesktop !== false) {
      await notifyRunner(`[${unit}] ${item.repo} #${item.number}`, item.title || item.html_url);
    }
    db.updateDispatchStatus(
      effectiveEventKey,
      'notified',
      {
        detail: 'Desktop notification sent & unread incremented',
        promptPreview: prompt,
      },
      nowMs
    );
    db.upsertSubscriptionItem(
      subscription.id,
      dispatchScope,
      item.number,
      { pending_dispatch: 1, last_dispatch_action: triggerReason, increment_unread: 1 },
      nowMs
    );
    return {
      dispatched: true,
      status: 'notified',
      routeMode,
      targetNodeId,
      targetHostId,
      unit,
      slot,
      eventKey: effectiveEventKey,
    };
  }

  // Unified pending_pane sink for active-pane, pull-only hosts, remote nodes, and non-direct cli-session targets
  if (routeMode === 'active-pane' || !routeDecision.directLocal) {
    const isActivePane = routeMode === 'active-pane';
    const hasOwner = db.hasLiveActivePaneOwner(dispatchScope.scopeKey, nowMs, {
      nodeId: targetNodeId,
      hostId: targetHostId,
    });
    const isLocalTarget =
      !targetNodeId || (Boolean(effectiveControlNodeId) && targetNodeId === effectiveControlNodeId);
    const isPullOnlyTarget = routeDecision.targetAdapter?.capabilities?.dispatchTransport === 'pull-only';
    if (!isActivePane && trackOccupancy && !(isLocalTarget && isPullOnlyTarget)) {
      const baseTtlMs = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45)) * 60_000;
      const anchorCreatedAt = Number(prevLog?.created_at || nowMs);
      const occNowMs = anchorCreatedAt <= nowMs ? anchorCreatedAt : nowMs;
      db.acquireOccupancy({
        memberId: target.memberId || subscription.id,
        subscriptionId: subscription.id,
        scopeKey: dispatchScope.scopeKey,
        gitHost: dispatchScope.gitHost,
        accountId: dispatchScope.accountId,
        repo: dispatchScope.repo,
        number: item.number,
        slot,
        conversationId: target.conversationId || '',
        deliveryId: '',
        unit,
        targetNodeId,
        targetHostId,
        ttlMs: baseTtlMs + Math.max(0, nowMs - occNowMs),
        nowMs: occNowMs,
      });
    }
    const pendingDetail = isActivePane
      ? hasOwner ? 'Waiting for live active pane' : 'Waiting for active pane (none online)'
      : routeDecision.degradedReason || 'Queued for pane pull';
    const pendingTargetConvId =
      routeMode === 'per-role' || routeMode === 'pool' ? target.conversationId || '' : '';
    db.updateDispatchStatus(
      effectiveEventKey,
      'pending_pane',
      { detail: pendingDetail, promptPreview: prompt, targetConversationId: pendingTargetConvId },
      nowMs
    );
    db.upsertSubscriptionItem(
      subscription.id,
      dispatchScope,
      item.number,
      { pending_dispatch: 1, last_dispatch_action: triggerReason, increment_unread: 1 },
      nowMs
    );
    if (['pool', 'per-role', 'ephemeral'].includes(routeMode)) {
      db.notifyDispatchQueued?.({
        scopeKey: dispatchScope.scopeKey,
        targetNodeId,
        targetHostId,
        routeMode,
        eventKey: effectiveEventKey,
      });
    }
    if (!hasOwner && cfg?.notifyDesktop !== false) {
      try {
        await notifyRunner(
          `[${unit}] ${item.repo} #${item.number}`,
          `${item.title} (open GitHub Task Dispatch pane to receive)`
        );
      } catch {
        // desktop notify failure must not abort
      }
    }
    return {
      dispatched: true,
      status: 'pending_pane',
      routeMode,
      ...(isActivePane ? {} : { effectiveRouteMode: 'pending_pane' }),
      targetNodeId,
      targetHostId,
      unit,
      slot,
      eventKey: effectiveEventKey,
    };
  }

  const hostAdapter = routeDecision.hostAdapter;
  // cli-session delivery modes: pool | per-role | ephemeral
  const attempts = [];
  let lastError = '';
  let lastRetryable = true;
  let sentConvId = target.conversationId || '';
  let usedModel = '';
  let sentDetail = '';
  let delivery;
  let unconfirmedResult = null;

  for (let i = 0; i < modelChain.length; i++) {
    const model = modelChain[i];
    try {
      const invocation = {
        prompt, model, env, execFn: runExec,
        // A user retry after a confirmed failure needs a new correlation ID.
        eventKey: prevLog?.delivery_id && prevLog.status === 'failed'
          ? `${effectiveEventKey}:retry:${prevLog.delivery_id}`
          : effectiveEventKey,
        recovering: prevLog?.status === 'claimed' || prevLog?.detail === 'released_on_shutdown',
      };
      let res;
      if (routeMode === 'ephemeral' || target.isEphemeral) {
        const repoCfg = cfg?.repos?.find((r) => r.scopeKey === dispatchScope.scopeKey) || null;
        res = await hostAdapter.createSession({
          ...invocation,
          title: `[${unit}] ${item.repo}#${item.number}`,
          repoPath: repoCfg?.localPath || getRememberedRepoLocalPath(db, repoCfg || dispatchScope.scopeKey),
          projectId: repoCfg?.hostProjectId || '',
        });
      } else {
        if (!sentConvId) {
          throw new Error(`Missing conversationId for ${routeMode} dispatch (${unit})`);
        }
        res = await hostAdapter.sendMessage({ ...invocation, conversationId: sentConvId });
      }

      const stdout = String(res?.stdout || '').trim();
      const stderr = String(res?.stderr || '').trim();
      if (routeMode === 'ephemeral' || target.isEphemeral) {
        const parsedId = String(res?.sessionId || '').trim() || parseNewConversationId(stdout);
        if (parsedId) sentConvId = parsedId;
      }

      const classified = classifyDeliveryResult(res, { stdout, stderr });
      if (classified.outcome === 'unconfirmed') {
        unconfirmedResult = {
          model,
          deliveryId: classified.deliveryId,
          detail: classified.detail,
          completion: res?.completion,
        };
        attempts.push({ model, ok: false, error: classified.detail });
        break;
      }

      usedModel = model;
      if (classified.hasReceipt || classified.status === 'failed') {
        delivery = { ...res, status: classified.status, detail: classified.detail };
      }
      sentDetail = classified.detail;
      attempts.push({
        model,
        ok: classified.accepted,
        ...(classified.accepted ? {} : { error: sentDetail }),
      });
      break;
    } catch (err) {
      const errText = String(err?.stderr || err?.message || err || '').trim();
      const errClassification = classifyDeliveryError(err, errText);
      if (routeMode === 'ephemeral' || target.isEphemeral) {
        const errConvId = String(err?.sessionId || err?.conversationId || '').trim();
        if (errConvId) sentConvId = errConvId;
      }
      attempts.push({ model, ok: false, error: errText });

      if (errClassification.outcome === 'unconfirmed') {
        unconfirmedResult = {
          model,
          deliveryId: String(err?.deliveryId || '').trim(),
          detail: formatUnconfirmedDetail(err?.detail || errText),
          completion: err?.completion,
        };
        break;
      }

      lastError = errText;
      lastRetryable = errClassification.retryable !== false;
      const hasMoreModels = i < modelChain.length - 1;
      if (hasMoreModels && errClassification.allowModelFallback) {
        continue;
      }
      break;
    }
  }

  if (unconfirmedResult) {
    db.updateDispatchStatus(effectiveEventKey, 'unconfirmed', {
      ...(unconfirmedResult.deliveryId ? { deliveryId: unconfirmedResult.deliveryId } : {}),
      detail: unconfirmedResult.detail, targetConversationId: sentConvId, modelUsed: unconfirmedResult.model,
      fallbackAttempts: attempts, retryCount: 0, nextRetryAt: 0, promptPreview: prompt,
    }, nowMs);
    if (unconfirmedResult.deliveryId && unconfirmedResult.completion) {
      trackHostDelivery(db, {
        deliveryId: unconfirmedResult.deliveryId,
        completion: unconfirmedResult.completion,
      });
    }
    return {
      dispatched: false,
      status: 'unconfirmed',
      ...(unconfirmedResult.deliveryId ? { deliveryId: unconfirmedResult.deliveryId } : {}),
      detail: unconfirmedResult.detail,
      routeMode,
      unit,
      slot,
      conversationId: sentConvId,
      modelUsed: unconfirmedResult.model,
      fallbackAttempts: attempts,
      retryCount: 0,
      nextRetryAt: 0,
      eventKey: effectiveEventKey,
    };
  }

  if (usedModel) {
    const status = delivery?.status || 'sent';
    const accepted = status !== 'failed' && status !== 'unconfirmed';
    if (accepted && trackOccupancy) {
      const ttlMs = Math.max(5, Number(cfg?.defaultOccupancyTtlMin || 45)) * 60_000;
      const memberId = target.memberId || subscription.id;
      db.acquireOccupancy({
        memberId,
        subscriptionId: subscription.id,
        scopeKey: dispatchScope.scopeKey,
        gitHost: dispatchScope.gitHost,
        accountId: dispatchScope.accountId,
        repo: dispatchScope.repo,
        number: item.number,
        slot,
        conversationId: sentConvId,
        deliveryId: delivery?.deliveryId,
        unit,
        targetNodeId,
        targetHostId,
        ttlMs,
        nowMs,
      });
    }
    db.updateDispatchStatus(
      effectiveEventKey,
      status,
      {
        ...(delivery?.deliveryId ? { deliveryId: delivery.deliveryId } : {}),
        detail: sentDetail,
        targetConversationId: sentConvId,
        modelUsed: usedModel,
        fallbackAttempts: attempts,
        retryCount: 0,
        nextRetryAt: 0,
        promptPreview: prompt,
      },
      nowMs
    );
    trackHostDelivery(db, delivery);
    if (accepted) {
      db.upsertSubscriptionItem(subscription.id, dispatchScope, item.number, {
        pending_dispatch: 1, last_dispatch_action: triggerReason, last_dispatched_at: nowMs, increment_unread: 1,
      }, nowMs);
    } else if (status === 'failed') {
      await invokeDispatchAbort(onDispatchAbort, preDispatchResult, `dispatch_failed: ${sentDetail || 'delivery failed'}`, nowMs);
    }
    return {
      dispatched: accepted, status,
      ...(delivery?.deliveryId ? { deliveryId: delivery.deliveryId } : {}),
      ...(delivery ? { detail: sentDetail } : {}),
      routeMode, unit, slot, conversationId: sentConvId, modelUsed: usedModel, fallbackAttempts: attempts,
      eventKey: effectiveEventKey,
    };
  }

  const retryInfo = scheduleFailedDispatchRetry(db, effectiveEventKey, lastError, {
    retryable: scheduleRetry !== false && lastRetryable, targetConversationId: sentConvId, fallbackAttempts: attempts, nowMs,
  });
  await invokeDispatchAbort(onDispatchAbort, preDispatchResult, `dispatch_failed: ${lastError || 'unknown error'}`, nowMs);
  return {
    dispatched: false, status: 'failed', routeMode, unit, slot, detail: lastError,
    fallbackAttempts: attempts, eventKey: effectiveEventKey, ...retryInfo,
  };
}
