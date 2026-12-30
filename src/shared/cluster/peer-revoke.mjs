import path from 'node:path';
import { normalizeConversationId } from '../config.mjs';
import { sanitizeRemoteDispatchText } from './remote-task-envelope.mjs';
import { resolveTargetScope } from './target-binding.mjs';

const DIRECT_PATH_RE = /^(?:[\\/]|~\/|[A-Za-z]:[/\\]|file:\/\/)/i;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s"'=(:`\[{<,|)\]}])(\/[^\s"':;,)>`\]}|]+)/g;
const EMBEDDED_TILDE_PATH_RE = /(^|[\s"'=(:`\[{<,|)\]}])(~\/[^\s"':;,)>`\]}|]+)/g;
const HTTP_URL_RE = /https?:\/\/[^\s"',;>)\`\]}]+/gi;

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

function collectConfigRepoPrefixes(cfg) {
  const prefixes = [];
  for (const repo of Array.isArray(cfg?.repos) ? cfg.repos : []) {
    if (!repo || typeof repo !== 'object') continue;
    const lp = String(repo.localPath || '').trim();
    if (lp && (path.isAbsolute(lp) || lp.startsWith('/') || /^[A-Za-z]:[/\\]/.test(lp))) {
      prefixes.push(lp, path.dirname(path.resolve(lp)));
    }
    const fcp = String(repo.factoryConfigPath || '').trim();
    if (fcp && (path.isAbsolute(fcp) || fcp.startsWith('/') || /^[A-Za-z]:[/\\]/.test(fcp))) {
      prefixes.push(fcp);
    }
  }
  return prefixes;
}

function sanitizeProjectedRoleField(rawValue, { extraPrefixes = [] } = {}) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) return '';
  if (DIRECT_PATH_RE.test(trimmed) || path.isAbsolute(trimmed)) {
    return '[REDACTED_PATH]';
  }
  const baseSanitized = sanitizeRemoteDispatchText(trimmed, {
    extraPrefixes,
    stripGhAccount: false,
  });
  return mapOutsideHttpUrls(baseSanitized, (segment) =>
    segment
      .replace(EMBEDDED_POSIX_PATH_RE, '$1[REDACTED_PATH]')
      .replace(EMBEDDED_TILDE_PATH_RE, '$1[REDACTED_PATH]')
  );
}

/**
 * Project sanitized bound role/pool-member descriptors owned by `targetNodeId`.
 * Never exposes `conversationId`, `nodeId`, local paths, or credential fields.
 */
export function collectBoundRolesForNode(cfg, targetNodeId, { extraPrefixes = [] } = {}) {
  const cleanNodeId = String(targetNodeId || '').trim();
  if (!cleanNodeId) return [];
  const mergedPrefixes = [
    ...collectConfigRepoPrefixes(cfg),
    ...(Array.isArray(extraPrefixes) ? extraPrefixes : []),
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
          const memberId = m.memberId ? sanitizeProjectedRoleField(m.memberId, sanitizeOpts) : '';
          affected.push({
            repo,
            unit: sanitizeProjectedRoleField(m.unit || sub.unit, sanitizeOpts),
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
