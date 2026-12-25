import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHostAdapters } from '../shared/hosts/index.mjs';
import { normalizeConversationId, normalizeRepoSlug } from '../shared/config.mjs';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';
import { resolveScopedGithubAccountStrict } from '../shared/github-accounts.mjs';
import { checkGhAuth, getGhAuthCacheEntry } from '../shared/github-sync.mjs';
import {
  detectHostConversationFromEnv,
  detectWorkspaceContext as detectWorkspaceContextShared,
  getIdentifyNonceResult,
  normalizeIdentifyNonce,
  resolveLocalPathForRepo as resolveLocalPathForRepoShared,
} from '../shared/operations.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
export const DIST_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
export const APP_URI = 'ui://task-dispatch/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const APP_ONLY_META = { ui: { visibility: ['app'] } };
export const READ_ONLY_TOOL = Object.freeze({ readOnlyHint: true, openWorldHint: true });

export function readBuiltAppHtml() {
  const override = process.env.GITHUB_TASK_DISPATCH_APP_HTML?.trim();
  const target = override ? path.resolve(override) : DIST_APP_HTML;
  if (fs.existsSync(target)) {
    return fs.readFileSync(target, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>GitHub Task Dispatch UI not built yet</h3><p>Run <code>npm run build</code> in <code>${PLUGIN_ROOT}</code>.</p></body></html>`;
}

export function extractMetaConversationId(extra, hostAdapter) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  if (!meta) return '';
  if (hostAdapter) {
    const fromHost = normalizeConversationId(hostAdapter.extractMetaConversationId(meta) || '');
    if (fromHost) return fromHost;
  }
  for (const adapter of getHostAdapters()) {
    if (hostAdapter && adapter.id === hostAdapter.id) continue;
    const fromAdapter = normalizeConversationId(adapter.extractMetaConversationId(meta) || '');
    if (fromAdapter) return fromAdapter;
  }
  const candidates = [
    meta.conversationId,
    meta.threadId,
    meta.chatId,
    meta.sessionId,
    meta['com.anthropic.claude/conversationId'],
    meta['claude/sessionId'],
    meta['openai/conversationId'],
    meta['openai/threadId'],
  ];
  for (const raw of candidates) {
    const convId = normalizeConversationId(raw || '');
    if (convId) return convId;
  }
  return '';
}

export function extractCallConversationId(extra, argConvId = '', hostAdapter = null) {
  const explicit = normalizeConversationId(argConvId);
  if (explicit) return explicit;
  const fromMeta = extractMetaConversationId(extra, hostAdapter);
  if (fromMeta) return fromMeta;
  return detectHostConversationFromEnv(process.env).conversationId;
}

export function buildScopedExtra(extra, args, hostAdapter = null) {
  const argConvId = normalizeConversationId(args?.conversationId || '');
  const metaConvId = extractMetaConversationId(extra, hostAdapter);
  const identifyNonce = normalizeIdentifyNonce(args?.identifyNonce || '');
  if (!argConvId && !identifyNonce) {
    return extra;
  }
  const baseObj = extra && typeof extra === 'object' ? extra : {};
  const cloned = Object.assign(Object.create(Object.getPrototypeOf(baseObj)), baseObj);
  const nextMeta =
    baseObj._meta && typeof baseObj._meta === 'object' ? { ...baseObj._meta } : {};
  if (argConvId && !metaConvId) {
    nextMeta.conversationId = argConvId;
  }
  cloned._meta = nextMeta;
  if (identifyNonce) {
    cloned._gtdIdentifyNonce = identifyNonce;
  }
  return cloned;
}

export function resolveCallConversationIdentity(db, extra, argConvId = '', hostAdapter = null) {
  const explicit = extractCallConversationId(extra, argConvId, hostAdapter);
  const identifyNonce = normalizeIdentifyNonce(extra?._gtdIdentifyNonce || '');
  const identifiedSession = identifyNonce ? getIdentifyNonceResult(db, identifyNonce) : null;
  const convId = explicit || normalizeConversationId(identifiedSession?.conversationId || '');
  return { convId, identifyNonce, identifiedSession };
}

export async function collectCallWorkspacePaths({ workspacePath = '', extra = null, server = null } = {}) {
  const candidatePaths = [];
  if (workspacePath && String(workspacePath).trim()) {
    candidatePaths.push(String(workspacePath).trim());
  }
  const meta = extra?._meta;
  if (Array.isArray(meta?.workspacePaths)) {
    candidatePaths.push(...meta.workspacePaths);
  } else if (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim()) {
    candidatePaths.push(meta.workspacePath.trim());
  }
  if (candidatePaths.length === 0 && server) {
    try {
      if (server.server.getClientCapabilities?.()?.roots) {
        const rootsRes = await Promise.race([
          server.server.listRoots(),
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ]);
        const roots = Array.isArray(rootsRes?.roots) ? rootsRes.roots : [];
        for (const r of roots) {
          if (typeof r?.uri === 'string' && r.uri.startsWith('file://')) {
            try {
              candidatePaths.push(fileURLToPath(r.uri));
            } catch {
              // ignore malformed file URI
            }
          }
        }
      }
    } catch {
      // ignore if host does not support roots
    }
  }
  return Array.from(new Set(candidatePaths.map((p) => String(p || '').trim()).filter(Boolean)));
}

export function findConfiguredRepoSlug(cfg, rawRepo) {
  const key = String(rawRepo || '').trim();
  if (!key) return '';
  const parsedScope = parseScopeKey(key);
  if (parsedScope) {
    return (
      (cfg?.repos || []).find(
        (r) => (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === parsedScope.scopeKey
      )?.repo || ''
    );
  }
  const slug = normalizeRepoSlug(key);
  if (!slug) return '';
  const lower = slug.toLowerCase();
  const matches = (cfg?.repos || []).filter((r) => String(r?.repo || '').toLowerCase() === lower);
  if (matches.length >= 2) {
    throw new Error(
      `Ambiguous repository "${slug}" matches ${matches.length} configured scopes (${matches.map((m) => m.scopeKey).join(', ')}); specify scopeKey`
    );
  }
  return matches[0]?.repo || '';
}

export async function detectWorkspaceContext(
  db,
  {
    workspacePath = '',
    extra = null,
    conversationId = '',
    allowGlobalFallback = false,
    hostAdapter = null,
    server = null,
  } = {}
) {
  const meta = extra?._meta && typeof extra._meta === 'object' ? extra._meta : null;
  const hasExplicitPaths = Boolean(
    (workspacePath && String(workspacePath).trim()) ||
      (Array.isArray(meta?.workspacePaths) && meta.workspacePaths.length > 0) ||
      (typeof meta?.workspacePath === 'string' && meta.workspacePath.trim())
  );
  const convId = normalizeConversationId(
    conversationId || extractCallConversationId(extra, '', hostAdapter)
  );
  const hostPaths = hasExplicitPaths
    ? await collectCallWorkspacePaths({ workspacePath, extra, server })
    : [];
  return detectWorkspaceContextShared(db, {
    workspacePath,
    hostPaths,
    conversationId: convId,
    allowGlobalFallback,
  });
}

export async function resolveLocalPathForRepo(
  db,
  cfg,
  repoSlug,
  { scopeKey = '', explicitLocalPath = '', extra = null, server = null } = {}
) {
  const hostPaths = await collectCallWorkspacePaths({ extra, server });
  return resolveLocalPathForRepoShared(db, cfg, repoSlug, {
    scopeKey,
    explicitLocalPath,
    hostPaths,
  });
}

export function jsonToolResponse(payload, summaryText = '') {
  const text = summaryText || JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  };
}

export async function resolveAuthLogin(db, { cfg = null, repo = '' } = {}) {
  if (cfg && repo) {
    try {
      const scoped = resolveScopedGithubAccountStrict(cfg, { repo });
      if (scoped) {
        const scopedAuth = await checkGhAuth({ db, cfg, accountId: scoped.id });
        if (scopedAuth?.ok && scopedAuth.login) {
          return scopedAuth.login;
        }
        return scoped.login || '';
      }
    } catch {
      return '';
    }
  }
  let authLogin = getGhAuthCacheEntry(db)?.login || '';
  if (!authLogin) {
    try {
      const auth = await checkGhAuth({ db, nowMs: Date.now() });
      if (auth?.ok && auth.login) {
        authLogin = auth.login;
      }
    } catch {
      // non-fatal
    }
  }
  return authLogin;
}
