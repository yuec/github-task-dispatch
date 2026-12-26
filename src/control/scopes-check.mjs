import fs from 'node:fs';
import { z } from 'zod';
import { parseScopeKey, resolveScopeComponents } from '../shared/scope-key.mjs';

export const MAX_SCOPES_CHECK_ITEMS = 100;

export const ScopesCheckBodySchema = z
  .object({
    scopeKeys: z.array(z.string().min(1).max(512)).max(MAX_SCOPES_CHECK_ITEMS),
  })
  .strict();

function readEnabledControlScopeKeys(configPath) {
  const cleanPath = String(configPath || '').trim();
  if (!cleanPath) {
    return {
      ok: false,
      status: 503,
      code: 'CONFIG_UNAVAILABLE',
      error: 'Control configPath is unavailable',
    };
  }

  let rawText = null;
  try {
    rawText = fs.readFileSync(cleanPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, enabledScopes: new Set() };
    }
    return {
      ok: false,
      status: 500,
      code: 'CONFIG_READ_ERROR',
      error: `Failed to read config file: ${String(err?.message || err)}`,
    };
  }

  let rawCfg;
  try {
    rawCfg = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'CONFIG_READ_ERROR',
      error: `Failed to parse config file: ${String(err?.message || err)}`,
    };
  }
  if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    return {
      ok: false,
      status: 500,
      code: 'CONFIG_READ_ERROR',
      error: 'Invalid config JSON root: expected object',
    };
  }

  const enabledScopes = new Set();
  const rawRepos = Array.isArray(rawCfg.repos) ? rawCfg.repos : [];
  for (const repoEntry of rawRepos) {
    if (!repoEntry || typeof repoEntry !== 'object' || Array.isArray(repoEntry)) continue;
    if (repoEntry.enabled === false) continue;
    let scopeKey = '';
    try {
      scopeKey = resolveScopeComponents(repoEntry)?.scopeKey || '';
    } catch (err) {
      if (err) scopeKey = '';
    }
    if (scopeKey) {
      enabledScopes.add(scopeKey);
    }
  }

  return { ok: true, enabledScopes };
}

/**
 * Create the `POST /v1/scopes/check` route handler.
 * Privacy-preserving: returns only `missingScopeKeys` (deduplicated in input order)
 * without exposing any unqueried repositories or Control configuration details.
 */
export function createScopesCheckHandler({ configPath = '' } = {}) {
  return async (ctx) => {
    const parsedBody = ScopesCheckBodySchema.safeParse(ctx.json);
    if (!parsedBody.success) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'INVALID_SCOPES_CHECK_PAYLOAD',
          error: 'Invalid scopes check payload',
        },
      };
    }

    const canonicalKeys = [];
    const seen = new Set();
    for (const rawKey of parsedBody.data.scopeKeys) {
      const parsedScope = parseScopeKey(rawKey);
      if (!parsedScope) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'INVALID_SCOPE_KEY',
            error: 'Invalid scopeKey',
          },
        };
      }
      if (!seen.has(parsedScope.scopeKey)) {
        seen.add(parsedScope.scopeKey);
        canonicalKeys.push(parsedScope.scopeKey);
      }
    }

    const configState = readEnabledControlScopeKeys(configPath);
    if (!configState.ok) {
      return {
        status: configState.status,
        body: {
          ok: false,
          code: configState.code,
          error: configState.error,
        },
      };
    }

    const missingScopeKeys = canonicalKeys.filter((scopeKey) => !configState.enabledScopes.has(scopeKey));
    return {
      status: 200,
      body: {
        ok: true,
        missingScopeKeys,
      },
    };
  };
}
