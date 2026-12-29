import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getClusterState } from '../db/cluster-state.mjs';
import { getRepoItem } from '../db/layer1-repos.mjs';
import { redactSensitiveText } from '../github-projects-helpers.mjs';
import { parseScopeKey } from '../scope-key.mjs';

export const REMOTE_TASK_ENVELOPE_REQUIRED_FIELDS = Object.freeze([
  'envelopeId',
  'scopeKey',
  'gitHost',
  'repo',
  'number',
  'kind',
  'stage',
  'priority',
  'unit',
  'slot',
  'targetHostId',
  'playbookPath',
  'eventKey',
  'controlEpoch',
  'centerNodeId',
  'prompt',
  'worktreeHint',
]);

const MIDDLE_DOT = '\u00b7';
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const SAFE_SLOT_RE = /^[A-Za-z0-9._-]+$/;
const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const EXTRA_SECRET_KV_RE =
  /((?:api_?key|private_?key|csrf|credential|auth_?key|botToken|appToken|clientSecret|userToken|refreshToken|clusterSalt|privKeyPem|pubKeyPem|pairingToken)\s*[:=]\s*)[^\s"',;]+/gi;
const PRIVATE_DOWNLOAD_KV_RE =
  /((?:download_?url|url_private(?:_download)?|private_?url|permalink_public)\s*[:=]\s*["']?)https?:\/\/[^\s"',;>]+(["']?)/gi;
const PRIVATE_FILES_URL_RE = /https?:\/\/(?:files|downloads)\.[^\s"',;>|]+/gi;
const FILE_URI_RE = /file:\/\/[^\s"',;)>]+/gi;
const UNC_PATH_RE = /(^|[\s"'=(])(\\\\[A-Za-z0-9._-]+\\[^\s"',;)>]+)/g;
const WIN_PATH_RE = /(^|[\s"'=(])([A-Za-z]:[\\/][^\s"',;)>]+)/g;
const POSIX_SENSITIVE_PATH_RE =
  /(^|[\s"'=(])(\/(?:Users|home|private|var|tmp|opt|Volumes)\/[^\s"':;,)>]+)/g;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readControlConfigSafe(configPath) {
  const cleanPath = String(configPath || '').trim();
  if (!cleanPath) return null;
  try {
    const raw = fs.readFileSync(cleanPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Collect Control-local filesystem path prefixes (DB files, config dir, configured localPaths)
 * for redaction before sending payloads to remote nodes.
 */
export function collectEnvelopePathPrefixes(conn, configPath = '', cfg = null) {
  const prefixes = [];
  if (configPath) prefixes.push(path.dirname(path.resolve(configPath)));
  const resolvedCfg = cfg ?? readControlConfigSafe(configPath);
  for (const r of Array.isArray(resolvedCfg?.repos) ? resolvedCfg.repos : []) {
    const lp = String(r?.localPath || '').trim();
    if (lp) prefixes.push(lp, path.dirname(path.resolve(lp)));
    const fcp = String(r?.factoryConfigPath || '').trim();
    if (fcp && path.isAbsolute(fcp)) prefixes.push(fcp);
  }
  if (!conn || typeof conn.prepare !== 'function') return prefixes;
  try {
    const dbRows = conn.prepare('PRAGMA database_list').all() || [];
    for (const r of dbRows) {
      if (r?.file) prefixes.push(path.dirname(r.file));
    }
  } catch {
    return prefixes;
  }
  return prefixes;
}

/**
 * Validate and normalize a relative `playbookPath`.
 * Rejects absolute paths, drive letters, backslashes, `..` traversal, URL-encoded separators,
 * control characters, U+00B7 middle-dot, and embedded credential patterns (returns `''`).
 */
export function sanitizePlaybookPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (trimmed.includes(MIDDLE_DOT) || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    return '';
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    ENCODED_TRAVERSAL_RE.test(trimmed)
  ) {
    return '';
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return '';
  }
  if (
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    WINDOWS_DRIVE_RE.test(decoded) ||
    CONTROL_CHAR_RE.test(decoded) ||
    decoded.includes(MIDDLE_DOT)
  ) {
    return '';
  }
  const segments = decoded.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
    return '';
  }
  if (
    redactSensitiveText(trimmed) !== trimmed ||
    EXTRA_SECRET_KV_RE.test(trimmed) ||
    PEM_PRIVATE_KEY_RE.test(trimmed)
  ) {
    EXTRA_SECRET_KV_RE.lastIndex = 0;
    PEM_PRIVATE_KEY_RE.lastIndex = 0;
    return '';
  }
  EXTRA_SECRET_KV_RE.lastIndex = 0;
  PEM_PRIVATE_KEY_RE.lastIndex = 0;
  return trimmed;
}

/**
 * Derive a deterministic relative branch/worktree hint without exposing any absolute path.
 */
export function deriveWorktreeHint({ role = '', unit = '', number = 0, slot = 'default' } = {}) {
  const num = Number(number);
  if (!Number.isInteger(num) || num <= 0) return '';
  const cleanRole = String(role || '').trim().toLowerCase();
  const cleanUnit = String(unit || '').trim().toLowerCase();
  const effectiveRole =
    cleanRole ||
    (cleanUnit === 'sensor' ? 'sensor' : cleanUnit.startsWith('worker') ? 'worker' : '');
  if (effectiveRole === 'sensor') {
    return `sensor/issue-${num}`;
  }
  if (effectiveRole === 'worker') {
    const cleanSlot = String(slot || 'default').trim();
    if (cleanSlot && cleanSlot !== 'default') {
      if (!SAFE_SLOT_RE.test(cleanSlot) || cleanSlot.includes('..')) {
        return `work/issue-${num}`;
      }
      return `work/issue-${num}-${cleanSlot}`;
    }
    return `work/issue-${num}`;
  }
  return '';
}

/**
 * Strip `gh_account:` lines strictly within the leading `--- ... ---` frontmatter block.
 * Never alters body literals such as `gh_account: example` outside the top frontmatter.
 */
export function stripTopFrontmatterGhAccount(rawPrompt = '') {
  const text = String(rawPrompt ?? '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/);
  if (!match) return text;
  const filteredLines = match[1]
    .split(/\r?\n/)
    .filter((line) => !/^\s*gh_account\s*:/i.test(line));
  const tail = match[2] ?? '';
  return `---\n${filteredLines.join('\n')}\n---${tail}`;
}

/**
 * Sanitize dispatch prompt text for transmission over the Control API.
 * Strips PEM keys, tokens, private download URLs, `file://` URIs, POSIX/Windows/UNC paths,
 * and (when remote) Control's `gh_account:` frontmatter line and `{{ghAccount}}` placeholder.
 */
export function sanitizeRemoteDispatchText(
  rawText = '',
  { extraPrefixes = [], stripGhAccount = true } = {}
) {
  let out = String(rawText ?? '');
  if (stripGhAccount) {
    out = stripTopFrontmatterGhAccount(out).replace(/\{\{ghAccount\}\}/g, '');
  }
  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_KEY]');
  out = redactSensitiveText(out)
    .replace(EXTRA_SECRET_KV_RE, '$1[REDACTED_TOKEN]')
    .replace(PRIVATE_DOWNLOAD_KV_RE, '$1[REDACTED_URL]$2')
    .replace(PRIVATE_FILES_URL_RE, '[REDACTED_URL]')
    .replace(FILE_URI_RE, '[REDACTED_PATH]');

  const prefixes = new Set(
    [os.homedir(), os.tmpdir(), ...extraPrefixes]
      .map((p) => String(p || '').trim())
      .filter((p) => p.length >= 3)
  );
  for (const p of [...prefixes]) {
    if (!fs.existsSync(p)) continue;
    try {
      prefixes.add(fs.realpathSync(p));
    } catch {
      prefixes.add(path.resolve(p));
    }
  }
  const sortedPrefixes = [...prefixes].sort((a, b) => b.length - a.length);
  for (const prefix of sortedPrefixes) {
    out = out.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
  }

  return out
    .replace(UNC_PATH_RE, '$1[REDACTED_PATH]')
    .replace(WIN_PATH_RE, '$1[REDACTED_PATH]')
    .replace(POSIX_SENSITIVE_PATH_RE, '$1[REDACTED_PATH]');
}

/**
 * Build a minimized, sanitized `RemoteTaskEnvelope` from a claimed `dispatch_log` row.
 * Zero DB migration: derives `kind`/`stage`/`priority` from `repo_items` (safe fallback if deleted),
 * `playbookPath` from `config.json`, `controlEpoch`/`centerNodeId` from `cluster_state`,
 * and deterministic `envelopeId` / `worktreeHint`.
 */
export function buildRemoteTaskEnvelope({
  row,
  conn = null,
  configPath = '',
  cfg = null,
  clusterState = null,
  isControlLocal = false,
  extraPrefixes = null,
} = {}) {
  if (!row) return null;
  const resolvedCfg = cfg ?? readControlConfigSafe(configPath);
  const prefixes = Array.isArray(extraPrefixes)
    ? extraPrefixes
    : collectEnvelopePathPrefixes(conn, configPath, resolvedCfg);

  const rawScopeKey = String(row.scope_key || '').trim();
  const parsedScope = parseScopeKey(rawScopeKey);
  const scopeKey = parsedScope?.scopeKey || rawScopeKey;
  const gitHost = String(row.git_host || parsedScope?.gitHost || '').trim();
  const repo = String(row.repo || parsedScope?.repo || '').trim();
  const number = Number(row.number || 0);
  const deliveryId = String(row.delivery_id || '').trim();
  const envelopeId = deliveryId ? `env:${deliveryId}` : '';

  let item = null;
  if (conn && parsedScope && Number.isInteger(number) && number > 0) {
    try {
      item = getRepoItem(conn, parsedScope.scopeKey, number);
    } catch {
      item = null;
    }
  }
  const kind = item?.kind === 'pr' ? 'pr' : 'issue';
  const stage = item ? String(item.stage || '') : '';
  const priority = item ? String(item.priority || '') : '';

  const subId = String(row.subscription_id || '').trim();
  const subs = Array.isArray(resolvedCfg?.subscriptions) ? resolvedCfg.subscriptions : [];
  const sub = subId ? subs.find((s) => s?.id === subId) || null : null;
  const playbookPath = sanitizePlaybookPath(sub?.playbookPath || '');

  const resolvedCluster =
    clusterState ||
    (conn && typeof conn.prepare === 'function' ? getClusterState(conn) : null);

  const unit = String(row.unit || '');
  const slot = String(row.slot || 'default');
  const worktreeHint = deriveWorktreeHint({
    role: sub?.role || '',
    unit,
    number,
    slot,
  });

  const prompt = sanitizeRemoteDispatchText(row.prompt_preview || '', {
    extraPrefixes: prefixes,
    stripGhAccount: !isControlLocal,
  });

  return {
    envelopeId,
    scopeKey,
    gitHost,
    repo,
    number,
    kind,
    stage,
    priority,
    unit,
    slot,
    targetHostId: String(row.target_host_id || ''),
    playbookPath,
    eventKey: String(row.event_key || ''),
    controlEpoch: Number(resolvedCluster?.controlEpoch || 0),
    centerNodeId: String(resolvedCluster?.centerNodeId || ''),
    prompt,
    worktreeHint,
  };
}

/**
 * Validate structural integrity and path/credential safety of a `RemoteTaskEnvelope`.
 */
export function validateRemoteTaskEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, error: 'RemoteTaskEnvelope must be an object' };
  }
  for (const field of REMOTE_TASK_ENVELOPE_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(envelope, field)) {
      return { ok: false, error: `Missing RemoteTaskEnvelope field: ${field}` };
    }
  }
  if (envelope.playbookPath && sanitizePlaybookPath(envelope.playbookPath) !== envelope.playbookPath) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope playbookPath' };
  }
  const hint = String(envelope.worktreeHint || '');
  if (hint && (hint.startsWith('/') || hint.includes('\\') || hint.includes('..') || WINDOWS_DRIVE_RE.test(hint))) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope worktreeHint' };
  }
  return { ok: true };
}
