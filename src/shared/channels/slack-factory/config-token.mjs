import crypto from 'node:crypto';
import {
  deleteChannelSecret,
  getChannelSecret,
  loadChannelSecrets,
  moveChannelSecret,
  maskSecret,
  setChannelSecret,
} from '../secret-store.mjs';
import {
  SLACK_API_BASE,
  SLACK_APP_FACTORY_ERROR_KV,
  SLACK_APP_FACTORY_SECRET_KEY,
  TERMINAL_REFRESH_ERRORS,
  assertTeam,
  defaultSleep,
  formatSlackRotateError,
  isDeadConfigTokenError,
  slackFactoryKeys,
  slackTeamId,
  storedTeamId,
} from './errors.mjs';
import { resolveEffectiveOAuthRedirectUri, validateHttpsRedirectUri } from './oauth.mjs';

export async function rotateSlackConfigToken({
  refreshToken,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const cleanRefresh = String(refreshToken || '').trim();
  if (!cleanRefresh) {
    throw new Error('请填写 Slack App Configuration Refresh Token (xoxe-1-...)');
  }
  if (/^(xoxb-|xapp-|xoxp-)/i.test(cleanRefresh)) {
    throw new Error(
      '你粘贴的是 Bot / App / User Token，这里需要页面底部的 App Configuration Refresh Token'
    );
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Runtime fetch is unavailable for Slack tooling.tokens.rotate');
  }

  const body = new URLSearchParams({ refresh_token: cleanRefresh }).toString();
  const res = await fetchFn(`${SLACK_API_BASE}/tooling.tokens.rotate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
    },
    body,
    signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
  });

  if (!res.ok) {
    const err = new Error(`Slack HTTP ${res.status} on tooling.tokens.rotate`);
    err.status = res.status;
    if (res.status === 429) err.slackError = 'ratelimited';
    throw err;
  }

  const data = await res.json();
  if (!data?.ok) {
    const code = String(data?.error || 'unknown_error');
    const err = new Error(formatSlackRotateError(code));
    err.slackError = code;
    throw err;
  }

  const configToken = String(data.token || '').trim();
  const nextRefresh = String(data.refresh_token || '').trim();
  if (!configToken || !nextRefresh) {
    throw new Error('Slack tooling.tokens.rotate 未返回完整的配置令牌与新 Refresh Token');
  }

  const expSec = Number(data.exp || 0);
  const expiresAt = expSec > 0 ? expSec * 1000 : Date.now() + 12 * 3600 * 1000;

  return {
    configToken,
    configRefreshToken: nextRefresh,
    expiresAt,
    teamId: String(data.team_id || '').trim(),
    userId: String(data.user_id || '').trim(),
  };
}

export function readFactories(db, secretsPath) {
  let all = loadChannelSecrets(secretsPath);
  const old = all[SLACK_APP_FACTORY_SECRET_KEY];
  if (storedTeamId(old?.teamId) && (old.configRefreshToken || old.configToken)) {
    const keys = slackFactoryKeys(old.teamId);
    const moved = moveChannelSecret(SLACK_APP_FACTORY_SECRET_KEY, keys.secret, old, secretsPath);
    if (moved && db?.getKv && db?.setKv) {
      const oldError = db.getKv(SLACK_APP_FACTORY_ERROR_KV, null);
      if (oldError && moved === 'moved') db.setKv(keys.error, oldError);
      if (oldError) db.setKv(SLACK_APP_FACTORY_ERROR_KV, null);
    }
    all = loadChannelSecrets(secretsPath);
  }
  const records = new Map();
  for (const [key, record] of Object.entries(all)) {
    if (key !== SLACK_APP_FACTORY_SECRET_KEY && !key.startsWith(SLACK_APP_FACTORY_SECRET_KEY + ':')) continue;
    if (!record?.configRefreshToken && !record?.configToken) continue;
    const team = storedTeamId(record.teamId);
    if (team !== null && key === slackFactoryKeys(team).secret) records.set(team, record);
  }
  return records;
}

export function listSlackFactoryRefreshTargets({ db, secretsPath = '', bufferMs = 0 } = {}) {
  const records = readFactories(db, secretsPath);
  const due = [];
  for (const [team, record] of records) {
    if (!team && records.size > 1) continue;
    if (!record.configRefreshToken) continue;
    if (record.configToken && (!record.expiresAt || Date.now() + bufferMs < record.expiresAt)) continue;
    const error = db?.getKv?.(slackFactoryKeys(team).error, null);
    if (!TERMINAL_REFRESH_ERRORS.has(error?.code)) due.push(team);
  }
  return due;
}

export function resolveFactoryTeam(teamId, records) {
  if (teamId) return slackTeamId(teamId);
  const known = [...records.keys()].filter(Boolean);
  if (known.length > 1) throw new Error('已配置多个 Slack 工作区，请先选择工作区');
  return known[0] || '';
}

function safeFactoryError(db, teamId) {
  const error = db?.getKv?.(slackFactoryKeys(teamId).error, null);
  if (!TERMINAL_REFRESH_ERRORS.has(error?.code)) return null;
  return {
    code: error.code,
    message: formatSlackRotateError(error.code),
    updatedAt: Number(error.updatedAt || 0),
  };
}

export function getSafeSlackAppFactorySummary({
  db = null, cfg = null, secretsPath = '', teamId = '', oauthRedirectUriOverride,
} = {}) {
  const records = readFactories(db, secretsPath);
  const names = new Map();
  for (const account of cfg?.channelAccounts || []) {
    if (account.provider !== 'slack' || !account.workspaceId) continue;
    const id = storedTeamId(account.workspaceId);
    if (!id) continue;
    if (!names.has(id) || account.workspaceName) names.set(id, account.workspaceName || '');
  }
  const oauthRedirectUri = resolveEffectiveOAuthRedirectUri({ cfg, overrideUri: oauthRedirectUriOverride });
  const summary = (id, secret = {}) => ({
    configured: Boolean(secret.configToken || secret.configRefreshToken),
    hasRefreshToken: Boolean(secret.configRefreshToken),
    refreshTokenMask: secret.configRefreshToken ? maskSecret(secret.configRefreshToken) : '',
    tokenMask: secret.configToken ? maskSecret(secret.configToken) : '',
    teamId: id,
    workspaceName: names.get(id) || '',
    userId: String(secret.userId || '').trim(),
    expiresAt: Number(secret.expiresAt || 0),
    oauthRedirectUri,
    authError: secret.configRefreshToken || secret.configToken ? safeFactoryError(db, id) : null,
    updatedAt: Number(secret.updatedAt || 0),
  });
  const ids = new Set([...names.keys(), ...records.keys()].filter(Boolean));
  const workspaces = [...ids].map(id => summary(id, records.get(id)));
  const explicit = slackTeamId(teamId);
  const selected = explicit
    ? workspaces.find(w => w.teamId === explicit) || summary(explicit)
    : workspaces.length === 1 ? workspaces[0]
    : summary('', workspaces.length ? undefined : records.get(''));
  return { ...selected, workspaces };
}

async function acquireFactoryLock(db, lockKey, sleepFn, lockTimeoutMs) {
  if (!db?.tryAcquireLock || !db?.releaseLock) return () => {};
  const owner = process.pid + '-' + crypto.randomUUID();
  const deadline = Date.now() + Math.max(100, Number(lockTimeoutMs) || 6000);
  while (!db.tryAcquireLock(lockKey, owner, 15_000)) {
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('Slack 配置令牌正在刷新中，请稍后重试'), { code: 'LOCK_BUSY' });
    }
    await sleepFn(200);
  }
  return () => db.releaseLock(lockKey, owner);
}

export async function saveSlackAppFactory({
  db = null, cfg = null, teamId = '', configRefreshToken = '', configToken = '',
  oauthRedirectUri, clear = false, secretsPath = '', fetchFn = globalThis.fetch,
  sleepFn = defaultSleep, timeoutMs = 10_000, lockTimeoutMs = 6000,
} = {}) {
  const hasUriUpdate = oauthRedirectUri !== undefined;
  const uri = hasUriUpdate ? validateHttpsRedirectUri(oauthRedirectUri) : undefined;
  const cleanRefresh = String(configRefreshToken || '').trim();
  const cleanToken = String(configToken || '').trim();
  let target = slackTeamId(teamId);
  const records = readFactories(db, secretsPath);
  if (clear || cleanRefresh || cleanToken) {
    if (clear && !target) {
      const catalog = getSafeSlackAppFactorySummary({ db, cfg, secretsPath });
      if (catalog.workspaces.length > 1) throw new Error('请先选择要清除令牌的 Slack 工作区');
      target = catalog.teamId;
    }
    let keys = slackFactoryKeys(target);
    const unlock = await acquireFactoryLock(db, keys.lock, sleepFn, lockTimeoutMs);
    let unlockDiscovered;
    try {
      if (clear) {
        deleteChannelSecret(keys.secret, secretsPath);
      } else if (cleanRefresh) {
        const rotated = await rotateSlackConfigToken({ refreshToken: cleanRefresh, fetchFn, timeoutMs });
        assertTeam(target, rotated.teamId);
        const actual = slackTeamId(rotated.teamId);
        if (!actual) throw new Error('Slack 未返回工作区 ID，无法安全保存令牌');
        if (!target) {
          target = actual;
          keys = slackFactoryKeys(target);
          unlockDiscovered = await acquireFactoryLock(db, keys.lock, sleepFn, lockTimeoutMs);
        }
        setChannelSecret(keys.secret, { ...rotated, teamId: target }, secretsPath);
      } else {
        // Legacy access-only input has no verified workspace. Keep it unscoped.
        if (target || [...records.keys()].some(Boolean)) {
          throw new Error('请使用 Slack Refresh Token 验证工作区');
        }
        const existing = getChannelSecret(keys.secret, secretsPath) || {};
        setChannelSecret(keys.secret, { ...existing, configToken: cleanToken }, secretsPath);
      }
      db?.setKv?.(keys.error, null);
    } finally {
      unlockDiscovered?.();
      unlock();
    }
  } else if (!hasUriUpdate) {
    throw new Error('请填写 Slack App Configuration Refresh Token (xoxe-1-...)');
  }
  const summary = getSafeSlackAppFactorySummary({
    db, cfg, teamId: target, secretsPath, oauthRedirectUriOverride: uri,
  });
  return { cleared: clear, oauthRedirectUri: uri ?? summary.oauthRedirectUri, summary };
}

export async function ensureFreshSlackConfigToken({
  db = null,
  teamId = '',
  force = false,
  bufferMs = 15 * 60 * 1000,
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
  lockTimeoutMs = 6000,
} = {}) {
  const records = readFactories(db, secretsPath);
  const target = resolveFactoryTeam(teamId, records);
  const keys = slackFactoryKeys(target);
  const current = records.get(target);
  if (!current || (!current.configToken && !current.configRefreshToken)) {
    throw new Error('尚未配置 Slack App Configuration Refresh Token，请先完成配置令牌验证');
  }

  const expiresAt = Number(current.expiresAt || 0);
  if (!force && current.configToken && (!expiresAt || Date.now() + bufferMs < expiresAt)) {
    return current;
  }

  if (!current.configRefreshToken) {
    if (current.configToken && !force) return current;
    const err = new Error('配置令牌已过期且缺少 Refresh Token，请重新输入 xoxe-1-... 令牌');
    err.slackError = 'token_expired';
    throw err;
  }

  const hasLock = Boolean(
    db && typeof db.tryAcquireLock === 'function' && typeof db.releaseLock === 'function'
  );
  const ownerId = `${process.pid}-${crypto.randomUUID()}`;
  let acquired = !hasLock;

  if (hasLock) {
    acquired = db.tryAcquireLock(keys.lock, ownerId, 15_000);
    if (!acquired) {
      const deadline = Date.now() + Math.max(50, Number(lockTimeoutMs) || 6000);
      while (Date.now() < deadline) {
        await sleepFn(200);
        const reloaded = getChannelSecret(keys.secret, secretsPath);
        if (
          reloaded &&
          reloaded.configRefreshToken &&
          reloaded.configRefreshToken !== current.configRefreshToken
        ) {
          return reloaded;
        }
        if (db.tryAcquireLock(keys.lock, ownerId, 15_000)) {
          acquired = true;
          break;
        }
      }
      if (!acquired) {
        const latestFallback = getChannelSecret(keys.secret, secretsPath);
        const fallbackExpiresAt = Number(latestFallback?.expiresAt || 0);
        if (
          !force &&
          latestFallback?.configToken &&
          (!fallbackExpiresAt || Date.now() + bufferMs < fallbackExpiresAt)
        ) {
          return latestFallback;
        }
        const busyErr = new Error('Slack 配置令牌正在刷新中，请稍后重试');
        busyErr.code = 'LOCK_BUSY';
        throw busyErr;
      }
    }
  }

  try {
    const latest = getChannelSecret(keys.secret, secretsPath);
    if (!latest || !latest.configRefreshToken) {
      throw new Error('Slack Refresh Token 已不存在，请重新配置');
    }

    const latestExpiresAt = Number(latest.expiresAt || 0);
    if (
      latest.configRefreshToken !== current.configRefreshToken ||
      (!force && latest.configToken && (!latestExpiresAt || Date.now() + bufferMs < latestExpiresAt))
    ) {
      return latest;
    }

    const rotated = await rotateSlackConfigToken({
      refreshToken: latest.configRefreshToken,
      fetchFn,
      timeoutMs,
    });
    assertTeam(target, rotated.teamId);
    if (getChannelSecret(keys.secret, secretsPath)?.configRefreshToken !== latest.configRefreshToken) {
      throw new Error('配置令牌已被更换或清除，请重试');
    }
    setChannelSecret(keys.secret, rotated, secretsPath);
    if (db && typeof db.setKv === 'function') {
      db.setKv(keys.error, null);
    }
    if (!target && rotated.teamId) readFactories(db, secretsPath);
    return rotated;
  } catch (err) {
    const code = err?.slackError || '';
    if (TERMINAL_REFRESH_ERRORS.has(code) && db && typeof db.setKv === 'function') {
      let shouldWriteErrorKv = true;
      try {
        const latestAfterErr = getChannelSecret(keys.secret, secretsPath);
        if (
          !latestAfterErr?.configRefreshToken ||
          latestAfterErr.configRefreshToken !== current.configRefreshToken
        ) {
          shouldWriteErrorKv = false;
        }
      } catch {
        // ignore read error
      }
      if (shouldWriteErrorKv) {
        db.setKv(keys.error, {
          code,
          message: 'Slack 配置 Refresh Token 已失效或被撤销，请重新生成并保存',
          updatedAt: Date.now(),
        });
      }
    }
    throw err;
  } finally {
    if (hasLock && acquired) {
      try {
        db.releaseLock(keys.lock, ownerId);
      } catch {
        // ignore unlock error
      }
    }
  }
}

export async function slackConfigTokenCall({
  db = null,
  teamId = '',
  method,
  body = {},
  secretsPath = '',
  fetchFn = globalThis.fetch,
  sleepFn = defaultSleep,
  timeoutMs = 10_000,
} = {}) {
  const runOnce = async (secret) => {
    const token = String(secret?.configToken || '').trim();
    if (!token) {
      throw new Error('缺少有效的 Slack App Configuration Token');
    }
    const maxRetries = 2;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchFn(`${SLACK_API_BASE}/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
        signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      if (res.status === 429 && attempt < maxRetries) {
        const retryHeader = Number(res.headers?.get?.('retry-after') || 0);
        const waitMs =
          Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.max(200, Math.min(15_000, retryHeader * 1000))
            : 500 * Math.pow(2, attempt);
        await sleepFn(waitMs);
        continue;
      }
      if (!res.ok) {
        const err = new Error(`Slack HTTP ${res.status} on ${method}`);
        err.status = res.status;
        if (res.status === 429) err.slackError = 'ratelimited';
        throw err;
      }
      const data = await res.json();
      if (data?.ok) return data;
      const code = String(data?.error || 'unknown_error');
      if (code === 'ratelimited' && attempt < maxRetries) {
        const retryHeader = Number(res.headers?.get?.('retry-after') || 0);
        const waitMs =
          Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.max(200, Math.min(15_000, retryHeader * 1000))
            : 500 * Math.pow(2, attempt);
        await sleepFn(waitMs);
        continue;
      }
      const details = Array.isArray(data?.errors)
        ? data.errors
            .map((e) => e?.message || JSON.stringify(e))
            .filter(Boolean)
            .join('; ')
        : '';
      const err = new Error(`Slack ${method} 失败: ${code}${details ? ` (${details})` : ''}`);
      err.slackError = code;
      throw err;
    }
  };

  const factorySecret = await ensureFreshSlackConfigToken({
    db, teamId,
    secretsPath,
    fetchFn,
    sleepFn,
    timeoutMs,
  });
  try {
    return await runOnce(factorySecret);
  } catch (err) {
    if (!isDeadConfigTokenError(err) || !factorySecret?.configRefreshToken) {
      throw err;
    }
    const forced = await ensureFreshSlackConfigToken({
      db, teamId: factorySecret.teamId || teamId,
      force: true,
      secretsPath,
      fetchFn,
      sleepFn,
      timeoutMs,
    });
    return runOnce(forced);
  }
}
