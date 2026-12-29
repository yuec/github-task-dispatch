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
const WHITESPACE_RE = /\s/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00|3a|3f|23)/i;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const SAFE_SLOT_RE = /^[A-Za-z0-9._-]+$/;
const HTTP_URL_RE = /https?:\/\/[^\s"',;>)\`\]}]+/gi;
const PEM_PRIVATE_KEY_REPLACE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----|[\s\S]*)/gi;
const PEM_PRIVATE_KEY_DETECT_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/i;
const EXTRA_SECRET_KV_NAMES =
  '(?:api_?key|private_?key|csrf|credential|auth_?key|botToken|appToken|clientSecret|userToken|refreshToken|clusterSalt|privKeyPem|pubKeyPem|pairingToken)';
const ALL_SECRET_KV_NAMES = `(?:token|password|secret|${EXTRA_SECRET_KV_NAMES})`;
const EXTRA_SECRET_KV_DETECT_RE = new RegExp(
  `${EXTRA_SECRET_KV_NAMES}["']?\\s*[:=]\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|(\\[REDACTED_TOKEN\\]|[^\\s"',;}\\]]+))`,
  'i'
);
const TOKEN_LITERAL_DETECT_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[a-zA-Z]-[A-Za-z0-9-]{6,}|xapp-[A-Za-z0-9-]{6,})\b/;
const URL_USERINFO_REPLACE_RE = /(https?:\/\/)([^\s/@?#"'<>]+)@/gi;
const URL_USERINFO_DETECT_RE = /https?:\/\/([^\s/@?#"'<>]+)@/gi;
const BEARER_QUOTED_REPLACE_RE =
  /(Authorization["']?\s*[:=]\s*["']?Bearer\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const BEARER_UNQUOTED_REPLACE_RE =
  /(Authorization["']?\s*[:=]\s*["']?Bearer\s+["']?)(\[REDACTED_TOKEN\]|[^\s"',;}\]]+)/gi;
const BEARER_DETECT_RE =
  /Authorization["']?\s*[:=]\s*["']?Bearer\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\[REDACTED_TOKEN\]|[^\s"',;}\]]+))/gi;
const ALL_SECRET_KV_QUOTED_REPLACE_RE = new RegExp(
  `(${ALL_SECRET_KV_NAMES}["']?\\s*[:=]\\s*)(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')`,
  'gi'
);
const ALL_SECRET_KV_UNQUOTED_REPLACE_RE = new RegExp(
  `(${ALL_SECRET_KV_NAMES}["']?\\s*[:=]\\s*)(\\[REDACTED_TOKEN\\]|[^\\s"',;}\\]]+)`,
  'gi'
);
const ALL_SECRET_KV_DETECT_RE = new RegExp(
  `${ALL_SECRET_KV_NAMES}["']?\\s*[:=]\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|(\\[REDACTED_TOKEN\\]|[^\\s"',;}\\]]+))`,
  'gi'
);
const PRIVATE_DOWNLOAD_KV_REPLACE_RE =
  /((?:download_?url|url_private(?:_download)?|private_?url|permalink_public)["']?\s*[:=]\s*["']?)https?:\/\/[^\s"',;>}\]]+(["']?)/gi;
const PRIVATE_DOWNLOAD_KV_DETECT_RE =
  /(?:download_?url|url_private(?:_download)?|private_?url|permalink_public)["']?\s*[:=]\s*["']?https?:\/\/[^\s"',;>}\]]+/i;
const PRIVATE_FILES_URL_REPLACE_RE = /https?:\/\/(?:files|downloads)\.[^\s"',;>|`\]}]+/gi;
const PRIVATE_FILES_URL_DETECT_RE = /https?:\/\/(?:files|downloads)\.[^\s"',;>|`\]}]+/i;
const FILE_URI_REPLACE_RE = /file:\/\/[^\s"',;)>`\]}|]+/gi;
const FILE_URI_DETECT_RE = /file:\/\/[^\s"',;)>`\]}|]+/i;
const PATH_LEADING_DELIM = '(^|[\\s"\'=(:`\\[{<,|)\\]}])';
const PATH_LEADING_DELIM_NC = '(?:^|[\\s"\'=(:`\\[{<,|)\\]}])';
const PATH_TRAILING_STOP = '[^\\s"\',;)>`\\]}|]+';
const POSIX_PATH_TRAILING_STOP = '[^\\s"\':;,)>`\\]}|]+';
const UNC_PATH_REPLACE_RE = new RegExp(
  `${PATH_LEADING_DELIM}(\\\\\\\\[A-Za-z0-9._-]+\\\\${PATH_TRAILING_STOP})`,
  'g'
);
const UNC_PATH_DETECT_RE = new RegExp(
  `${PATH_LEADING_DELIM_NC}(\\\\\\\\[A-Za-z0-9._-]+\\\\${PATH_TRAILING_STOP})`
);
const WIN_PATH_REPLACE_RE = new RegExp(
  `${PATH_LEADING_DELIM}([A-Za-z]:[\\\\/]${PATH_TRAILING_STOP})`,
  'g'
);
const WIN_PATH_DETECT_RE = new RegExp(
  `${PATH_LEADING_DELIM_NC}([A-Za-z]:[\\\\/]${PATH_TRAILING_STOP})`
);
const POSIX_SENSITIVE_PATH_REPLACE_RE = new RegExp(
  `${PATH_LEADING_DELIM}(\\/(?:Users|home|private|var|tmp|opt|Volumes|etc|root)\\/${POSIX_PATH_TRAILING_STOP})`,
  'g'
);
const POSIX_SENSITIVE_PATH_DETECT_RE = new RegExp(
  `${PATH_LEADING_DELIM_NC}(\\/(?:Users|home|private|var|tmp|opt|Volumes|etc|root)\\/${POSIX_PATH_TRAILING_STOP})`
);

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMinPathDepth(absPath, minSegments = 2) {
  const norm = String(absPath || '').replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
  return norm.split('/').filter(Boolean).length >= minSegments;
}

function mapOutsideHttpUrls(text, transform) {
  let result = '';
  let lastIndex = 0;
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      result += transform(text.slice(lastIndex, idx));
    }
    result += match[0];
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    result += transform(text.slice(lastIndex));
  }
  return result;
}

function findOutsideHttpUrls(text, checkSegment) {
  let lastIndex = 0;
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      const hit = checkSegment(text.slice(lastIndex, idx));
      if (hit) return hit;
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    return checkSegment(text.slice(lastIndex));
  }
  return '';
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
  if (configPath) {
    const cfgDir = path.dirname(path.resolve(configPath));
    if (hasMinPathDepth(cfgDir, 2)) prefixes.push(cfgDir);
  }
  const resolvedCfg = cfg ?? readControlConfigSafe(configPath);
  for (const r of Array.isArray(resolvedCfg?.repos) ? resolvedCfg.repos : []) {
    const lp = String(r?.localPath || '').trim();
    if (lp) {
      if (hasMinPathDepth(lp, 2)) prefixes.push(lp);
      const parentDir = path.dirname(path.resolve(lp));
      if (hasMinPathDepth(parentDir, 2)) prefixes.push(parentDir);
    }
    const fcp = String(r?.factoryConfigPath || '').trim();
    if (fcp && path.isAbsolute(fcp) && hasMinPathDepth(fcp, 2)) prefixes.push(fcp);
  }
  if (!conn || typeof conn.prepare !== 'function') return prefixes;
  try {
    const dbRows = conn.prepare('PRAGMA database_list').all() || [];
    for (const r of dbRows) {
      if (r?.file) {
        const dbDir = path.dirname(r.file);
        if (hasMinPathDepth(dbDir, 2)) prefixes.push(dbDir);
      }
    }
  } catch {
    return prefixes;
  }
  return prefixes;
}

/**
 * Validate and normalize a relative `playbookPath`.
 * Rejects absolute paths, drive letters, URI schemes (`:`), backslashes, `..` traversal,
 * single or multi-pass URL-encoded separators, control characters, U+00B7 middle-dot,
 * and embedded credential patterns (returns `''`).
 */
export function sanitizePlaybookPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  let decoded = trimmed;
  for (let pass = 0; pass < 8; pass += 1) {
    if (
      decoded.includes(MIDDLE_DOT) ||
      CONTROL_CHAR_RE.test(decoded) ||
      WHITESPACE_RE.test(decoded) ||
      decoded.includes(':') ||
      decoded.includes('?') ||
      decoded.includes('#') ||
      decoded.startsWith('/') ||
      decoded.includes('\\') ||
      WINDOWS_DRIVE_RE.test(decoded) ||
      ENCODED_TRAVERSAL_RE.test(decoded)
    ) {
      return '';
    }
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return '';
    }
    if (next === decoded) break;
    decoded = next;
    if (pass === 7) return '';
  }
  if (
    decoded.includes(MIDDLE_DOT) ||
    CONTROL_CHAR_RE.test(decoded) ||
    WHITESPACE_RE.test(decoded) ||
    decoded.includes(':') ||
    decoded.includes('?') ||
    decoded.includes('#') ||
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    WINDOWS_DRIVE_RE.test(decoded) ||
    ENCODED_TRAVERSAL_RE.test(decoded)
  ) {
    return '';
  }
  const segments = decoded.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('..'))) {
    return '';
  }
  if (
    redactSensitiveText(decoded) !== decoded ||
    EXTRA_SECRET_KV_DETECT_RE.test(decoded) ||
    PEM_PRIVATE_KEY_DETECT_RE.test(decoded)
  ) {
    return '';
  }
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
 * Parse only the leading `--- ... ---` frontmatter block line-by-line so empty frontmatters
 * (`---\n---`) never cross into the prompt body.
 */
export function parseTopFrontmatter(rawPrompt = '') {
  const text = String(rawPrompt ?? '');
  const firstNl = text.indexOf('\n');
  if (firstNl < 0) return null;
  if (text.slice(0, firstNl).replace(/\r$/, '') !== '---') return null;

  let pos = firstNl + 1;
  const lines = [];
  while (pos <= text.length) {
    const nextNl = text.indexOf('\n', pos);
    const lineEnd = nextNl >= 0 ? nextNl : text.length;
    const cleanLine = text.slice(pos, lineEnd).replace(/\r$/, '');
    if (cleanLine === '---') {
      const tail = nextNl >= 0 ? text.slice(nextNl) : '';
      return { lines, tail };
    }
    lines.push(cleanLine);
    if (nextNl < 0) break;
    pos = nextNl + 1;
  }
  return null;
}

function formatTopFrontmatter(lines, tail) {
  return lines.length > 0 ? `---\n${lines.join('\n')}\n---${tail}` : `---\n---${tail}`;
}

/**
 * Strip `gh_account:` lines strictly within the leading `--- ... ---` frontmatter block.
 * Never alters body literals such as `gh_account: example` outside the top frontmatter.
 */
export function stripTopFrontmatterGhAccount(rawPrompt = '') {
  const text = String(rawPrompt ?? '');
  const fm = parseTopFrontmatter(text);
  if (!fm) return text;
  const filteredLines = fm.lines.filter((line) => !/^\s*gh_account\s*:/i.test(line));
  return formatTopFrontmatter(filteredLines, fm.tail);
}

function stripTopFrontmatterUnsafePlaybook(rawPrompt = '', forceStrip = false) {
  const text = String(rawPrompt ?? '');
  const fm = parseTopFrontmatter(text);
  if (!fm) return text;
  const filteredLines = fm.lines.filter((line) => {
    const m = line.match(/^\s*playbook\s*:\s*(.*)$/i);
    if (!m) return true;
    if (forceStrip) return false;
    const val = m[1].trim();
    return Boolean(val) && sanitizePlaybookPath(val) === val;
  });
  return formatTopFrontmatter(filteredLines, fm.tail);
}

function buildNormalizedPrefixList(extraPrefixes = []) {
  const prefixes = new Set(
    [os.homedir(), os.tmpdir(), ...extraPrefixes]
      .map((p) => String(p || '').trim())
      .filter((p) => p.length >= 3 && hasMinPathDepth(p, 2))
  );
  for (const p of [...prefixes]) {
    if (!fs.existsSync(p)) continue;
    try {
      const rp = fs.realpathSync(p);
      if (rp.length >= 3 && hasMinPathDepth(rp, 2)) prefixes.add(rp);
    } catch {
      const rp = path.resolve(p);
      if (rp.length >= 3 && hasMinPathDepth(rp, 2)) prefixes.add(rp);
    }
  }
  return [...prefixes].sort((a, b) => b.length - a.length);
}

/**
 * Sanitize dispatch prompt text for transmission over the Control API.
 * Strips PEM keys (full, truncated, any case), tokens, private download URLs, `file://` URIs,
 * POSIX/Windows/UNC paths (including colon-prefixed values while preserving `https://...` URLs),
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
  out = out
    .replace(PEM_PRIVATE_KEY_REPLACE_RE, '[REDACTED_KEY]')
    .replace(URL_USERINFO_REPLACE_RE, '$1[REDACTED_TOKEN]@')
    .replace(BEARER_QUOTED_REPLACE_RE, (_m, prefix, dq) =>
      dq !== undefined ? `${prefix}"[REDACTED_TOKEN]"` : `${prefix}'[REDACTED_TOKEN]'`
    )
    .replace(BEARER_UNQUOTED_REPLACE_RE, '$1[REDACTED_TOKEN]');
  out = redactSensitiveText(out)
    .replace(ALL_SECRET_KV_QUOTED_REPLACE_RE, (_m, prefix, dq) =>
      dq !== undefined ? `${prefix}"[REDACTED_TOKEN]"` : `${prefix}'[REDACTED_TOKEN]'`
    )
    .replace(ALL_SECRET_KV_UNQUOTED_REPLACE_RE, '$1[REDACTED_TOKEN]')
    .replace(PRIVATE_DOWNLOAD_KV_REPLACE_RE, '$1[REDACTED_URL]$2')
    .replace(PRIVATE_FILES_URL_REPLACE_RE, '[REDACTED_URL]')
    .replace(FILE_URI_REPLACE_RE, '[REDACTED_PATH]');

  const sortedPrefixes = buildNormalizedPrefixList(extraPrefixes);
  return mapOutsideHttpUrls(out, (segment) => {
    let next = segment;
    for (const prefix of sortedPrefixes) {
      next = next.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
    }
    return next
      .replace(UNC_PATH_REPLACE_RE, '$1[REDACTED_PATH]')
      .replace(WIN_PATH_REPLACE_RE, '$1[REDACTED_PATH]')
      .replace(POSIX_SENSITIVE_PATH_REPLACE_RE, '$1[REDACTED_PATH]');
  });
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
  const rawPlaybookPath = String(sub?.playbookPath || '').trim();
  const playbookPath = sanitizePlaybookPath(rawPlaybookPath);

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

  const rawPrompt = isControlLocal
    ? String(row.prompt_preview || '')
    : stripTopFrontmatterUnsafePlaybook(
        row.prompt_preview || '',
        Boolean(rawPlaybookPath && !playbookPath)
      );
  const prompt = sanitizeRemoteDispatchText(rawPrompt, {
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

function detectUnsanitizedText(rawText = '', { extraPrefixes = [] } = {}) {
  const text = String(rawText ?? '');
  if (text.includes('{{ghAccount}}')) return 'unstripped ghAccount placeholder';
  const fm = parseTopFrontmatter(text);
  if (fm && fm.lines.some((line) => /^\s*gh_account\s*:/i.test(line))) {
    return 'unstripped Control gh_account frontmatter';
  }
  if (PEM_PRIVATE_KEY_DETECT_RE.test(text)) return 'unredacted PEM private key';
  if (TOKEN_LITERAL_DETECT_RE.test(text)) return 'unredacted token literal';
  for (const m of text.matchAll(URL_USERINFO_DETECT_RE)) {
    if (m[1] !== '[REDACTED_TOKEN]' && m[1] !== '[REDACTED_CREDENTIALS]') {
      return 'unredacted URL userinfo credentials';
    }
  }
  for (const m of text.matchAll(BEARER_DETECT_RE)) {
    const val = m[1] ?? m[2] ?? m[3] ?? '';
    if (val !== '[REDACTED_TOKEN]') return 'unredacted bearer token';
  }
  for (const m of text.matchAll(ALL_SECRET_KV_DETECT_RE)) {
    const val = m[1] ?? m[2] ?? m[3] ?? '';
    if (val !== '[REDACTED_TOKEN]') return 'unredacted credential key-value';
  }
  if (PRIVATE_DOWNLOAD_KV_DETECT_RE.test(text)) return 'unredacted private download URL';
  if (PRIVATE_FILES_URL_DETECT_RE.test(text)) return 'unredacted private files URL';
  if (FILE_URI_DETECT_RE.test(text)) return 'unredacted file URI';

  const prefixes = buildNormalizedPrefixList(extraPrefixes);
  return findOutsideHttpUrls(text, (segment) => {
    for (const prefix of prefixes) {
      if (segment.includes(prefix)) return 'unredacted local path prefix';
    }
    if (UNC_PATH_DETECT_RE.test(segment)) return 'unredacted UNC path';
    if (WIN_PATH_DETECT_RE.test(segment)) return 'unredacted Windows path';
    if (POSIX_SENSITIVE_PATH_DETECT_RE.test(segment)) return 'unredacted POSIX path';
    return '';
  });
}

/**
 * Validate structural integrity, non-empty required fields, and path/credential redaction
 * invariants of a `RemoteTaskEnvelope`.
 */
export function validateRemoteTaskEnvelope(
  envelope,
  { requireSanitized = true, extraPrefixes = [] } = {}
) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, error: 'RemoteTaskEnvelope must be an object' };
  }
  for (const field of REMOTE_TASK_ENVELOPE_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(envelope, field)) {
      return { ok: false, error: `Missing RemoteTaskEnvelope field: ${field}` };
    }
  }
  const envelopeId = typeof envelope.envelopeId === 'string' ? envelope.envelopeId.trim() : '';
  if (!envelopeId.startsWith('env:') || envelopeId.length <= 4) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope envelopeId' };
  }
  if (!parseScopeKey(envelope.scopeKey)) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope scopeKey' };
  }
  if (typeof envelope.gitHost !== 'string' || !envelope.gitHost.trim()) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope gitHost' };
  }
  if (typeof envelope.repo !== 'string' || !envelope.repo.trim()) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope repo' };
  }
  if (
    typeof envelope.number !== 'number' ||
    !Number.isInteger(envelope.number) ||
    envelope.number < 0
  ) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope number' };
  }
  if (envelope.kind !== 'issue' && envelope.kind !== 'pr') {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope kind' };
  }
  for (const strField of ['stage', 'priority', 'unit', 'slot', 'targetHostId', 'prompt']) {
    if (typeof envelope[strField] !== 'string') {
      return { ok: false, error: `Invalid RemoteTaskEnvelope field type: ${strField}` };
    }
  }
  if (typeof envelope.eventKey !== 'string' || !envelope.eventKey.trim()) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope eventKey' };
  }
  if (
    typeof envelope.controlEpoch !== 'number' ||
    !Number.isInteger(envelope.controlEpoch) ||
    envelope.controlEpoch < 0
  ) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope controlEpoch' };
  }
  if (typeof envelope.centerNodeId !== 'string' || !envelope.centerNodeId.trim()) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope centerNodeId' };
  }
  if (envelope.playbookPath && sanitizePlaybookPath(envelope.playbookPath) !== envelope.playbookPath) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope playbookPath' };
  }
  const hint = String(envelope.worktreeHint || '');
  if (
    hint &&
    (hint.startsWith('/') ||
      hint.includes('\\') ||
      hint.includes('..') ||
      hint.includes(':') ||
      hint.includes(MIDDLE_DOT) ||
      CONTROL_CHAR_RE.test(hint) ||
      WHITESPACE_RE.test(hint) ||
      WINDOWS_DRIVE_RE.test(hint))
  ) {
    return { ok: false, error: 'Invalid RemoteTaskEnvelope worktreeHint' };
  }
  if (requireSanitized) {
    const violation = detectUnsanitizedText(envelope.prompt, { extraPrefixes });
    if (violation) {
      return { ok: false, error: `RemoteTaskEnvelope failed sanitization check: ${violation}` };
    }
  }
  return { ok: true };
}
