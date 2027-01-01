import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  loadConfig,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  removeRepo,
  saveConfig,
  upsertRepo,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { rescopeSubscriptionsInConfig } from '../../shared/db/purge.mjs';
import { initFactoryRepository, syncMissingRepoLabels } from '../../shared/factory-init.mjs';
import { computeFactoryConfigHash } from '../../shared/factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import { listAccessibleRepos } from '../../shared/github-sync.mjs';
import { attachInitGithubProject, registerRepoProjectActions } from './repo-project.mjs';
import {
  clearConversationRepoBinding,
  setConversationRepoBinding,
} from '../../shared/operations.mjs';
import {
  prepareValidatedRepoUpsertInput,
  resolveConfiguredRepoScope,
} from '../../shared/operations/repos.mjs';
import {
  assertValidScopeKey,
  parseGitRemoteUrl,
  resolveScopeComponents,
  resolveSubscriptionScopeKey,
} from '../../shared/scope-key.mjs';
import {
  persistRepoHostProjectId,
  resolveHostProjectId,
} from '../../shared/operations/session.mjs';
import {
  connectRepoSmart,
  importFactoryConfig,
  pickLocalDirectory,
  recordFactoryConfigSyncBaseline,
  rememberRepoLocalPath,
} from '../../shared/workspace.mjs';
import {
  APP_ONLY_META,
  findConfiguredRepoSlug,
  jsonToolResponse,
  resolveAuthLogin,
} from '../mcp-utils.mjs';

function assertValidLocalDirIfProvided(localPath) {
  if (localPath === undefined) return undefined;
  const trimmed = String(localPath).trim();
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
  return trimmed;
}

export function registerRepoActions(registerUiAction, { hostAdapter, stateRuntime }) {
  registerUiAction(
    'ui_connect_repo',
    {
      title: 'UI Connect Repo Smart',
      description: 'App-only smart repo onboarding.',
      inputSchema: {
        repo: z.string(),
        localPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      assertValidLocalDirIfProvided(args.localPath);
      const slug = normalizeRepoSlug(args.repo);
      const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, slug, {
        explicitLocalPath: args?.localPath || '',
        extra,
      });
      const res = await withConfigLock(
        async () => {
          const currentCfg = loadConfig();
          return connectRepoSmart(db, currentCfg, {
            repo: args.repo,
            localPath,
            sync: true,
          });
        },
        { timeoutMs: 15_000 }
      );
      if (res?.repo?.repo) {
        const { convId: callerConvId } = stateRuntime.resolveCallConversationIdentity(db, extra);
        if (callerConvId) {
          setConversationRepoBinding(db, callerConvId, res.repo);
          const detectedProjectId = await resolveHostProjectId({
            hostAdapter,
            conversationId: callerConvId,
            env: process.env,
          });
          if (detectedProjectId) {
            await persistRepoHostProjectId(res.repo.scopeKey || res.repo.repo, detectedProjectId);
          }
        }
      }
      const latestCfg = loadConfig();
      return jsonToolResponse({
        connectResult: res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_import_factory',
    {
      title: 'UI Import Factory Config',
      description: 'App-only factory/config.json importer.',
      inputSchema: {
        localPath: z.string().optional(),
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        dryRun: z.boolean().optional(),
        syncMissingLabels: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      let effectivePath = String(args?.localPath || '').trim();
      const rawRepo = String(args?.repo || '').trim();
      const rawScopeKey = String(args?.scopeKey || '').trim();
      const resolvedTarget =
        rawRepo || rawScopeKey
          ? resolveConfiguredRepoScope(cfg, {
              repo: rawRepo,
              scopeKey: rawScopeKey,
              allowUnconfigured: true,
            })
          : null;
      const slug = resolvedTarget?.repo || (rawRepo ? normalizeRepoSlug(rawRepo) : '');
      const resolvedScopeKey = resolvedTarget?.isConfigured ? resolvedTarget.scopeKey : rawScopeKey;
      if (!effectivePath && (slug || resolvedScopeKey)) {
        const resolved = await stateRuntime.resolveLocalPathForRepo(db, cfg, slug, {
          scopeKey: resolvedScopeKey,
          extra,
        });
        if (resolved?.localPath) {
          effectivePath = resolved.localPath;
        }
      }
      const dryRun = Boolean(args?.dryRun);
      const res = dryRun
        ? await importFactoryConfig(cfg, {
            localPath: effectivePath,
            repo: slug || '',
            ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
            dryRun: true,
          })
        : await withConfigLock(async () => {
            const currentCfg = loadConfig();
            return importFactoryConfig(currentCfg, {
              localPath: effectivePath,
              repo: slug || '',
              ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
              dryRun: false,
            });
          });
      let labelSyncResult = null;
      let labelSyncWarning = '';
      if (!dryRun && res?.applied && res?.repo?.repo) {
        if (res?.repo?.localPath) {
          rememberRepoLocalPath(db, res.repo, res.repo.localPath);
        }
        if (res?.configHash) {
          recordFactoryConfigSyncBaseline(db, res.repo, {
            configHash: res.configHash,
            source: res.configSource || 'local',
          });
        }
        if (args?.syncMissingLabels !== false && Array.isArray(res.declaredLabels) && res.declaredLabels.length > 0) {
          try {
            const curCfg = loadConfig();
            const scoped = resolveScopedGithubAccountStrict(curCfg, { repo: res.repo });
            labelSyncResult = await syncMissingRepoLabels(res.repo.repo, {
              labels: res.declaredLabels,
              dryRun: false,
              cfg: curCfg,
              ...(scoped?.id ? { accountId: scoped.id } : {}),
            });
          } catch (err) {
            labelSyncWarning = String(err?.stderr || err?.message || err || '同步缺失标签失败').trim();
          }
        }
      }
      const latestCfg = dryRun ? res.config || cfg : loadConfig();
      return jsonToolResponse({
        importResult: res,
        labelSyncResult,
        labelSyncWarning,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_save_repo',
    {
      title: 'UI Save Repo',
      description: 'App-only repo upsert.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        gitHost: z.string().optional(),
        alias: z.string().optional(),
        localPath: z.string().optional(),
        enabled: z.boolean().optional(),
        allowSelfWakeMarkers: z.boolean().optional(),
        strictPriorityBarrier: z.boolean().optional(),
        githubAccountId: z.string().optional(),
        approvalMode: z.enum(['strict', 'balanced', 'risk-only', 'full-auto']).optional(),
        autoMergeAllowSingleAccount: z.boolean().optional(),
        confirmFullAuto: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const validatedLocalPath = assertValidLocalDirIfProvided(args.localPath);
      const localPathPatch = validatedLocalPath !== undefined ? { localPath: validatedLocalPath } : {};
      const rawScopeKey = String(args.scopeKey || '').trim();
      let normalizedScopeKey = '';
      if (rawScopeKey) {
        const parsedScope = assertValidScopeKey(rawScopeKey);
        normalizedScopeKey = parsedScope.scopeKey;
        const slug = normalizeRepoSlug(args.repo);
        if (!slug) {
          throw new Error(`Invalid repository slug: ${args.repo}`);
        }
        if (parsedScope.repo !== slug.toLowerCase()) {
          throw new Error(`Repo "${args.repo}" conflicts with scopeKey "${rawScopeKey}"`);
        }
        const remoteParsed = parseGitRemoteUrl(args.repo);
        if (remoteParsed && remoteParsed.gitHost !== parsedScope.gitHost) {
          throw new Error(`Repo "${args.repo}" conflicts with scopeKey "${rawScopeKey}"`);
        }
      }
      const { confirmFullAuto, ...cleanArgs } = args;
      const { saved, savedRepo } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const existingByScope = normalizedScopeKey
          ? (cfg.repos || []).find(
              (r) => (r.scopeKey || resolveScopeComponents(r)?.scopeKey) === normalizedScopeKey
            ) || null
          : null;
        const isRescoping =
          Boolean(existingByScope) &&
          (cleanArgs.githubAccountId !== undefined || cleanArgs.gitHost !== undefined);
        const rawUpsertInput = isRescoping
          ? {
              ...cleanArgs,
              id: existingByScope.id,
              scopeKey: undefined,
              ...localPathPatch,
            }
          : {
              ...cleanArgs,
              ...(normalizedScopeKey ? { scopeKey: normalizedScopeKey } : {}),
              ...localPathPatch,
            };
        const upsertInput = prepareValidatedRepoUpsertInput(cfg, {
          ...rawUpsertInput,
          confirmFullAuto,
        });
        const { config: nextCfg, repo } = upsertRepo(cfg, upsertInput);
        if (repo.githubAccountId) {
          resolveScopedGithubAccountStrict(nextCfg, { repo });
        }
        let finalCfg = nextCfg;
        if (existingByScope && repo && existingByScope.scopeKey !== repo.scopeKey) {
          finalCfg = rescopeSubscriptionsInConfig(nextCfg, existingByScope, repo);
          db.rescopeRepoData(existingByScope.scopeKey, repo.scopeKey);
        }
        return { saved: saveConfig(finalCfg), savedRepo: repo };
      });
      if (savedRepo?.localPath) {
        rememberRepoLocalPath(db, savedRepo, savedRepo.localPath);
      }
      return jsonToolResponse({
        state: await stateRuntime.buildStateForCall(db, saved, extra),
      });
    }
  );

  registerUiAction(
    'ui_delete_repo',
    {
      title: 'UI Delete Repo',
      description: 'App-only repo delete.',
      inputSchema: { repo: z.string(), scopeKey: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const rawScopeKey = String(args.scopeKey || '').trim();
      if (rawScopeKey) {
        const parsedScope = assertValidScopeKey(rawScopeKey);
        if (args.repo) {
          const slug = normalizeRepoSlug(args.repo);
          if (!slug) {
            throw new Error(`Invalid repository slug: ${args.repo}`);
          }
          if (parsedScope.repo !== slug.toLowerCase()) {
            throw new Error(`Repo "${args.repo}" conflicts with scopeKey "${rawScopeKey}"`);
          }
        }
      }
      const { saved, removed, removedRepo, removedScopeKey, removedSubIds } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const {
          config: nextCfg,
          removed: didRemove,
          removedRepo: delRepo,
          removedScopeKey: delScopeKey,
        } = removeRepo(cfg, rawScopeKey || args.repo);
        const oldSubIds = didRemove && (delScopeKey || delRepo)
          ? cfg.subscriptions
              .filter((s) => (delScopeKey ? resolveSubscriptionScopeKey(s) === delScopeKey : s.repo === delRepo))
              .map((s) => s.id)
          : [];
        const persisted = didRemove ? saveConfig(nextCfg) : cfg;
        return {
          saved: persisted,
          removed: didRemove,
          removedRepo: delRepo,
          removedScopeKey: delScopeKey || '',
          removedSubIds: oldSubIds,
        };
      });
      if (removed && (removedScopeKey || removedRepo)) {
        db.deleteRepoData(removedScopeKey || removedRepo, { subscriptionIds: removedSubIds });
      }
      return jsonToolResponse({ state: await stateRuntime.buildStateForCall(db, saved, extra) });
    }
  );

  registerUiAction(
    'ui_bind_conversation_repo',
    {
      title: 'UI Bind Conversation Repository',
      description:
        'App-only helper to associate the active conversation with an already-configured repository.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        conversationId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const resolved = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const canonicalSlug = resolved?.isConfigured ? resolved.repo : findConfiguredRepoSlug(cfg, args.repo);
      if (!canonicalSlug || !resolved?.isConfigured) {
        throw new Error(`Repository not configured: ${args.repo}`);
      }
      const { convId, identifyNonce, identifiedSession } = stateRuntime.resolveCallConversationIdentity(
        db,
        extra,
        args.conversationId
      );
      if (!convId) {
        throw new Error('No conversationId available to bind repository');
      }
      const bindTarget = resolved.repoConfig || resolved.scope || canonicalSlug;
      setConversationRepoBinding(db, convId, bindTarget);
      const detectedProjectId = await resolveHostProjectId({
        hostAdapter,
        conversationId: convId,
        env: process.env,
      });
      const updatedProjectId = detectedProjectId
        ? await persistRepoHostProjectId(resolved.scopeKey || canonicalSlug, detectedProjectId)
        : false;
      const latestCfg = updatedProjectId ? loadConfig() : cfg;
      return jsonToolResponse({
        sessionRepo: canonicalSlug,
        sessionScopeKey: resolved.scopeKey,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, {
          currentConversationId: convId,
          sessionRepo: canonicalSlug,
          sessionScopeKey: resolved.scopeKey,
          identifyNonce,
          identifiedSession,
        }),
      });
    }
  );

  registerUiAction(
    'ui_unbind_conversation_repo',
    {
      title: 'UI Unbind Conversation Repository',
      description:
        'App-only helper to clear the active conversation repository association without deleting global repo config.',
      inputSchema: {
        conversationId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const { convId, identifyNonce, identifiedSession } = stateRuntime.resolveCallConversationIdentity(
        db,
        extra,
        args.conversationId
      );
      if (!convId) {
        throw new Error('No conversationId available to unbind repository');
      }
      const cleared = clearConversationRepoBinding(db, convId);
      return jsonToolResponse({
        cleared,
        state: await stateRuntime.buildStateForCall(db, cfg, extra, {
          currentConversationId: convId,
          sessionRepo: '',
          identifyNonce,
          identifiedSession,
        }),
      });
    }
  );

  registerUiAction(
    'ui_init_factory',
    {
      title: 'UI Initialize Factory v3',
      description: 'App-only Factory v3 repository initializer.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        localPath: z.string().optional(),
        syncLabels: z.boolean().optional(),
        writeScaffold: z.boolean().optional(),
        overwrite: z.boolean().optional(),
        applySubscriptions: z.boolean().optional(),
        replaceExisting: z.boolean().optional(),
        createGithubProject: z.boolean().optional(),
        githubProjectTitle: z.string().optional(),
        includeClosedProjectItems: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const { convId: callerConvId } = stateRuntime.resolveCallConversationIdentity(db, extra);
      let workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
        extra,
        conversationId: callerConvId,
        allowGlobalFallback: false,
      });
      const initScope = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const slug = initScope?.repo || normalizeRepoSlug(args.repo);
      const targetScopeKey = initScope?.scopeKey || '';
      const { localPath: resolvedLocalPath, autoDetected } = await stateRuntime.resolveLocalPathForRepo(
        db,
        cfg,
        slug,
        { scopeKey: targetScopeKey, explicitLocalPath: args?.localPath || '', extra }
      );
      const authLogin = await resolveAuthLogin(db, { cfg, repo: initScope?.repoConfig || targetScopeKey || slug });
      const dryRun = Boolean(args.dryRun);
      const createGithubProject = Boolean(args.createGithubProject);

      let res;
      let prevSubIds = [];
      if (dryRun) {
        res = await initFactoryRepository(cfg, {
          repo: args.repo,
          ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
          localPath: resolvedLocalPath,
          authLogin,
          syncLabels: args.syncLabels !== false,
          writeScaffold: args.writeScaffold !== false,
          overwrite: Boolean(args.overwrite),
          applySubscriptions: args.applySubscriptions !== false,
          replaceExisting: Boolean(args.replaceExisting),
          createGithubProject,
          githubProjectTitle: args.githubProjectTitle || '',
          dryRun: true,
        });
      } else {
        const locked = await withConfigLock(
          async () => {
            const currentCfg = loadConfig();
            const targetScope = resolveConfiguredRepoScope(currentCfg, {
              repo: args.repo,
              scopeKey: args.scopeKey || '',
              allowUnconfigured: true,
            });
            const effectiveScope = targetScope?.scopeKey || targetScopeKey;
            const oldSubIds = (currentCfg.subscriptions || [])
              .filter((s) => (effectiveScope ? resolveSubscriptionScopeKey(s) === effectiveScope : s.repo === slug))
              .map((s) => s.id);
            const initRes = await initFactoryRepository(currentCfg, {
              repo: args.repo,
              ...(effectiveScope ? { scopeKey: effectiveScope } : {}),
              localPath: resolvedLocalPath,
              authLogin,
              syncLabels: args.syncLabels !== false,
              writeScaffold: args.writeScaffold !== false,
              overwrite: Boolean(args.overwrite),
              applySubscriptions: args.applySubscriptions !== false,
              replaceExisting: Boolean(args.replaceExisting),
              createGithubProject: false,
              dryRun: false,
            });
            return { initRes, oldSubIds };
          },
          { timeoutMs: 15_000 }
        );
        res = locked.initRes;
        prevSubIds = locked.oldSubIds;

        if (createGithubProject) {
          await attachInitGithubProject(db, {
            repo: args.repo,
            slug,
            targetScopeKey,
            githubProjectTitle: args.githubProjectTitle || '',
            includeClosedProjectItems: Boolean(args.includeClosedProjectItems),
            res,
          });
        }
      }
      res.autoDetected = autoDetected;

      if (!dryRun && res.localPath) {
        const repoScope = resolveConfiguredRepoScope(loadConfig(), { repo: args.repo, scopeKey: targetScopeKey, allowUnconfigured: true })?.repoConfig || slug;
        rememberRepoLocalPath(db, repoScope, res.localPath);
        const localCfgPath = path.join(path.resolve(res.localPath), 'factory', 'config.json');
        if (fs.existsSync(localCfgPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(localCfgPath, 'utf8'));
            const configHash = computeFactoryConfigHash(parsed);
            if (configHash) recordFactoryConfigSyncBaseline(db, repoScope, { configHash, source: 'local' });
          } catch {
            // non-fatal
          }
        }
        if (workspaceContext?.repo === res.repo) {
          workspaceContext = await stateRuntime.detectWorkspaceContext(db, { workspacePath: res.localPath, extra, conversationId: callerConvId, allowGlobalFallback: false });
        }
      }
      if (!dryRun && args.replaceExisting) {
        for (const oldSubId of prevSubIds) db.deleteSubscriptionData(oldSubId);
      }
      const latestCfg = dryRun ? res.config || cfg : loadConfig();
      return jsonToolResponse({ initResult: res, state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }) });
    }
  );

  registerRepoProjectActions(registerUiAction, { stateRuntime });

  registerUiAction(
    'ui_pick_directory',
    {
      title: 'UI Pick Local Directory',
      description: 'App-only native folder chooser for selecting a local repository checkout directory.',
      inputSchema: {
        defaultPath: z.string().optional(),
        prompt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await pickLocalDirectory({
        prompt: args?.prompt || '选择 Git 仓库本地目录',
        defaultPath: args?.defaultPath || '',
      });
      return jsonToolResponse(res);
    }
  );

  registerUiAction(
    'ui_dismiss_factory_drift',
    {
      title: 'UI Dismiss Factory Config Drift Banner',
      description: 'App-only dismissal for remote or local factory/config.json update alerts.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        hash: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const resolvedDrift = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const slug = resolvedDrift?.repo || normalizeRepoSlug(args.repo);
      if (!slug) {
        throw new Error(`Invalid repository slug: ${args.repo}`);
      }
      const storeKey = resolvedDrift?.scopeKey || slug;
      const store = db.getKv('factory_config_sync', {});
      if (store && typeof store === 'object' && store[storeKey]) {
        const prev = store[storeKey];
        const dismissedHash = String(args.hash || prev.latestHash || '').trim();
        db.setKv(
          'factory_config_sync',
          {
            ...store,
            [storeKey]: {
              ...prev,
              dismissedHash,
              hasUpdate: false,
            },
          },
          Date.now()
        );
      }
      return jsonToolResponse({
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_list_github_repos',
    {
      title: 'UI List Accessible GitHub Repos',
      description: 'App-only gh repo list fetcher.',
      inputSchema: {
        accountId: z.string().optional(),
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cfg = loadConfig();
      const explicitAccountId = normalizeGithubAccountId(args?.accountId);
      let resolvedAccountId = explicitAccountId;
      if (resolvedAccountId) {
        const exists = (cfg.githubAccounts || []).some((a) => a && a.id === resolvedAccountId);
        if (!exists) {
          throw new Error(`github_account_auth_failed: GitHub account "${resolvedAccountId}" not found`);
        }
      } else if (args?.repo || args?.scopeKey) {
        const resolvedRepo = resolveConfiguredRepoScope(cfg, {
          repo: args.repo || '',
          scopeKey: args.scopeKey || '',
          allowUnconfigured: true,
        });
        const scoped = resolveScopedGithubAccountStrict(cfg, {
          repo: resolvedRepo?.repoConfig || resolvedRepo?.scopeKey || args.repo,
        });
        resolvedAccountId = scoped?.id || '';
      }
      const repos = await listAccessibleRepos({
        limit: 30,
        cfg,
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
      });
      return jsonToolResponse({ repos });
    }
  );
}
