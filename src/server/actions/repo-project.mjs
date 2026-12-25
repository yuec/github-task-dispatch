import { z } from 'zod';
import { loadConfig, normalizeRepoSlug, saveConfig, upsertRepo, withConfigLock } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import {
  ensureRepoGithubProject,
  importRepoItemsToProject,
  MISSING_PROJECT_SCOPE_HINT,
  redactSensitiveText,
} from '../../shared/github-projects.mjs';
import { syncRepo } from '../../shared/github-sync.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { resolveSubscriptionScopeKey } from '../../shared/scope-key.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

function listRepoItemsForProjectSync(db, scopeKey, { includeClosed = false, maxClosed = 20 } = {}) {
  const openItems = db.listRepoItems({ scopeKey, state: 'open', limit: 250 });
  if (!includeClosed) return openItems;
  const closedLimit = Math.max(1, Math.min(100, Number(maxClosed) || 20));
  const closedItems = db.listRepoItems({ scopeKey, state: 'closed', limit: closedLimit });
  return [...openItems, ...closedItems];
}

export async function attachInitGithubProject(
  db,
  { repo, slug, targetScopeKey = '', githubProjectTitle = '', includeClosedProjectItems = false, res }
) {
  if (!Array.isArray(res.warnings)) res.warnings = [];
  try {
    const latestCfgForProj = loadConfig();
    const currentRepo =
      resolveConfiguredRepoScope(latestCfgForProj, {
        repo,
        scopeKey: targetScopeKey,
        allowUnconfigured: true,
      })?.repoConfig || null;
    const scopedProjAcct = resolveScopedGithubAccountStrict(latestCfgForProj, {
      repo: currentRepo || slug,
    });
    const projectRes = await ensureRepoGithubProject({
      repo: slug,
      mode: 'factory-v3',
      title: githubProjectTitle || '',
      existingProject: currentRepo?.githubProject || null,
      cfg: latestCfgForProj,
      ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}),
    });
    if (projectRes?.ok && projectRes.project) {
      await withConfigLock(
        async () => {
          const latest = loadConfig();
          const { config: patched } = upsertRepo(latest, {
            ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
            repo: slug,
            githubProject: projectRes.project,
          });
          saveConfig(patched);
        },
        { timeoutMs: 10_000 }
      );
      const latestRepoCfg =
        resolveConfiguredRepoScope(loadConfig(), {
          repo,
          scopeKey: targetScopeKey,
          allowUnconfigured: true,
        })?.repoConfig || null;
      const items = listRepoItemsForProjectSync(db, latestRepoCfg?.scopeKey || slug, {
        includeClosed: Boolean(includeClosedProjectItems),
      });
      let importResult = null;
      if (items.length > 0) {
        importResult = await importRepoItemsToProject({
          repo: slug,
          project: projectRes.project,
          items,
          mode: 'factory-v3',
          includeClosed: Boolean(includeClosedProjectItems),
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

export function registerRepoProjectActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_setup_github_project',
    {
      title: 'UI Setup GitHub Project',
      description: 'App-only one-way GitHub Projects v2 board creator and item syncer.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        mode: z.enum(['factory-v3', 'simple']).optional(),
        title: z.string().optional(),
        syncItems: z.boolean().optional(),
        includeClosed: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const resolvedTarget = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const slug = resolvedTarget?.repo || normalizeRepoSlug(args.repo);
      if (!slug) throw new Error(`Invalid repository slug: ${args.repo}`);
      const existingRepo = resolvedTarget?.repoConfig || null;
      const repoSubs = (cfg.subscriptions || []).filter((s) =>
        resolvedTarget?.scopeKey ? resolveSubscriptionScopeKey(s) === resolvedTarget.scopeKey : s.repo === slug
      );
      const inferredMode =
        repoSubs.length > 0 && repoSubs.every((s) => s.rules?.matchAllOpen) ? 'simple' : 'factory-v3';
      const mode = args.mode || existingRepo?.githubProject?.mode || inferredMode;

      const scopedProjAcct = resolveScopedGithubAccountStrict(cfg, { repo: existingRepo || slug });
      const projGhOpts = { cfg, ...(scopedProjAcct?.id ? { accountId: scopedProjAcct.id } : {}) };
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
            ...(resolvedTarget?.scopeKey ? { scopeKey: resolvedTarget.scopeKey } : {}),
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
            repo: existingRepo?.scopeKey || resolvedTarget?.scopeKey || args.repo,
            allowUnconfigured: true,
          })?.repoConfig || null;
        const repoScopeKey = savedRepo?.scopeKey || resolvedTarget?.scopeKey || slug;
        let items = listRepoItemsForProjectSync(db, repoScopeKey, {
          includeClosed: Boolean(args.includeClosed),
        });
        if (items.length === 0 && savedRepo) {
          await syncRepo(db, savedRepo, { skipDetails: true, cfg: savedCfg }).catch(() => {});
          items = listRepoItemsForProjectSync(db, repoScopeKey, {
            includeClosed: Boolean(args.includeClosed),
          });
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

      return jsonToolResponse({
        ok: true,
        skipped: false,
        projectResult: projectRes,
        project: projectRes.project,
        importResult,
        hint: projectRes.hint,
        state: await stateRuntime.buildStateForCall(db, loadConfig(), extra),
      });
    }
  );
}
