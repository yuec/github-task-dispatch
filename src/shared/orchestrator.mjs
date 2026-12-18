import { syncControlProgressCardsForRepo } from './channels/channel-engine.mjs';
import { pollControlChannels, pushControlEscalationsForRepo } from './channels/index.mjs';
import { executeDispatchTarget } from './dispatcher.mjs';
import { extractItemSignals } from './factory-protocol.mjs';
import { checkGhAuth, syncRepo } from './github-sync.mjs';
import { selectDispatchTargets } from './pool-scheduler.mjs';
import {
  evaluateEventTriggers,
  evaluateLabelTransition,
  matchesLabelCompoundRule,
  sortCandidatesByPriority,
} from './rule-engine.mjs';

function buildSlotEventKey(baseEventKey, slot, multiSlot = false) {
  if (!multiSlot && (!slot || slot === 'default')) {
    return baseEventKey;
  }
  return `${baseEventKey}:${slot}`;
}

/**
 * Process all subscriptions for one repo against synced Layer 1 items/events,
 * returning dispatch results. Works identically in daemon ticks and unit/integration tests.
 */
export async function evaluateAndDispatchRepo(
  db,
  cfg,
  repoConfig,
  { authLogin = '', nowMs = Date.now(), execFn = null, notifyFn = null, fetchFn, secretsPath = '' } = {}
) {
  const repo = repoConfig.repo;
  const subs = (cfg.subscriptions || []).filter((s) => s.enabled !== false && s.repo === repo);
  if (subs.length === 0) {
    return { repo, dispatched: [], skipped: [], escalations: [], progressUpdates: [] };
  }

  // Reap expired local occupancies first
  db.reapExpiredOccupancy(nowMs);

  const allRepoItems = db.listRepoItems({ repo, limit: 300 });
  const eventsByNumber = new Map();
  const signalsByNumber = new Map();

  for (const item of allRepoItems) {
    const events = db.listRepoEvents(repo, item.number);
    eventsByNumber.set(item.number, events);
    signalsByNumber.set(item.number, extractItemSignals(item, events, nowMs));
  }

  const dispatched = [];
  const candidates = [];

  for (const sub of subs) {
    const subForEval = {
      ...sub,
      rules: {
        ...sub.rules,
        allowSelfWakeMarkers:
          repoConfig.allowSelfWakeMarkers !== false && sub.rules?.allowSelfWakeMarkers !== false,
      },
    };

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
      const transition = evaluateLabelTransition(db, subForEval, item, nowMs, {
        commitEnter: false,
      });

      if (transition.exited || item.state !== 'open') {
        // Task left stage or closed: free worker occupancy immediately!
        db.releaseOccupancy({ subscriptionId: sub.id, repo, number: item.number });
        db.upsertSubscriptionItem(sub.id, repo, item.number, { pending_dispatch: 0 }, nowMs);
        continue;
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
          summary: `${signals.stage || 'rule'} matched (${transition.reason})`,
        });
      } else if (matchesLabelCompoundRule(item, subForEval.rules) && queuedByNumber.has(item.number)) {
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
      }

      // Check explicit <!-- wake:... --> and @mention events
      const evTriggers = evaluateEventTriggers(subForEval, item, events, { selfLogin: authLogin });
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

  // Sort globally by P0 > P1 > P2 > P3 then oldest updated first
  const sorted = sortCandidatesByPriority(candidates);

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

    const { targets } = selectDispatchTargets(
      db,
      cand.subscription,
      cand.item,
      cand.signals,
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
      const res = await executeDispatchTarget(db, cfg, {
        subscription: cand.subscription,
        target,
        item: cand.item,
        signals: cand.signals,
        triggerReason: cand.triggerReason,
        eventKey: evKey,
        summary: cand.summary,
        nowMs,
        execFn,
        notifyFn,
      });
      if (
        res.dispatched === true ||
        res.status === 'sent' ||
        res.status === 'notified' ||
        res.status === 'pending_pane' ||
        res.status === 'queued_busy' ||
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

  const escalations = await pushControlEscalationsForRepo(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    nowMs,
    fetchFn,
    secretsPath,
  });

  const progressUpdates = await syncControlProgressCardsForRepo(db, cfg, repoConfig, {
    allRepoItems,
    eventsByNumber,
    signalsByNumber,
    escalations,
    nowMs,
    fetchFn,
    secretsPath,
  });

  return { repo, dispatched, escalations, progressUpdates };
}

/**
 * Re-attempt failed dispatches whose backoff timer has elapsed.
 */
export async function processDueRetries(
  db,
  cfg,
  { nowMs = Date.now(), execFn = null, notifyFn = null } = {}
) {
  if (cfg.dispatchEnabled !== true) return [];
  const due = db.listPendingRetries(nowMs, 15);
  const results = [];

  for (const row of due) {
    if (String(row.event_key || '').startsWith('ch:') || Number(row.number || 0) <= 0) {
      continue;
    }
    const sub = (cfg.subscriptions || []).find((s) => s.id === row.subscription_id && s.enabled !== false);
    const item = db.getRepoItem(row.repo, row.number);
    if (!sub || !item || item.state !== 'open') {
      db.updateDispatchStatus(row.event_key, 'skipped', { detail: 'Retry skipped (closed or disabled)', nextRetryAt: 0 }, nowMs);
      continue;
    }
    const events = db.listRepoEvents(row.repo, row.number);
    const signals = extractItemSignals(item, events, nowMs);
    const { targets } = selectDispatchTargets(db, sub, item, signals, {
      nowMs,
      slotOverride: row.slot,
      force: false,
    });
    const target = targets[0];
    if (!target) continue;

    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals,
      triggerReason: row.rule_reason || 'retry',
      eventKey: row.event_key,
      ignoreCooldown: true,
      nowMs,
      execFn,
      notifyFn,
    });
    results.push({ eventKey: row.event_key, ...res });
  }

  return results;
}

/**
 * Full orchestrator cycle used by the Sidecar daemon:
 * 1. Check gh auth (cached);
 * 2. Sync each enabled repo once via ETag-aware poller;
 * 3. Evaluate & dispatch across all isolated subscriptions;
 * 4. Process due failed retries;
 * 5. Update sidecar_heartbeat KV.
 */
export async function runTickOnce(
  db,
  cfg,
  {
    nowMs = Date.now(),
    execFn = null,
    notifyFn = null,
    skipSync = false,
    includeChannels = true,
    fetchFn,
    secretsPath = '',
  } = {}
) {
  const auth = await resolveAuthCached(db, { nowMs, execFn });
  const enabledRepos = (cfg.repos || []).filter((r) => r.enabled !== false);
  const syncResults = [];
  const dispatchResults = [];
  let lastError = '';

  if (!auth.ok) {
    lastError = auth.error || 'GitHub CLI not authenticated';
  }

  for (const repoCfg of enabledRepos) {
    if (!skipSync && auth.ok) {
      const sRes = await syncRepo(db, repoCfg, {
        authLogin: auth.login,
        nowMs,
        ...(execFn ? { execFn } : {}),
      });
      syncResults.push(sRes);
      if (sRes.error && !lastError) {
        lastError = `${repoCfg.repo}: ${sRes.error}`;
      }
    }

    const dRes = await evaluateAndDispatchRepo(db, cfg, repoCfg, {
      authLogin: auth.login,
      nowMs,
      execFn,
      notifyFn,
      fetchFn,
      secretsPath,
    });
    dispatchResults.push(...dRes.dispatched);
  }

  const retryResults = await processDueRetries(db, cfg, { nowMs, execFn, notifyFn });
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
  const activeOccupancies = db.listActiveOccupancy({ nowMs }).length;

  db.setKv(
    'sidecar_heartbeat',
    {
      pid: process.pid,
      running: true,
      status: auth.ok ? (lastError ? 'degraded' : 'ok') : 'auth_error',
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
    retryResults,
    channelResults,
    activeOccupancies,
    lastError,
  };
}

async function resolveAuthCached(db, { nowMs = Date.now(), execFn = null } = {}) {
  const cached = db.getKv('gh_auth_cache', null);
  if (cached && cached.ok && Number(cached.checkedAt || 0) + 5 * 60_000 > nowMs) {
    return cached;
  }
  const fresh = await checkGhAuth(execFn ? { execFn } : undefined);
  const record = { ...fresh, checkedAt: nowMs };
  db.setKv('gh_auth_cache', record, nowMs);
  return record;
}
