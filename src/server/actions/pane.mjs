import { z } from 'zod';
import {
  findRemoteScopeKeysForLocalScope,
  prepareRemoteDispatchExecution,
} from '../../shared/cluster/scope-mapping.mjs';
import { loadConfig } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { syncOccupancyOnPaneAck } from '../../shared/db/pane-dispatch.mjs';
import { openInSystemBrowser } from '../../shared/hosts/index.mjs';
import { resolveConversationRepo } from '../../shared/operations.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { resolveConversationScopeKey } from '../../shared/operations/session.mjs';
import { safeChannelText } from '../channel-runtime.mjs';
import { isThinClientConfig } from '../client-state.mjs';
import { APP_ONLY_META, findConfiguredRepoSlug, jsonToolResponse } from '../mcp-utils.mjs';

async function resolvePaneCallContext(db, cfg, args, extra, stateRuntime) {
  const { convId } = stateRuntime.resolveCallConversationIdentity(db, extra);
  const workspaceContext = await stateRuntime.detectWorkspaceContext(db, {
    workspacePath: args?.workspacePath || '',
    extra,
    conversationId: convId,
    allowGlobalFallback: false,
  });
  const sessionScopeKey =
    db && convId ? resolveConversationScopeKey(db, cfg, convId, { workspaceContext }) : '';
  const sessionRepo =
    db && convId ? resolveConversationRepo(db, cfg, convId, { workspaceContext }) : '';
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
  const resolvedPane = currentRepo
    ? resolveConfiguredRepoScope(cfg, {
        repo: currentRepo,
        scopeKey: currentScopeKey || '',
        allowUnconfigured: true,
      })
    : null;
  return {
    convId,
    workspaceContext,
    sessionRepo,
    sessionScopeKey,
    scopeKey: currentScopeKey,
    effectiveScopeKey: currentScopeKey || resolvedPane?.scopeKey || '',
    repo: currentRepo,
    boundRepo,
    repoMismatch,
  };
}

function resolveThinTarget(cfg, getControlClient) {
  const client = typeof getControlClient === 'function' ? getControlClient() : null;
  return { thinMode: Boolean(client) || isThinClientConfig(cfg), client };
}

export function registerPaneActions(registerUiAction, { hostAdapter, stateRuntime, getControlClient = null }) {
  const isPullOnly = hostAdapter.capabilities.dispatchTransport === 'pull-only';
  const sidebarRouteModes = isPullOnly ? undefined : ['active-pane'];

  registerUiAction(
    'ui_heartbeat',
    {
      title: 'UI Pane Heartbeat',
      description: 'App-only active pane heartbeat for pull-only and active-pane hosts.',
      inputSchema: {
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        workspacePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const cfg = loadConfig();
      const { thinMode, client } = resolveThinTarget(cfg, getControlClient);
      if (thinMode) {
        const pane = await resolvePaneCallContext(null, cfg, args, extra, stateRuntime);
        if (pane.repoMismatch) {
          return jsonToolResponse({
            ok: false,
            reason: 'repo_mismatch',
            repo: pane.repo,
            conversationId: pane.convId,
            pendingPaneCount: 0,
          });
        }
        if (!client) {
          return jsonToolResponse({
            ok: false,
            reason: 'control_offline',
            repo: pane.repo,
            conversationId: pane.convId,
            pendingPaneCount: 0,
          });
        }
        const activePanes =
          pane.convId && pane.effectiveScopeKey
            ? [{ scopeKey: pane.effectiveScopeKey, paneId: `conversation:${pane.convId}`, conversationId: pane.convId }]
            : [];
        await client.heartbeat({ activePanes });
        return jsonToolResponse({
          ok: Boolean(pane.convId && pane.effectiveScopeKey),
          repo: pane.repo,
          conversationId: pane.convId,
          pendingPaneCount: 0,
        });
      }

      const db = getSharedDb();
      const pane = await resolvePaneCallContext(db, cfg, args, extra, stateRuntime);
      const registeredRepo = stateRuntime.registerPullOnlyPaneOwner(db, cfg, {
        conversationId: pane.convId,
        workspaceContext: pane.workspaceContext,
        sessionRepo: pane.repo || pane.sessionRepo,
        sessionScopeKey: pane.scopeKey || pane.sessionScopeKey,
      });
      const targetNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const targetHostId = String(hostAdapter?.id || '').trim();
      return jsonToolResponse({
        ok: Boolean(registeredRepo),
        repo: registeredRepo || pane.repo,
        conversationId: pane.convId,
        pendingPaneCount: db.countPendingPaneDispatches({
          ...(pane.effectiveScopeKey ? { scopeKey: pane.effectiveScopeKey } : {}),
          targetNodeId,
          targetHostId,
          isControlLocal: true,
          ...(sidebarRouteModes ? { routeModes: sidebarRouteModes } : {}),
        }),
      });
    }
  );

  registerUiAction(
    'ui_claim_pending_dispatch',
    {
      title: 'UI Claim Pending Pane Dispatch',
      description: 'App-only atomic claim of the next pending pane dispatch.',
      inputSchema: {
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        workspacePath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const cfg = loadConfig();
      const { thinMode, client } = resolveThinTarget(cfg, getControlClient);
      if (thinMode) {
        const pane = await resolvePaneCallContext(null, cfg, args, extra, stateRuntime);
        if (pane.repoMismatch) {
          return jsonToolResponse({ ok: false, reason: 'repo_mismatch', dispatches: [] });
        }
        if (!pane.convId || !pane.repo || !pane.effectiveScopeKey) {
          return jsonToolResponse({
            ok: false,
            reason: !pane.convId ? 'missing_conversation' : 'missing_repo_binding',
            dispatches: [],
          });
        }
        if (!client) {
          return jsonToolResponse({ ok: false, reason: 'control_offline', dispatches: [] });
        }
        const paneId = `conversation:${pane.convId}`;
        const clientState = client.getState?.() || {};
        const centerNodeId = String(clientState.centerNodeId || '').trim();
        const localNodeId = String(clientState.localNodeId || '').trim();
        const isControlLocal = Boolean(centerNodeId && localNodeId && centerNodeId === localNodeId);
        const scopeMappings = Array.isArray(cfg?.controlClient?.scopeMappings)
          ? cfg.controlClient.scopeMappings
          : [];
        const remoteScopeKeys = isControlLocal
          ? [pane.effectiveScopeKey]
          : findRemoteScopeKeysForLocalScope({
              clusterId: String(clientState.clusterId || '').trim(),
              localScopeKey: pane.effectiveScopeKey,
              scopeMappings,
              remoteRepos: clientState?.directory?.repos || [],
            });
        let rawList = [];
        for (const remoteSk of remoteScopeKeys) {
          const claimed = await client.claimPendingDispatch({
            scopeKey: remoteSk,
            hostId: hostAdapter.id,
            conversationId: pane.convId,
            paneId,
            ...(sidebarRouteModes ? { routeModes: sidebarRouteModes } : {}),
          });
          const list = Array.isArray(claimed?.dispatches)
            ? claimed.dispatches
            : claimed?.dispatch
              ? [claimed.dispatch]
              : [];
          if (list.length > 0) {
            rawList = list;
            break;
          }
        }
        if (rawList.length === 0) {
          return jsonToolResponse({
            ok: true,
            repo: pane.repo,
            conversationId: pane.convId,
            dispatches: [],
            pendingPaneCount: 0,
          });
        }
        const localRepos = (Array.isArray(cfg?.repos) ? cfg.repos : []).map((r) => {
          if (!r || typeof r !== 'object') return r;
          const hasLocalPath = typeof r.localPath === 'string' && r.localPath.trim().length > 0;
          if (!hasLocalPath && pane.workspaceContext?.localPath) {
            const rScope = r.scopeKey || '';
            if (rScope === pane.effectiveScopeKey || (!rScope && r.repo === pane.repo)) {
              return { ...r, localPath: pane.workspaceContext.localPath };
            }
          }
          return r;
        });
        const dispatches = [];
        let mappingFailure = null;
        for (const d of rawList) {
          const prep = prepareRemoteDispatchExecution({
            dispatch: d,
            clientState,
            localNodeId,
            scopeMappings,
            localRepos,
          });
          if (!prep.ok) {
            mappingFailure = prep;
            try {
              await client.ackPendingDispatch({
                eventKey: d.eventKey,
                deliveryId: d.deliveryId,
                conversationId: pane.convId,
                hostId: hostAdapter.id,
                status: 'failed',
                success: false,
                detail: prep.detail,
              });
            } catch (ackErr) {
              console.warn('[pane] auto-ack failed on scope mapping error:', ackErr?.message || ackErr);
            }
            continue;
          }
          dispatches.push({ ...d, prompt: safeChannelText(prep.prompt || '') });
        }
        if (dispatches.length === 0 && mappingFailure) {
          return jsonToolResponse({
            ok: false,
            code: mappingFailure.code,
            reason: mappingFailure.code,
            error: mappingFailure.detail,
            repo: pane.repo,
            conversationId: pane.convId,
            dispatches: [],
            pendingPaneCount: 0,
          });
        }
        return jsonToolResponse({
          ok: true,
          repo: pane.repo,
          conversationId: pane.convId,
          dispatches,
          pendingPaneCount: 0,
        });
      }

      const db = getSharedDb();
      const pane = await resolvePaneCallContext(db, cfg, args, extra, stateRuntime);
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
      const targetNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const targetHostId = String(hostAdapter?.id || '').trim();
      const row = db.claimPendingPaneDispatch({
        scopeKey: pane.effectiveScopeKey,
        repo: pane.repo,
        conversationId: pane.convId,
        paneId: `conversation:${pane.convId}`,
        targetNodeId,
        targetHostId,
        isControlLocal: true,
        ...(sidebarRouteModes ? { routeModes: sidebarRouteModes } : {}),
      });
      const pendingPaneCount = db.countPendingPaneDispatches({
        ...(pane.effectiveScopeKey ? { scopeKey: pane.effectiveScopeKey } : {}),
        targetNodeId,
        targetHostId,
        isControlLocal: true,
        ...(sidebarRouteModes ? { routeModes: sidebarRouteModes } : {}),
      });
      if (!row) {
        return jsonToolResponse({
          ok: true,
          repo: pane.repo,
          conversationId: pane.convId,
          dispatches: [],
          pendingPaneCount,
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
        pendingPaneCount,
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
        deliveryId: z.string().optional(),
        status: z.enum(['sent', 'queued', 'started', 'unconfirmed', 'failed']).optional(),
        success: z.boolean(),
        detail: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const cfg = loadConfig();
      const { thinMode, client } = resolveThinTarget(cfg, getControlClient);
      if (thinMode) {
        const convId = stateRuntime.resolveCallConversationIdentity(null, extra).convId;
        if (!client) {
          return jsonToolResponse({
            ok: false,
            reason: 'control_offline',
            status: '',
            eventKey: args.eventKey,
            pendingPaneCount: 0,
          });
        }
        const res = await client.ackPendingDispatch({
          eventKey: args.eventKey,
          deliveryId: args.deliveryId || '',
          conversationId: convId,
          hostId: hostAdapter.id,
          ...(args.status ? { status: args.status } : {}),
          success: Boolean(args.success),
          detail: args.detail || '',
        });
        return jsonToolResponse({
          ok: Boolean(res?.ok),
          status: res?.status || '',
          eventKey: args.eventKey,
          pendingPaneCount: 0,
        });
      }

      const db = getSharedDb();
      const targetNodeId = String(db?.getClusterState?.()?.centerNodeId || '').trim();
      const targetHostId = String(hostAdapter?.id || '').trim();
      const convId = stateRuntime.resolveCallConversationIdentity(db, extra).convId;
      const result = db.settlePendingPaneDispatch({
        eventKey: args.eventKey,
        deliveryId: args.deliveryId || '',
        requireDeliveryId: true,
        conversationId: convId,
        nodeId: targetNodeId,
        hostId: targetHostId,
        ...(args.status ? { status: args.status } : {}),
        success: Boolean(args.success),
        detail: args.detail || '',
      });
      if (result) {
        syncOccupancyOnPaneAck(db.conn, result, {
          conversationId: convId,
          deliveryId: args.deliveryId || result.delivery_id || '',
        });
      }
      return jsonToolResponse({
        ok: Boolean(result),
        status: result?.status || '',
        eventKey: args.eventKey,
        pendingPaneCount: db.countPendingPaneDispatches({
          targetNodeId,
          targetHostId,
          isControlLocal: true,
          ...(sidebarRouteModes ? { routeModes: sidebarRouteModes } : {}),
        }),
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
