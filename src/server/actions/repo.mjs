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
import { initFactoryRepository, syncMissingRepoLabels } from '../../shared/factory-init.mjs';
import { computeFactoryConfigHash } from '../../shared/factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import {
  ensureRepoGithubProject,
  importRepoItemsToProject,
  MISSING_PROJECT_SCOPE_HINT,
  redactSensitiveText,
} from '../../shared/github-projects.mjs';
import { listAccessibleRepos, syncRepo } from '../../shared/github-sync.mjs';
import {
  clearConversationRepoBinding,
  setConversationRepoBinding,
} from '../../shared/operations.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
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

function listRepoItemsForProjectSync(db, scopeKey, { includeClosed = false, maxClosed = 20 } = {}) {
  const openItems = db.listRepoItems({ scopeKey, state: 'open', limit: 250 });
  if (!includeClosed) return openItems;
  const closedLimit = Math.max(1, Math.min(100, Number(maxClosed) || 20));
  const closedItems = db.listRepoItems({ scopeKey, state: 'closed', limit: closedLimit });
  return [...openItems, ...closedItems];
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
      const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
      if (rawRepo && !slug) {
        throw new Error(`Invalid repository slug: ${args.repo}`);
      }
      if (!effectivePath && slug) {
        const resolved = await stateRuntime.resolveLocalPathForRepo(db, cfg, slug, { extra });
        if (resolved?.localPath) {
          effectivePath = resolved.localPath;
        }
      }
      const dryRun = Boolean(args?.dryRun);
      const res = dryRun
        ? await importFactoryConfig(cfg, {
            localPath: effectivePath,
            repo: slug || '',
            dryRun: true,
          })
        : await withConfigLock(async () => {
            const currentCfg = loadConfig();
            return importFactoryConfig(currentCfg, {
              localPath: effectivePath,
              repo: slug || '',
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
        alias: z.string().optional(),
        localPath: z.string().optional(),
        enabled: z.boolean().optional(),
        allowSelfWakeMarkers: z.boolean().optional(),
        strictPriorityBarrier: z.boolean().optional(),
        githubAccountId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const validatedLocalPath = assertValidLocalDirIfProvided(args.localPath);
      const localPathPatch = validatedLocalPath !== undefined ? { localPath: validatedLocalPath } : {};
      const { saved, savedRepo } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const { config: nextCfg, repo } = upsertRepo(cfg, {
          ...args,
          ...localPathPatch,
        });
        if (repo.githubAccountId) {
          resolveScopedGithubAccountStrict(nextCfg, { repo });
        }
        return { saved: saveConfig(nextCfg), savedRepo: repo };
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
      inputSchema: { repo: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const { saved, removed, removedRepo, removedScopeKey, removedSubIds } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const {
          config: nextCfg,
          removed: didRemove,
          removedRepo: delRepo,
          removedScopeKey: delScopeKey,
        } = removeRepo(cfg, args.repo);
        const oldSubIds = didRemove && (delScopeKey || delRepo)
          ? cfg.subscriptions
              .filter((s) => (delScopeKey && s.scopeKey ? s.scopeKey === delScopeKey : s.repo === delRepo))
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
        conversationId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const canonicalSlug = findConfiguredRepoSlug(cfg, args.repo);
      if (!canonicalSlug) {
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
      setConversationRepoBinding(db, convId, canonicalSlug);
      const detectedProjectId = await resolveHostProjectId({
        hostAdapter,
        conversationId: convId,
        env: process.env,
      });
      const updatedProjectId = detectedProjectId
        ? await persistRepoHostProjectId(canonicalSlug, detectedProjectId)
        : false;
      const latestCfg = updatedProjectId ? loadConfig() : cfg;
      return jsonToolResponse({
        sessionRepo: canonicalSlug,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, {
          currentConversationId: convId,
          sessionRepo: canonicalSlug,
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
      const slug = normalizeRepoSlug(args.repo);
      const { localPath: resolvedLocalPath, autoDetected } = await stateRuntime.resolveLocalPathForRepo(
        db,
        cfg,
        slug,
        { explicitLocalPath: args?.localPath || '', extra }
      );
      const authLogin = await resolveAuthLogin(db, { cfg, repo: slug });
      const dryRun = Boolean(args.dryRun);
      const createGithubProject = Boolean(args.createGithubProject);

      let res;
      let prevSubIds = [];
      if (dryRun) {
        res = await initFactoryRepository(cfg, {
          repo: args.repo,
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
            const targetScope = resolveConfiguredRepoScope(currentCfg, { repo: args.repo, allowUnconfigured: true });
            const oldSubIds = (currentCfg.subscriptions || [])
              .filter((s) => (targetScope?.scopeKey && s.scopeKey ? s.scopeKey === targetScope.scopeKey : s.repo === slug))
              .map((s) => s.id);
            const initRes = await initFactoryRepository(currentCfg, {
              repo: args.repo,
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
          if (!Array.isArray(res.warnings)) res.warnings = [];
          try {
            const latestCfgForProj = loadConfig();
            const currentRepo =
              resolveConfiguredRepoScope(latestCfgForProj, { repo: args.repo, allowUnconfigured: true })?.repoConfig || null;
            const scopedProjAcct = resolveScopedGithubAccountStrict(latestCfgForProj, {
              repo: currentRepo || slug,
            });
            const projectRes = await ensureRepoGithubProject({
              repo: slug,
              mode: 'factory-v3',
              title: args.githubProjectTitle || '',
              existingProject: currentRepo?.githubProject || null,
              cfg: latestCfgForProj,
              ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}),
            });
            if (projectRes?.ok && projectRes.project) {
              await withConfigLock(
                async () => {
                  const latest = loadConfig();
                  const { config: patched } = upsertRepo(latest, {
                    repo: slug,
                    githubProject: projectRes.project,
                  });
                  saveConfig(patched);
                },
                { timeoutMs: 10_000 }
              );
              const latestRepoCfg =
                resolveConfiguredRepoScope(loadConfig(), { repo: args.repo, allowUnconfigured: true })?.repoConfig || null;
              const items = listRepoItemsForProjectSync(db, latestRepoCfg?.scopeKey || slug, {
                includeClosed: Boolean(args.includeClosedProjectItems),
              });
              let importResult = null;
              if (items.length > 0) {
                importResult = await importRepoItemsToProject({
                  repo: slug,
                  project: projectRes.project,
                  items,
                  mode: 'factory-v3',
                  includeClosed: Boolean(args.includeClosedProjectItems),
                  cfg: loadConfig(),
                  ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}),
                });
                if (Array.isArray(importResult?.warnings) && importResult.warnings.length > 0) {
                  res.warnings.push(
                    `部分任务同步到 GitHub 看板失败: ${importResult.warnings.slice(0, 3).join('; ')}`
                  );
                }
              }
              res.githubProjectResult = { ...projectRes, importResult };
            } else {
              const hint = projectRes?.hint || MISSING_PROJECT_SCOPE_HINT;
              const reasonText = projectRes?.error || '未获得 project 权限或看板创建失败';
              res.warnings.push(`已跳过 GitHub Projects 看板创建（${reasonText}；可执行 ${hint}）`);
              res.githubProjectResult = projectRes || {
                ok: false,
                skipped: true,
                reason: 'github_project_error',
                hint,
              };
            }
          } catch (projErr) {
            const msg = redactSensitiveText(
              String(projErr?.stderr || projErr?.message || projErr || 'GitHub Project setup failed')
            ).trim();
            res.warnings.push(`已跳过 GitHub Projects 看板创建（${msg}；可执行 ${MISSING_PROJECT_SCOPE_HINT}）`);
            res.githubProjectResult = {
              ok: false,
              skipped: true,
              reason: 'github_project_error',
              hint: MISSING_PROJECT_SCOPE_HINT,
              error: msg,
            };
          }
        }
      }
      res.autoDetected = autoDetected;

      if (!dryRun && res.localPath) {
        const repoScope =
          resolveConfiguredRepoScope(loadConfig(), { repo: args.repo, allowUnconfigured: true })?.repoConfig || slug;
        rememberRepoLocalPath(db, repoScope, res.localPath);
        const localCfgPath = path.join(path.resolve(res.localPath), 'factory', 'config.json');
        if (fs.existsSync(localCfgPath)) {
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
        if (workspaceContext?.repo === res.repo) {
          workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
            workspacePath: res.localPath,
            extra,
            conversationId: callerConvId,
            allowGlobalFallback: false,
          });
        }
      }

      if (!dryRun && args.replaceExisting) {
        for (const oldSubId of prevSubIds) {
          db.deleteSubscriptionData(oldSubId);
        }
      }
      const latestCfg = dryRun ? res.config || cfg : loadConfig();
      return jsonToolResponse({
        initResult: res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { workspaceContext }),
      });
    }
  );

  registerUiAction(
    'ui_setup_github_project',
    {
      title: 'UI Setup GitHub Project',
      description: 'App-only one-way GitHub Projects v2 board creator and item syncer.',
      inputSchema: {
        repo: z.string(),
        mode: z.enum(['factory-v3', 'simple']).optional(),
        title: z.string().optional(),
        syncItems: z.boolean().optional(),
        includeClosed: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const slug = normalizeRepoSlug(args.repo);
      if (!slug) {
        throw new Error(`Invalid repository slug: ${args.repo}`);
      }
      const db = getSharedDb();
      const cfg = loadConfig();
      const resolvedTarget = resolveConfiguredRepoScope(cfg, { repo: args.repo, allowUnconfigured: true });
      const existingRepo = resolvedTarget?.repoConfig || null;
      const repoSubs = (cfg.subscriptions || []).filter((s) =>
        resolvedTarget?.scopeKey && s.scopeKey ? s.scopeKey === resolvedTarget.scopeKey : s.repo === slug
      );
      const inferredMode =
        repoSubs.length > 0 && repoSubs.every((s) => s.rules?.matchAllOpen)
          ? 'simple'
          : 'factory-v3';
      const mode = args.mode || existingRepo?.githubProject?.mode || inferredMode;

      const scopedProjAcct = resolveScopedGithubAccountStrict(cfg, { repo: existingRepo || slug });
      const projGhOpts = {
        cfg,
        ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}),
      };
      const projectRes = await ensureRepoGithubProject({
        repo: slug,
        mode,
        title: args.title || '',
        existingProject: existingRepo?.githubProject || null,
        ...projGhOpts,
      });

      if (!projectRes?.ok || !projectRes.project) {
        return jsonToolResponse({
          ok: false,
          skipped: Boolean(projectRes?.skipped ?? true),
          reason: projectRes?.reason || 'github_project_error',
          hint: projectRes?.hint || MISSING_PROJECT_SCOPE_HINT,
          error: projectRes?.error || '创建或同步 GitHub Projects 看板失败',
          projectResult: projectRes,
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      const savedCfg = await withConfigLock(
        async () => {
          const latest = loadConfig();
          const { config: patched } = upsertRepo(latest, {
            repo: slug,
            githubProject: projectRes.project,
          });
          return saveConfig(patched);
        },
        { timeoutMs: 10_000 }
      );

      let importResult = null;
      if (args.syncItems !== false) {
        const savedRepo =
          resolveConfiguredRepoScope(savedCfg, {
            repo: existingRepo?.scopeKey || args.repo,
            allowUnconfigured: true,
          })?.repoConfig || null;
        const repoScopeKey = savedRepo?.scopeKey || resolvedTarget?.scopeKey || slug;
        let items = listRepoItemsForProjectSync(db, repoScopeKey, {
          includeClosed: Boolean(args.includeClosed),
        });
        if (items.length === 0) {
          if (savedRepo) {
            await syncRepo(db, savedRepo, { skipDetails: true, cfg: savedCfg }).catch(() => {});
            items = listRepoItemsForProjectSync(db, repoScopeKey, {
              includeClosed: Boolean(args.includeClosed),
            });
          }
        }
        importResult = await importRepoItemsToProject({
          repo: slug,
          project: projectRes.project,
          items,
          mode,
          includeClosed: Boolean(args.includeClosed),
          cfg: savedCfg,
          ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}),
        });
      }

      const latestCfg = loadConfig();
      return jsonToolResponse({
        ok: true,
        skipped: false,
        projectResult: projectRes,
        project: projectRes.project,
        importResult,
        hint: projectRes.hint,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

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
        hash: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const slug = normalizeRepoSlug(args.repo);
      if (!slug) {
        throw new Error(`Invalid repository slug: ${args.repo}`);
      }
      const resolvedDrift = resolveConfiguredRepoScope(cfg, { repo: args.repo, allowUnconfigured: true });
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
      } else if (args?.repo) {
        const scoped = resolveScopedGithubAccountStrict(cfg, { repo: args.repo });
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
