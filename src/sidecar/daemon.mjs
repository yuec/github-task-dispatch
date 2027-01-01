import { refreshHostDeliveries } from '../shared/host-delivery.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isThinClientConfig } from '../shared/cluster/discovery-config.mjs';
import {
  acquireManagedSidecarLock,
  releaseManagedSidecarLock,
  resolveActiveHostAdapter,
  sidecarPaused,
} from '../shared/hosts/index.mjs';
import {
  ChannelSocketManager,
  listSlackFactoryRefreshTargets,
  createChannelDispatchCoordinator,
  drainChannelInbox,
  ensureFreshSlackConfigToken,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  getChannelSecret,
  isAllowedSlackAvatarUrl,
  isRateLimitSlackError,
  pollControlChannels,
  syncSlackWorkspaceUsers,
} from '../shared/channels/index.mjs';
import {
  loadConfig,
  selectActiveControlChannelSubs,
} from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { runAutoMergeQueueTick } from '../shared/auto-merge-queue.mjs';
import { checkFactoryConfigDrift } from '../shared/github-sync.mjs';
import { runTickOnce } from '../shared/orchestrator.mjs';
import { getConfigPath, getDataDir } from '../shared/paths.mjs';
import { publishDispatchQueued } from '../control/events.mjs';
import { createControlHost, updatePollingRuntimeStatus } from './control-host.mjs';
import { createEpochFence } from './epoch-fence.mjs';
import {
  createSidecarPendingRebindsWatcher,
  fetchDaemonConversationsSnapshot,
} from './pending-rebinds-watch.mjs';
import {
  buildChannelPollContext,
  createSingleFlightShutdown,
  drainAndReleaseCoordinator,
  getChannelDelayMs,
  getGithubDelayMs,
  loadConfigAtDataDir,
  persistSlackBotAvatar,
  readMtimeMs,
  recordChannelTickErrorHeartbeat,
  recordConfigErrorHeartbeat,
  recordGithubTickErrorHeartbeat,
  refreshSidecarHeartbeatRecord,
  shouldBlockSidecarStart,
  writeStartingSidecarHeartbeat,
  writeStoppedSidecarHeartbeat,
} from './thin-client-guard.mjs';

export function getSidecarLockPath(dataDirOverride = '') {
  return path.join(dataDirOverride || getDataDir(), 'sidecar.lock');
}

export function acquireSidecarLock(
  lockPath = getSidecarLockPath(),
  { pid = process.pid, mode = undefined, isPidAlive = undefined } = {}
) {
  return acquireManagedSidecarLock(lockPath, {
    pid,
    ...(mode !== undefined ? { mode } : {}),
    ...(typeof isPidAlive === 'function' ? { isPidAlive } : {}),
  });
}

export function releaseSidecarLock(lockHandle) {
  return releaseManagedSidecarLock(lockHandle);
}

export function hasActiveControlChannel(cfg) {
  return selectActiveControlChannelSubs(cfg).length > 0;
}

export function createSidecarRunner({
  loadConfigFn = loadConfig,
  getDbFn = getSharedDb,
  closeDbFn = closeSharedDb,
  runTickFn = runTickOnce,
  pollChannelsFn = pollControlChannels,
  drainChannelsFn = drainChannelInbox,
  configPath = '',
  secretsPath = '',
  configWatchIntervalMs = 3000,
  socketReconcileIntervalMs = 60_000,
  sleepWatchIntervalMs = 5_000,
  sleepDriftThresholdMs = 15_000,
  factoryRefreshIntervalMs = 60_000,
  userSyncIntervalMs = 60_000,
  saveConfigFn = null,
  ensureFreshConfigTokenFn = ensureFreshSlackConfigToken,
  syncWorkspaceUsersFn = syncSlackWorkspaceUsers,
  getChannelSecretFn = getChannelSecret,
  nowFn = () => Date.now(),
  socketManager = null,
  socketManagerFactory = null,
  SocketManagerClass = ChannelSocketManager,
  dispatchCoordinator = null,
  awaitInboxDrain = false,
  WebSocketCtor = globalThis.WebSocket,
  fetchFn = globalThis.fetch,
  execFn = null,
  notifyFn = null,
  hostAdapter = null,
  listLocalConversationsFn = null,
  localConversations = null,
  livenessGraceMs = undefined,
  unrefTimers = false,
  stopGraceMs = 2000,
  controlHost = null,
  onThinClientMode = null,
} = {}) {
  const activeHostAdapter = hostAdapter || resolveActiveHostAdapter(process.env);
  const hasExplicitConfigPath = Boolean(String(configPath || '').trim());
  const effectiveConfigPath = hasExplicitConfigPath ? configPath : getConfigPath();
  const effectiveDataDir = hasExplicitConfigPath ? path.dirname(effectiveConfigPath) : getDataDir();
  const effectiveSecretsPath =
    secretsPath ||
    (hasExplicitConfigPath
      ? path.join(path.dirname(effectiveConfigPath), 'channel-secrets.json')
      : '');
  let running = false;
  let stopping = false;
  let thinClientTriggered = false;
  let githubTimer = null;
  let channelTimer = null;
  let configWatchTimer = null;
  let sleepWatchTimer = null;
  let githubTickInFlight = null;
  let channelTickInFlight = null;
  let autoMergeInFlight = null;
  let busyReleaseDrainPromise = null;
  let busyReleaseDrainQueued = false;
  let channelTickQueued = false;
  let lastConfigMtimeMs = null;
  let currentChannelIntervalMs = 3000;
  let activeSocketManager = socketManager;
  let configReadError = null;
  let lastConfigErrorLogged = '';

  const readEffectiveConfig = () =>
    loadConfigFn === loadConfig ? loadConfig(effectiveConfigPath) : loadConfigFn();

  function clearPollingTimers() {
    if (githubTimer) { clearTimeout(githubTimer); githubTimer = null; }
    if (channelTimer) { clearTimeout(channelTimer); channelTimer = null; }
    channelTickQueued = false;
    busyReleaseDrainQueued = false;
  }

  function pauseForConfigReadError(source, err) {
    const rawErr = String(err?.message || err || 'Unknown config error');
    const errMsg = `Config read failed (${source}): ${rawErr}`;
    configReadError = errMsg;
    clearPollingTimers();
    activeSocketManager?.stop?.();
    if (lastConfigErrorLogged !== rawErr) {
      lastConfigErrorLogged = rawErr;
      console.error(`[sidecar] ${errMsg}`);
    }
    if (!stopping && running) {
      recordConfigErrorHeartbeat(getDbFn(), process.pid, errMsg, Date.now());
    }
  }

  function recoverFromConfigError(cfg) {
    configReadError = null;
    lastConfigErrorLogged = '';
    lastConfigMtimeMs = readMtimeMs(effectiveConfigPath);
    lastHeartbeatRefreshAt = Date.now();
    refreshSidecarHeartbeatRecord(getDbFn(), process.pid, lastHeartbeatRefreshAt, {
      clearError: true,
    });
    if (stopping || !running || epochFence.isFenced()) return;
    try {
      reconcileChannelServices(cfg);
    } catch (reconcileErr) {
      console.warn('[sidecar] channel reconcile failed during config recovery:', reconcileErr?.message || reconcileErr);
    }
    if (!githubTimer && !githubTickInFlight && !stopping && running && !epochFence.isFenced()) {
      void runGithubTick();
    }
    if (typeof controlHost?.syncWithConfig === 'function') {
      void controlHost.syncWithConfig().catch((syncErr) => {
        console.error('[sidecar] control-host config sync failed:', syncErr?.message || syncErr);
      });
    }
  }

  function readRuntimeConfigOrPause(source = 'runtime') {
    if (stopping || !running) return null;
    try {
      const cfg = readEffectiveConfig();
      if (abortIfThinClient(cfg)) return null;
      if (configReadError) {
        recoverFromConfigError(cfg);
      }
      return cfg;
    } catch (err) {
      pauseForConfigReadError(source, err);
      return null;
    }
  }

  function readActiveGuardCfg(source, { checkFence = true } = {}) {
    if (stopping || !running) return null;
    if (checkFence && epochFence.isFenced()) return null;
    return readRuntimeConfigOrPause(source);
  }

  function abortIfThinClient(cfg) {
    if (!isThinClientConfig(cfg)) return false;
    stopping = true;
    running = false;
    clearPollingTimers();
    if (configWatchTimer) {
      clearInterval(configWatchTimer);
      configWatchTimer = null;
    }
    if (sleepWatchTimer) {
      clearInterval(sleepWatchTimer);
      sleepWatchTimer = null;
    }
    activeSocketManager?.stop?.();
    pendingWatcher?.stop?.();
    if (!thinClientTriggered) {
      thinClientTriggered = true;
      onThinClientMode?.();
    }
    return true;
  }

  const epochFence = createEpochFence({
    getDbFn,
    onEnterFence: () => { clearPollingTimers(); activeSocketManager?.stop?.(); },
    onRecoverCenter: () => {
      const cfg = readActiveGuardCfg('onRecoverCenter', { checkFence: false });
      if (!cfg) return;
      reconcileChannelServices(cfg);
      void runGithubTick();
    },
  });
  controlHost?.setOnFenceChanged?.(() => { epochFence.isFenced(); });

  function scheduleBusyReleaseDrain() {
    if (!readActiveGuardCfg('scheduleBusyReleaseDrain')) return;
    if (busyReleaseDrainPromise) {
      busyReleaseDrainQueued = true;
      return;
    }
    busyReleaseDrainPromise = Promise.resolve()
      .then(async () => {
        do {
          busyReleaseDrainQueued = false;
          const cfg = readActiveGuardCfg('scheduleBusyReleaseDrain:loop');
          if (!cfg) break;
          await drainChannelsFn(getDbFn(), cfg, {
            nowMs: nowFn(),
            fetchFn,
            execFn,
            notifyFn,
            secretsPath: effectiveSecretsPath,
            coordinator: activeDispatchCoordinator,
            awaitInboxDrain,
          });
        } while (busyReleaseDrainQueued && !stopping && running && !configReadError && !epochFence.isFenced());
      })
      .catch(() => {
        // ignore re-drain errors so coordinator and daemon remain healthy
      })
      .finally(() => {
        busyReleaseDrainPromise = null;
      });
  }

  const activeDispatchCoordinator =
    dispatchCoordinator ||
    createChannelDispatchCoordinator({
      onBusyReleased: scheduleBusyReleaseDrain,
    });
  const pendingWatcher = createSidecarPendingRebindsWatcher({
    getDbFn,
    loadConfigFn: () => readRuntimeConfigOrPause('pendingRebindsWatch'),
    configPath: effectiveConfigPath,
    hostAdapter: activeHostAdapter,
    listLocalConversationsFn,
    localConversations,
    fetchFn,
    controlHost,
    nowFn,
    shouldAbortFn: () => stopping || !running || Boolean(configReadError) || epochFence.isFenced(),
    onThinClientMode: (cfg) => abortIfThinClient(cfg),
    onControlSettled: () => scheduleBusyReleaseDrain(),
  });
  controlHost?.setOnRebindSettled?.((evt) => {
    if (evt?.role === 'control') scheduleBusyReleaseDrain();
  });
  let catchUpSignalSeq = 0;
  let lastSleepWatchAt = nowFn();
  let lastFactoryRefreshAt = 0;
  let lastHeartbeatRefreshAt = 0;
  const lastUserSyncAt = new Map();
  const lastReconcilePollAt = new Map();
  const lastPollingAccountPollAt = new Map();
  const accountRateLimitUntil = new Map();

  function refreshSidecarHeartbeat(nowMs = Date.now(), { force = false } = {}) {
    if (stopping || !running) return;
    if (!force && nowMs - lastHeartbeatRefreshAt < 20_000) return;
    lastHeartbeatRefreshAt = nowMs;
    refreshSidecarHeartbeatRecord(getDbFn(), process.pid, nowMs);
  }

  function ensureSocketManager() {
    if (activeSocketManager) return activeSocketManager;
    const db = getDbFn();
    const safeSocketLoadConfigFn = () => readRuntimeConfigOrPause('socketManager');
    if (typeof socketManagerFactory === 'function') {
      activeSocketManager = socketManagerFactory({
        db,
        loadConfigFn: safeSocketLoadConfigFn,
        secretsPath: effectiveSecretsPath,
        WebSocketCtor,
        fetchFn,
        execFn,
        notifyFn,
        dispatchCoordinator: activeDispatchCoordinator,
        awaitInboxDrain,
        onNeedCatchUp: () => triggerChannelPollNow(),
      });
    } else if (SocketManagerClass) {
      activeSocketManager = new SocketManagerClass({
        db,
        loadConfigFn: safeSocketLoadConfigFn,
        secretsPath: effectiveSecretsPath,
        WebSocketCtor,
        fetchFn,
        execFn,
        notifyFn,
        dispatchCoordinator: activeDispatchCoordinator,
        awaitInboxDrain,
        onNeedCatchUp: () => triggerChannelPollNow(),
      });
    }
    return activeSocketManager;
  }

  function isSocketActiveForSub(mgr, sub, cursorRow, nowMs = nowFn()) {
    if (!mgr || !cursorRow?.cursor) return false;
    if (mgr.needsCatchUp?.(sub.id)) return false;
    const connected =
      typeof mgr.isSubscriptionSocketActive === 'function'
        ? Boolean(mgr.isSubscriptionSocketActive(sub.id))
        : typeof mgr.isSubscriptionSocketConnected === 'function'
          ? Boolean(mgr.isSubscriptionSocketConnected(sub.id))
          : false;
    if (!connected) return false;
    const lastPollAt = Math.max(
      Number(cursorRow?.last_poll_at || 0),
      lastReconcilePollAt.get(sub.id) || 0
    );
    if (
      Number(socketReconcileIntervalMs) > 0 &&
      nowMs - lastPollAt >= Number(socketReconcileIntervalMs)
    ) {
      return false;
    }
    return true;
  }

  function scheduleChannelTick(delayMs) {
    if (stopping || !running) return;
    if (channelTimer) {
      clearTimeout(channelTimer);
      channelTimer = null;
    }
    channelTimer = setTimeout(() => {
      channelTimer = null;
      void runChannelTick();
    }, Math.max(0, delayMs));
    if (unrefTimers) channelTimer.unref?.();
  }

  function reconcileSocketManager(cfg) {
    const mgr = ensureSocketManager();
    if (!mgr) return;
    if (hasActiveControlChannel(cfg)) {
      mgr.reconcile?.(cfg);
    } else {
      mgr.reconcile?.(cfg);
      mgr.stop?.();
    }
  }

  function reconcileChannelServices(cfg) {
    if (stopping || !running) return;
    if (abortIfThinClient(cfg)) return;
    if (epochFence.isFenced()) return;

    const active = hasActiveControlChannel(cfg);
    reconcileSocketManager(cfg);

    if (!active) {
      channelTickQueued = false;
      if (channelTimer) {
        clearTimeout(channelTimer);
        channelTimer = null;
      }
      try {
        updatePollingRuntimeStatus(getDbFn(), cfg, [], Date.now());
      } catch {
        // ignore runtime status cleanup error
      }
      return;
    }

    const nextIntervalMs = getChannelDelayMs(cfg);
    const intervalChanged = nextIntervalMs !== currentChannelIntervalMs;
    currentChannelIntervalMs = nextIntervalMs;

    if (!channelTickInFlight && !channelTimer) {
      void runChannelTick();
    } else if (intervalChanged && channelTimer && !channelTickInFlight) {
      scheduleChannelTick(nextIntervalMs);
    }
  }

  async function runChannelTick({ forcePoll = false } = {}) {
    if (stopping || !running || epochFence.isFenced()) return;
    if (channelTickInFlight) {
      channelTickQueued = true;
      return channelTickInFlight;
    }

    if (channelTimer) {
      clearTimeout(channelTimer);
      channelTimer = null;
    }

    let nextDelayMs = currentChannelIntervalMs;
    let stillActive = false;

    let work = null;
    work = (async () => {
      try {
        await Promise.resolve();
        if (stopping || !running || epochFence.isFenced()) return;
        const db = getDbFn();
        const cfg = readActiveGuardCfg('runChannelTick');
        if (!cfg) return;
        nextDelayMs = getChannelDelayMs(cfg);
        currentChannelIntervalMs = nextDelayMs;

        reconcileSocketManager(cfg);

        if (!hasActiveControlChannel(cfg) || epochFence.isFenced()) {
          stillActive = false;
          updatePollingRuntimeStatus(db, cfg, [], Date.now());
          return;
        }
        stillActive = true;

        const mgr = activeSocketManager;
        const nowMs = nowFn();

        // Background App Factory config token refresh (keeps xoxe-1-... alive proactively)
        if (
          Number(factoryRefreshIntervalMs) > 0 &&
          nowMs - lastFactoryRefreshAt >= Number(factoryRefreshIntervalMs)
        ) {
          lastFactoryRefreshAt = nowMs;
          const options = { db, secretsPath: effectiveSecretsPath, bufferMs: 30 * 60 * 1000 };
          for (const teamId of listSlackFactoryRefreshTargets(options)) {
            if (!readActiveGuardCfg('runChannelTick:tokenRefresh')) return;
            await ensureFreshConfigTokenFn({
              ...options,
              teamId,
              fetchFn,
            }).catch(() => {});
          }
          if (!readActiveGuardCfg('runChannelTick:afterTokenRefresh')) return;
        }

        // Background Slack workspace user directory sync (powers @mention resolution)
        if (Number(userSyncIntervalMs) > 0 && typeof db?.upsertChannelUsers === 'function') {
          const activeSlackAcctIds = new Set();
          for (const sub of selectActiveControlChannelSubs(cfg)) {
            if (sub.humanChannel.provider === 'slack') {
              activeSlackAcctIds.add(sub.humanChannel.accountId);
            }
          }
          for (const acctId of activeSlackAcctIds) {
            const prevSync = lastUserSyncAt.get(acctId) || 0;
            if (nowMs - prevSync < Number(userSyncIntervalMs)) continue;
            if (!readActiveGuardCfg('runChannelTick:beforeUserSync')) return;
            lastUserSyncAt.set(acctId, nowMs);
            const secret = getChannelSecretFn(acctId, effectiveSecretsPath);
            if (!secret?.botToken) continue;
            const users = await syncWorkspaceUsersFn(secret, { maxPages: 3, fetchFn }).catch(
              () => []
            );
            const postSyncCfg = readActiveGuardCfg('runChannelTick:afterUserSync');
            if (!postSyncCfg) return;
            if (Array.isArray(users) && users.length > 0) {
              try {
                db.upsertChannelUsers(acctId, users, nowMs);
              } catch {
                // ignore DB user cache failure
              }
            }
            const slackAcct = (postSyncCfg?.channelAccounts || []).find((a) => a.id === acctId);
            if (slackAcct && slackAcct.provider === 'slack') {
              const fromUsers = Array.isArray(users)
                ? users.find((u) => u.id === slackAcct.accountId)?.avatar_url || ''
                : '';
              const botAvatarUrl =
                (isAllowedSlackAvatarUrl(fromUsers) ? fromUsers : '') ||
                (await fetchSlackBotAvatarUrl({
                  botToken: secret.botToken,
                  botId: slackAcct.botId,
                  userId: slackAcct.accountId,
                  fetchFn,
                }).catch(() => ''));
              if (!readActiveGuardCfg('runChannelTick:afterBotAvatar')) return;
              if (botAvatarUrl && isAllowedSlackAvatarUrl(botAvatarUrl)) {
                const canPersist =
                  typeof saveConfigFn === 'function' ||
                  loadConfigFn === loadConfig ||
                  hasExplicitConfigPath;
                if (canPersist) {
                  await persistSlackBotAvatar({
                    acctId,
                    botAvatarUrl,
                    configPath: effectiveConfigPath,
                    readActiveCfgFn: () => readActiveGuardCfg('runChannelTick:avatarSaveLock'),
                    saveConfigFn,
                  });
                }
                if (!readActiveGuardCfg('runChannelTick:beforeAvatarFetch')) return;
                await fetchSlackAvatarDataUrl(botAvatarUrl, { fetchFn }).catch(() => '');
              }
            }
          }
        }

        const activeCfg = readActiveGuardCfg('runChannelTick:beforePoll');
        if (!activeCfg) return;
        nextDelayMs = getChannelDelayMs(activeCfg);
        currentChannelIntervalMs = nextDelayMs;
        if (!hasActiveControlChannel(activeCfg)) {
          stillActive = false;
          updatePollingRuntimeStatus(db, activeCfg, [], Date.now());
          return;
        }

        const pollStartSeq = catchUpSignalSeq;
        const {
          prePollCatchUpSnapshot,
          pollingAccountSubCounts,
          activeSubById,
        } = buildChannelPollContext(activeCfg, mgr);

        const results = await pollChannelsFn(db, activeCfg, {
          nowMs,
          fetchFn,
          execFn,
          notifyFn,
          secretsPath: effectiveSecretsPath,
          awaitInboxDrain,
          dispatchCoordinator: activeDispatchCoordinator,
          shouldSkipSubscriptionPoll: (sub, cursorRow) => {
            if (isSocketActiveForSub(mgr, sub, cursorRow, nowMs)) return true;
            const acctId = sub?.humanChannel?.accountId;
            if (!forcePoll && acctId) {
              const rlUntil = accountRateLimitUntil.get(acctId) || 0;
              if (rlUntil > nowMs) return true;
              const subCount = pollingAccountSubCounts.get(acctId) || 0;
              if (subCount > 1 && cursorRow?.cursor) {
                const minIntervalMs = Math.max(nextDelayMs, subCount * 2000);
                const lastAcctAt = lastPollingAccountPollAt.get(acctId) || 0;
                if (lastAcctAt > 0 && nowMs >= lastAcctAt && nowMs - lastAcctAt < minIntervalMs) {
                  return true;
                }
              }
            }
            return false;
          },
          onSubscriptionPolled: (sub, result) => {
            if (!result || result.skipped || result.error) return;
            lastReconcilePollAt.set(sub.id, nowMs);
            if (!mgr) return;
            const snap = prePollCatchUpSnapshot.get(sub.id);
            const currentEpoch = mgr.getCatchUpEpoch?.(sub.id) ?? 0;
            if (snap?.needs === true && catchUpSignalSeq === pollStartSeq && currentEpoch === snap.epoch) {
              mgr.markCatchUpDone?.(sub.id, snap.epoch);
            }
          },
        });
        for (const res of Array.isArray(results) ? results : []) {
          const sub = activeSubById.get(res?.subscriptionId);
          const acctId = sub?.humanChannel?.accountId;
          if (!acctId) continue;
          if (!res?.skipped) {
            lastPollingAccountPollAt.set(acctId, nowMs);
          }
          if (res?.error && isRateLimitSlackError(res.error, res.slackError)) {
            accountRateLimitUntil.set(
              acctId,
              nowMs + Math.max(15_000, Number(res.retryAfterMs || 0))
            );
          } else if (res && !res.skipped && !res.error) {
            accountRateLimitUntil.delete(acctId);
          }
        }
        const postPollCfg = readActiveGuardCfg('runChannelTick:afterPoll', { checkFence: false });
        if (!postPollCfg) return;
        updatePollingRuntimeStatus(db, postPollCfg, results, nowMs);
        refreshSidecarHeartbeat(Date.now());
      } catch (err) {
        if (!stopping && running && !configReadError) {
          const errMsg = String(err?.message || err || 'Unknown channel tick error').trim();
          recordChannelTickErrorHeartbeat(getDbFn(), process.pid, errMsg, Date.now());
          // keep non-overlapping channel polling loop alive across transient errors
          const latestCfg = readRuntimeConfigOrPause('runChannelTick:catch');
          stillActive = Boolean(latestCfg) && hasActiveControlChannel(latestCfg);
        } else {
          stillActive = false;
        }
      } finally {
        if (channelTickInFlight === work) {
          channelTickInFlight = null;
        }
        if (!stopping && running && stillActive && !configReadError && !epochFence.isFenced()) {
          if (channelTickQueued) {
            channelTickQueued = false;
            scheduleChannelTick(0);
          } else {
            scheduleChannelTick(nextDelayMs);
          }
        } else {
          channelTickQueued = false;
        }
      }
    })();

    channelTickInFlight = work;
    return work;
  }

  function triggerChannelPollNow() {
    catchUpSignalSeq++;
    if (!readActiveGuardCfg('triggerChannelPollNow')) return Promise.resolve();
    if (channelTickInFlight) {
      channelTickQueued = true;
      return channelTickInFlight;
    }
    if (channelTimer) {
      clearTimeout(channelTimer);
      channelTimer = null;
    }
    return runChannelTick({ forcePoll: true });
  }

  async function runGithubTick() {
    if (stopping || !running || epochFence.isFenced()) return;
    if (githubTickInFlight) return githubTickInFlight;

    if (githubTimer) {
      clearTimeout(githubTimer);
      githubTimer = null;
    }

    let nextDelayMs = 30_000;
    let work = null;
    work = (async () => {
      try {
        await Promise.resolve();
        if (stopping || !running || epochFence.isFenced()) return;
        const db = getDbFn();
        const cfg = readActiveGuardCfg('runGithubTick');
        if (!cfg) return;
        nextDelayMs = getGithubDelayMs(cfg);
        await refreshHostDeliveries(db, activeHostAdapter, nowFn()).catch(() => {});
        const {
          conversationsSnapshot,
          conversationsFetched,
          livenessAvailable,
        } = await fetchDaemonConversationsSnapshot({
          localConversations,
          listLocalConversationsFn,
          activeHostAdapter,
          fetchFn,
        });
        const tickNowMs = nowFn();
        if (!readActiveGuardCfg('runGithubTick:beforePromote')) return;
        await pendingWatcher.promoteWithSnapshot({
          nowMs: tickNowMs,
          livenessAvailable,
          localConversations: conversationsSnapshot || [],
        });
        const activeCfg = readActiveGuardCfg('runGithubTick:beforeTick');
        if (!activeCfg) return;
        nextDelayMs = getGithubDelayMs(activeCfg);
        await runTickFn(db, activeCfg, {
          includeChannels: false,
          nowMs: tickNowMs,
          fetchFn,
          secretsPath: effectiveSecretsPath,
          execFn,
          notifyFn,
          localConversations: conversationsSnapshot || [],
          localConversationsFetched: conversationsFetched,
          hostAdapter: activeHostAdapter,
          configPath: effectiveConfigPath,
          ...(livenessGraceMs !== undefined ? { livenessGraceMs } : {}),
        });
        const postTickCfg = readActiveGuardCfg('runGithubTick:afterTick', { checkFence: false });
        if (!postTickCfg) return;
        for (const repoCfg of postTickCfg?.repos || []) {
          if (repoCfg?.enabled === false || stopping || !running || epochFence.isFenced()) continue;
          await checkFactoryConfigDrift(db, repoCfg, {
            nowMs: tickNowMs,
            ...(execFn ? { execFn } : {}),
          }).catch(() => {});
          if (!readActiveGuardCfg('runGithubTick:driftLoop', { checkFence: false })) return;
        }
        const finalCfg = readActiveGuardCfg('runGithubTick:afterDrift', { checkFence: false });
        if (!finalCfg) return;
        lastHeartbeatRefreshAt = Date.now();
        reconcileChannelServices(finalCfg);
        if (!stopping && running && typeof controlHost?.syncWithConfig === 'function') {
          await controlHost.syncWithConfig().catch((syncErr) => {
            console.error('[sidecar] control-host sync failed:', syncErr?.message || syncErr);
          });
        }
        const amqCfg = readActiveGuardCfg('runGithubTick:afterSync');
        if (amqCfg && !autoMergeInFlight && !sidecarPaused(effectiveDataDir)) {
          autoMergeInFlight = Promise.resolve().then(() => runAutoMergeQueueTick(db, amqCfg, {
            nowMs: tickNowMs, fetchFn, execFn, notifyFn, secretsPath: effectiveSecretsPath, hostAdapter: activeHostAdapter,
            shouldAbortFn: () => stopping || !running || Boolean(configReadError) || epochFence.isFenced() || sidecarPaused(effectiveDataDir),
            getRuntimeConfigFn: () => (!stopping && !configReadError && !sidecarPaused(effectiveDataDir)) ? readActiveGuardCfg('autoMergeQueue:recheck') : null,
          })).catch((amqErr) => {
            console.error('[sidecar] auto-merge queue tick failed:', amqErr?.message || amqErr);
          }).finally(() => { autoMergeInFlight = null; });
        }
      } catch (err) {
        if (!stopping && running && !configReadError) {
          recordGithubTickErrorHeartbeat(getDbFn(), process.pid, err, Date.now());
        }
      } finally {
        if (githubTickInFlight === work) {
          githubTickInFlight = null;
        }
        if (!stopping && running && !configReadError && !epochFence.isFenced()) {
          if (githubTimer) {
            clearTimeout(githubTimer);
            githubTimer = null;
          }
          githubTimer = setTimeout(() => {
            githubTimer = null;
            void runGithubTick();
          }, nextDelayMs);
          if (unrefTimers) githubTimer.unref?.();
        }
      }
    })();

    githubTickInFlight = work;
    return work;
  }

  function checkConfigChange() {
    if (stopping || !running) return;
    const hadConfigError = Boolean(configReadError);
    const cfg = readRuntimeConfigOrPause('checkConfigChange');
    if (!cfg) return;
    if (epochFence.isFenced()) return;
    const mtimeMs = readMtimeMs(effectiveConfigPath);
    if (!hadConfigError && mtimeMs !== lastConfigMtimeMs) {
      lastConfigMtimeMs = mtimeMs;
      try {
        reconcileChannelServices(cfg);
      } catch {
        // ignore config reload errors during watch
      }
    }
    if (!hadConfigError && typeof controlHost?.syncWithConfig === 'function') {
      void controlHost.syncWithConfig().catch((syncErr) => {
        console.error('[sidecar] control-host config sync failed:', syncErr?.message || syncErr);
      });
    }
    void pendingWatcher.checkWatchTick().catch(() => {});
  }

  function checkSleepDrift() {
    if (stopping || !running) return false;
    const cfg = readRuntimeConfigOrPause('checkSleepDrift');
    if (!cfg) return false;
    const currentMs = nowFn();
    const elapsedMs = currentMs - lastSleepWatchAt;
    lastSleepWatchAt = currentMs;
    refreshSidecarHeartbeat(Date.now());
    const thresholdMs =
      Math.max(100, Number(sleepWatchIntervalMs) || 5_000) +
      Math.max(500, Number(sleepDriftThresholdMs) || 15_000);
    const fenced = epochFence.isFenced();
    if (elapsedMs > thresholdMs && !fenced) {
      try {
        if (hasActiveControlChannel(cfg)) {
          activeSocketManager?.forceReconnectAll?.('sleep_wake_detected');
          void triggerChannelPollNow();
        }
      } catch {
        // ignore wakeup recovery error
      }
      return true;
    }
    return false;
  }

  function start() {
    if (running) return;
    stopping = false;
    running = true;
    thinClientTriggered = false;
    configReadError = null;
    lastConfigErrorLogged = '';
    const initialCfg = readEffectiveConfig();
    if (abortIfThinClient(initialCfg)) return;
    if (controlHost) {
      getDbFn()?.setDispatchQueuedListener?.((evt) => {
        if (epochFence.isFenced()) return;
        const centerNodeId = getDbFn()?.getClusterState?.()?.centerNodeId || '';
        publishDispatchQueued({ publish: (e) => controlHost.publishEvent?.(e) }, evt, centerNodeId);
      });
    }
    lastConfigMtimeMs = readMtimeMs(effectiveConfigPath);
    lastSleepWatchAt = nowFn();
    pendingWatcher.init();
    ensureSocketManager();

    if (!epochFence.isFenced()) {
      reconcileChannelServices(initialCfg);
      void runGithubTick();
    }

    if (effectiveConfigPath && Number(configWatchIntervalMs) > 0) {
      configWatchTimer = setInterval(checkConfigChange, Math.max(50, Number(configWatchIntervalMs)));
      if (unrefTimers) configWatchTimer.unref?.();
    }
    if (Number(sleepWatchIntervalMs) > 0) {
      sleepWatchTimer = setInterval(checkSleepDrift, Math.max(50, Number(sleepWatchIntervalMs)));
      if (unrefTimers) sleepWatchTimer.unref?.();
    }
  }

  async function stop({
    closeDb = false,
    writeStoppedHeartbeat = false,
    stoppedReason = 'stopped',
    stopGraceMs: stopGraceOverride,
  } = {}) {
    stopping = true;
    running = false;
    clearPollingTimers();
    if (configWatchTimer) {
      clearInterval(configWatchTimer);
      configWatchTimer = null;
    }
    if (sleepWatchTimer) {
      clearInterval(sleepWatchTimer);
      sleepWatchTimer = null;
    }

    activeSocketManager?.stop?.();
    pendingWatcher?.stop?.();

    const pending = [
      githubTickInFlight,
      channelTickInFlight,
      autoMergeInFlight,
      busyReleaseDrainPromise,
      pendingWatcher.waitForIdle(),
    ].filter(Boolean);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }

    const effectiveGraceMs = Math.max(
      0,
      Number(stopGraceOverride !== undefined ? stopGraceOverride : stopGraceMs) || 0
    );
    await drainAndReleaseCoordinator(activeDispatchCoordinator, getDbFn, effectiveGraceMs);

    if (writeStoppedHeartbeat) {
      writeStoppedSidecarHeartbeat(getDbFn(), stoppedReason, Date.now());
    }

    try {
      getDbFn()?.setDispatchQueuedListener?.(null);
    } catch (err) {
      console.error('[sidecar] failed clearing dispatchQueuedListener on stop:', err?.message || err);
    }
    if (closeDb) {
      try {
        closeDbFn?.();
      } catch {
        // ignore db close errors
      }
    }
  }

  return {
    start,
    stop,
    isRunning: () => running,
    isChannelLoopActive: () => Boolean(channelTimer || channelTickInFlight),
    getSocketManager: () => activeSocketManager,
    getDispatchCoordinator: () => activeDispatchCoordinator,
    triggerChannelPollNow,
    checkSleepDriftNow: checkSleepDrift,
    reconcileNow: (cfg = null) => {
      const effectiveCfg = cfg || readRuntimeConfigOrPause('reconcileNow');
      if (effectiveCfg) reconcileChannelServices(effectiveCfg);
    },
  };
}

export function startDaemonProcess({
  env = process.env,
  resolveHostFn = resolveActiveHostAdapter,
  acquireLockFn = acquireSidecarLock,
  releaseLockFn = releaseSidecarLock,
  isPausedFn = sidecarPaused,
  getDataDirFn = getDataDir,
  createRunnerFn = createSidecarRunner,
  createControlHostFn = createControlHost,
  getDbFn = getSharedDb,
  loadConfigFn = null,
  processObj = process,
} = {}) {
  const activeHost = resolveHostFn(env);
  const dataDir = getDataDirFn();
  const bootCfg = typeof loadConfigFn === 'function' ? loadConfigFn() : loadConfigAtDataDir(dataDir);
  if (shouldBlockSidecarStart(bootCfg)) {
    processObj.exit(0);
    return { started: false, reason: 'thin_client_mode', code: 'THIN_CLIENT_MODE' };
  }
  const daemonLock =
    acquireLockFn === acquireSidecarLock
      ? acquireSidecarLock(getSidecarLockPath(dataDir), { mode: 'host-managed' })
      : acquireLockFn();
  if (!daemonLock.acquired) {
    if (daemonLock.holder?.mode === 'standalone-control') {
      console.error(
        `[sidecar] CONTROL_ALREADY_RUNNING: standalone-control daemon (pid=${daemonLock.holder?.pid ?? 'unknown'}) already holds sidecar.lock`
      );
    }
    processObj.exit(0);
    return {
      started: false,
      reason: 'lock_not_acquired',
      code: 'CONTROL_ALREADY_RUNNING',
      ...(daemonLock.holder?.pid !== undefined ? { pid: daemonLock.holder.pid } : {}),
      ...(daemonLock.holder?.mode !== undefined ? { mode: daemonLock.holder.mode } : {}),
    };
  }

  try {
    if (activeHost.capabilities.sidecarHost === 'managed-child' && isPausedFn(dataDir)) {
      releaseLockFn(daemonLock);
      processObj.exit(0);
      return { started: false, reason: 'paused' };
    }

    const controlHost = createControlHostFn({
      getDbFn,
      getDataDirFn,
      ...(typeof loadConfigFn === 'function' ? { loadConfigFn } : {}),
      hostAdapter: activeHost,
      mode: 'host-managed',
      pid: processObj.pid,
    });
    let runner = null;
    const shutdown = createSingleFlightShutdown(async (signal) => {
      await controlHost.stop();
      await runner?.stop({
        closeDb: true,
        writeStoppedHeartbeat: true,
        stoppedReason: signal,
      });
      releaseLockFn(daemonLock);
      processObj.exit(0);
    });
    runner = createRunnerFn({
      hostAdapter: activeHost,
      controlHost,
      ...(typeof loadConfigFn === 'function' ? { loadConfigFn } : {}),
      onThinClientMode: () => void shutdown('thin_client_mode'),
    });

    processObj.on('SIGINT', () => void shutdown('SIGINT'));
    processObj.on('SIGTERM', () => void shutdown('SIGTERM'));

    writeStartingSidecarHeartbeat(getDbFn(), processObj.pid, Date.now());

    runner.start();
    void controlHost.start().catch((err) => {
      console.error('[sidecar] control-host startup failed:', err?.message || err);
    });
    return { started: true, runner, daemonLock, controlHost };
  } catch (err) {
    try {
      getDbFn()?.setDispatchQueuedListener?.(null);
    } catch (cleanupErr) {
      console.error('[sidecar] failed clearing dispatchQueuedListener on error:', cleanupErr?.message || cleanupErr);
    }
    releaseLockFn(daemonLock);
    throw err;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startDaemonProcess();
}
