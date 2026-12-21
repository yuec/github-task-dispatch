import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../paths.mjs';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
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

function withSecretsLock(filePath, fn, { timeoutMs = 5000, staleMs = 30_000 } = {}) {
  const lockPath = `${filePath}.lock`;
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const ownerNonce = crypto.randomUUID();
  const deadline = Date.now() + Math.max(200, timeoutMs);
  let acquired = false;

  while (true) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, nonce: ownerNonce, startedAt: Date.now() }),
          'utf8'
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    let isStale = false;
    let targetIno = null;
    try {
      const stat = fs.statSync(lockPath);
      targetIno = stat.ino;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        holder = null;
      }
      const ageMs = Date.now() - Number(holder?.startedAt || stat.mtimeMs || 0);
      if (holder?.pid && holder.pid !== process.pid && !isProcessAlive(holder.pid)) {
        isStale = true;
      } else if (ageMs > staleMs) {
        isStale = true;
      }
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        continue;
      }
    }

    if (isStale) {
      try {
        const curStat = fs.statSync(lockPath);
        if (targetIno === null || curStat.ino === targetIno) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
    }

    if (Date.now() >= deadline) {
      const busyErr = new Error('Timed out waiting for channel secrets lock');
      busyErr.code = 'LOCK_BUSY';
      throw busyErr;
    }
    syncSleepMs(15);
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (!data?.nonce || data.nonce === ownerNonce) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }
}

export function getChannelSecretsPath(overridePath = '') {
  if (overridePath && String(overridePath).trim()) {
    return path.resolve(String(overridePath).trim());
  }
  return path.join(getDataDir(), 'channel-secrets.json');
}

export function maskSecret(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  const dashIdx = s.indexOf('-');
  if (dashIdx > 0 && dashIdx <= 6) {
    return `${s.slice(0, dashIdx + 1)}***${s.slice(-4)}`;
  }
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function loadChannelSecrets(secretsPath = '') {
  const filePath = getChannelSecretsPath(secretsPath);
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid channel secrets format: expected JSON object');
  }
  return parsed;
}

function saveChannelSecrets(allSecrets, secretsPath = '') {
  const filePath = getChannelSecretsPath(secretsPath);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(allSecrets, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on filesystems without POSIX permissions
  }
}

export function getChannelSecret(accountId, secretsPath = '') {
  const key = String(accountId || '').trim();
  if (!key) return null;
  const all = loadChannelSecrets(secretsPath);
  const entry = all[key];
  return entry && typeof entry === 'object' ? entry : null;
}

export function setChannelSecret(accountId, credsObj, secretsPath = '') {
  const key = String(accountId || '').trim();
  if (!key) throw new Error('accountId is required to save channel secret');
  const filePath = getChannelSecretsPath(secretsPath);
  return withSecretsLock(filePath, () => {
    const all = loadChannelSecrets(secretsPath);
    const cleaned = {};
    if (credsObj && typeof credsObj === 'object') {
      for (const [k, v] of Object.entries(credsObj)) {
        if (k === 'updatedAt') continue;
        if (typeof v === 'string') {
          const trimmed = v.trim();
          if (k === 'appToken' && !trimmed) continue;
          cleaned[k] = trimmed;
        } else if (v !== undefined) {
          cleaned[k] = v;
        }
      }
    }
    const next = {
      ...all,
      [key]: {
        ...cleaned,
        updatedAt: Date.now(),
      },
    };
    saveChannelSecrets(next, secretsPath);
    return true;
  });
}

// Move an old record under a single file lock and atomic rename. Never replace
// a newer destination or delete a source that rotated while waiting.
export function moveChannelSecret(from, to, snapshot, secretsPath = '') {
  if (!from || !to || from === to || !snapshot) return false;
  return withSecretsLock(getChannelSecretsPath(secretsPath), () => {
    const all = loadChannelSecrets(secretsPath);
    if (JSON.stringify(all[from]) !== JSON.stringify(snapshot)) return false;
    const conflict = Object.hasOwn(all, to);
    if (!conflict) all[to] = all[from];
    delete all[from];
    saveChannelSecrets(all, secretsPath);
    return conflict ? 'existing' : 'moved';
  });
}

export function deleteChannelSecret(accountId, secretsPath = '') {
  const key = String(accountId || '').trim();
  if (!key) return false;
  const filePath = getChannelSecretsPath(secretsPath);
  return withSecretsLock(filePath, () => {
    const all = loadChannelSecrets(secretsPath);
    if (!Object.prototype.hasOwnProperty.call(all, key)) {
      return false;
    }
    const next = { ...all };
    delete next[key];
    saveChannelSecrets(next, secretsPath);
    return true;
  });
}
