import { refreshHostDeliveries } from '../shared/host-delivery.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

function getGithubDelayMs(cfg) {
  const raw = Number(cfg?.pollIntervalSec ?? 30);
  const sec = Number.isFinite(raw) ? Math.max(10, Math.min(3600, raw)) : 30;
  return sec * 1000;
}

function getChannelDelayMs(cfg) {
  const raw = Number(cfg?.channelPollIntervalSec ?? 3);
  const sec = Number.isFinite(raw) ? Math.max(3, Math.min(300, Math.round(raw))) : 3;
  return sec * 1000;
}

function readMtimeMs(filePath) {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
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

  function clearPollingTimers() {
    if (githubTimer) { clearTimeout(githubTimer); githubTimer = null; }
    if (channelTimer) { clearTimeout(channelTimer); channelTimer = null; }
    channelTickQueued = false;
    busyReleaseDrainQueued = false;
  }

  const epochFence = createEpochFence({
    getDbFn,
    onEnterFence: () => { clearPollingTimers(); activeSocketManager?.stop?.(); },
    onRecoverCenter: () => { if (running && !stopping) { reconcileChannelServices(loadConfigFn()); void runGithubTick(); } },
  });
  controlHost?.setOnFenceChanged?.(() => { epochFence.isFenced(); });

  function scheduleBusyReleaseDrain() {
    if (stopping || !running || epochFence.isFenced()) return;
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
          const cfg = loadConfigFn === loadConfig ? loadConfig(effectiveConfigPath) : loadConfigFn();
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
  const readEffectiveConfig = () =>
    loadConfigFn === loadConfig ? loadConfig(effectiveConfigPath) : loadConfigFn();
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
    try {
      const db = getDbFn();
      if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return;
      const prev = db.getKv('sidecar_heartbeat', null);
      if (prev?.status === 'stopped') return;
      db.setKv(
        'sidecar_heartbeat',
        {
          ...(prev && typeof prev === 'object' ? prev : {}),
          pid: process.pid,
          running: true,
          status: prev?.status || 'ok',
          lastTickAt: Number(prev?.lastTickAt || 0),
          lastError: String(prev?.lastError || ''),
          updatedAt: nowMs,
        },
        nowMs
      );
    } catch {
      // ignore heartbeat refresh failure
    }
  }

  function ensureSocketManager() {
    if (activeSocketManager) return activeSocketManager;
    const db = getDbFn();
    if (typeof socketManagerFactory === 'function') {
      activeSocketManager = socketManagerFactory({
        db,
        loadConfigFn,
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
        loadConfigFn,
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
    if (stopping || !running || epochFence.isFenced()) return;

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
        const cfg = loadConfigFn();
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
            const initialCfg =
              loadConfigFn === loadConfig ? loadConfig(effectiveConfigPath) : loadConfigFn();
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
                        const freshCfg =
                          loadConfigFn === loadConfig
                            ? loadConfig(effectiveConfigPath)
                            : loadConfigFn();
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
        const errMsg = String(err?.message || err || 'Unknown channel tick error').trim();
        try {
          const errDb = getDbFn();
          const errNow = Date.now();
          if (typeof errDb?.getKv === 'function' && typeof errDb?.setKv === 'function') {
            const prevHb = errDb.getKv('sidecar_heartbeat', {});
            errDb.setKv(
              'sidecar_heartbeat',
              {
                ...(prevHb && typeof prevHb === 'object' ? prevHb : {}),
                pid: process.pid,
                running: true,
                status: 'degraded',
                lastChannelError: errMsg,
                lastError: errMsg,
                updatedAt: errNow,
              },
              errNow
            );
            const curRuntime = errDb.getKv('channel_runtime_status', {}) || {};
            const nextRuntime = { ...curRuntime };
            let runtimeChanged = false;
            for (const [acctId, entry] of Object.entries(curRuntime)) {
              if (entry?.transportMode === 'polling') {
                nextRuntime[acctId] = {
                  ...entry,
                  status: 'error',
                  lastError: errMsg,
                  updatedAt: errNow,
                };
                runtimeChanged = true;
              }
            }
            if (runtimeChanged) {
              errDb.setKv('channel_runtime_status', nextRuntime, errNow);
            }
          }
        } catch {
          // ignore DB logging error during channel tick recovery
        }
        // keep non-overlapping channel polling loop alive across transient errors
        try {
          stillActive = hasActiveControlChannel(loadConfigFn());
        } catch {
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
        const cfg = loadConfigFn();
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
        if (epochFence.isFenced()) return;
        await pendingWatcher.promoteWithSnapshot({
          nowMs: tickNowMs,
          livenessAvailable,
          localConversations: conversationsSnapshot || [],
        });
        if (epochFence.isFenced()) return;
        const activeCfg = readEffectiveConfig();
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
        for (const repoCfg of cfg?.repos || []) {
          if (repoCfg?.enabled === false || epochFence.isFenced()) continue;
          await checkFactoryConfigDrift(db, repoCfg, {
            nowMs: tickNowMs,
            ...(execFn ? { execFn } : {}),
          }).catch(() => {});
        }
        lastHeartbeatRefreshAt = Date.now();
        reconcileChannelServices(loadConfigFn());
        if (!stopping && running && typeof controlHost?.syncWithConfig === 'function') {
          await controlHost.syncWithConfig().catch((syncErr) => {
            console.error('[sidecar] control-host sync failed:', syncErr?.message || syncErr);
          });
        }
      } catch (err) {
        try {
          const nowMs = Date.now();
          db.setKv(
            'sidecar_heartbeat',
            {
              pid: process.pid,
              running: true,
              status: 'error',
              lastTickAt: nowMs,
              lastError: String(err?.message || err || 'Unknown daemon error'),
              updatedAt: nowMs,
            },
            nowMs
          );
        } catch {
          // ignore logging error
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
    if (stopping || !running || epochFence.isFenced()) return;
    const mtimeMs = readMtimeMs(effectiveConfigPath);
    if (mtimeMs !== lastConfigMtimeMs) {
      lastConfigMtimeMs = mtimeMs;
      try {
        reconcileChannelServices(loadConfigFn());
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
        if (hasActiveControlChannel(loadConfigFn())) {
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

    const initialCfg = loadConfigFn();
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
      try {
        const db = getDbFn();
        const nowMs = Date.now();
        const prev = db.getKv('sidecar_heartbeat', {});
        db.setKv(
          'sidecar_heartbeat',
          {
            ...prev,
            running: false,
            status: 'stopped',
            stoppedReason,
            updatedAt: nowMs,
          },
          nowMs
        );
      } catch {
        // ignore shutdown cleanup errors
      }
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
    reconcileNow: (cfg = null) => reconcileChannelServices(cfg || loadConfigFn()),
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
    const runner = createRunnerFn({ hostAdapter: activeHost, controlHost });

    async function shutdown(signal) {
      await controlHost.stop();
      await runner.stop({
        closeDb: true,
        writeStoppedHeartbeat: true,
        stoppedReason: signal,
      });
      releaseLockFn(daemonLock);
      processObj.exit(0);
    }

    processObj.on('SIGINT', () => void shutdown('SIGINT'));
    processObj.on('SIGTERM', () => void shutdown('SIGTERM'));

    const bootDb = getDbFn();
    bootDb.setKv(
      'sidecar_heartbeat',
      {
        pid: processObj.pid,
        running: true,
        status: 'starting',
        lastTickAt: 0,
        lastError: '',
        updatedAt: Date.now(),
      },
      Date.now()
    );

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
