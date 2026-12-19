import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listLocalConversations } from '../shared/antigravity.mjs';
import {
  ChannelSocketManager,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_SECRET_KEY,
  TERMINAL_REFRESH_ERRORS,
  createChannelDispatchCoordinator,
  drainChannelInbox,
  ensureFreshSlackConfigToken,
  fetchSlackAvatarDataUrl,
  fetchSlackBotAvatarUrl,
  getChannelSecret,
  isAllowedSlackAvatarUrl,
  isChannelScopedSlackError,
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
    const tmp = `${target}.tmp.${pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify({ pid, startedAt: Date.now() }), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.linkSync(tmp, target);
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
    return { acquired: true, lockPath: target, pid };
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  let staleStat = null;
  let holder = null;
  try {
    staleStat = fs.statSync(target);
    holder = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    holder = null;
  }

  if (holder?.pid && holder.pid !== pid && isPidAlive(holder.pid)) {
    return { acquired: false, lockPath: target, holder };
  }

  const reclaimLockPath = `${target}.reclaim`;
  let reclaimFd = null;
  try {
    reclaimFd = fs.openSync(
      reclaimLockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
  } catch (reclaimErr) {
    if (reclaimErr?.code === 'EEXIST') {
      return { acquired: false, lockPath: target, holder };
    }
    throw reclaimErr;
  }

  try {
    let curStat = null;
    try {
      curStat = fs.statSync(target);
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        return tryCreate();
      }
      throw statErr;
    }

    if (staleStat && curStat.ino !== staleStat.ino) {
      return { acquired: false, lockPath: target, holder };
    }

    let curHolder = holder;
    try {
      curHolder = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch {
      curHolder = null;
    }
    if (curHolder?.pid && curHolder.pid !== pid && isPidAlive(curHolder.pid)) {
      return { acquired: false, lockPath: target, holder: curHolder };
    }

    fs.rmSync(target, { force: true });
    return tryCreate();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { acquired: false, lockPath: target, holder };
    }
    throw err;
  } finally {
    if (reclaimFd !== null) {
      try {
        fs.closeSync(reclaimFd);
      } catch {
        // ignore close error
      }
      try {
        fs.rmSync(reclaimLockPath, { force: true });
      } catch {
        // ignore reclaim lock cleanup error
      }
    }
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

function updatePollingRuntimeStatus(db, cfg, results = [], nowMs = Date.now()) {
  if (typeof db?.getKv !== 'function' || typeof db?.setKv !== 'function') return;

  const activeSubs = selectActiveControlChannelSubs(cfg);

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
        accountError: '',
        polledAny: false,
        resultsCount: 0,
      };
      activePollingAccounts.set(ch.accountId, entry);
    }
    entry.subscriptionIds.push(sub.id);
    const subRes = resultBySub.get(sub.id);
    if (subRes) {
      entry.resultsCount += 1;
      if (!subRes.skipped) {
        entry.polledAny = true;
      }
      if (subRes.error) {
        const isChannelErr =
          subRes.errorScope === 'channel' ||
          isChannelScopedSlackError(subRes.error, subRes.slackError);
        if (!isChannelErr && !entry.accountError) {
          entry.accountError = String(subRes.error);
        }
      }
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
    const allSkipped = info.resultsCount > 0 && !info.polledAny && !info.accountError;
    next[accountId] = {
      accountId,
      provider: info.provider,
      transportMode: 'polling',
      status: info.accountError
        ? 'error'
        : allSkipped
          ? prev.status || 'polling'
          : 'polling',
      lastError: info.accountError
        ? info.accountError
        : allSkipped
          ? String(prev.lastError || '')
          : '',
      connectedAt: 0,
      lastEventAt: Number(prev.lastEventAt || 0),
      lastPollAt: allSkipped ? Number(prev.lastPollAt || 0) : nowMs,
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
  listLocalConversationsFn = listLocalConversations,
  localConversations = null,
  livenessGraceMs = undefined,
  unrefTimers = false,
  stopGraceMs = 2000,
} = {}) {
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

  function scheduleBusyReleaseDrain() {
    if (stopping || !running) return;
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
        } while (busyReleaseDrainQueued && !stopping && running);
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

  async function runChannelTick({ forcePoll = false } = {}) {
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
            ? getChannelSecretFn(SLACK_APP_FACTORY_SECRET_KEY, effectiveSecretsPath)
            : null;
          if (factorySecret?.configRefreshToken) {
            await ensureFreshConfigTokenFn({
              db,
              bufferMs: 30 * 60 * 1000,
              secretsPath: effectiveSecretsPath,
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
    return runChannelTick({ forcePoll: true });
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
        let conversationsSnapshot = Array.isArray(localConversations) ? localConversations : null;
        if (!conversationsSnapshot && typeof listLocalConversationsFn === 'function') {
          try {
            const convRes = await listLocalConversationsFn({ fetchFn, pageSize: 100 });
            conversationsSnapshot = Array.isArray(convRes)
              ? convRes
              : Array.isArray(convRes?.conversations)
                ? convRes.conversations
                : [];
          } catch {
            conversationsSnapshot = [];
          }
        }
        const tickNowMs = nowFn();
        await runTickFn(db, cfg, {
          includeChannels: false,
          nowMs: tickNowMs,
          fetchFn,
          secretsPath: effectiveSecretsPath,
          execFn,
          notifyFn,
          localConversations: conversationsSnapshot || [],
          ...(livenessGraceMs !== undefined ? { livenessGraceMs } : {}),
        });
        for (const repoCfg of cfg?.repos || []) {
          if (repoCfg?.enabled === false) continue;
          await checkFactoryConfigDrift(db, repoCfg, {
            nowMs: tickNowMs,
            ...(execFn ? { execFn } : {}),
          }).catch(() => {});
        }
        lastHeartbeatRefreshAt = Date.now();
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
    const mtimeMs = readMtimeMs(effectiveConfigPath);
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
    refreshSidecarHeartbeat(Date.now());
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
    lastConfigMtimeMs = readMtimeMs(effectiveConfigPath);
    lastSleepWatchAt = nowFn();
    ensureSocketManager();

    const initialCfg = loadConfigFn();
    reconcileChannelServices(initialCfg);
    void runGithubTick();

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
    channelTickQueued = false;
    busyReleaseDrainQueued = false;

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

    const pending = [githubTickInFlight, channelTickInFlight, busyReleaseDrainPromise].filter(
      Boolean
    );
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
