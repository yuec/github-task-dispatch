import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConversationId } from '../config.mjs';
import { sanitizeRemoteDispatchText } from './remote-task-envelope.mjs';
import { resolveTargetScope } from './target-binding.mjs';

const DIRECT_PATH_RE = /^(?:[\\/]|~[/\\]|[A-Za-z]:[/\\]|file:\/\/)/i;
const HTTP_URL_RE = /https?:\/\/[^\s"',;>)\`\]}]+/gi;
const PATH_MARKER_SRC =
  '(?:\\/[^\\s/]|~[/\\\\][^\\s]|[A-Za-z]:[/\\\\]|\\\\\\\\[A-Za-z0-9._-]+\\\\|file:\\/\\/)';
const PATH_MARKER_START_RE = new RegExp(`^${PATH_MARKER_SRC}`, 'i');
const LEADING_DELIM_CHAR = `[\\s"'=(\`\\[{<,|)\\]};：；，、（）【】《》「」『』“”‘’！。？:]`;
const DELIM_BEFORE_PATH_RE = new RegExp(`(^|${LEADING_DELIM_CHAR})(${PATH_MARKER_SRC}[^\\r\\n]*)`, 'i');
const QUOTED_SEGMENTS = [
  { open: '"', close: '"', re: /"([^"\r\n]+)"/g },
  { open: "'", close: "'", re: /'([^'\r\n]+)'/g },
  { open: '`', close: '`', re: /`([^`\r\n]+)`/g },
  { open: '\u201c', close: '\u201d', re: /\u201c([^\u201d\r\n]+)\u201d/g },
  { open: '\u2018', close: '\u2019', re: /\u2018([^\u2019\r\n]+)\u2019/g },
];
const BRACKET_SEGMENTS = [
  { open: '(', close: ')', re: /\(([^()\r\n]+)\)/g },
  { open: '\uff08', close: '\uff09', re: /\uff08([^\uff08\uff09\r\n]+)\uff09/g },
  { open: '[', close: ']', re: /\[([^\[\]\r\n]+)\]/g },
  { open: '\u3010', close: '\u3011', re: /\u3010([^\u3010\u3011\r\n]+)\u3011/g },
  { open: '{', close: '}', re: /\{([^{}\r\n]+)\}/g },
  { open: '<', close: '>', re: /<([^<>\r\n]+)>/g },
  { open: '\u300a', close: '\u300b', re: /\u300a([^\u300a\u300b\r\n]+)\u300b/g },
  { open: '\u300c', close: '\u300d', re: /\u300c([^\u300c\u300d\r\n]+)\u300d/g },
  { open: '\u300e', close: '\u300f', re: /\u300e([^\u300e\u300f\r\n]+)\u300f/g },
];
const INNER_LABELED_PATH_RE = new RegExp(
  `^(\\s*|.*?(?:[\\s=:,;|：；，、]))(${PATH_MARKER_SRC}[\\s\\S]*)$`,
  'i'
);
const KNOWN_SYSTEM_ROOT_PATH_RE =
  /(?:\/(?:Users|home|private|var|tmp|opt|Volumes|Library|Applications|etc|root|usr|mnt|srv|workspace|workspaces|app|data)\/|[A-Za-z]:[/\\]|file:\/\/)/i;
const REDACTED_SUBPATH_TAIL_RE =
  /\[REDACTED_PATH\](?:[/\\][^\s"'`<>)\]}）】》」』”’！，。、；：？]+)+/g;

function safeTrim(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasMinPathDepth(absPath, minSegments = 2) {
  const norm = safeTrim(absPath).replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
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

function buildNormalizedPrefixList(extraPrefixes = []) {
  const prefixes = new Set(
    [os.homedir(), os.tmpdir(), ...extraPrefixes]
      .map((p) => safeTrim(p))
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

function collectConfigRepoPrefixes(cfg) {
  const prefixes = [];
  for (const repo of Array.isArray(cfg?.repos) ? cfg.repos : []) {
    if (!repo || typeof repo !== 'object') continue;
    const lp = safeTrim(repo.localPath);
    if (lp && (path.isAbsolute(lp) || lp.startsWith('/') || /^[A-Za-z]:[/\\]/.test(lp))) {
      if (lp.length >= 3 && hasMinPathDepth(lp, 2)) prefixes.push(lp);
      const parentDir = path.dirname(path.resolve(lp));
      if (parentDir.length >= 3 && hasMinPathDepth(parentDir, 2)) prefixes.push(parentDir);
    }
    const fcp = safeTrim(repo.factoryConfigPath);
    if (fcp && (path.isAbsolute(fcp) || fcp.startsWith('/') || /^[A-Za-z]:[/\\]/.test(fcp))) {
      if (fcp.length >= 3 && hasMinPathDepth(fcp, 2)) prefixes.push(fcp);
    }
  }
  return prefixes;
}

function redactDelimitedInner(inner) {
  const trimmedInner = inner.trim();
  if (!trimmedInner) return null;
  if (PATH_MARKER_START_RE.test(trimmedInner)) {
    return '[REDACTED_PATH]';
  }
  const m = inner.match(INNER_LABELED_PATH_RE);
  if (m) {
    return `${m[1]}[REDACTED_PATH]`;
  }
  return null;
}

function redactSegmentBeforeDispatchSanitizer(segment, sortedPrefixes) {
  let out = segment;
  for (const prefix of sortedPrefixes) {
    out = out.replace(new RegExp(escapeRegExp(prefix), 'g'), '[REDACTED_PATH]');
  }
  out = out.replace(REDACTED_SUBPATH_TAIL_RE, '[REDACTED_PATH]');

  for (const { open, close, re } of QUOTED_SEGMENTS) {
    out = out.replace(re, (full, inner) => {
      const redacted = redactDelimitedInner(inner);
      return redacted === null ? full : `${open}${redacted}${close}`;
    });
  }
  for (const { open, close, re } of BRACKET_SEGMENTS) {
    out = out.replace(re, (full, inner) => {
      const redacted = redactDelimitedInner(inner);
      return redacted === null ? full : `${open}${redacted}${close}`;
    });
  }

  let match;
  while ((match = out.match(DELIM_BEFORE_PATH_RE))) {
    const idx = match.index ?? 0;
    const delim = match[1];
    const pathTail = match[2];
    if (/\s/.test(pathTail)) {
      // Unquoted/unbracketed path containing whitespace has an ambiguous end boundary: redact the field.
      return null;
    }
    const before = out.slice(0, idx);
    out = `${before}${delim}[REDACTED_PATH]`;
  }
  return out;
}

function sanitizeProjectedRoleField(rawValue, { extraPrefixes = [] } = {}) {
  const trimmed = safeTrim(rawValue);
  if (!trimmed) return '';
  if (DIRECT_PATH_RE.test(trimmed) || path.isAbsolute(trimmed)) {
    return '[REDACTED_PATH]';
  }

  const sortedPrefixes = buildNormalizedPrefixList(extraPrefixes);
  let ambiguousPath = false;
  const preSanitized = mapOutsideHttpUrls(trimmed, (segment) => {
    const next = redactSegmentBeforeDispatchSanitizer(segment, sortedPrefixes);
    if (next === null) {
      ambiguousPath = true;
      return '[REDACTED_PATH]';
    }
    return next;
  });
  if (ambiguousPath) return '[REDACTED_PATH]';

  const baseSanitized = sanitizeRemoteDispatchText(preSanitized, {
    extraPrefixes: sortedPrefixes,
    stripGhAccount: false,
  });

  let residualAmbiguous = false;
  const finalText = mapOutsideHttpUrls(baseSanitized, (segment) => {
    if (KNOWN_SYSTEM_ROOT_PATH_RE.test(segment)) {
      residualAmbiguous = true;
      return '[REDACTED_PATH]';
    }
    return segment.replace(REDACTED_SUBPATH_TAIL_RE, '[REDACTED_PATH]');
  });
  return residualAmbiguous ? '[REDACTED_PATH]' : finalText;
}

/**
 * Project sanitized bound role/pool-member descriptors owned by `targetNodeId`.
 * Never exposes `conversationId`, `nodeId`, local paths, or credential fields.
 */
export function collectBoundRolesForNode(cfg, targetNodeId, { extraPrefixes = [] } = {}) {
  const cleanNodeId = safeTrim(targetNodeId);
  if (!cleanNodeId) return [];
  const mergedPrefixes = [
    ...collectConfigRepoPrefixes(cfg),
    ...(Array.isArray(extraPrefixes) ? extraPrefixes.filter((p) => typeof p === 'string') : []),
  ];
  const sanitizeOpts = { extraPrefixes: mergedPrefixes };
  const affected = [];
  for (const sub of Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []) {
    if (!sub || typeof sub !== 'object') continue;
    const repo = sanitizeProjectedRoleField(sub.repo, sanitizeOpts);
    const role = sanitizeProjectedRoleField(sub.role, sanitizeOpts);
    if (sub.routeMode === 'pool') {
      for (const m of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (!m || typeof m !== 'object') continue;
        const scope = resolveTargetScope(sub, m);
        const convId = normalizeConversationId(m.conversationId);
        if (m.windowMode !== 'ephemeral' && scope.nodeId === cleanNodeId && Boolean(convId)) {
          const rawMemberId = safeTrim(m.memberId);
          const memberId = rawMemberId ? sanitizeProjectedRoleField(rawMemberId, sanitizeOpts) : '';
          affected.push({
            repo,
            unit: sanitizeProjectedRoleField(safeTrim(m.unit) || safeTrim(sub.unit), sanitizeOpts),
            role,
            ...(memberId ? { memberId } : {}),
          });
        }
      }
      continue;
    }
    if (sub.routeMode === 'ephemeral') continue;
    const scope = resolveTargetScope(sub);
    const convId = normalizeConversationId(sub.conversationId);
    if (scope.nodeId === cleanNodeId && Boolean(convId)) {
      affected.push({
        repo,
        unit: sanitizeProjectedRoleField(sub.unit, sanitizeOpts),
        role,
      });
    }
  }
  return affected;
}
