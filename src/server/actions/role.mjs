import { z } from 'zod';
import { drainChannelInbox } from '../../shared/channels/index.mjs';
import { collectTargetBindingWarnings } from '../../shared/cluster/target-binding.mjs';
import {
  bindConversation,
  loadConfig,
  normalizeRepoSlug,
  removeSubscription,
  saveConfig,
  upsertSubscription,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { emitHandshakeSignal } from '../../shared/handshake-events.mjs';
import { applyRepoPreset } from '../../shared/factory-init.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import { listRepoLabels } from '../../shared/github-sync.mjs';
import {
  ensureSubscriptionLabelsSynced,
  opFactoryLabelWorkflowTemplate,
  opSyncLabels,
  setConversationRepoBinding,
} from '../../shared/operations.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { resolveSubscriptionScopeKey } from '../../shared/scope-key.mjs';
import { recordBindEvent } from '../../shared/operations/handshake-store.mjs';
import { resolveHostProjectId } from '../../shared/operations/session.mjs';
import { APP_ONLY_META, jsonToolResponse, resolveAuthLogin } from '../mcp-utils.mjs';
import { createHandshakeWaitCoordinator } from './handshake-wait.mjs';

export function registerRoleActions(registerUiAction, { hostAdapter, stateRuntime }) {
  const handshakeWaitCoordinator = createHandshakeWaitCoordinator({ stateRuntime });
  registerUiAction(
    'ui_apply_preset',
    {
      title: 'UI Apply Role Preset',
      description: 'App-only role preset template applier.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        preset: z.enum(['simple', 'factory-v3']),
        replaceExisting: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const resolvedScope = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const slug = resolvedScope?.repo || normalizeRepoSlug(args.repo);
      const targetScopeKey = resolvedScope?.scopeKey || '';
      const authLogin = await resolveAuthLogin(db, { cfg, repo: resolvedScope?.repoConfig || targetScopeKey || slug });
      const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, slug, {
        scopeKey: targetScopeKey,
        extra,
      });
      const { res, prevSubIds } = await withConfigLock(async () => {
        const currentCfg = loadConfig();
        const oldSubIds = (currentCfg.subscriptions || [])
          .filter((s) => (targetScopeKey ? resolveSubscriptionScopeKey(s) === targetScopeKey : s.repo === slug))
          .map((s) => s.id);
        const applied = applyRepoPreset(currentCfg, {
          repo: slug,
          ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
          preset: args.preset,
          localPath,
          authLogin,
          replaceExisting: Boolean(args.replaceExisting),
        });
        return { res: applied, prevSubIds: oldSubIds };
      });
      if (args.replaceExisting) {
        for (const oldSubId of prevSubIds) {
          db.deleteSubscriptionData(oldSubId);
        }
      }
      const latestCfg = loadConfig();
      return jsonToolResponse({
        presetResult: {
          preset: res.preset,
          repo: res.repo,
          subscriptions: res.subscriptions,
        },
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_save_subscription',
    {
      title: 'UI Save Subscription',
      description: 'App-only subscription upsert with optional additive label sync.',
      inputSchema: {
        subscription: z.record(z.string(), z.any()),
        syncMissingLabels: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const { saved, subscription } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const { config: nextCfg, subscription: nextSub } = upsertSubscription(cfg, args.subscription, {
          ensureUniqueId: !args.subscription?.id,
        });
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
        return { saved: saveConfig(nextCfg), subscription: nextSub };
      });
      let labelSyncResult = null;
      let labelSyncWarning = '';
      if (args?.syncMissingLabels !== false && subscription?.repo) {
        try {
          const res = await ensureSubscriptionLabelsSynced(subscription.repo, subscription, {
            cfg: saved,
          });
          if (!res?.skipped) {
            labelSyncResult = res;
          }
        } catch (err) {
          labelSyncWarning = String(err?.stderr || err?.message || err || '自动补齐 GitHub 标签失败').trim();
        }
      }
      const warnings = collectTargetBindingWarnings(subscription, {
        hostRuntimes: typeof db?.listHostRuntimes === 'function' ? db.listHostRuntimes() : [],
        controlNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
      });
      return jsonToolResponse({
        subscription,
        warnings,
        labelSyncResult,
        labelSyncWarning,
        state: await stateRuntime.buildStateForCall(db, saved, extra),
      });
    }
  );

  registerUiAction(
    'ui_list_repo_labels',
    {
      title: 'UI List Repository Labels',
      description: 'App-only repository GitHub labels fetcher for rule autocomplete.',
      inputSchema: { repo: z.string(), scopeKey: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cfg = loadConfig();
      const resolved = resolveConfiguredRepoScope(cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        allowUnconfigured: true,
      });
      const slug = resolved?.repo || normalizeRepoSlug(args.repo);
      if (!slug) {
        throw new Error(`Invalid repository slug: ${args.repo}`);
      }
      try {
        const scoped = resolveScopedGithubAccountStrict(cfg, {
          repo: resolved?.repoConfig || resolved?.scopeKey || slug,
        });
        const labels = await listRepoLabels(slug, {
          cfg,
          ...(scoped?.id ? { accountId: scoped.id } : {}),
        });
        return jsonToolResponse({ repo: slug, labels, error: '' });
      } catch (err) {
        return jsonToolResponse({
          repo: slug,
          labels: [],
          error: String(err?.stderr || err?.message || err || '获取仓库标签失败').trim(),
        });
      }
    }
  );

  registerUiAction(
    'ui_sync_repo_labels',
    {
      title: 'UI Sync Repository Missing Labels',
      description: 'App-only additive sync for missing workflow and role labels.',
      inputSchema: {
        repo: z.string(),
        scopeKey: z.string().optional(),
        labels: z.array(z.string()).optional(),
        includeStandard: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const labelSyncResult = await opSyncLabels(db, cfg, {
        repo: args.repo,
        scopeKey: args.scopeKey || '',
        labels: args.labels || [],
        includeStandard: Boolean(args.includeStandard),
        dryRun: Boolean(args.dryRun),
      });
      const latestCfg = loadConfig();
      return jsonToolResponse({
        labelSyncResult,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_get_label_workflow_template',
    {
      title: 'UI Get Label Sync Workflow Template',
      description: 'App-only generator for optional GitHub Actions additive label-sync YAML.',
      inputSchema: { repo: z.string().optional(), scopeKey: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cfg = loadConfig();
      const rawRepo = String(args?.repo || '').trim();
      const rawScopeKey = String(args?.scopeKey || '').trim();
      const resolved =
        rawRepo || rawScopeKey
          ? resolveConfiguredRepoScope(cfg, {
              repo: rawRepo,
              scopeKey: rawScopeKey,
              allowUnconfigured: true,
            })
          : null;
      const repoEntry = resolved?.repoConfig || null;
      return jsonToolResponse(
        opFactoryLabelWorkflowTemplate({
          factoryConfigPath: repoEntry?.factoryConfigPath || 'factory/config.json',
        })
      );
    }
  );

  registerUiAction(
    'ui_delete_subscription',
    {
      title: 'UI Delete Subscription',
      description: 'App-only subscription delete.',
      inputSchema: { subscriptionId: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const { saved, removed } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const res = removeSubscription(cfg, args.subscriptionId);
        return {
          saved: res.removed ? saveConfig(res.config) : cfg,
          removed: res.removed,
        };
      });
      if (removed) {
        db.deleteSubscriptionData(args.subscriptionId);
      }
      return jsonToolResponse({ state: await stateRuntime.buildStateForCall(db, saved, extra) });
    }
  );

  registerUiAction(
    'ui_bind_conversation',
    {
      title: 'UI Bind Conversation',
      description: 'App-only window binding or ephemeral mode switch helper.',
      inputSchema: {
        subscriptionId: z.string(),
        memberId: z.string().optional(),
        conversationId: z.string().optional(),
        windowMode: z.enum(['bound', 'ephemeral', 'unbind']).optional(),
        model: z.string().optional(),
        fallbackModels: z.array(z.string()).optional(),
        nodeId: z.string().optional(),
        hostId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const { convId: callerConvId } = stateRuntime.resolveCallConversationIdentity(db, extra);
      const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
        extra,
        conversationId: callerConvId,
        allowGlobalFallback: false,
      });
      const windowMode = args?.windowMode || '';
      const isClearingMode = windowMode === 'ephemeral' || windowMode === 'unbind';
      const convId = isClearingMode
        ? ''
        : stateRuntime.extractCallConversationId(extra, args.conversationId) ||
          (!args?.conversationId ? callerConvId : '');
      if (!isClearingMode && !convId) {
        throw new Error('No conversationId available to bind');
      }
      const detectedProjectId =
        !isClearingMode && convId
          ? await resolveHostProjectId({ hostAdapter, conversationId: convId, env: process.env })
          : '';
      const { saved, res } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const bound = bindConversation(cfg, {
          subscriptionId: args.subscriptionId,
          memberId: args.memberId || '',
          conversationId: convId,
          windowMode,
          model: args.model,
          fallbackModels: args.fallbackModels,
          ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
          ...(args.hostId !== undefined ? { hostId: args.hostId } : {}),
          ...(detectedProjectId ? { hostProjectId: detectedProjectId } : {}),
        });
        return { saved: saveConfig(bound.config), res: bound };
      });
      const boundAt = Date.now();
      const effectiveWindowMode = windowMode || res.member?.windowMode || res.subscription.routeMode;
      const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      recordBindEvent(
        db,
        {
          subscriptionId: res.subscription.id,
          memberId: res.member?.memberId || '',
          conversationId: convId,
          windowMode: effectiveWindowMode,
          hostId: res.member?.hostId || res.subscription.hostId || '',
          nodeId: res.member?.nodeId || res.subscription.nodeId || centerNodeId,
        },
        { nowMs: boundAt }
      );
      if (!isClearingMode && convId) {
        setConversationRepoBinding(db, convId, res.subscription, { nowMs: boundAt });
        if (!args?.conversationId) {
          db.setKv('identified_window', { conversationId: convId, identifiedAt: boundAt }, boundAt);
        }
      }
      emitHandshakeSignal({
        db,
        kind: 'bind',
        action: 'bind',
        subscriptionId: res.subscription.id,
        memberId: res.member?.memberId || '',
        conversationId: convId,
      });
      if (
        saved.dispatchEnabled === true &&
        res.subscription.role === 'control' &&
        (windowMode === 'ephemeral' || Boolean(convId))
      ) {
        await drainChannelInbox(db, saved, { subscriptionId: res.subscription.id }).catch(() => {});
      }
      const latestCfg = loadConfig();
      const conversationTitles = await stateRuntime.resolveConversationTitles(db);
      return jsonToolResponse({
        boundConversationId: convId,
        displaced: res.displaced || [],
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, {
          currentConversationId: callerConvId,
          workspaceContext,
          conversationTitles,
        }),
      });
    }
  );

  registerUiAction(
    'ui_wait_handshake',
    {
      title: 'UI Wait Handshake',
      description: 'App-only event-driven long-poll waiter for window identify and bind handshakes.',
      inputSchema: {
        action: z.enum(['identify', 'bind']),
        nonce: z.string().optional(),
        subscriptionId: z.string().optional(),
        memberId: z.string().optional(),
        prevConvId: z.string().optional(),
        startedAt: z.number().optional(),
        waitTimeoutMs: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    (args, extra) => handshakeWaitCoordinator.waitForHandshake(args, extra)
  );
}
