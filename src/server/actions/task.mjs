import { z } from 'zod';
import { loadConfig, normalizeRepoSlug } from '../../shared/config.mjs';
import { attachDependencyStateToTasks } from '../../shared/dag.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import { postGitHubComment, syncRepo, syncSingleTask } from '../../shared/github-sync.mjs';
import { performManualTrigger } from '../../shared/operations.mjs';
import { runTickOnce } from '../../shared/orchestrator.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

export function registerTaskActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_read_task',
    {
      title: 'UI Read Task',
      description: 'App-only task timeline reader.',
      inputSchema: { repo: z.string(), number: z.number(), refresh: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const slug = normalizeRepoSlug(args.repo);
      const num = Number(args.number);
      const repoCfg = (cfg?.repos || []).find((r) => r.repo.toLowerCase() === slug.toLowerCase());
      const scopeKey = repoCfg?.scopeKey || `${cfg ? '' : ''}`;
      const resolvedScopeKey =
        scopeKey || (await import('../../shared/scope-key.mjs')).resolveScopeComponents({ repo: slug }).scopeKey;
      const existing = db.getRepoItem(resolvedScopeKey, num);
      if (args.refresh || !existing || !existing.events_synced_at) {
        const scoped = resolveScopedGithubAccountStrict(cfg, { repo: repoCfg || slug });
        await syncSingleTask(db, repoCfg || { scopeKey: resolvedScopeKey, repo: slug }, num, {
          cfg,
          ...(scoped?.id ? { accountId: scoped.id } : {}),
        });
      }
      db.clearUnreadForItem(resolvedScopeKey, num);
      const rawItem = db.getRepoItem(resolvedScopeKey, num);
      const item = rawItem ? attachDependencyStateToTasks(db, [rawItem])[0] : null;
      const events = db.listRepoEvents(resolvedScopeKey, num);
      const logs = db.listDispatchLogs({ scopeKey: resolvedScopeKey, number: num, limit: 30 });
      return jsonToolResponse({ item, events, dispatchLogs: logs });
    }
  );

  registerUiAction(
    'ui_sync_now',
    {
      title: 'UI Sync Now',
      description: 'App-only sync trigger.',
      inputSchema: { repo: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const rawRepo = String(args?.repo || '').trim();
      let slug = '';
      if (rawRepo) {
        slug = normalizeRepoSlug(rawRepo);
        if (!slug) {
          throw new Error(`Invalid repository slug (expected owner/name): ${args.repo}`);
        }
      }
      const res = slug
        ? await syncRepo(
            db,
            cfg.repos.find((r) => r.repo === slug) || { repo: slug },
            { forceFull: true, cfg }
          )
        : await runTickOnce(db, cfg);
      const latestCfg = loadConfig();
      return jsonToolResponse({
        syncResult: res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_trigger_dispatch',
    {
      title: 'UI Manual Dispatch',
      description: 'App-only manual dispatch / dry-run preview.',
      inputSchema: {
        repo: z.string(),
        number: z.number(),
        subscriptionId: z.string().optional(),
        slot: z.string().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const res = await performManualTrigger(db, cfg, {
        repo: args.repo,
        number: args.number,
        subscriptionId: args.subscriptionId || '',
        slot: args.slot || '',
        dryRun: Boolean(args.dryRun),
        force: true,
      });
      const latestCfg = loadConfig();
      return jsonToolResponse({
        triggerResult: res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_release_slot',
    {
      title: 'UI Release Occupancy Slot',
      description: 'App-only slot release.',
      inputSchema: {
        repo: z.string().optional(),
        number: z.number().optional(),
        subscriptionId: z.string().optional(),
        memberId: z.string().optional(),
        slot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const rawRepo = String(args?.repo || '').trim();
      const scopeKey = rawRepo
        ? (cfg.repos || []).find((r) => r.repo.toLowerCase() === rawRepo.toLowerCase())?.scopeKey ||
          (await import('../../shared/scope-key.mjs')).resolveScopeComponents({ repo: rawRepo })?.scopeKey ||
          ''
        : '';
      const released = db.releaseOccupancy({
        ...(scopeKey ? { scopeKey } : {}),
        number: args?.number,
        subscriptionId: args?.subscriptionId || '',
        memberId: args?.memberId || '',
        slot: args?.slot || '',
      });
      return jsonToolResponse({
        released,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_post_comment',
    {
      title: 'UI Post GitHub Comment',
      description: 'App-only GitHub comment poster.',
      inputSchema: {
        repo: z.string(),
        number: z.number(),
        body: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const slug = normalizeRepoSlug(args.repo);
      const num = Number(args.number);
      const cfg = loadConfig();
      const repoCfg = (cfg?.repos || []).find((r) => r.repo.toLowerCase() === slug.toLowerCase());
      const resolvedScopeKey =
        repoCfg?.scopeKey ||
        (await import('../../shared/scope-key.mjs')).resolveScopeComponents({ repo: slug }).scopeKey;
      const scoped = resolveScopedGithubAccountStrict(cfg, { repo: repoCfg || slug });
      const ghOpts = { cfg, ...(scoped?.id ? { accountId: scoped.id } : {}) };
      const comment = await postGitHubComment(slug, num, args.body, ghOpts);
      const db = getSharedDb();
      let syncWarning = '';
      try {
        await syncSingleTask(db, repoCfg || { scopeKey: resolvedScopeKey, repo: slug }, num, ghOpts);
      } catch (err) {
        syncWarning = String(err?.message || err || 'Sync after comment failed');
      }
      const rawPostItem = db.getRepoItem(resolvedScopeKey, num);
      const item = rawPostItem ? attachDependencyStateToTasks(db, [rawPostItem])[0] : null;
      const postEvents = db.listRepoEvents(resolvedScopeKey, num);
      const latestCfg = loadConfig();
      return jsonToolResponse({
        posted: true,
        commentId: comment.id,
        item,
        events: postEvents,
        syncWarning,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );
}
