import { z } from 'zod';
import {
  applyGlobalConfigPatch,
  EPHEMERAL_SESSION_CLEANUP_MODES,
  loadConfig,
  saveConfig,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { checkGhAuth } from '../../shared/github-sync.mjs';
import { syncEphemeralDeleteBaseline } from '../../shared/orchestrator.mjs';
import {
  getSidecarHealth,
  readSchemaVersion,
  readSidecarPauseState,
  readUnconfirmedDeliveries,
} from '../../shared/operations.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

export function registerSidecarActions(
  registerUiAction,
  { sidecarWatch, startManagedSidecar, stateRuntime }
) {
  const handleSaveGlobalConfig = async (args, extra) => {
    const db = getSharedDb();
    const nowMs = Date.now();
    const saved = await withConfigLock(async () => {
      const cfg = loadConfig();
      return saveConfig(applyGlobalConfigPatch(cfg, args, { nowMs }));
    });
    syncEphemeralDeleteBaseline(db, saved, {
      nowMs,
      cutoffMs: saved.ephemeralSessionCleanupUpdatedAt,
      includeCutoffEquality: true,
    });
    if (args.dispatchEnabled === true) void sidecarWatch.check();
    return jsonToolResponse({ state: await stateRuntime.buildStateForCall(db, saved, extra) });
  };

  registerUiAction(
    'ui_toggle_dispatch',
    {
      title: 'UI Toggle Auto Dispatch',
      description: 'App-only global auto-dispatch and polling toggle.',
      inputSchema: {
        dispatchEnabled: z.boolean().optional(),
        pollIntervalSec: z.number().optional(),
        channelPollIntervalSec: z.number().optional(),
        ephemeralSessionCleanup: z.enum(EPHEMERAL_SESSION_CLEANUP_MODES).optional(),
      },
      _meta: APP_ONLY_META,
    },
    handleSaveGlobalConfig
  );

  registerUiAction(
    'ui_save_config',
    {
      title: 'UI Save Global Config',
      description: 'App-only global configuration persistence.',
      inputSchema: {
        dispatchEnabled: z.boolean().optional(),
        strictPriorityBarrier: z.boolean().optional(),
        pollIntervalSec: z.number().optional(),
        channelPollIntervalSec: z.number().optional(),
        defaultModel: z.string().optional(),
        defaultFallbackModels: z.array(z.string()).optional(),
        notifyDesktop: z.boolean().optional(),
        defaultOccupancyTtlMin: z.number().optional(),
        ephemeralSessionCleanup: z.enum(EPHEMERAL_SESSION_CLEANUP_MODES).optional(),
      },
      _meta: APP_ONLY_META,
    },
    handleSaveGlobalConfig
  );

  registerUiAction(
    'ui_check_health',
    {
      title: 'UI Check Runtime Health',
      description: 'Check GitHub auth and Sidecar health, optionally starting the panel-managed Sidecar on request.',
      inputSchema: { startSidecar: z.boolean().optional() },
      _meta: APP_ONLY_META,
    },
    async ({ startSidecar }, extra) => {
      const db = getSharedDb();
      if (startSidecar) await startManagedSidecar(db, true);
      const nowMs = Date.now();
      const auth = await checkGhAuth({ db, nowMs, force: true });
      const latestCfg = loadConfig();
      const githubAccountsAuth = {};
      for (const acct of latestCfg.githubAccounts || []) {
        if (!acct?.id) continue;
        githubAccountsAuth[acct.id] = await checkGhAuth({
          db,
          cfg: latestCfg,
          accountId: acct.id,
          nowMs,
          force: true,
        });
      }
      const sidecar = getSidecarHealth(db, { cfg: latestCfg });
      const conversationTitles = await stateRuntime.resolveConversationTitles(db);
      return jsonToolResponse({
        schemaVersion: readSchemaVersion(db),
        sidecar,
        sidecarPause: readSidecarPauseState(db),
        unconfirmedDeliveries: readUnconfirmedDeliveries(db),
        auth,
        githubAccountsAuth,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra, { conversationTitles }),
      });
    }
  );
}
