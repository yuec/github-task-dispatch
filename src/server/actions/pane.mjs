import { z } from 'zod';
import { loadConfig } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { openInSystemBrowser } from '../../shared/hosts/index.mjs';
import { resolveConversationRepo } from '../../shared/operations.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { resolveConversationScopeKey } from '../../shared/operations/session.mjs';
import { safeChannelText } from '../channel-runtime.mjs';
import { APP_ONLY_META, findConfiguredRepoSlug, jsonToolResponse } from '../mcp-utils.mjs';

async function resolvePullOnlyPaneCall(db, cfg, args, extra, stateRuntime) {
  const { convId } = stateRuntime.resolveCallConversationIdentity(db, extra);
  const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
    workspacePath: args?.workspacePath || '',
    extra,
    conversationId: convId,
    allowGlobalFallback: false,
  });
  const sessionScopeKey = convId
    ? resolveConversationScopeKey(db, cfg, convId, { workspaceContext })
    : '';
  const sessionRepo = convId
    ? resolveConversationRepo(db, cfg, convId, { workspaceContext })
    : '';
  let requestedScopeKey = '';
  let requestedRepo = '';
  if (args?.repo || args?.scopeKey) {
    const resolved = resolveConfiguredRepoScope(cfg, {
      repo: args.repo || '',
      scopeKey: args.scopeKey || '',
      allowUnconfigured: true,
    });
    if (resolved?.isConfigured) {
      requestedScopeKey = resolved.scopeKey;
      requestedRepo = resolved.repo;
    }
  }
  const boundScopeKey = sessionScopeKey;
  const boundRepo = sessionRepo || findConfiguredRepoSlug(cfg, workspaceContext?.repo || '');
  const repoMismatch = Boolean(
    (requestedScopeKey && boundScopeKey && requestedScopeKey !== boundScopeKey) ||
      (requestedRepo && boundRepo && requestedRepo !== boundRepo)
  );
  const currentScopeKey = requestedScopeKey || boundScopeKey;
  const currentRepo = requestedRepo || boundRepo;
  return {
    convId,
    workspaceContext,
    sessionRepo,
    sessionScopeKey,
    scopeKey: currentScopeKey,
    repo: currentRepo,
    boundRepo,
    repoMismatch,
  };
}

export function registerPaneActions(registerUiAction, { hostAdapter, stateRuntime }) {
  registerUiAction(
    'ui_heartbeat',
    {
      title: 'UI Pane Heartbeat',
      description: 'App-only active pane heartbeat for pull-only hosts.',
      inputSchema: {
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        workspacePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const pane = await resolvePullOnlyPaneCall(db, cfg, args, extra, stateRuntime);
      const registeredRepo = stateRuntime.registerPullOnlyPaneOwner(db, cfg, {
        conversationId: pane.convId,
        workspaceContext: pane.workspaceContext,
        sessionRepo: pane.repo || pane.sessionRepo,
        sessionScopeKey: pane.scopeKey || pane.sessionScopeKey,
      });
      return jsonToolResponse({
        ok: Boolean(registeredRepo),
        repo: registeredRepo || pane.repo,
        conversationId: pane.convId,
        pendingPaneCount: db.countPendingPaneDispatches(),
      });
    }
  );

  registerUiAction(
    'ui_claim_pending_dispatch',
    {
      title: 'UI Claim Pending Pane Dispatch',
      description: 'App-only atomic claim of the next pull-only pane dispatch.',
      inputSchema: {
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        workspacePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const pane = await resolvePullOnlyPaneCall(db, cfg, args, extra, stateRuntime);
      if (hostAdapter.capabilities.dispatchTransport !== 'pull-only') {
        return jsonToolResponse({ ok: false, reason: 'host_does_not_use_pull_only', dispatches: [] });
      }
      if (pane.repoMismatch) {
        return jsonToolResponse({ ok: false, reason: 'repo_mismatch', dispatches: [] });
      }
      if (!pane.convId || !pane.repo) {
        return jsonToolResponse({
          ok: false,
          reason: !pane.convId ? 'missing_conversation' : 'missing_repo_binding',
          dispatches: [],
        });
      }

      stateRuntime.registerPullOnlyPaneOwner(db, cfg, {
        conversationId: pane.convId,
        workspaceContext: pane.workspaceContext,
        sessionRepo: pane.repo,
        sessionScopeKey: pane.scopeKey || pane.sessionScopeKey,
      });
      const resolvedPane = resolveConfiguredRepoScope(cfg, {
        repo: pane.repo,
        scopeKey: pane.scopeKey || '',
        allowUnconfigured: true,
      });
      const paneScopeKey = pane.scopeKey || resolvedPane?.scopeKey || '';
      const row = db.claimPendingPaneDispatch({
        scopeKey: paneScopeKey,
        repo: pane.repo,
        conversationId: pane.convId,
        paneId: `conversation:${pane.convId}`,
      });
      if (!row) {
        return jsonToolResponse({
          ok: true,
          repo: pane.repo,
          conversationId: pane.convId,
          dispatches: [],
          pendingPaneCount: db.countPendingPaneDispatches(),
        });
      }

      return jsonToolResponse({
        ok: true,
        repo: pane.repo,
        conversationId: pane.convId,
        dispatches: [
          {
            eventKey: row.event_key,
            deliveryId: row.delivery_id,
            repo: row.repo,
            unit: row.unit,
            slot: row.slot,
            routeMode: row.route_mode,
            prompt: safeChannelText(row.prompt_preview || ''),
            createdAt: row.created_at,
          },
        ],
        pendingPaneCount: db.countPendingPaneDispatches(),
      });
    }
  );

  registerUiAction(
    'ui_complete_pending_dispatch',
    {
      title: 'UI Complete Pending Pane Dispatch',
      description: 'App-only acknowledgement or rollback for a pane injection.',
      inputSchema: {
        eventKey: z.string().min(1),
        success: z.boolean(),
        detail: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const result = db.settlePendingPaneDispatch({
        eventKey: args.eventKey,
        conversationId: stateRuntime.resolveCallConversationIdentity(db, extra).convId,
        success: Boolean(args.success),
        detail: args.detail || '',
      });
      return jsonToolResponse({
        ok: Boolean(result),
        status: result?.status || '',
        eventKey: args.eventKey,
        pendingPaneCount: db.countPendingPaneDispatches(),
      });
    }
  );

  registerUiAction(
    'ui_list_conversations',
    {
      title: 'UI List Host Conversations',
      description: 'App-only local host conversation list reader.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      if (hostAdapter.capabilities.livenessProbe !== 'api' || typeof hostAdapter.listSessions !== 'function') {
        return jsonToolResponse({ available: false, conversations: [] });
      }
      const res = await hostAdapter.listSessions({ pageSize: 30, env: process.env });
      return jsonToolResponse({
        available: Boolean(res?.available),
        conversations: Array.isArray(res?.sessions) ? res.sessions : [],
      });
    }
  );

  registerUiAction(
    'ui_open_external_url',
    {
      title: 'UI Open External URL in System Browser',
      description:
        'App-only helper to open a validated http/https URL in the user default system browser.',
      inputSchema: {
        url: z.string().min(1).max(32768),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const opened = await openInSystemBrowser(args.url);
      if (!opened) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: '无法使用系统浏览器打开链接，请确认链接为合法的 http/https 地址',
            },
          ],
        };
      }
      return jsonToolResponse({ opened: true, url: args.url }, 'opened');
    }
  );
}
