import fs from 'node:fs';
import path from 'node:path';
import { getDataDir } from '../paths.mjs';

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
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveChannelSecrets(allSecrets, secretsPath = '') {
  const filePath = getChannelSecretsPath(secretsPath);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(allSecrets, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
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
}

export function deleteChannelSecret(accountId, secretsPath = '') {
  const key = String(accountId || '').trim();
  if (!key) return false;
  const all = loadChannelSecrets(secretsPath);
  if (!Object.prototype.hasOwnProperty.call(all, key)) {
    return false;
  }
  const next = { ...all };
  delete next[key];
  saveChannelSecrets(next, secretsPath);
  return true;
}
