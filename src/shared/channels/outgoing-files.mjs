import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from '../paths.mjs';
import { getAttachmentCacheDir } from './attachment-cache.mjs';

export const MAX_OUTGOING_FILES = 10;
export const MAX_OUTGOING_BYTES = 50 * 1024 * 1024;
export const MAX_PANEL_BYTES = 10 * 1024 * 1024;

const SECRET_FILE_NAMES = [
  /^.*\.env(\.(?!example$|sample$|template$|dist$).*)?$/i,
  /\.(p12|pfx|jks|keystore|kdbx|ppk|keychain|keychain-db)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)[^.]*$/i,
  /^node\.key$/i,
  /^\.(npmrc|netrc|pgpass|pypirc|htpasswd|git-credentials|credentials\.json|claude\.json)$/i,
  /^(credentials|credentials\.json|auth\.json|oauth_creds\.json)$/i,
  /^\.?(bash|zsh|python|node_repl|psql|mysql)_history$/i,
];

const SECRET_FOLDER_RE =
  /\/(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.config\/gcloud|library\/keychains)\//i;

const SECRET_TEXT_PATTERNS = [
  ['Slack Token', /\bxox[abeoprs]-[\w-]{20,}|\bxoxe\.xox[bp]-[\w-]{20,}|\bxapp-[\w-]{20,}/],
  ['私钥', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['GitHub Token', /\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{50,}/],
  ['API Key', /\bsk-(?:ant|proj|svcacct)-[\w-]{20,}|\bsk-[A-Za-z0-9]{40,}/],
  ['AWS 密钥', /aws_secret_access_key\s*[=:]\s*\S{20,}/i],
];

function resolveRealPath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return '';
  }
}

function isInsideDir(dir, target) {
  return Boolean(dir) && (target === dir || target.startsWith(dir + path.sep));
}

function isProtectedPluginDataPath(target, { dataDir = '', attachmentCacheDir = '' } = {}) {
  const normalizedTarget = target;
  const resolvedDataDir = resolveRealPath(dataDir || getDataDir());
  const resolvedCacheDir = resolveRealPath(
    attachmentCacheDir || getAttachmentCacheDir(dataDir ? path.join(dataDir, 'channel-attachments') : '')
  );
  if (resolvedCacheDir && isInsideDir(resolvedCacheDir, normalizedTarget)) {
    return false;
  }
  return isInsideDir(resolvedDataDir, normalizedTarget);
}

function isSecretFilePath(target, opts = {}) {
  const normalizedSlashes = String(target || '').replace(/\\/g, '/');
  const lower = normalizedSlashes.toLowerCase();
  const base = path.posix.basename(lower);
  return (
    SECRET_FILE_NAMES.some((re) => re.test(base)) ||
    SECRET_FOLDER_RE.test(lower) ||
    isProtectedPluginDataPath(target, opts)
  );
}

function detectSecretContent(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return '';
  if (bytes.subarray(0, 8192).includes(0)) return '';
  const text = bytes.toString('latin1');
  return SECRET_TEXT_PATTERNS.find(([, re]) => re.test(text))?.[0] || '';
}

export function cleanOutgoingFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  return (
    base
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 200) || 'file'
  );
}

function assertMaxFileCount(list) {
  if (list.length > MAX_OUTGOING_FILES) {
    throw new Error(`一条消息最多带 ${MAX_OUTGOING_FILES} 个附件。`);
  }
}

function makeSizeExceededError(limitBytes) {
  return new Error(`附件合计超过 ${Math.round(limitBytes / 1024 / 1024)} MB，没有发送。`);
}

export function readOutgoingFiles(paths, { dataDir = '', attachmentCacheDir = '' } = {}) {
  const list = (Array.isArray(paths) ? paths : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  assertMaxFileCount(list);

  let totalBytes = 0;
  return list.map((given) => {
    const full = given.startsWith('~/') ? path.join(os.homedir(), given.slice(2)) : given;
    if (!path.isAbsolute(full)) {
      throw new Error(`附件要用绝对路径：${given}`);
    }
    const real = resolveRealPath(full);
    let stat = null;
    try {
      stat = real ? fs.statSync(real) : null;
    } catch {
      stat = null;
    }
    if (!stat?.isFile()) {
      throw new Error(`找不到文件：${given}`);
    }
    const name = cleanOutgoingFileName(full);
    if (
      isSecretFilePath(path.normalize(full), { dataDir, attachmentCacheDir }) ||
      isSecretFilePath(real, { dataDir, attachmentCacheDir })
    ) {
      throw new Error(
        `「${name}」可能存有密钥或登录凭证，插件不发送它。需要的话，请用户自己在 Slack 里上传。`
      );
    }
    if (stat.size === 0) {
      throw new Error(`「${name}」是空文件，Slack 不接收。`);
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_OUTGOING_BYTES) {
      throw makeSizeExceededError(MAX_OUTGOING_BYTES);
    }
    const bytes = fs.readFileSync(real);
    if (bytes.length === 0) {
      throw new Error(`「${name}」是空文件，Slack 不接收。`);
    }
    const secretType = detectSecretContent(bytes);
    if (secretType) {
      throw new Error(
        `「${name}」里检测到 ${secretType}，没有发送。请先去掉敏感信息，或者请用户自己在 Slack 里上传。`
      );
    }
    return { name, bytes };
  });
}

export function decodePanelFiles(files) {
  const list = Array.isArray(files) ? files : [];
  assertMaxFileCount(list);

  let totalBytes = 0;
  return list.map((file) => {
    const name = cleanOutgoingFileName(file?.name);
    const rawData = String(file?.data || '').trim();
    const cleanedB64 = rawData.replace(/^data:[^;]+;base64,/i, '');
    const bytes = Buffer.from(cleanedB64, 'base64');
    if (bytes.length === 0) {
      throw new Error(`「${name}」是空文件，Slack 不接收。`);
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_PANEL_BYTES) {
      throw makeSizeExceededError(MAX_PANEL_BYTES);
    }
    return { name, bytes };
  });
}

export function lacksFileWriteScope(files, err) {
  return (
    Array.isArray(files) &&
    files.length > 0 &&
    ['missing_scope', 'not_allowed_token_type'].includes(String(err?.slackError || ''))
  );
}
