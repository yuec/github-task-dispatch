import fs from 'node:fs';
import {
  loadConfig,
  normalizeConversationId,
  normalizeRepoSlug,
  removeRepo,
  saveConfig,
  upsertRepo,
  withConfigLock,
  withConfigLockSync,
} from '../config.mjs';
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
  clearConversationRepoBindingsForRepo,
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
      if (db) rememberRepoLocalPath(db, info.repo, info.localPath);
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
    rememberRepoLocalPath(db, info.repo, info.localPath);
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
  { explicitLocalPath = '', hostPaths = [] } = {}
) {
  const trimmed = String(explicitLocalPath || '').trim();
  if (trimmed) {
    return { localPath: trimmed, autoDetected: false };
  }
  const configuredLocal = String(
    (cfg?.repos || []).find((r) => r.repo === repoSlug)?.localPath || ''
  ).trim();
  if (configuredLocal && fs.existsSync(configuredLocal)) {
    try {
      if (fs.statSync(configuredLocal).isDirectory()) {
        rememberRepoLocalPath(db, repoSlug, configuredLocal);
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

  const found = findLocalRepoPath(repoSlug, { db, knownPaths });
  if (found) {
    rememberRepoLocalPath(db, repoSlug, found);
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

export function opUpsertRepo(cfg, args, { db = null, configPath = '' } = {}) {
  const input = { ...(args || {}) };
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
      const { config: nextCfg, repo: nextRepo } = upsertRepo(currentCfg, input);
      if (nextRepo.githubAccountId) {
        resolveScopedGithubAccountStrict(nextCfg, { repo: nextRepo });
      }
      const persisted = saveConfig(nextCfg, targetConfigPath);
      return { saved: persisted, repo: nextRepo };
    },
    { configPath: targetConfigPath }
  );
  if (db && repo?.localPath) {
    rememberRepoLocalPath(db, repo.repo, repo.localPath);
  }
  return {
    repo,
    totalRepos: saved.repos.length,
    config: saved,
  };
}

export function opRemoveRepo(db, cfg, { repo, configPath = '' }) {
  const targetConfigPath = configPath || getConfigPath();
  const { saved, removed, removedRepo, removedSubIds } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const res = removeRepo(currentCfg, repo);
      if (!res.removed) {
        return { saved: currentCfg, removed: false, removedRepo: '', removedSubIds: [] };
      }
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => s.repo === res.removedRepo)
        .map((s) => s.id);
      const persisted = saveConfig(res.config, targetConfigPath);
      return {
        saved: persisted,
        removed: true,
        removedRepo: res.removedRepo,
        removedSubIds: oldSubIds,
      };
    },
    { configPath: targetConfigPath }
  );
  if (removed && removedRepo) {
    db.deleteRepoData(removedRepo, { subscriptionIds: removedSubIds });
    clearConversationRepoBindingsForRepo(db, removedRepo);
    const syncStore = db.getKv('factory_config_sync', {});
    if (syncStore && typeof syncStore === 'object' && Object.prototype.hasOwnProperty.call(syncStore, removedRepo)) {
      const nextStore = { ...syncStore };
      delete nextStore[removedRepo];
      db.setKv('factory_config_sync', nextStore, Date.now());
    }
  }
  return {
    removed,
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
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  if (!effectivePath && slug) {
    const resolved = await resolveLocalPathForRepo(db, cfg, slug, { hostPaths });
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
      rememberRepoLocalPath(db, res.repo.repo, res.repo.localPath);
    }
    if (db && res?.configHash) {
      recordFactoryConfigSyncBaseline(db, res.repo.repo, {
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

export function opUpdateConfig(cfg, args, { configPath = '' } = {}) {
  const targetConfigPath = configPath || getConfigPath();
  const saved = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      return saveConfig(
        {
          ...currentCfg,
          ...(args.dispatchEnabled !== undefined ? { dispatchEnabled: args.dispatchEnabled } : {}),
          ...(args.strictPriorityBarrier !== undefined
            ? { strictPriorityBarrier: Boolean(args.strictPriorityBarrier) }
            : {}),
          ...(args.pollIntervalSec !== undefined ? { pollIntervalSec: args.pollIntervalSec } : {}),
          ...(args.channelPollIntervalSec !== undefined
            ? { channelPollIntervalSec: args.channelPollIntervalSec }
            : {}),
          ...(args.defaultModel !== undefined ? { defaultModel: args.defaultModel } : {}),
          ...(args.defaultFallbackModels !== undefined
            ? { defaultFallbackModels: args.defaultFallbackModels }
            : {}),
          ...(args.notifyDesktop !== undefined ? { notifyDesktop: args.notifyDesktop } : {}),
          ...(args.defaultOccupancyTtlMin !== undefined
            ? { defaultOccupancyTtlMin: args.defaultOccupancyTtlMin }
            : {}),
          ...(args.ephemeralSessionCleanup !== undefined
            ? { ephemeralSessionCleanup: args.ephemeralSessionCleanup }
            : {}),
        },
        targetConfigPath
      );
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
  };
}
