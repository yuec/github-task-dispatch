import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  normalizeHumanChannelConfig,
  normalizeRepoSlug,
  saveConfig,
  upsertRepo,
  upsertSubscription,
  withConfigLock,
} from '../shared/config.mjs';
import { computeFactoryConfigHash, parseFactoryConfigToSubscriptions } from '../shared/factory-protocol.mjs';
import { resolveScopedGithubAccountStrict, sanitizeGithubErrorMessage } from '../shared/github-accounts.mjs';
import { fetchRemoteFactoryConfig, listAccessibleRepos } from '../shared/github-sync.mjs';
import { resolveConfiguredRepoScope } from '../shared/operations/repos.mjs';
import {
  buildScopeId,
  buildScopeKey,
  normalizeGithubAccountId,
  normalizeGithubHost,
  parseGitRemoteUrl,
  parseScopeKey,
  resolveTargetScopeFilter,
} from '../shared/scope-key.mjs';
import { recordFactoryConfigSyncBaseline } from '../shared/workspace.mjs';
import {
  assertConfigPath,
  createKvTarget,
  failRoute,
  isPlainObject,
  loadControlConfigStrict,
  makeHttpError,
} from './mutation-helpers.mjs';
import {
  buildSanitizedDirectoryProjection,
  buildSanitizedScopeProjection,
  collectProjectionPathPrefixes,
  readControlConfig,
  sanitizeProjectionText,
} from './state-projection.mjs';

const defaultExecFn = promisify(execFile);
const GITHUB_REPOS_TIMEOUT_MS = 18_000;
const FACTORY_PROBE_TIMEOUT_MS = 12_000;

const FORBIDDEN_CONNECT_FIELDS = ['localPath', 'workspacePath', 'hostPaths', 'factoryConfigPath', 'hostProjectId', 'projectId'];
const STRIPPED_UNIT_FIELDS = ['nodeId', 'hostId', 'conversationId', 'playbookPath', 'promptTemplate', 'localPath', 'hostProjectId', 'humanChannel'];

const GithubReposBodySchema = z
  .object({
    accountId: z.string().optional(),
    repo: z.string().optional(),
    scopeKey: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const ConnectRepoBodySchema = z
  .object({
    repo: z.string().trim().min(1),
    githubAccountId: z.string().optional(),
    scopeKey: z.string().optional(),
  })
  .strict();

function resolveControlPaths(configPath) {
  const cleanConfigPath = String(configPath || '').trim();
  const dataDir = cleanConfigPath ? path.dirname(path.resolve(cleanConfigPath)) : '';
  const secretsPath = dataDir ? path.join(dataDir, 'channel-secrets.json') : '';
  return { dataDir, secretsPath };
}

function findConfiguredGithubAccount(cfg, accountId) {
  const clean = String(accountId || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  return (cfg?.githubAccounts || []).find((a) => a && (a.id === clean || a.id.toLowerCase() === lower)) || null;
}

function extractGhErrorText(err) {
  return [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n');
}

function isGhRateLimitedError(err) {
  if (!err) return false;
  return (
    err?.code === 'github_rate_limited' ||
    /^HTTP\/\S+\s+429\b/im.test(String(err?.stdout || '')) ||
    /上限|\b429\b|rate limit/i.test(extractGhErrorText(err))
  );
}

function isGhForbiddenError(err) {
  if (!err) return false;
  const detail = [err?.message, err?.stderr].filter(Boolean).join('\n');
  return (
    Number(err?.status) === 403 ||
    /^HTTP\/\S+\s+403\b/im.test(String(err?.stdout || '')) ||
    /拒绝了请求|\bHTTP 403\b|forbidden/i.test(detail)
  );
}

function isGhUnauthorizedError(err) {
  if (!err || isGhForbiddenError(err)) return false;
  if (err?.code === 'github_account_auth_failed') return true;
  if (/^HTTP\/\S+\s+401\b/im.test(String(err?.stdout || ''))) return true;
  const detail = [err?.message, err?.stderr].filter(Boolean).join('\n');
  return /gh auth login|\b401\b|bad credentials|not (?:logged in|authenticated)|token.*expired|invalid.*token/i.test(
    detail
  );
}

function isGhAccountNotFoundError(err) {
  return err?.code === 'GITHUB_ACCOUNT_NOT_FOUND' || err?.originalCode === 'GITHUB_ACCOUNT_NOT_FOUND';
}

function safeGhErrMessage(err, fallback) {
  const raw = String(err?.message || '').trim();
  if (!(err instanceof Error)) return raw || fallback;
  const cleaned = sanitizeGithubErrorMessage(err);
  return cleaned && (cleaned !== 'GitHub authentication failed' || /auth|401|login|token|cred/i.test(raw))
    ? cleaned
    : fallback;
}

function mapGithubReposError(err, capturedExecErr = null) {
  if (err?.code === 'GH_TIMEOUT' && Number(err?.status) === 504) return err;
  if (isGhAccountNotFoundError(err)) {
    return makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', safeGhErrMessage(err, 'GitHub account not found'));
  }
  const detail = [extractGhErrorText(err), extractGhErrorText(capturedExecErr)].filter(Boolean).join('\n');
  if (isGhRateLimitedError(err) || isGhRateLimitedError(capturedExecErr)) {
    return makeHttpError(429, 'GH_RATE_LIMITED', safeGhErrMessage(err, 'GitHub rate limit exceeded'));
  }
  if (isGhForbiddenError(err) || isGhForbiddenError(capturedExecErr)) {
    return makeHttpError(403, 'GH_FORBIDDEN', safeGhErrMessage(err, 'GitHub request forbidden'));
  }
  if (isGhUnauthorizedError(err) || isGhUnauthorizedError(capturedExecErr)) {
    const msg = isGhUnauthorizedError(err)
      ? safeGhErrMessage(err, 'GitHub authentication failed')
      : 'GitHub authentication failed (401)';
    return makeHttpError(401, 'github_account_auth_failed', msg);
  }
  if (err?.code === 'ENOENT' || capturedExecErr?.code === 'ENOENT' || /找不到 GitHub CLI/i.test(detail)) {
    return makeHttpError(503, 'GH_CLI_NOT_FOUND', safeGhErrMessage(err, 'GitHub CLI (gh) not found'));
  }
  if (capturedExecErr?.killed || /中断|timed out|timeout/i.test(detail)) {
    return makeHttpError(504, 'GH_TIMEOUT', safeGhErrMessage(err, 'GitHub request timed out'));
  }
  return makeHttpError(502, 'GH_API_FAILED', safeGhErrMessage(err, 'GitHub API request failed'));
}

function resolveExplicitAccount(cfg, rawAccountId) {
  let cleanAccountId = '';
  if (rawAccountId !== undefined) {
    try {
      cleanAccountId = normalizeGithubAccountId(rawAccountId);
    } catch (err) {
      throw makeHttpError(400, 'INVALID_GITHUB_ACCOUNT_ID', String(err?.message || err));
    }
  }
  if (!cleanAccountId) return { cleanAccountId: '', explicitAccountObj: null };
  const explicitAccountObj = findConfiguredGithubAccount(cfg, cleanAccountId);
  if (!explicitAccountObj) {
    throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', `GitHub account "${cleanAccountId}" not found`);
  }
  return { cleanAccountId: explicitAccountObj.id, explicitAccountObj };
}

async function withBudgetTimeout(promise, timeoutMs, onTimeoutError) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeoutError()), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function resolveGithubReposRequest(cfg, payload) {
  if (!isPlainObject(payload)) {
    throw makeHttpError(400, 'INVALID_GITHUB_REPOS_PAYLOAD', 'Request body must be a JSON object');
  }
  if (payload.accountId !== undefined && typeof payload.accountId !== 'string') {
    throw makeHttpError(400, 'INVALID_GITHUB_ACCOUNT_ID', 'accountId must be a string');
  }
  if (payload.repo !== undefined && typeof payload.repo !== 'string') {
    throw makeHttpError(400, 'INVALID_REPO', 'repo must be a string');
  }
  if (payload.scopeKey !== undefined && typeof payload.scopeKey !== 'string') {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', 'scopeKey must be a string');
  }
  if (
    payload.limit !== undefined &&
    (typeof payload.limit !== 'number' || !Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 100)
  ) {
    throw makeHttpError(400, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100');
  }
  const checked = GithubReposBodySchema.safeParse(payload);
  if (!checked.success) {
    throw makeHttpError(400, 'INVALID_GITHUB_REPOS_PAYLOAD', 'Invalid /v1/github/repos request payload');
  }

  const limit = checked.data.limit ?? 30;
  const { cleanAccountId, explicitAccountObj } = resolveExplicitAccount(cfg, checked.data.accountId);

  const rawRepo = String(checked.data.repo || '').trim();
  const rawScopeKey = String(checked.data.scopeKey || '').trim();
  if (!rawRepo && !rawScopeKey) {
    return { limit, effectiveAccountId: cleanAccountId };
  }

  if (rawScopeKey && !parseScopeKey(rawScopeKey)) {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', `Invalid scopeKey "${rawScopeKey}"`);
  }

  let resolved;
  try {
    resolved = resolveConfiguredRepoScope(cfg, {
      repo: rawRepo,
      scopeKey: rawScopeKey,
      accountId: cleanAccountId,
      allowUnconfigured: true,
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/conflicts with/i.test(msg)) throw makeHttpError(400, 'SCOPE_CONFLICT', msg);
    if (/ambiguous repository/i.test(msg)) throw makeHttpError(409, 'REPO_ACCOUNT_AMBIGUOUS', msg);
    if (/invalid scopeKey/i.test(msg)) throw makeHttpError(400, 'INVALID_SCOPE_KEY', msg);
    throw makeHttpError(400, 'INVALID_REPO', msg);
  }

  if (cleanAccountId && !rawScopeKey && rawRepo && !resolved?.isConfigured) {
    let withoutAcct = null;
    try {
      withoutAcct = resolveConfiguredRepoScope(cfg, { repo: rawRepo, allowUnconfigured: true });
    } catch (err) {
      if (/ambiguous repository/i.test(String(err?.message || ''))) {
        withoutAcct = null;
      } else {
        throw makeHttpError(400, 'INVALID_REPO', String(err?.message || err));
      }
    }
    if (withoutAcct?.isConfigured) {
      const configuredAcct = String(withoutAcct.scope?.githubAccountId || '').trim().toLowerCase();
      if (configuredAcct !== cleanAccountId.toLowerCase()) {
        throw makeHttpError(
          400,
          'SCOPE_CONFLICT',
          `accountId "${cleanAccountId}" conflicts with configured repo scope "${withoutAcct.scopeKey}"`
        );
      }
    }
  }

  let scopedAcct = null;
  try {
    const repoTarget = resolved?.repoConfig || {
      repo: resolved.repo,
      scopeKey: resolved.scopeKey,
      gitHost: resolved.scope.gitHost,
      ...(resolved.scope.githubAccountId ? { githubAccountId: resolved.scope.githubAccountId } : {}),
    };
    scopedAcct = resolveScopedGithubAccountStrict(cfg, { repo: repoTarget });
  } catch (err) {
    if (isGhAccountNotFoundError(err)) {
      throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', String(err?.message || 'GitHub account not found'));
    }
    throw err;
  }

  const resolvedHost = resolved?.scope?.gitHost || 'github.com';
  const effectiveAcct = scopedAcct || explicitAccountObj;
  if (resolvedHost !== 'github.com') {
    if (!effectiveAcct || normalizeGithubHost(effectiveAcct.host) !== resolvedHost) {
      throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', `No matching GitHub account found for host "${resolvedHost}"`);
    }
  }
  if (cleanAccountId && effectiveAcct && effectiveAcct.id.toLowerCase() !== cleanAccountId.toLowerCase()) {
    throw makeHttpError(400, 'SCOPE_CONFLICT', `accountId "${cleanAccountId}" conflicts with resolved scope account`);
  }

  return { limit, effectiveAccountId: effectiveAcct?.id || cleanAccountId || '' };
}

function validateConnectPayload(cfg, payload) {
  if (!isPlainObject(payload)) {
    throw makeHttpError(400, 'INVALID_CONNECT_PAYLOAD', 'Connect payload must be a JSON object');
  }
  for (const key of FORBIDDEN_CONNECT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      throw makeHttpError(400, 'LOCAL_PATH_FORBIDDEN', `Field "${key}" is forbidden on remote connect`);
    }
  }
  if (payload.githubAccountId !== undefined && typeof payload.githubAccountId !== 'string') {
    throw makeHttpError(400, 'INVALID_GITHUB_ACCOUNT_ID', 'githubAccountId must be a string');
  }
  if (payload.scopeKey !== undefined && typeof payload.scopeKey !== 'string') {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', 'scopeKey must be a string');
  }
  const checked = ConnectRepoBodySchema.safeParse(payload);
  if (!checked.success) {
    throw makeHttpError(400, 'INVALID_CONNECT_PAYLOAD', 'Invalid /v1/repos/connect request payload');
  }

  const slug = normalizeRepoSlug(checked.data.repo);
  if (!slug) {
    throw makeHttpError(400, 'INVALID_REPO', 'Invalid repository slug (expected owner/name)');
  }

  const { cleanAccountId, explicitAccountObj } = resolveExplicitAccount(cfg, checked.data.githubAccountId);

  const rawScopeKey = String(checked.data.scopeKey || '').trim();
  const remoteParsed = parseGitRemoteUrl(checked.data.repo);
  let explicitScopeKey = '';
  try {
    explicitScopeKey = resolveTargetScopeFilter({
      repo: checked.data.repo,
      scopeKey: rawScopeKey,
      githubAccountId: cleanAccountId,
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/conflicts with/i.test(msg)) throw makeHttpError(400, 'SCOPE_CONFLICT', msg);
    if (/invalid scopeKey/i.test(msg)) throw makeHttpError(400, 'INVALID_SCOPE_KEY', msg);
    throw makeHttpError(400, 'INVALID_CONNECT_PAYLOAD', msg);
  }

  const targetScopeKey =
    explicitScopeKey ||
    buildScopeKey({
      repo: slug,
      ...(remoteParsed?.gitHost ? { gitHost: remoteParsed.gitHost } : {}),
    });
  const parsedScope = parseScopeKey(targetScopeKey);
  if (!parsedScope) {
    throw makeHttpError(400, 'INVALID_SCOPE_KEY', `Invalid scopeKey "${targetScopeKey}"`);
  }

  let targetAccountObj = explicitAccountObj;
  if (!targetAccountObj && !parsedScope.isDefaultAccount) {
    targetAccountObj = findConfiguredGithubAccount(cfg, parsedScope.accountId);
    if (!targetAccountObj) {
      throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', `GitHub account "${parsedScope.accountId}" not found`);
    }
  }
  const targetAccountId = targetAccountObj?.id || '';

  if (parsedScope.gitHost !== 'github.com') {
    if (!targetAccountObj || normalizeGithubHost(targetAccountObj.host) !== parsedScope.gitHost) {
      throw makeHttpError(
        400,
        'GITHUB_ACCOUNT_NOT_FOUND',
        `No matching GitHub account found for host "${parsedScope.gitHost}"`
      );
    }
  } else if (targetAccountObj && normalizeGithubHost(targetAccountObj.host) !== 'github.com') {
    throw makeHttpError(
      400,
      'SCOPE_CONFLICT',
      `GitHub account "${targetAccountObj.id}" host "${normalizeGithubHost(targetAccountObj.host)}" conflicts with "github.com"`
    );
  }

  const hasExplicitAccountOrScope = Boolean(cleanAccountId || rawScopeKey);

  return { slug, targetScopeKey, parsedScope, targetAccountId, hasExplicitAccountOrScope };
}

function checkConnectAmbiguityAndExisting(cfg, { slug, targetScopeKey, hasExplicitAccountOrScope }) {
  const slugLower = slug.toLowerCase();
  const sameSlugRepos = (cfg?.repos || []).filter(
    (r) => normalizeRepoSlug(r?.repo || '').toLowerCase() === slugLower
  );
  if (!hasExplicitAccountOrScope) {
    const hasNonDefaultScope = sameSlugRepos.some((r) => {
      const parsed = parseScopeKey(r?.scopeKey);
      return parsed ? !parsed.isDefaultAccount : Boolean(normalizeGithubAccountId(r?.githubAccountId));
    });
    if (sameSlugRepos.length >= 2 || hasNonDefaultScope) {
      throw makeHttpError(
        409,
        'REPO_ACCOUNT_AMBIGUOUS',
        `Repository "${slug}" already has scoped configurations (${sameSlugRepos.map((r) => r.scopeKey).join(', ')}); specify githubAccountId or scopeKey`
      );
    }
  }
  return (cfg?.repos || []).find((r) => r?.scopeKey === targetScopeKey) || null;
}

function stripSensitiveUnitFields(unitObj) {
  if (!isPlainObject(unitObj)) return unitObj;
  const next = { ...unitObj };
  for (const key of STRIPPED_UNIT_FIELDS) delete next[key];
  if (Array.isArray(next.poolMembers)) next.poolMembers = next.poolMembers.map((m) => stripSensitiveUnitFields(m));
  return next;
}

function sanitizeRemoteFactoryDoc(remoteDoc, targetScopeKey) {
  const scopeId = buildScopeId(targetScopeKey);
  const clone = { ...remoteDoc };

  const sanitizeCustomRole = (cr, idx) => {
    const clean = stripSensitiveUnitFields(cr);
    if (!isPlainObject(clean)) return clean;
    const rawId = String(clean.id || '').trim();
    if (rawId.toLowerCase().startsWith('sub:')) {
      const unitFallback = String(clean.unit || clean.name || `role-${idx + 1}`).trim();
      const suffix = rawId.replace(/^sub:/i, '').trim() || unitFallback;
      const slug = suffix.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || `role-${idx + 1}`;
      clean.id = `sub:${scopeId}:custom-${slug}`;
    }
    return clean;
  };

  if (isPlainObject(clone.units)) {
    const nextUnits = { ...clone.units };
    if (nextUnits.control) nextUnits.control = stripSensitiveUnitFields(nextUnits.control);
    if (nextUnits.planner) nextUnits.planner = stripSensitiveUnitFields(nextUnits.planner);
    if (nextUnits.sensor) nextUnits.sensor = stripSensitiveUnitFields(nextUnits.sensor);
    if (Array.isArray(nextUnits.workers)) {
      nextUnits.workers = nextUnits.workers.map((w) => stripSensitiveUnitFields(w));
    }
    if (Array.isArray(nextUnits.judges)) {
      nextUnits.judges = nextUnits.judges.map((j) => stripSensitiveUnitFields(j));
    }
    if (Array.isArray(nextUnits.customRoles)) {
      nextUnits.customRoles = nextUnits.customRoles.map(sanitizeCustomRole);
    }
    clone.units = nextUnits;
  }
  if (Array.isArray(clone.customRoles)) {
    clone.customRoles = clone.customRoles.map(sanitizeCustomRole);
  }
  return clone;
}

function finalizeImportedSubscriptions(parsedSubs, existingSubs, { targetScopeKey, parsedScope, targetAccountId }) {
  const scopeId = buildScopeId(targetScopeKey);
  const occupiedIds = new Set((existingSubs || []).map((s) => String(s?.id || '').trim()).filter(Boolean));
  const usedIds = new Set();

  return (Array.isArray(parsedSubs) ? parsedSubs : []).map((sub, idx) => {
    let subId = String(sub?.id || '').trim();
    if (!subId || occupiedIds.has(subId) || usedIds.has(subId)) {
      const unitSlug = String(sub?.unit || sub?.role || `role-${idx + 1}`)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '') || `role-${idx + 1}`;
      const baseId = `sub:${scopeId}:${sub?.role || 'custom'}-${unitSlug}`;
      subId = baseId;
      let suffix = 2;
      while (occupiedIds.has(subId) || usedIds.has(subId)) {
        subId = `${baseId}-${suffix}`;
        suffix += 1;
      }
    }
    usedIds.add(subId);

    const poolMembers = (Array.isArray(sub?.poolMembers) ? sub.poolMembers : []).map((m) => {
      const nextMember = { ...m };
      delete nextMember.localPath;
      delete nextMember.hostProjectId;
      return {
        ...nextMember,
        windowMode: 'ephemeral',
        conversationId: '',
        nodeId: '',
        hostId: '',
      };
    });

    const nextSub = { ...sub };
    delete nextSub.localPath;
    delete nextSub.hostProjectId;
    return {
      ...nextSub,
      id: subId,
      scopeKey: targetScopeKey,
      gitHost: parsedScope.gitHost,
      ...(targetAccountId ? { githubAccountId: targetAccountId } : {}),
      nodeId: '',
      hostId: '',
      conversationId: '',
      playbookPath: '',
      promptTemplate: '',
      humanChannel: normalizeHumanChannelConfig({}),
      poolMembers,
    };
  });
}

async function probeRemoteFactoryConfig({
  slug,
  targetScopeKey,
  targetAccountId,
  configPath,
  secretsPath,
  extraPrefixes,
  fetchRemoteFactoryConfigFn = fetchRemoteFactoryConfig,
}) {
  let remoteDoc = null;
  try {
    remoteDoc = await withBudgetTimeout(
      fetchRemoteFactoryConfigFn(slug, 'factory/config.json', {
        configPath,
        secretsPath,
        ...(targetAccountId ? { accountId: targetAccountId } : {}),
        scopeKey: targetScopeKey,
      }),
      FACTORY_PROBE_TIMEOUT_MS,
      () => makeHttpError(504, 'GH_TIMEOUT', 'Remote factory/config.json probe timed out')
    );
  } catch (err) {
    if (isGhAccountNotFoundError(err)) {
      throw makeHttpError(400, 'GITHUB_ACCOUNT_NOT_FOUND', String(err?.message || 'GitHub account not found'));
    }
    if (isGhUnauthorizedError(err)) {
      throw makeHttpError(401, 'github_account_auth_failed', String(err?.message || 'GitHub authentication failed'));
    }
    const detail = extractGhErrorText(err);
    if (err?.code === 'FACTORY_CONFIG_NOT_FOUND' || /\b404\b|Not Found/i.test(detail)) {
      return { mode: 'plain', parsedFactory: null, configHash: '', factoryProbeError: '' };
    }
    const cleaned = sanitizeProjectionText(sanitizeGithubErrorMessage(err), { extraPrefixes });
    return {
      mode: 'plain',
      parsedFactory: null,
      configHash: '',
      factoryProbeError: cleaned || 'Failed to probe remote factory/config.json',
    };
  }

  if (!isPlainObject(remoteDoc)) {
    return {
      mode: 'plain',
      parsedFactory: null,
      configHash: '',
      factoryProbeError: sanitizeProjectionText('Remote factory/config.json root must be a JSON object', { extraPrefixes }),
    };
  }

  try {
    const configHash = computeFactoryConfigHash(remoteDoc);
    const cleanDoc = sanitizeRemoteFactoryDoc(remoteDoc, targetScopeKey);
    const parsedFactory = parseFactoryConfigToSubscriptions(cleanDoc, {
      repo: slug,
      scopeKey: targetScopeKey,
      localPath: '',
      existingSubscriptions: [],
    });
    return { mode: 'factory', parsedFactory, configHash, factoryProbeError: '' };
  } catch (err) {
    const cleaned = sanitizeProjectionText(String(err?.message || err || 'Invalid factory/config.json'), { extraPrefixes });
    return {
      mode: 'plain',
      parsedFactory: null,
      configHash: '',
      factoryProbeError: cleaned || 'Invalid remote factory/config.json',
    };
  }
}

function buildConnectResponse({
  conn, db, configPath, ctx, targetScopeKey, instanceBootId, centerHostId,
  getLivenessSnapshot, alreadyConfigured, mode, factoryProbeError, importedIds = [],
}) {
  const nowMs = Date.now();
  const connOrDb = db || conn;
  const rawCfg = readControlConfig(configPath);
  const fullBareDirectory = buildSanitizedDirectoryProjection(connOrDb, configPath, {
    scopeKey: '',
    nowMs,
    rawCfg,
    senderNodeId: ctx.senderNodeId,
    centerNodeId: ctx.clusterState.centerNodeId,
  });
  const livenessSnap = typeof getLivenessSnapshot === 'function' ? getLivenessSnapshot() : null;
  const scope = buildSanitizedScopeProjection(connOrDb, configPath, targetScopeKey, nowMs, {
    db,
    senderNodeId: ctx.senderNodeId,
    centerNodeId: ctx.clusterState.centerNodeId,
    centerHostId,
    rawCfg,
    ...(livenessSnap || {}),
  });
  const sanitizedRepo = fullBareDirectory.repos.find((r) => r.scopeKey === targetScopeKey) || null;
  const importedSet = new Set(importedIds);
  const importedSubscriptions =
    alreadyConfigured || mode !== 'factory'
      ? []
      : (scope?.subscriptions || []).filter((s) => importedSet.has(s.id));

  return {
    status: 200,
    body: {
      ok: true,
      proto: 1,
      alreadyConfigured,
      connectResult: {
        mode: alreadyConfigured ? 'existing' : mode,
        repo: sanitizedRepo,
        importedSubscriptions,
        syncResult: null,
        syncError: alreadyConfigured ? '' : factoryProbeError,
        factoryProbeError: alreadyConfigured ? '' : factoryProbeError,
      },
      directoryHash: fullBareDirectory.directoryHash,
      directory: fullBareDirectory,
      scope,
      controlEpoch: ctx.clusterState.controlEpoch,
      saltEpoch: ctx.clusterState.saltEpoch,
      instanceBootId,
    },
  };
}

/**
 * Register Center Control Plane `proto: 1` signed endpoints for GitHub repository listing
 * (`POST /v1/github/repos`) and safe remote repository onboarding (`POST /v1/repos/connect`).
 */
export function registerControlRepoRoutes(
  routeTable,
  { conn, db = null, events, configPath = '', instanceBootId, centerHostId = '', getLivenessSnapshot = null,
    listAccessibleReposFn = listAccessibleRepos, fetchRemoteFactoryConfigFn = fetchRemoteFactoryConfig }
) {
  routeTable.set('POST /v1/github/repos', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const cfg = loadControlConfigStrict(configPath);
        const { limit, effectiveAccountId } = resolveGithubReposRequest(cfg, ctx.json);
        const { secretsPath } = resolveControlPaths(configPath);

        let capturedExecErr = null;
        const execFn = async (...args) => {
          try {
            return await defaultExecFn(...args);
          } catch (execErr) {
            capturedExecErr = execErr;
            throw execErr;
          }
        };

        let reposRaw;
        try {
          reposRaw = await withBudgetTimeout(
            listAccessibleReposFn({
              limit,
              configPath,
              secretsPath,
              execFn,
              ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
            }),
            GITHUB_REPOS_TIMEOUT_MS,
            () => makeHttpError(504, 'GH_TIMEOUT', 'GitHub repository listing timed out')
          );
        } catch (err) {
          throw mapGithubReposError(err, capturedExecErr);
        }

        const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, cfg);
        const repos = (Array.isArray(reposRaw) ? reposRaw : []).map((r) => ({
          nameWithOwner: sanitizeProjectionText(String(r?.nameWithOwner || ''), { extraPrefixes }),
          description: sanitizeProjectionText(String(r?.description || ''), { extraPrefixes }),
          isPrivate: Boolean(r?.isPrivate),
          updatedAt: String(r?.updatedAt || ''),
        }));
        return { status: 200, body: { ok: true, proto: 1, repos } };
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });

  routeTable.set('POST /v1/repos/connect', {
    authMode: 'envelope',
    handler: async (ctx) => {
      try {
        assertConfigPath(configPath);
        const currentCfg = loadControlConfigStrict(configPath);
        const { slug, targetScopeKey, parsedScope, targetAccountId, hasExplicitAccountOrScope } =
          validateConnectPayload(currentCfg, ctx.json);

        const replyConnect = (opts) =>
          buildConnectResponse({
            conn, db, configPath, ctx, targetScopeKey, instanceBootId, centerHostId, getLivenessSnapshot, ...opts,
          });

        const existingPreCheck = checkConnectAmbiguityAndExisting(currentCfg, {
          slug, targetScopeKey, hasExplicitAccountOrScope,
        });
        if (existingPreCheck) {
          return replyConnect({ alreadyConfigured: true, mode: 'existing', factoryProbeError: '' });
        }

        const { secretsPath } = resolveControlPaths(configPath);
        const extraPrefixes = collectProjectionPathPrefixes(conn, configPath, currentCfg);
        const probe = await probeRemoteFactoryConfig({
          slug, targetScopeKey, targetAccountId, configPath, secretsPath, extraPrefixes, fetchRemoteFactoryConfigFn,
        });

        const lockResult = await withConfigLock(
          () => {
            const latestCfg = loadControlConfigStrict(configPath);
            if (checkConnectAmbiguityAndExisting(latestCfg, { slug, targetScopeKey, hasExplicitAccountOrScope })) {
              return { alreadyConfigured: true, importedIds: [] };
            }

            const repoInput = {
              repo: slug,
              scopeKey: targetScopeKey,
              gitHost: parsedScope.gitHost,
              ...(targetAccountId ? { githubAccountId: targetAccountId } : {}),
              enabled: true,
              localPath: '',
              ...(probe.mode === 'factory'
                ? {
                    factoryConfigPath: 'factory/config.json',
                    allowSelfWakeMarkers: probe.parsedFactory.repo.allowSelfWakeMarkers,
                    ...(typeof probe.parsedFactory.repo.strictPriorityBarrier === 'boolean'
                      ? { strictPriorityBarrier: probe.parsedFactory.repo.strictPriorityBarrier }
                      : {}),
                  }
                : {}),
            };

            const upsertedRepoRes = upsertRepo(latestCfg, repoInput);
            let nextCfg = upsertedRepoRes.config;
            const savedRepo = upsertedRepoRes.repo;
            let importedIds = [];

            if (probe.mode === 'factory') {
              const subsToImport = finalizeImportedSubscriptions(
                probe.parsedFactory.subscriptions,
                latestCfg.subscriptions,
                { targetScopeKey, parsedScope, targetAccountId }
              );
              for (const sub of subsToImport) {
                nextCfg = upsertSubscription(nextCfg, sub).config;
              }
              importedIds = subsToImport.map((s) => s.id);
            }

            saveConfig(nextCfg, configPath);
            if (probe.mode === 'factory' && probe.configHash) {
              recordFactoryConfigSyncBaseline(createKvTarget(conn, db), savedRepo, {
                configHash: probe.configHash,
                source: 'remote',
              });
            }
            return { alreadyConfigured: false, importedIds };
          },
          { configPath }
        );

        if (!lockResult.alreadyConfigured) {
          events.publish({ type: 'scope_updated', data: { scopeKey: targetScopeKey, connected: true } });
        }

        return replyConnect({
          alreadyConfigured: lockResult.alreadyConfigured,
          mode: probe.mode,
          factoryProbeError: probe.factoryProbeError,
          importedIds: lockResult.importedIds,
        });
      } catch (err) {
        return failRoute(err, configPath);
      }
    },
  });
}
