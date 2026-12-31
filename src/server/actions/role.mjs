import { z } from 'zod';
import { collectProjectionPathPrefixes, sanitizeProjectionText } from '../../control/state-projection.mjs';
import { drainChannelInbox } from '../../shared/channels/index.mjs';
import { collectTargetBindingWarnings } from '../../shared/cluster/target-binding.mjs';
import {
  loadConfig,
  normalizeRepoSlug,
  removeSubscription,
  saveConfig,
  upsertSubscription,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { applyRepoPreset } from '../../shared/factory-init.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import { listRepoLabels } from '../../shared/github-sync.mjs';
import {
  ensureSubscriptionLabelsSynced,
  opFactoryLabelWorkflowTemplate,
  opSyncLabels,
} from '../../shared/operations.mjs';
import {
  applyPendingRebind,
  cancelPendingRebind,
  executeBindWithPendingRebind,
  pruneOrphanPendingRebindsForSubscription,
  sanitizePendingRebindRecord,
} from '../../shared/operations/pending-rebinds.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { getConfigPath } from '../../shared/paths.mjs';
import { resolveSubscriptionScopeKey } from '../../shared/scope-key.mjs';
import { resolveHostProjectId } from '../../shared/operations/session.mjs';
import { isEphemeralSpecialistErrorCode } from '../../shared/ephemeral-specialist.mjs';
import { assertPerRoleSaveAllowed, toRoleGuardErrorPayload } from '../../shared/role-bind-guard.mjs';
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
      const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const centerHostId = String(hostAdapter?.id || '').trim();
      let saved;
      let subscription;
      try {
        ({ saved, subscription } = await withConfigLock(async () => {
          const cfg = loadConfig();
          const requestedId = String(args.subscription?.id || '').trim();
          const existing = requestedId
            ? (cfg.subscriptions || []).find((s) => s.id === requestedId) || null
            : null;
          if (existing) {
            assertPerRoleSaveAllowed(existing, args.subscription, {
              callerNodeId: centerNodeId,
              centerNodeId,
              centerHostId,
              allowEmptyConvIdAsPreserve: false,
            });
          }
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
          const savedCfg = saveConfig(nextCfg);
          pruneOrphanPendingRebindsForSubscription(db, nextSub);
          return { saved: savedCfg, subscription: nextSub };
        }));
      } catch (err) {
        if (err?.code === 'ROLE_ALREADY_BOUND' || isEphemeralSpecialistErrorCode(err?.code)) {
          const payload = toRoleGuardErrorPayload(err);
          return jsonToolResponse(payload, `${payload.code}: ${payload.error}`);
        }
        throw err;
      }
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
        expectedRevision: z.number().int().nonnegative().optional(),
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
      const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const hasExplicitNodeArg = args.nodeId !== undefined;
      const cleanNodeArg = hasExplicitNodeArg ? String(args.nodeId || '').trim() : '';
      const isLocalNodeArg = hasExplicitNodeArg
        ? !cleanNodeArg || (Boolean(centerNodeId) && cleanNodeArg === centerNodeId)
        : true;
      const effectiveNodeId = hasExplicitNodeArg
        ? args.nodeId
        : !isClearingMode
          ? centerNodeId || ''
          : undefined;
      let effectiveHostId = args.hostId;
      if (effectiveHostId === undefined || effectiveHostId === '') {
        if (!isClearingMode && isLocalNodeArg) {
          effectiveHostId = hostAdapter?.id || '';
        } else if (windowMode === 'ephemeral' && isLocalNodeArg && hostAdapter?.id) {
          const curCfg = loadConfig();
          const sub = (curCfg.subscriptions || []).find((s) => s.id === args.subscriptionId);
          const mem = args.memberId && sub?.poolMembers ? sub.poolMembers.find((m) => m.memberId === args.memberId) : null;
          const curOwner = String(mem?.nodeId || sub?.nodeId || '').trim();
          if (!curOwner || (centerNodeId && curOwner === centerNodeId)) {
            effectiveHostId = hostAdapter.id;
          }
        }
      }
      let livenessProbe = hostAdapter?.capabilities?.livenessProbe || 'none';
      let livenessAvailable = true;
      let localConversations = [];
      if (livenessProbe === 'api' && typeof stateRuntime?.resolveHostSessionsSnapshot === 'function') {
        const snap = await stateRuntime.resolveHostSessionsSnapshot(db, { forceRefresh: true });
        livenessAvailable = snap?.available === true;
        localConversations = Array.isArray(snap?.sessions) ? snap.sessions : [];
      } else if (livenessProbe === 'api') {
        livenessProbe = 'none';
      }

      let res;
      try {
        res = await executeBindWithPendingRebind({
          db,
          configPath: getConfigPath(),
          subscriptionId: args.subscriptionId,
          memberId: args.memberId || '',
          conversationId: convId,
          windowMode,
          model: args.model,
          fallbackModels: args.fallbackModels,
          hostProjectId: detectedProjectId,
          ...(effectiveNodeId !== undefined ? { nodeId: effectiveNodeId } : {}),
          ...(effectiveHostId !== undefined ? { hostId: effectiveHostId } : {}),
          centerNodeId,
          centerHostId: hostAdapter?.id || '',
          requestedByNodeId: String(effectiveNodeId || centerNodeId || '').trim(),
          requestedByHostId: String(effectiveHostId || hostAdapter?.id || '').trim(),
          livenessProbe,
          livenessAvailable,
          localConversations,
          expectedRevision: args.expectedRevision,
        });
      } catch (err) {
        if (err?.code === 'ROLE_ALREADY_BOUND' || isEphemeralSpecialistErrorCode(err?.code)) {
          const payload = toRoleGuardErrorPayload(err);
          return jsonToolResponse(payload, `${payload.code}: ${payload.error}`);
        }
        throw err;
      }

      if (!res.pending && !res.noop && !isClearingMode && convId && !args?.conversationId) {
        db.setKv('identified_window', { conversationId: convId, identifiedAt: res.nowMs }, res.nowMs);
      }
      const latestCfg = res.config || loadConfig();
      if (
        !res.pending &&
        !res.noop &&
        latestCfg.dispatchEnabled === true &&
        res.subscription.role === 'control' &&
        (windowMode === 'ephemeral' || Boolean(convId))
      ) {
        await drainChannelInbox(db, latestCfg, { subscriptionId: res.subscription.id }).catch(() => {});
      }
      const conversationTitles = await stateRuntime.resolveConversationTitles(db);
      const extraPrefixes = collectProjectionPathPrefixes(db?.conn || db, getConfigPath(), latestCfg);
      const safePendingRebind = res.pendingRebind
        ? sanitizePendingRebindRecord(res.pendingRebind, {
            senderNodeId: centerNodeId,
            centerNodeId,
            allowStandaloneLocal: !centerNodeId,
            sanitizeReasonFn: (text) => sanitizeProjectionText(text, { extraPrefixes }),
          })
        : null;
      const effectiveOwnerNode = String(res.effectiveNodeId || centerNodeId || '').trim();
      const isLocalOwner =
        (Boolean(centerNodeId) && effectiveOwnerNode === centerNodeId) ||
        (!centerNodeId && !effectiveOwnerNode);
      return jsonToolResponse({
        pending: Boolean(res.pending),
        noop: Boolean(res.noop),
        pendingRebind: safePendingRebind,
        boundConversationId: res.pending ? '' : (isLocalOwner ? convId : ''),
        displaced: (res.displaced || []).map((d) => ({
          ...d,
          ...(d?.label !== undefined ? { label: sanitizeProjectionText(d.label, { extraPrefixes }) } : {}),
        })),
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, {
          currentConversationId: callerConvId,
          workspaceContext,
          conversationTitles,
        }),
      });
    }
  );

  registerUiAction(
    'ui_pending_rebind',
    {
      title: 'UI Pending Rebind',
      description: 'App-only apply or cancel for a queued pending rebind.',
      inputSchema: {
        subscriptionId: z.string(),
        memberId: z.string().optional(),
        action: z.enum(['apply', 'cancel']),
        expectedRevision: z.number().optional(),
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
      const centerNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const action = args.action;
      let result;
      try {
        if (action === 'cancel') {
          result = await cancelPendingRebind({
            db,
            configPath: getConfigPath(),
            subscriptionId: args.subscriptionId,
            memberId: args.memberId || '',
            senderNodeId: centerNodeId,
            centerNodeId,
            expectedRevision: args.expectedRevision,
          });
        } else {
          let livenessProbe = hostAdapter?.capabilities?.livenessProbe || 'none';
          let livenessAvailable = true;
          let localConversations = [];
          if (livenessProbe === 'api' && typeof stateRuntime?.resolveHostSessionsSnapshot === 'function') {
            const snap = await stateRuntime.resolveHostSessionsSnapshot(db, { forceRefresh: true });
            livenessAvailable = snap?.available === true;
            localConversations = Array.isArray(snap?.sessions) ? snap.sessions : [];
          } else if (livenessProbe === 'api') {
            livenessProbe = 'none';
          }
          const applied = await applyPendingRebind({
            db,
            configPath: getConfigPath(),
            subscriptionId: args.subscriptionId,
            memberId: args.memberId || '',
            senderNodeId: centerNodeId,
            centerNodeId,
            centerHostId: hostAdapter?.id || '',
            expectedRevision: args.expectedRevision,
            livenessProbe,
            livenessAvailable,
            localConversations,
          });
          const savedCfg = applied.config || loadConfig();
          if (
            savedCfg.dispatchEnabled === true &&
            applied.subscription?.role === 'control' &&
            (applied.windowMode === 'ephemeral' || Boolean(applied.conversationId))
          ) {
            await drainChannelInbox(db, savedCfg, { subscriptionId: applied.subscription.id }).catch(() => {});
          }
          const { subscription: _sub, config: _cfg, ...publicFields } = applied;
          const effectiveOwnerNode = String(applied.nodeId || centerNodeId || '').trim();
          const isLocalOwner =
            (Boolean(centerNodeId) && effectiveOwnerNode === centerNodeId) ||
            (!centerNodeId && !effectiveOwnerNode);
          const extraPrefixes = collectProjectionPathPrefixes(db?.conn || db, getConfigPath(), savedCfg);
          const safeLastBindEvent = applied.lastBindEvent
            ? {
                ...applied.lastBindEvent,
                conversationId: isLocalOwner ? String(applied.lastBindEvent.conversationId || '') : '',
              }
            : null;
          const safeDisplaced = (Array.isArray(applied.displaced) ? applied.displaced : []).map((d) => ({
            ...d,
            ...(d?.label !== undefined ? { label: sanitizeProjectionText(d.label, { extraPrefixes }) } : {}),
          }));
          result = {
            ...publicFields,
            conversationId: isLocalOwner ? String(applied.conversationId || '') : '',
            lastBindEvent: safeLastBindEvent,
            displaced: safeDisplaced,
          };
        }
      } catch (err) {
        if (err?.code === 'ROLE_ALREADY_BOUND' || isEphemeralSpecialistErrorCode(err?.code)) {
          const payload = toRoleGuardErrorPayload(err);
          return jsonToolResponse(payload, `${payload.code}: ${payload.error}`);
        }
        if (err?.code === 'TARGET_NODE_REVOKED') {
          const latestCfg = loadConfig();
          const conversationTitles = await stateRuntime.resolveConversationTitles(db);
          return jsonToolResponse(
            {
              ok: false,
              code: 'TARGET_NODE_REVOKED',
              errorCode: 'TARGET_NODE_REVOKED',
              pruned: Boolean(err?.pruned),
              error: err?.message || 'Target node has been revoked and cannot be bound',
              state: await stateRuntime.buildStateForCall(db, latestCfg, extra, {
                currentConversationId: callerConvId,
                workspaceContext,
                conversationTitles,
              }),
            },
            `TARGET_NODE_REVOKED: ${err?.message || 'Target node has been revoked and cannot be bound'}`
          );
        }
        throw err;
      }
      const latestCfg = loadConfig();
      const conversationTitles = await stateRuntime.resolveConversationTitles(db);
      return jsonToolResponse({
        ...result,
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
