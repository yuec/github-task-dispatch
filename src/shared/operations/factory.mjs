import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  loadConfig,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  removeSubscription,
  ROUTE_MODES,
  saveConfig,
  upsertSubscription,
  withConfigLock,
  withConfigLockSync,
} from '../config.mjs';
import {
  applyRepoPreset,
  initFactoryRepository,
  renderFactoryLabelsSyncWorkflowYaml,
  syncMissingRepoLabels,
} from '../factory-init.mjs';
import {
  collectDesiredLabelsForRepo,
  computeFactoryConfigHash,
} from '../factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from '../github-accounts.mjs';
import { assertPerRoleSaveAllowed } from '../role-bind-guard.mjs';
import { resolveSubscriptionScopeKey } from '../scope-key.mjs';
import { checkGhAuth, getGhAuthCacheEntry, listRepoLabels } from '../github-sync.mjs';
import { getConfigPath } from '../paths.mjs';
import {
  recordFactoryConfigSyncBaseline,
  rememberRepoLocalPath,
} from '../workspace.mjs';
import {
  detectWorkspaceContext,
  resolveConfiguredRepoScope,
  resolveLocalPathForRepo,
} from './repos.mjs';

const poolMemberSchema = z.object({
  memberId: z.string().optional(),
  unit: z.string(),
  windowMode: z.enum(['bound', 'ephemeral']).optional(),
  conversationId: z.string().optional(),
  model: z.string().optional(),
  fallbackModels: z.array(z.string()).optional(),
  modelFamily: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  maxConcurrent: z.number().optional(),
  enabled: z.boolean().optional(),
  githubAccountId: z.string().optional(),
  nodeId: z.string().optional(),
  hostId: z.string().optional(),
});

const roleSubscriptionInputSchema = z.object({
  id: z.string().optional(),
  repo: z.string().min(1).optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  unit: z.string().min(1).optional(),
  role: z.enum(['control', 'planner', 'sensor', 'worker', 'judge', 'custom']).optional(),
  enabled: z.boolean().optional(),
  routeMode: z.enum(ROUTE_MODES).optional(),
  conversationId: z.string().optional(),
  maxConcurrent: z.number().optional(),
  model: z.string().optional(),
  fallbackModels: z.array(z.string()).optional(),
  playbookPath: z.string().optional(),
  promptTemplate: z.string().optional(),
  cooldownSec: z.number().optional(),
  githubAccountId: z.string().optional(),
  nodeId: z.string().optional(),
  hostId: z.string().optional(),
  rules: z
    .object({
      itemKinds: z.array(z.enum(['issue', 'pr'])).optional(),
      matchAllOpen: z.boolean().optional(),
      allLabels: z.array(z.string()).optional(),
      anyLabels: z.array(z.string()).optional(),
      excludeLabels: z.array(z.string()).optional(),
      wakeAgentIds: z.array(z.string()).optional(),
      watchMentions: z.array(z.string()).optional(),
      allowSelfWakeMarkers: z.boolean().optional(),
      respectLeases: z.boolean().optional(),
      bestOf2Enabled: z.boolean().optional(),
      bestOf2Slots: z.array(z.string()).optional(),
      assignees: z.array(z.string()).optional(),
      unassignedOnly: z.boolean().optional(),
      claimReadback: z.boolean().optional(),
      maxRework: z.number().int().positive().optional(),
    })
    .optional(),
  poolMembers: z.array(poolMemberSchema).optional(),
  lifecycle: z.enum(['resident', 'ephemeral']).optional(),
  specialist: z
    .object({
      readOnly: z.boolean().optional(),
      triggerStage: z.string().optional(),
      cleanupPolicy: z.string().optional(),
      maxRounds: z.number().optional(),
      builtinTemplate: z.string().optional(),
    })
    .passthrough()
    .optional(),
  humanChannel: z
    .object({
      enabled: z.boolean().optional(),
      provider: z.string().optional(),
      accountId: z.string().optional(),
      channelId: z.string().optional(),
      channelName: z.string().optional(),
      triggerMode: z.enum(['mention', 'keyword', 'all']).optional(),
      triggerKeywords: z.array(z.string()).optional(),
      notifyOnEscalation: z.boolean().optional(),
      ackReaction: z.boolean().optional(),
      maxAutomatedHops: z.number().optional(),
    })
    .passthrough()
    .optional(),
});

export function opUpsertRole(cfg, args, { configPath = '' } = {}) {
  const parsed = roleSubscriptionInputSchema.parse(args || {});
  const targetConfigPath = configPath || getConfigPath();
  const { saved, subscription } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const existing = parsed.id
        ? (currentCfg.subscriptions || []).find((s) => s.id === String(parsed.id).trim())
        : null;
      if (!existing && (!parsed.repo || !parsed.unit)) {
        throw new Error('repo and unit are required when creating a new role subscription');
      }
      if (existing) {
        assertPerRoleSaveAllowed(existing, parsed, { allowEmptyConvIdAsPreserve: false });
      }
      const roleInput = existing
        ? {
            ...parsed,
            repo: parsed.repo || existing.repo,
            unit: parsed.unit || existing.unit,
          }
        : parsed;
      const { config: nextCfg, subscription: nextSub } = upsertSubscription(
        currentCfg,
        roleInput,
        { mergeExisting: Boolean(existing) }
      );
      if (nextSub.githubAccountId) {
        resolveScopedGithubAccountStrict(nextCfg, { repo: nextSub.repo, subscription: nextSub });
      }
      for (const m of nextSub.poolMembers || []) {
        if (m.githubAccountId) {
          resolveScopedGithubAccountStrict(nextCfg, {
            repo: nextSub.repo,
            subscription: nextSub,
            member: m,
          });
        }
      }
      const persisted = saveConfig(nextCfg, targetConfigPath);
      return { saved: persisted, subscription: nextSub };
    },
    { configPath: targetConfigPath }
  );
  return { subscription, config: saved };
}

export function opRemoveRole(db, cfg, { subscriptionId, configPath = '' }) {
  const cleanId = String(subscriptionId || '').trim();
  if (!cleanId) {
    throw new Error('subscriptionId is required');
  }
  const targetConfigPath = configPath || getConfigPath();
  const { saved, removed } = withConfigLockSync(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const res = removeSubscription(currentCfg, cleanId);
      const persisted = res.removed ? saveConfig(res.config, targetConfigPath) : currentCfg;
      return { saved: persisted, removed: res.removed };
    },
    { configPath: targetConfigPath }
  );
  if (removed) {
    db.deleteSubscriptionData(cleanId);
  }
  return { removed, subscriptionId: cleanId, config: saved };
}

async function resolveAuthLoginWithFallback(db, { execFn, cfg = null, repo = '', secretsPath = '' } = {}) {
  if (cfg && repo) {
    const scoped = resolveScopedGithubAccountStrict(cfg, { repo });
    if (scoped) {
      const scopedAuth = await checkGhAuth({
        db,
        cfg,
        secretsPath,
        accountId: scoped.id,
        ...(execFn ? { execFn } : {}),
      });
      if (scopedAuth?.ok && scopedAuth.login) {
        return scopedAuth.login;
      }
      return scoped.login || '';
    }
  }
  let authLogin = getGhAuthCacheEntry(db)?.login || '';
  if (!authLogin) {
    const auth = await checkGhAuth({ db, nowMs: Date.now(), ...(execFn ? { execFn } : {}) });
    if (auth?.ok && auth.login) {
      authLogin = auth.login;
    }
  }
  return authLogin;
}

export async function opApplyPreset(
  db,
  cfg,
  { repo, scopeKey = '', preset, replaceExisting = false, hostPaths = [], configPath = '', execFn }
) {
  const resolvedScope = resolveConfiguredRepoScope(cfg, {
    repo,
    scopeKey,
    allowUnconfigured: true,
  });
  const slug = resolvedScope?.repo || normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const targetScopeKey = resolvedScope?.scopeKey || '';
  const authLogin = await resolveAuthLoginWithFallback(db, {
    execFn,
    cfg,
    repo: resolvedScope?.repoConfig || targetScopeKey || slug,
  });
  const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, {
    scopeKey: targetScopeKey,
    hostPaths,
  });
  const targetConfigPath = configPath || getConfigPath();
  const { res, prevSubIds } = await withConfigLock(
    () => {
      const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
      const oldSubIds = (currentCfg.subscriptions || [])
        .filter((s) => (targetScopeKey ? resolveSubscriptionScopeKey(s) === targetScopeKey : s.repo === slug))
        .map((s) => s.id);
      const applied = applyRepoPreset(currentCfg, {
        repo: slug,
        ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
        preset,
        localPath,
        authLogin,
        replaceExisting: Boolean(replaceExisting),
        configPath: targetConfigPath,
      });
      return { res: applied, prevSubIds: oldSubIds };
    },
    { configPath: targetConfigPath }
  );
  if (replaceExisting) {
    for (const oldSubId of prevSubIds) {
      db.deleteSubscriptionData(oldSubId);
    }
  }
  return {
    preset: res.preset,
    repo: res.repo,
    subscriptions: res.subscriptions,
    config: res.config,
  };
}

export async function opInitFactory(
  db,
  cfg,
  {
    repo,
    scopeKey = '',
    localPath = '',
    syncLabels = true,
    writeScaffold = true,
    overwrite = false,
    applySubscriptions = true,
    replaceExisting = false,
    dryRun = false,
    hostPaths = [],
    configPath = '',
    execFn,
  }
) {
  const resolvedInitScope = resolveConfiguredRepoScope(cfg, {
    repo,
    scopeKey,
    allowUnconfigured: true,
  });
  const slug = resolvedInitScope?.repo || normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const resolvedScopeKey = resolvedInitScope?.scopeKey || '';
  const ws = await detectWorkspaceContext(db, { hostPaths });
  const { localPath: resolvedLocalPath, autoDetected } = await resolveLocalPathForRepo(
    db,
    cfg,
    slug,
    { scopeKey: resolvedScopeKey, explicitLocalPath: localPath || '', hostPaths }
  );
  const authLogin = await resolveAuthLoginWithFallback(db, {
    execFn,
    cfg,
    repo: resolvedInitScope?.repoConfig || resolvedScopeKey || slug,
  });
  const targetConfigPath = configPath || getConfigPath();

  let res;
  let prevSubIds = [];
  if (dryRun) {
    res = await initFactoryRepository(cfg, {
      repo: slug,
      ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
      localPath: resolvedLocalPath,
      authLogin,
      syncLabels: syncLabels !== false,
      writeScaffold: writeScaffold !== false,
      overwrite: Boolean(overwrite),
      applySubscriptions: applySubscriptions !== false,
      replaceExisting: Boolean(replaceExisting),
      dryRun: true,
      configPath: targetConfigPath,
      execFn,
    });
  } else {
    const locked = await withConfigLock(
      async () => {
        const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
        const oldSubIds = (currentCfg.subscriptions || [])
          .filter((s) => (resolvedScopeKey ? resolveSubscriptionScopeKey(s) === resolvedScopeKey : s.repo === slug))
          .map((s) => s.id);
        const initRes = await initFactoryRepository(currentCfg, {
          repo: slug,
          ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
          localPath: resolvedLocalPath,
          authLogin,
          syncLabels: syncLabels !== false,
          writeScaffold: writeScaffold !== false,
          overwrite: Boolean(overwrite),
          applySubscriptions: applySubscriptions !== false,
          replaceExisting: Boolean(replaceExisting),
          dryRun: false,
          configPath: targetConfigPath,
          execFn,
        });
        return { initRes, oldSubIds };
      },
      { configPath: targetConfigPath, timeoutMs: 15_000 }
    );
    res = locked.initRes;
    prevSubIds = locked.oldSubIds;
  }
  res.autoDetected = autoDetected;

  if (!dryRun && replaceExisting) {
    for (const oldSubId of prevSubIds) {
      db.deleteSubscriptionData(oldSubId);
    }
  }
  if (!dryRun && res.localPath) {
    const postCfg = loadConfig(targetConfigPath);
    const repoScope =
      resolveConfiguredRepoScope(postCfg, {
        repo: res.repo || slug,
        scopeKey: resolvedInitScope?.isConfigured || scopeKey ? resolvedScopeKey : '',
        allowUnconfigured: true,
      })?.repoConfig ||
      resolvedInitScope?.repoConfig ||
      res.repo ||
      slug;
    rememberRepoLocalPath(db, repoScope, res.localPath);
    const localCfgPath = path.join(path.resolve(res.localPath), 'factory', 'config.json');
    if (db && fs.existsSync(localCfgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
        const configHash = computeFactoryConfigHash(parsed);
        if (configHash) {
          recordFactoryConfigSyncBaseline(db, repoScope, { configHash, source: 'local' });
        }
      } catch {
        // non-fatal
      }
    }
  }
  if (!dryRun && res.localPath && ws?.repo === res.repo) {
    await detectWorkspaceContext(db, { workspacePath: res.localPath, hostPaths });
  }
  return res;
}

export async function ensureSubscriptionLabelsSynced(
  repo,
  subscription,
  { execFn, cfg = null, accountId = '', configPath = '', secretsPath = '' } = {}
) {
  const slug = normalizeRepoSlug(repo || subscription?.repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const labels = collectDesiredLabelsForRepo({
    subscriptions: subscription ? [subscription] : [],
  });
  if (labels.length === 0) {
    return {
      repo: slug,
      skipped: true,
      reason: 'no_labels',
      existingCount: 0,
      desiredCount: 0,
      skippedExisting: [],
      missingLabels: [],
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }
  let resolvedAccountId = normalizeGithubAccountId(accountId);
  if (!resolvedAccountId && cfg) {
    const scoped = resolveScopedGithubAccountStrict(cfg, { repo: slug, subscription });
    resolvedAccountId = scoped?.id || '';
  }
  return syncMissingRepoLabels(slug, {
    labels,
    dryRun: false,
    ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
    ...(cfg ? { cfg } : {}),
    ...(configPath ? { configPath } : {}),
    ...(secretsPath ? { secretsPath } : {}),
    ...(execFn ? { execFn } : {}),
  });
}

export async function opListRepoLabels(repo, { execFn, cfg = null, accountId = '', configPath = '', secretsPath = '' } = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  let resolvedAccountId = normalizeGithubAccountId(accountId);
  if (!resolvedAccountId && cfg) {
    const scoped = resolveScopedGithubAccountStrict(cfg, { repo: slug });
    resolvedAccountId = scoped?.id || '';
  }
  const labels = await listRepoLabels(slug, {
    ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
    ...(cfg ? { cfg } : {}),
    ...(configPath ? { configPath } : {}),
    ...(secretsPath ? { secretsPath } : {}),
    ...(execFn ? { execFn } : {}),
  });
  return { repo: slug, labels };
}

export async function opSyncLabels(
  db,
  cfg,
  {
    repo,
    scopeKey = '',
    labels = [],
    includeStandard = false,
    dryRun = false,
    hostPaths = [],
    execFn,
  } = {}
) {
  const currentCfg = cfg || loadConfig();
  const resolved = resolveConfiguredRepoScope(currentCfg, {
    repo,
    scopeKey,
    allowUnconfigured: true,
  });
  const slug = resolved?.repo || normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const repoEntry = resolved?.repoConfig || null;
  const resolvedScopeKey = resolved?.scopeKey || '';
  const subscriptions = (currentCfg.subscriptions || []).filter(
    (s) =>
      (resolvedScopeKey ? resolveSubscriptionScopeKey(s) === resolvedScopeKey : s.repo === slug) &&
      s.enabled !== false
  );

  let factoryConfig = null;
  let localPath = String(repoEntry?.localPath || '').trim();
  if (!localPath && db) {
    const resolvedPath = await resolveLocalPathForRepo(db, currentCfg, slug, {
      scopeKey: resolvedScopeKey,
      hostPaths,
    }).catch(() => null);
    localPath = String(resolvedPath?.localPath || '').trim();
  }
  const relFactoryPath = String(repoEntry?.factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  if (localPath) {
    const candidate = path.join(path.resolve(localPath), relFactoryPath);
    if (fs.existsSync(candidate)) {
      try {
        factoryConfig = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      } catch {
        // non-fatal
      }
    }
  }

  const desired = collectDesiredLabelsForRepo({
    subscriptions,
    factoryConfig,
    extraLabels: labels,
    includeStandard: Boolean(includeStandard),
  });

  const scoped = resolveScopedGithubAccountStrict(currentCfg, { repo: repoEntry || slug });

  return syncMissingRepoLabels(slug, {
    labels: desired,
    dryRun: Boolean(dryRun),
    cfg: currentCfg,
    ...(scoped?.id ? { accountId: scoped.id } : {}),
    ...(execFn ? { execFn } : {}),
  });
}

export function opFactoryLabelWorkflowTemplate({ factoryConfigPath = 'factory/config.json' } = {}) {
  const cleanPath = String(factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  return {
    path: '.github/workflows/factory-labels-sync.yml',
    factoryConfigPath: cleanPath,
    yaml: renderFactoryLabelsSyncWorkflowYaml({ factoryConfigPath: cleanPath }),
  };
}
