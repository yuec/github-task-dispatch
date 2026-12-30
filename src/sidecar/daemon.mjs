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
  saveConfig,
  selectActiveControlChannelSubs,
  upsertChannelAccount,
  withConfigLock,
} from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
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
  createSingleFlightShutdown,
  getChannelDelayMs,
  getGithubDelayMs,
  loadConfigAtDataDir,
  readMtimeMs,
  recordChannelTickErrorHeartbeat,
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
  let busyReleaseDrainPromise = null;
  let busyReleaseDrainQueued = false;
  let channelTickQueued = false;
  let lastConfigMtimeMs = null;
  let currentChannelIntervalMs = 3000;
  let activeSocketManager = socketManager;

  const readEffectiveConfig = () =>
    loadConfigFn === loadConfig ? loadConfig(effectiveConfigPath) : loadConfigFn();

  function clearPollingTimers() {
    if (githubTimer) { clearTimeout(githubTimer); githubTimer = null; }
    if (channelTimer) { clearTimeout(channelTimer); channelTimer = null; }
    channelTickQueued = false;
    busyReleaseDrainQueued = false;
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
      if (running && !stopping) {
        const cfg = readEffectiveConfig();
        if (abortIfThinClient(cfg)) return;
        reconcileChannelServices(cfg);
        void runGithubTick();
      }
    },
  });
  controlHost?.setOnFenceChanged?.(() => { epochFence.isFenced(); });

  function scheduleBusyReleaseDrain() {
    if (stopping || !running || epochFence.isFenced()) return;
    if (abortIfThinClient(readEffectiveConfig())) return;
    if (busyReleaseDrainPromise) {
      busyReleaseDrainQueued = true;
      return;
    }
    busyReleaseDrainPromise = Promise.resolve()
      .then(async () => {
        do {
          busyReleaseDrainQueued = false;
          if (stopping || !running) break;
          const db = getDbFn();
          const cfg = readEffectiveConfig();
          if (abortIfThinClient(cfg)) break;
          await drainChannelsFn(db, cfg, {
            nowMs: nowFn(),
            fetchFn,
            execFn,
            notifyFn,
            secretsPath: effectiveSecretsPath,
            coordinator: activeDispatchCoordinator,
            awaitInboxDrain,
          });
        } while (busyReleaseDrainQueued && !stopping && running && !epochFence.isFenced());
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
    loadConfigFn: readEffectiveConfig,
    configPath: effectiveConfigPath,
    hostAdapter: activeHostAdapter,
    listLocalConversationsFn,
    localConversations,
    fetchFn,
    controlHost,
    nowFn,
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
    if (typeof socketManagerFactory === 'function') {
      activeSocketManager = socketManagerFactory({
        db,
        loadConfigFn: readEffectiveConfig,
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
        loadConfigFn: readEffectiveConfig,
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

    const work = (async () => {
      try {
        const db = getDbFn();
        const cfg = readEffectiveConfig();
        if (abortIfThinClient(cfg)) return;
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
            await ensureFreshConfigTokenFn({
              ...options,
              teamId,
              fetchFn,
            }).catch(() => {});
          }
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
            lastUserSyncAt.set(acctId, nowMs);
            const secret = getChannelSecretFn(acctId, effectiveSecretsPath);
            if (!secret?.botToken) continue;
            const users = await syncWorkspaceUsersFn(secret, { maxPages: 3, fetchFn }).catch(
              () => []
            );
            if (Array.isArray(users) && users.length > 0) {
              try {
                db.upsertChannelUsers(acctId, users, nowMs);
              } catch {
                // ignore DB user cache failure
              }
            }
            const initialCfg = readEffectiveConfig();
            const slackAcct = (initialCfg?.channelAccounts || []).find((a) => a.id === acctId);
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
              if (botAvatarUrl && isAllowedSlackAvatarUrl(botAvatarUrl)) {
                const canPersist =
                  typeof saveConfigFn === 'function' ||
                  loadConfigFn === loadConfig ||
                  hasExplicitConfigPath;
                if (canPersist) {
                  try {
                    const lockCfgPath = effectiveConfigPath;
                    await withConfigLock(
                      () => {
                        const freshCfg = readEffectiveConfig();
                        const freshAcct = (freshCfg?.channelAccounts || []).find(
                          (a) => a.id === acctId
                        );
                        if (
                          !freshAcct ||
                          freshAcct.provider !== 'slack' ||
                          botAvatarUrl === freshAcct.avatarUrl
                        ) {
                          return;
                        }
                        const { config: nextCfg } = upsertChannelAccount(freshCfg, {
                          ...freshAcct,
                          avatarUrl: botAvatarUrl,
                        });
                        if (typeof saveConfigFn === 'function') {
                          saveConfigFn(nextCfg);
                        } else {
                          saveConfig(nextCfg, effectiveConfigPath);
                        }
                      },
                      { configPath: lockCfgPath }
                    );
                  } catch {
                    // non-fatal config avatar save failure
                  }
                }
                await fetchSlackAvatarDataUrl(botAvatarUrl, { fetchFn }).catch(() => '');
              }
            }
          }
        }

        const pollStartSeq = catchUpSignalSeq;
        const prePollCatchUpSnapshot = new Map();
        for (const s of cfg?.subscriptions || []) {
          if (!s?.id) continue;
          prePollCatchUpSnapshot.set(s.id, {
            needs: Boolean(mgr?.needsCatchUp?.(s.id)),
            epoch: mgr?.getCatchUpEpoch?.(s.id) ?? 0,
          });
        }

        const accountMap = new Map((cfg?.channelAccounts || []).map((a) => [a.id, a]));
        const pollingAccountSubCounts = new Map();
        const activeControlSubs = selectActiveControlChannelSubs(cfg);
        const activeSubById = new Map(activeControlSubs.map((s) => [s.id, s]));
        for (const sub of activeControlSubs) {
          const acctId = sub.humanChannel.accountId;
          const acct = accountMap.get(acctId);
          if (acct?.transportMode === 'socket') continue;
          pollingAccountSubCounts.set(acctId, (pollingAccountSubCounts.get(acctId) || 0) + 1);
        }

        const results = await pollChannelsFn(db, cfg, {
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
        updatePollingRuntimeStatus(db, cfg, results, nowMs);
        refreshSidecarHeartbeat(Date.now());
      } catch (err) {
        if (!stopping && running) {
          const errMsg = String(err?.message || err || 'Unknown channel tick error').trim();
          recordChannelTickErrorHeartbeat(getDbFn(), process.pid, errMsg, Date.now());
          // keep non-overlapping channel polling loop alive across transient errors
          try {
            const latestCfg = readEffectiveConfig();
            stillActive = !abortIfThinClient(latestCfg) && hasActiveControlChannel(latestCfg);
          } catch {
            stillActive = false;
          }
        } else {
          stillActive = false;
        }
      } finally {
        channelTickInFlight = null;
        if (!stopping && running && stillActive && !epochFence.isFenced()) {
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
    if (stopping || !running || epochFence.isFenced()) return Promise.resolve();
    if (abortIfThinClient(readEffectiveConfig())) return Promise.resolve();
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
    const work = (async () => {
      const db = getDbFn();
      try {
        const cfg = readEffectiveConfig();
        if (abortIfThinClient(cfg)) return;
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
        if (stopping || !running || epochFence.isFenced()) return;
        await pendingWatcher.promoteWithSnapshot({
          nowMs: tickNowMs,
          livenessAvailable,
          localConversations: conversationsSnapshot || [],
        });
        if (stopping || !running || epochFence.isFenced()) return;
        const activeCfg = readEffectiveConfig();
        if (abortIfThinClient(activeCfg)) return;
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
        const postTickCfg = readEffectiveConfig();
        if (abortIfThinClient(postTickCfg) || stopping || !running) return;
        for (const repoCfg of postTickCfg?.repos || []) {
          if (repoCfg?.enabled === false || stopping || !running || epochFence.isFenced()) continue;
          await checkFactoryConfigDrift(db, repoCfg, {
            nowMs: tickNowMs,
            ...(execFn ? { execFn } : {}),
          }).catch(() => {});
        }
        const finalCfg = readEffectiveConfig();
        if (abortIfThinClient(finalCfg) || stopping || !running) return;
        lastHeartbeatRefreshAt = Date.now();
        reconcileChannelServices(finalCfg);
        if (!stopping && running && typeof controlHost?.syncWithConfig === 'function') {
          await controlHost.syncWithConfig().catch((syncErr) => {
            console.error('[sidecar] control-host sync failed:', syncErr?.message || syncErr);
          });
        }
      } catch (err) {
        if (!stopping && running) {
          recordGithubTickErrorHeartbeat(db, process.pid, err, Date.now());
        }
      } finally {
        githubTickInFlight = null;
        if (!stopping && running && !epochFence.isFenced()) {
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
    let cfg;
    try {
      cfg = readEffectiveConfig();
    } catch {
      return;
    }
    if (abortIfThinClient(cfg)) return;
    if (epochFence.isFenced()) return;
    const mtimeMs = readMtimeMs(effectiveConfigPath);
    if (mtimeMs !== lastConfigMtimeMs) {
      lastConfigMtimeMs = mtimeMs;
      try {
        reconcileChannelServices(cfg);
      } catch {
        // ignore config reload errors during watch
      }
    }
    if (typeof controlHost?.syncWithConfig === 'function') {
      void controlHost.syncWithConfig().catch((syncErr) => {
        console.error('[sidecar] control-host config sync failed:', syncErr?.message || syncErr);
      });
    }
    void pendingWatcher.checkWatchTick();
  }

  function checkSleepDrift() {
    if (stopping || !running) return false;
    const cfg = readEffectiveConfig();
    if (abortIfThinClient(cfg)) return false;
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

    const pending = [
      githubTickInFlight,
      channelTickInFlight,
      busyReleaseDrainPromise,
      pendingWatcher.waitForIdle(),
    ].filter(Boolean);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }

    if (activeDispatchCoordinator.activeCount() > 0) {
      const effectiveGraceMs = Math.max(
        0,
        Number(stopGraceOverride !== undefined ? stopGraceOverride : stopGraceMs) || 0
      );
      if (effectiveGraceMs > 0) {
        let graceTimer = null;
        const gracePromise = new Promise((resolve) => {
          graceTimer = setTimeout(resolve, effectiveGraceMs);
        });
        try {
          await Promise.race([activeDispatchCoordinator.waitForIdle(), gracePromise]);
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }
      }
    }

    try {
      const db = getDbFn();
      const releaseNowMs = Date.now();
      const activeIds = activeDispatchCoordinator.activeItemIds?.() || [];
      const activeEventKeys = activeIds
        .map((id) => db.getChannelInboxById?.(id)?.event_key)
        .filter(Boolean);
      activeDispatchCoordinator.releaseAll(db, releaseNowMs);
      if (activeEventKeys.length > 0 && typeof db.releaseClaimedDispatches === 'function') {
        db.releaseClaimedDispatches(activeEventKeys, releaseNowMs);
      }
    } catch {
      // ignore claim release cleanup errors during shutdown
    }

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
    reconcileNow: (cfg = null) => reconcileChannelServices(cfg || readEffectiveConfig()),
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
