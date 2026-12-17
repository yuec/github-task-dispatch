import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ChannelSocketManager,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_SECRET_KEY,
  TERMINAL_REFRESH_ERRORS,
  createChannelDispatchCoordinator,
  ensureFreshSlackConfigToken,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  getChannelSecret,
  isAllowedSlackAvatarUrl,
  pollControlChannels,
  syncSlackWorkspaceUsers,
} from '../shared/channels/index.mjs';
import { loadConfig, saveConfig, upsertChannelAccount } from '../shared/config.mjs';
import { closeSharedDb, getSharedDb } from '../shared/db.mjs';
import { runTickOnce } from '../shared/orchestrator.mjs';
import { getConfigPath, getDataDir } from '../shared/paths.mjs';

export function getSidecarLockPath(dataDirOverride = '') {
  return path.join(dataDirOverride || getDataDir(), 'sidecar.lock');
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireSidecarLock(
  lockPath = getSidecarLockPath(),
  { pid = process.pid, isPidAlive = isProcessAlive } = {}
) {
  const target = path.resolve(lockPath);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const tryCreate = () => {
    const fd = fs.openSync(
      target,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid, startedAt: Date.now() }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, lockPath: target, pid };
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let holder = null;
  try {
    holder = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    holder = null;
  }

  if (holder?.pid && holder.pid !== pid && isPidAlive(holder.pid)) {
    return { acquired: false, lockPath: target, holder };
  }

  try {
    fs.rmSync(target, { force: true });
    return tryCreate();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { acquired: false, lockPath: target, holder };
    }
    throw err;
  }
}

export function releaseSidecarLock(lockHandle) {
  if (!lockHandle?.acquired || !lockHandle?.lockPath) return false;
  try {
    if (!fs.existsSync(lockHandle.lockPath)) return false;
    const data = JSON.parse(fs.readFileSync(lockHandle.lockPath, 'utf8'));
    if (data?.pid && lockHandle.pid && data.pid !== lockHandle.pid) {
      return false;
    }
  } catch {
    // remove corrupted lock if owned
  }
  try {
    fs.rmSync(lockHandle.lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function hasActiveControlChannel(cfg) {
  return (cfg?.subscriptions || []).some(
    (s) =>
      s?.enabled !== false &&
      s?.role === 'control' &&
      s?.humanChannel?.enabled === true &&
      Boolean(String(s.humanChannel.provider || '').trim()) &&
      Boolean(String(s.humanChannel.accountId || '').trim()) &&
      Boolean(String(s.humanChannel.channelId || '').trim())
  );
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

function updatePollingRuntimeStatus(db, cfg, results = [], nowMs = Date.now()) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return;

  const activeSubs = (cfg?.subscriptions || []).filter(
    (s) =>
      s?.enabled !== false &&
      s?.role === 'control' &&
      s?.humanChannel?.enabled === true &&
      s.humanChannel.provider &&
      s.humanChannel.accountId &&
      s.humanChannel.channelId
  );

  const accountMap = new Map((cfg?.channelAccounts || []).map((a) => [a.id, a]));
  const resultBySub = new Map((Array.isArray(results) ? results : []).map((r) => [r.subscriptionId, r]));

  const activePollingAccounts = new Map();
  for (const sub of activeSubs) {
    const ch = sub.humanChannel;
    const acct = accountMap.get(ch.accountId);
    if (acct?.transportMode === 'socket') continue;
    let entry = activePollingAccounts.get(ch.accountId);
    if (!entry) {
      entry = {
        accountId: ch.accountId,
        provider: ch.provider,
        subscriptionIds: [],
        lastError: '',
      };
      activePollingAccounts.set(ch.accountId, entry);
    }
    entry.subscriptionIds.push(sub.id);
    const subRes = resultBySub.get(sub.id);
    if (subRes?.error && !entry.lastError) {
      entry.lastError = String(subRes.error);
    }
  }

  const cur = db.getKv('channel_runtime_status', {}) || {};
  const next = { ...cur };
  let changed = false;

  for (const [k, v] of Object.entries(cur)) {
    if (v?.transportMode === 'polling' && !activePollingAccounts.has(k)) {
      delete next[k];
      changed = true;
    }
  }

  for (const [accountId, info] of activePollingAccounts.entries()) {
    const prev = cur[accountId] || {};
    next[accountId] = {
      accountId,
      provider: info.provider,
      transportMode: 'polling',
      status: info.lastError ? 'error' : 'polling',
      lastError: info.lastError,
      connectedAt: 0,
      lastEventAt: Number(prev.lastEventAt || 0),
      lastPollAt: nowMs,
      nextRetryAt: 0,
      retryCount: 0,
      subscriptionIds: info.subscriptionIds,
      updatedAt: nowMs,
    };
    changed = true;
  }

  if (changed) {
    db.setKv('channel_runtime_status', next, nowMs);
  }
}

export function createSidecarRunner({
  loadConfigFn = loadConfig,
  getDbFn = getSharedDb,
  closeDbFn = closeSharedDb,
  runTickFn = runTickOnce,
  pollChannelsFn = pollControlChannels,
  configPath = getConfigPath(),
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
  unrefTimers = false,
} = {}) {
  let running = false;
  let stopping = false;
  let githubTimer = null;
  let channelTimer = null;
  let configWatchTimer = null;
  let sleepWatchTimer = null;
  let githubTickInFlight = null;
  let channelTickInFlight = null;
  let channelTickQueued = false;
  let lastConfigMtimeMs = null;
  let currentChannelIntervalMs = 3000;
  let activeSocketManager = socketManager;
  const activeDispatchCoordinator = dispatchCoordinator || createChannelDispatchCoordinator();
  let catchUpSignalSeq = 0;
  let lastSleepWatchAt = nowFn();
  let lastFactoryRefreshAt = 0;
  const lastUserSyncAt = new Map();
  const lastReconcilePollAt = new Map();

  function ensureSocketManager() {
    if (activeSocketManager) return activeSocketManager;
    const db = getDbFn();
    if (typeof socketManagerFactory === 'function') {
      activeSocketManager = socketManagerFactory({
        db,
        loadConfigFn,
        secretsPath,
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
        secretsPath,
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

  async function runChannelTick() {
    if (stopping || !running) return;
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

        if (!hasActiveControlChannel(cfg)) {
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
          const factoryAuthErr =
            typeof db?.getKv === 'function' ? db.getKv(SLACK_APP_FACTORY_ERROR_KV, null) : null;
          const hasTerminalFactoryErr = Boolean(
            factoryAuthErr?.code && TERMINAL_REFRESH_ERRORS.has(factoryAuthErr.code)
          );
          const factorySecret = !hasTerminalFactoryErr
            ? getChannelSecretFn(SLACK_APP_FACTORY_SECRET_KEY, secretsPath)
            : null;
          if (factorySecret?.configRefreshToken) {
            await ensureFreshConfigTokenFn({
              db,
              bufferMs: 30 * 60 * 1000,
              secretsPath,
              fetchFn,
            }).catch(() => {});
          }
        }

        // Background Slack workspace user directory sync (powers @mention resolution)
        if (Number(userSyncIntervalMs) > 0 && typeof db?.upsertChannelUsers === 'function') {
          const activeSlackAcctIds = new Set();
          for (const sub of cfg?.subscriptions || []) {
            if (
              sub?.enabled !== false &&
              sub?.role === 'control' &&
              sub?.humanChannel?.enabled &&
              sub.humanChannel.provider === 'slack' &&
              sub.humanChannel.accountId
            ) {
              activeSlackAcctIds.add(sub.humanChannel.accountId);
            }
          }
          for (const acctId of activeSlackAcctIds) {
            const prevSync = lastUserSyncAt.get(acctId) || 0;
            if (nowMs - prevSync < Number(userSyncIntervalMs)) continue;
            lastUserSyncAt.set(acctId, nowMs);
            const secret = getChannelSecretFn(acctId, secretsPath);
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
            const latestCfg = loadConfigFn();
            const slackAcct = (latestCfg?.channelAccounts || []).find((a) => a.id === acctId);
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
                  configPath !== getConfigPath();
                if (botAvatarUrl !== slackAcct.avatarUrl && canPersist) {
                  try {
                    const { config: nextCfg } = upsertChannelAccount(latestCfg, {
                      ...slackAcct,
                      avatarUrl: botAvatarUrl,
                    });
                    if (typeof saveConfigFn === 'function') {
                      saveConfigFn(nextCfg);
                    } else {
                      saveConfig(nextCfg, configPath);
                    }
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

        const results = await pollChannelsFn(db, cfg, {
          nowMs,
          fetchFn,
          execFn,
          notifyFn,
          secretsPath,
          awaitInboxDrain,
          dispatchCoordinator: activeDispatchCoordinator,
          shouldSkipSubscriptionPoll: (sub, cursorRow) => isSocketActiveForSub(mgr, sub, cursorRow, nowMs),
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
        updatePollingRuntimeStatus(db, cfg, results, nowMs);
      } catch {
        // keep non-overlapping channel polling loop alive across transient errors
        stillActive = hasActiveControlChannel(loadConfigFn());
      } finally {
        channelTickInFlight = null;
        if (!stopping && running && stillActive) {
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
    if (stopping || !running) return Promise.resolve();
    if (channelTickInFlight) {
      channelTickQueued = true;
      return channelTickInFlight;
    }
    if (channelTimer) {
      clearTimeout(channelTimer);
      channelTimer = null;
    }
    return runChannelTick();
  }

  async function runGithubTick() {
    if (stopping || !running) return;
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
        await runTickFn(db, cfg, {
          includeChannels: false,
          fetchFn,
          secretsPath,
          execFn,
          notifyFn,
        });
        reconcileChannelServices(loadConfigFn());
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
        if (!stopping && running) {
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
    const mtimeMs = readMtimeMs(configPath);
    if (mtimeMs !== lastConfigMtimeMs) {
      lastConfigMtimeMs = mtimeMs;
      try {
        reconcileChannelServices(loadConfigFn());
      } catch {
        // ignore config reload errors during watch
      }
    }
  }

  function checkSleepDrift() {
    const currentMs = nowFn();
    const elapsedMs = currentMs - lastSleepWatchAt;
    lastSleepWatchAt = currentMs;
    const thresholdMs =
      Math.max(100, Number(sleepWatchIntervalMs) || 5_000) +
      Math.max(500, Number(sleepDriftThresholdMs) || 15_000);
    if (elapsedMs > thresholdMs) {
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
    lastConfigMtimeMs = readMtimeMs(configPath);
    lastSleepWatchAt = nowFn();
    ensureSocketManager();

    const initialCfg = loadConfigFn();
    reconcileChannelServices(initialCfg);
    void runGithubTick();

    if (configPath && Number(configWatchIntervalMs) > 0) {
      configWatchTimer = setInterval(checkConfigChange, Math.max(50, Number(configWatchIntervalMs)));
      if (unrefTimers) configWatchTimer.unref?.();
    }
    if (Number(sleepWatchIntervalMs) > 0) {
      sleepWatchTimer = setInterval(checkSleepDrift, Math.max(50, Number(sleepWatchIntervalMs)));
      if (unrefTimers) sleepWatchTimer.unref?.();
    }
  }

  async function stop({ closeDb = false, writeStoppedHeartbeat = false, stoppedReason = 'stopped' } = {}) {
    stopping = true;
    running = false;
    channelTickQueued = false;

    if (githubTimer) {
      clearTimeout(githubTimer);
      githubTimer = null;
    }
    if (channelTimer) {
      clearTimeout(channelTimer);
      channelTimer = null;
    }
    if (configWatchTimer) {
      clearInterval(configWatchTimer);
      configWatchTimer = null;
    }
    if (sleepWatchTimer) {
      clearInterval(sleepWatchTimer);
      sleepWatchTimer = null;
    }

    activeSocketManager?.stop?.();

    const pending = [githubTickInFlight, channelTickInFlight].filter(Boolean);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }

    try {
      const db = getDbFn();
      activeDispatchCoordinator.releaseAll(db, Date.now());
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

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const daemonLock = acquireSidecarLock();
  if (!daemonLock.acquired) {
    process.exit(0);
  }

  const runner = createSidecarRunner();

  async function shutdown(signal) {
    await runner.stop({
      closeDb: true,
      writeStoppedHeartbeat: true,
      stoppedReason: signal,
    });
    releaseSidecarLock(daemonLock);
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const bootDb = getSharedDb();
  bootDb.setKv(
    'sidecar_heartbeat',
    {
      pid: process.pid,
      running: true,
      status: 'starting',
      lastTickAt: 0,
      lastError: '',
      updatedAt: Date.now(),
    },
    Date.now()
  );

  runner.start();
}
