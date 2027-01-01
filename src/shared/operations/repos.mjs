import fs from 'node:fs';
import {
  DEFAULT_APPROVAL_MODE,
  assertFullAutoTransitionConfirmed,
  isValidApprovalMode,
  resolveApprovalMode,
} from '../approval-mode.mjs';
import {
  applyGlobalConfigPatch,
  loadConfig,
  normalizeConversationId,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  removeRepo,
  saveConfig,
  upsertRepo,
  withConfigLock,
  withConfigLockSync,
} from '../config.mjs';
import {
  normalizeScopeGitHost,
  parseGitRemoteUrl,
  parseScopeKey,
  resolveScopeComponents,
  resolveSubscriptionScopeKey,
  resolveTargetScopeFilter,
} from '../scope-key.mjs';
import { syncMissingRepoLabels } from '../factory-init.mjs';
import { resolveScopedGithubAccountStrict } from '../github-accounts.mjs';
import { getConfigPath } from '../paths.mjs';
import {
  connectRepoSmart,
  detectWorkspaceRepo,
  findLocalRepoPath,
  importFactoryConfig,
  recordFactoryConfigSyncBaseline,
  rememberRepoLocalPath,
} from '../workspace.mjs';
import {
  getConversationWorkspace,
  recordConversationWorkspace,
} from './session.mjs';

export function resolveOptionalRepoSlug(repo) {
  if (repo === undefined || repo === null || repo === '') return '';
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  return slug;
}

export function resolveConfiguredRepoScope(
  cfg,
  { repo = '', scopeKey = '', gitHost = '', accountId = '', subscriptionId = '', allowUnconfigured = false } = {}
) {
  const cleanSubId = String(subscriptionId || '').trim();
  if (cleanSubId && cfg?.subscriptions) {
    const sub = (cfg.subscriptions || []).find((s) => s && s.id === cleanSubId);
    if (sub) {
      const subScope = resolveScopeComponents(sub, { allowSubscriptionOverride: true });
      const rawSk = String(scopeKey || '').trim();
      if (subScope?.scopeKey && (rawSk || repo || gitHost || accountId)) {
        resolveTargetScopeFilter({
          scopeKey: subScope.scopeKey,
          repo,
          gitHost,
          githubAccountId: accountId,
        });
        if (rawSk && parseScopeKey(rawSk)?.scopeKey !== subScope.scopeKey) {
          throw new Error(`Subscription "${cleanSubId}" scope "${subScope.scopeKey}" conflicts with scopeKey "${rawSk}"`);
        }
      }
      const repoEntry =
        (cfg?.repos || []).find((r) => r && (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === subScope?.scopeKey) || null;
      return {
        scope: subScope,
        repoConfig: repoEntry,
        scopeKey: subScope?.scopeKey || '',
        repo: repoEntry?.repo || subScope?.repo || sub.repo,
        isConfigured: true,
      };
    }
  }

  const rawScopeKey = String(scopeKey || '').trim();
  const rawRepo = String(repo || '').trim();
  const cleanAcct = accountId ? normalizeGithubAccountId(accountId) : '';
  const cleanHost = gitHost ? normalizeScopeGitHost(gitHost, { allowEmpty: false }) : '';
  if (gitHost && !cleanHost) {
    throw new Error(`Invalid gitHost: ${gitHost}`);
  }

  const hasExplicitScopeKey = Boolean(rawScopeKey || (rawRepo && parseScopeKey(rawRepo)));
  if (hasExplicitScopeKey) {
    const explicitScopeKey = resolveTargetScopeFilter({
      repo: rawRepo,
      scopeKey: rawScopeKey,
      gitHost: cleanHost,
      githubAccountId: cleanAcct,
    });
    const parsed = parseScopeKey(explicitScopeKey);
    const repoEntry =
      (cfg?.repos || []).find(
        (r) => (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === explicitScopeKey
      ) || null;
    if (!repoEntry && !allowUnconfigured) {
      throw new Error(`Repo not configured: ${explicitScopeKey}`);
    }
    const scope = repoEntry
      ? resolveScopeComponents(repoEntry)
      : resolveScopeComponents({ scopeKey: explicitScopeKey });
    return {
      scope,
      repoConfig: repoEntry,
      scopeKey: scope.scopeKey,
      repo: repoEntry?.repo || scope.repo || parsed?.repo || '',
      isConfigured: Boolean(repoEntry),
    };
  }

  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (!slug) {
    if (rawRepo) throw new Error(`Invalid repository slug: ${rawRepo}`);
    return null;
  }

  const slugLower = slug.toLowerCase();
  const matches = (cfg?.repos || []).filter((r) => {
    if (normalizeRepoSlug(r?.repo || '').toLowerCase() !== slugLower) return false;
    if (cleanHost && r.gitHost !== cleanHost) return false;
    if (cleanAcct && String(r.githubAccountId || '').trim().toLowerCase() !== cleanAcct.toLowerCase()) return false;
    return true;
  });
  if (matches.length >= 2) {
    throw new Error(
      `Ambiguous repository "${slug}" matches ${matches.length} configured scopes (${matches.map((m) => m.scopeKey).join(', ')}); pass --scope-key`
    );
  }
  if (matches.length === 1) {
    const scope = resolveScopeComponents(matches[0]);
    return {
      scope,
      repoConfig: matches[0],
      scopeKey: scope.scopeKey,
      repo: matches[0].repo || scope.repo,
      isConfigured: true,
    };
  }

  if (allowUnconfigured) {
    const subMatches = (cfg?.subscriptions || []).filter((s) => {
      if (normalizeRepoSlug(s?.repo || '').toLowerCase() !== slugLower) return false;
      if (cleanHost && s.gitHost && s.gitHost !== cleanHost) return false;
      if (cleanAcct && String(s.githubAccountId || '').trim().toLowerCase() !== cleanAcct.toLowerCase()) return false;
      return true;
    });
    const subScopes = new Map();
    for (const s of subMatches) {
      const sk = resolveSubscriptionScopeKey(s);
      if (sk && !subScopes.has(sk)) {
        subScopes.set(sk, resolveScopeComponents({ ...s, scopeKey: sk }, { allowSubscriptionOverride: true }));
      }
    }
    if (subScopes.size >= 2) {
      throw new Error(
        `Ambiguous repository "${slug}" matches ${subScopes.size} subscription scopes (${[...subScopes.keys()].join(', ')}); pass --scope-key`
      );
    }
    if (subScopes.size === 1) {
      const sc = [...subScopes.values()][0];
      return { scope: sc, repoConfig: null, scopeKey: sc.scopeKey, repo: sc.repo, isConfigured: true };
    }
  }

  if (!allowUnconfigured) {
    throw new Error(`Repo not configured: ${slug}`);
  }
  const fallback = resolveScopeComponents({
    repo: slug,
    ...(cleanHost ? { gitHost: cleanHost } : {}),
    ...(cleanAcct ? { githubAccountId: cleanAcct } : {}),
  });
  return {
    scope: fallback,
    repoConfig: null,
    scopeKey: fallback.scopeKey,
    repo: fallback.repo,
    isConfigured: false,
  };
}

export async function detectWorkspaceContext(
  db,
  { workspacePath = '', hostPaths = [], conversationId = '', allowGlobalFallback = true } = {}
) {
  const convId = normalizeConversationId(conversationId);
  const explicitCandidates = Array.from(
    new Set(
      [
        ...(workspacePath && String(workspacePath).trim() ? [String(workspacePath).trim()] : []),
        ...(Array.isArray(hostPaths) ? hostPaths : []),
      ]
        .map((p) => String(p || '').trim())
        .filter(Boolean)
    )
  );

  if (convId || !allowGlobalFallback) {
    for (const p of explicitCandidates) {
      const info = await detectWorkspaceRepo(p);
      if (!info) continue;
      if (db) rememberRepoLocalPath(db, info, info.localPath);
      if (convId && db) {
        recordConversationWorkspace(db, convId, info);
      }
      return info;
    }
    if (explicitCandidates.length > 0) {
      const emptyInfo = {
        localPath: explicitCandidates[0],
        repo: '',
        hasFactoryConfig: false,
        factoryConfigPath: '',
        detectedAt: Date.now(),
      };
      if (convId && db) {
        recordConversationWorkspace(db, convId, emptyInfo);
        return emptyInfo;
      }
      return null;
    }
    if (convId && db) {
      const convSaved = getConversationWorkspace(db, convId);
      if (convSaved) {
        if (convSaved.repo && convSaved.localPath) {
          const fresh = await detectWorkspaceRepo(convSaved.localPath);
          if (fresh) {
            recordConversationWorkspace(db, convId, fresh);
            return fresh;
          }
        }
        return convSaved;
      }
    }
    return null;
  }

  const saved = db.getKv('workspace_context', null);
  const candidates = Array.from(
    new Set([
      ...explicitCandidates,
      ...(saved?.localPath ? [saved.localPath] : []),
      process.cwd(),
    ].map((p) => String(p || '').trim()).filter(Boolean))
  );

  let primaryInfo = null;
  for (const p of candidates) {
    const info = await detectWorkspaceRepo(p);
    if (!info) continue;
    rememberRepoLocalPath(db, info, info.localPath);
    if (!primaryInfo) {
      primaryInfo = info;
      db.setKv('workspace_context', info, Date.now());
    }
  }
  return primaryInfo || saved;
}

export async function resolveLocalPathForRepo(
  db,
  cfg,
  repoSlug,
  { scopeKey = '', explicitLocalPath = '', hostPaths = [], readOnly = false } = {}
) {
  const trimmed = String(explicitLocalPath || '').trim();
  if (trimmed) {
    return { localPath: trimmed, autoDetected: false };
  }
  const resolved =
    repoSlug || scopeKey
      ? resolveConfiguredRepoScope(cfg, { repo: repoSlug, scopeKey, allowUnconfigured: true })
      : null;
  const repoScopeTarget = resolved?.repoConfig || resolved?.scope || repoSlug;
  const canonicalSlug = resolved?.repo || repoSlug;
  const configuredLocal = String(resolved?.repoConfig?.localPath || '').trim();
  if (configuredLocal && fs.existsSync(configuredLocal)) {
    try {
      if (fs.statSync(configuredLocal).isDirectory()) {
        if (!readOnly) rememberRepoLocalPath(db, repoScopeTarget, configuredLocal);
        return { localPath: configuredLocal, autoDetected: true };
      }
    } catch {
      // ignore invalid path
    }
  }

  const savedWs = db.getKv('workspace_context', null);
  const knownPaths = [
    ...(Array.isArray(hostPaths) ? hostPaths : []),
    ...(savedWs?.localPath ? [savedWs.localPath] : []),
    ...(cfg?.repos || []).map((r) => r.localPath).filter(Boolean),
    process.cwd(),
  ];

  const found = findLocalRepoPath(canonicalSlug, {
    db,
    knownPaths,
    readOnly,
    ...(resolved?.scope?.gitHost ? { gitHost: resolved.scope.gitHost } : {}),
  });
  if (found) {
    if (!readOnly) rememberRepoLocalPath(db, repoScopeTarget, found);
    return { localPath: found, autoDetected: true };
  }
  return { localPath: '', autoDetected: false };
}

export async function opListRepos(
  db,
  cfg,
  { workspacePath = '', hostPaths = [], repo = '' } = {}
) {
  const scopedSlug = resolveOptionalRepoSlug(repo);
  const workspaceContext = await detectWorkspaceContext(db, { workspacePath, hostPaths });
  if (!scopedSlug) {
    return {
      workspaceContext,
      repos: cfg.repos,
      subscriptions: cfg.subscriptions,
    };
  }
  const slugLower = scopedSlug.toLowerCase();
  return {
    workspaceContext,
    repos: (cfg.repos || []).filter(
      (r) => normalizeRepoSlug(r.repo).toLowerCase() === slugLower
    ),
    subscriptions: (cfg.subscriptions || []).filter(
      (s) => normalizeRepoSlug(s.repo).toLowerCase() === slugLower
    ),
  };
}

/**
 * Locate the existing repository config entry matching `repoInput` using `upsertRepoInNormalizedConfig` semantics.
 */
export function findExistingRepoForUpsert(cfg, repoInput = {}) {
  const scope = resolveScopeComponents(repoInput);
  if (!scope) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const repos = Array.isArray(cfg?.repos) ? cfg.repos : [];
  const explicitId = String(repoInput?.id || '').trim();
  const hasExplicitId = Boolean(explicitId);
  const hasRemoteUrlHost = Boolean(
    parseGitRemoteUrl(String(repoInput?.repo || repoInput?.slug || '').trim())
  );
  const hasExplicitScope =
    hasRemoteUrlHost ||
    repoInput?.scopeKey !== undefined ||
    repoInput?.gitHost !== undefined ||
    repoInput?.githubAccountId !== undefined ||
    repoInput?.accountId !== undefined;

  let matched = hasExplicitId
    ? repos.find(
        (r) =>
          r &&
          String(r.id || `repo:${resolveScopeComponents(r)?.scopeKey || ''}`).trim() === explicitId
      ) || null
    : null;
  if (!matched) {
    matched =
      repos.find(
        (r) =>
          r &&
          (String(r.scopeKey || '').trim() || resolveScopeComponents(r)?.scopeKey || '') ===
            scope.scopeKey
      ) || null;
  }
  if (!matched && !hasExplicitId && !hasExplicitScope) {
    const repoLower = scope.repo.toLowerCase();
    const matches = repos.filter(
      (r) =>
        r &&
        String(normalizeRepoSlug(r.repo || '') || r.repo || '')
          .trim()
          .toLowerCase() === repoLower
    );
    if (matches.length === 1) {
      matched = matches[0];
    } else if (matches.length >= 2) {
      throw new Error(
        `Ambiguous repository "${scope.repo}" matches ${matches.length} scopes; specify scopeKey, id, or githubAccountId`
      );
    }
  }
  return matched;
}

/**
 * Validate `approvalMode` and enforce `confirmFullAuto` before `upsertRepo`, returning clean input without `confirmFullAuto`.
 */
export function prepareValidatedRepoUpsertInput(cfg, rawInput = {}) {
  if (rawInput.approvalMode !== undefined && !isValidApprovalMode(rawInput.approvalMode)) {
    const err = new Error(`Invalid approvalMode: ${String(rawInput.approvalMode)}`);
    err.code = 'INVALID_APPROVAL_MODE';
    throw err;
  }
  const { confirmFullAuto, ...cleanInput } = rawInput;
  const existingRepo = findExistingRepoForUpsert(cfg, cleanInput);
  const prevMode = existingRepo
    ? resolveApprovalMode(existingRepo.approvalMode)
    : DEFAULT_APPROVAL_MODE;
  const nextMode = cleanInput.approvalMode !== undefined ? cleanInput.approvalMode : prevMode;
  assertFullAutoTransitionConfirmed({ prevMode, nextMode, confirmFullAuto });
  return cleanInput;
}

export function opUpsertRepo(cfg, args, { db = null, configPath = '' } = {}) {
  const input = { ...(args || {}) };
  if (input.approvalMode !== undefined && !isValidApprovalMode(input.approvalMode)) {
    const err = new Error(`Invalid approvalMode: ${String(input.approvalMode)}`);
    err.code = 'INVALID_APPROVAL_MODE';
    throw err;
  }
  if (input.localPath !== undefined) {
    const trimmed = String(input.localPath).trim();
    if (trimmed) {
      let isValidDir = false;
      try {
        isValidDir = fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory();
      } catch {
        isValidDir = false;
      }
      if (!isValidDir) {
        throw new Error(`本地目录不存在或不是有效文件夹: ${trimmed}`);
      }
    }
    input.localPath = trimmed;
  }
  const targetConfigPath = configPath || getConfigPath();
  const { saved, repo } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const cleanInput = prepareValidatedRepoUpsertInput(currentCfg, input);
      const { config: nextCfg, repo: nextRepo } = upsertRepo(currentCfg, cleanInput);
      if (nextRepo.githubAccountId) {
        resolveScopedGithubAccountStrict(nextCfg, { repo: nextRepo });
      }
      const persisted = saveConfig(nextCfg, targetConfigPath);
      return { saved: persisted, repo: nextRepo };
    },
    { configPath: targetConfigPath }
  );
  if (db && repo?.localPath) {
    rememberRepoLocalPath(db, repo, repo.localPath);
  }
  return {
    repo,
    totalRepos: saved.repos.length,
    config: saved,
  };
}

export function opRemoveRepo(db, cfg, { repo, configPath = '' }) {
  const targetConfigPath = configPath || getConfigPath();
  const { saved, removed, removedRepo, removedScopeKey, removedSubIds } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const res = removeRepo(currentCfg, repo);
      if (!res.removed) {
        return { saved: currentCfg, removed: false, removedRepo: '', removedScopeKey: '', removedSubIds: [] };
      }
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => (res.removedScopeKey && s.scopeKey ? s.scopeKey === res.removedScopeKey : s.repo === res.removedRepo))
        .map((s) => s.id);
      const persisted = saveConfig(res.config, targetConfigPath);
      return {
        saved: persisted,
        removed: true,
        removedRepo: res.removedRepo,
        removedScopeKey: res.removedScopeKey || '',
        removedSubIds: oldSubIds,
      };
    },
    { configPath: targetConfigPath }
  );
  if (removed && (removedScopeKey || removedRepo)) {
    db.deleteRepoData(removedScopeKey || removedRepo, { subscriptionIds: removedSubIds });
  }
  return {
    removed,
    ...(removedScopeKey ? { scopeKey: removedScopeKey } : {}),
    repo: removedRepo || repo,
    config: saved,
  };
}

export async function opImportFactory(
  db,
  cfg,
  {
    localPath = '',
    repo = '',
    scopeKey = '',
    dryRun = false,
    syncMissingLabels = false,
    hostPaths = [],
    configPath = '',
    secretsPath = '',
    execFn,
  } = {}
) {
  let effectivePath = String(localPath || '').trim();
  const rawRepo = String(repo || '').trim();
  const rawScopeKey = String(scopeKey || '').trim();
  const resolvedTarget =
    rawRepo || rawScopeKey
      ? resolveConfiguredRepoScope(cfg, {
          repo: rawRepo,
          scopeKey: rawScopeKey,
          allowUnconfigured: true,
        })
      : null;
  const slug = resolvedTarget?.repo || (rawRepo ? normalizeRepoSlug(rawRepo) : '');
  const resolvedScopeKey = resolvedTarget?.isConfigured ? resolvedTarget.scopeKey : rawScopeKey || (rawRepo && parseScopeKey(rawRepo)?.scopeKey) || '';
  if (!effectivePath && (slug || resolvedScopeKey)) {
    const resolved = await resolveLocalPathForRepo(db, cfg, slug, {
      scopeKey: resolvedScopeKey,
      hostPaths,
    });
    if (resolved?.localPath) effectivePath = resolved.localPath;
  } else if (!effectivePath && !slug) {
    const ws = await detectWorkspaceContext(db, { hostPaths });
    if (ws?.localPath) effectivePath = ws.localPath;
  }
  const targetConfigPath = configPath || getConfigPath();
  const runImport = (baseCfg) =>
    importFactoryConfig(baseCfg, {
      localPath: effectivePath,
      repo: slug || '',
      ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
      dryRun: Boolean(dryRun),
      configPath: targetConfigPath,
      execFn,
    });
  const res = dryRun
    ? await runImport(cfg)
    : await withConfigLock(
        async () => {
          const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
          return runImport(currentCfg);
        },
        { configPath: targetConfigPath }
      );
  if (!dryRun && res?.applied && res?.repo?.repo) {
    if (res?.repo?.localPath) {
      rememberRepoLocalPath(db, res.repo, res.repo.localPath);
    }
    if (db && res?.configHash) {
      recordFactoryConfigSyncBaseline(db, res.repo, {
        configHash: res.configHash,
        source: res.configSource || 'local',
      });
    }
    if (syncMissingLabels && Array.isArray(res.declaredLabels) && res.declaredLabels.length > 0) {
      try {
        const curCfg = res.config || (fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg);
        const scoped = resolveScopedGithubAccountStrict(curCfg, { repo: res.repo });
        res.labelSyncResult = await syncMissingRepoLabels(res.repo.repo, {
          labels: res.declaredLabels,
          dryRun: false,
          cfg: curCfg,
          ...(scoped?.id ? { accountId: scoped.id } : {}),
          ...(targetConfigPath ? { configPath: targetConfigPath } : {}),
          ...(secretsPath ? { secretsPath } : {}),
          execFn,
        });
      } catch (err) {
        res.labelSyncWarning = String(err?.stderr || err?.message || err || '同步缺失标签失败').trim();
      }
    }
  }
  return res;
}

export async function opConnectRepo(
  db,
  cfg,
  { repo, localPath = '', sync = true, configPath = '', execFn } = {}
) {
  const targetConfigPath = configPath || getConfigPath();
  return withConfigLock(
    async () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      return connectRepoSmart(db, currentCfg, {
        repo,
        localPath: localPath || '',
        sync: sync !== false,
        configPath: targetConfigPath,
        execFn,
      });
    },
    { configPath: targetConfigPath, timeoutMs: 15_000 }
  );
}

export function opUpdateConfig(cfg, args, { configPath = '', nowMs = Date.now() } = {}) {
  const targetConfigPath = configPath || getConfigPath();
  const saved = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      return saveConfig(applyGlobalConfigPatch(currentCfg, args, { nowMs }), targetConfigPath);
    },
    { configPath: targetConfigPath }
  );
  return {
    dispatchEnabled: saved.dispatchEnabled,
    strictPriorityBarrier: saved.strictPriorityBarrier,
    pollIntervalSec: saved.pollIntervalSec,
    channelPollIntervalSec: saved.channelPollIntervalSec,
    defaultModel: saved.defaultModel,
    defaultFallbackModels: saved.defaultFallbackModels,
    notifyDesktop: saved.notifyDesktop,
    defaultOccupancyTtlMin: saved.defaultOccupancyTtlMin,
    ephemeralSessionCleanup: saved.ephemeralSessionCleanup,
    ephemeralSessionCleanupUpdatedAt: saved.ephemeralSessionCleanupUpdatedAt,
  };
}
