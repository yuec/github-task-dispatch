import { z } from 'zod';
import {
  hasControlClientPairing,
  isThinClientConfig,
} from '../../shared/cluster/discovery-config.mjs';
import {
  applyGlobalConfigPatch,
  EPHEMERAL_SESSION_CLEANUP_MODES,
  loadConfig,
  saveConfig,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { checkGhAuth } from '../../shared/github-sync.mjs';
import { stopManagedSidecarWithWait } from '../../shared/hosts/sidecar-launcher.mjs';
import {
  cleanupFinishedEphemeralSessions,
  syncEphemeralDeleteBaseline,
} from '../../shared/orchestrator.mjs';
import {
  getSidecarHealth,
  readSchemaVersion,
  readSidecarPauseState,
  readUnconfirmedDeliveries,
} from '../../shared/operations.mjs';
import { getDataDir } from '../../shared/paths.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

export function registerSidecarActions(
  registerUiAction,
  { hostAdapter, sidecarWatch, startManagedSidecar, stateRuntime }
) {
  const handleSaveGlobalConfig = async (
    args,
    extra,
    { preSavedConfig = null, savedAtMs = 0 } = {}
  ) => {
    const db = getSharedDb();
    const nowMs = savedAtMs || Date.now();
    let transitionedToThinClient = false;
    let saved = preSavedConfig;
    if (saved) {
      if (saved.controlServer?.enabled === true && hasControlClientPairing(saved)) {
        throw new Error(
          'Cannot save controlClient pairing while controlServer.enabled is true; use ui_control_pair_accept or disable controlServer first.'
        );
      }
      if (isThinClientConfig(saved) && args?.dispatchEnabled === true) {
        throw new Error(
          'Cannot enable local dispatchEnabled while configured as a Thin Client; disconnect from Control Center first.'
        );
      }
    } else {
      saved = await withConfigLock(async () => {
        transitionedToThinClient = false;
        const cfg = loadConfig();
        const wasThinClient = isThinClientConfig(cfg);
        let nextCfg = applyGlobalConfigPatch(cfg, args, { nowMs });
        if (nextCfg.controlServer?.enabled === true && hasControlClientPairing(nextCfg)) {
          throw new Error(
            'Cannot save controlClient pairing while controlServer.enabled is true; use ui_control_pair_accept or disable controlServer first.'
          );
        }
        const willBeThinClient = isThinClientConfig(nextCfg);
        if (willBeThinClient && args?.dispatchEnabled === true) {
          throw new Error(
            'Cannot enable local dispatchEnabled while configured as a Thin Client; disconnect from Control Center first.'
          );
        }
        if (!wasThinClient && willBeThinClient) {
          transitionedToThinClient = true;
          if (nextCfg.dispatchEnabled !== false) {
            nextCfg = applyGlobalConfigPatch(nextCfg, { dispatchEnabled: false }, { nowMs });
          }
        }
        return saveConfig(nextCfg);
      });
    }
    syncEphemeralDeleteBaseline(db, saved, {
      nowMs,
      cutoffMs: saved.ephemeralSessionCleanupUpdatedAt,
      includeCutoffEquality: true,
    });
    if (transitionedToThinClient) {
      try {
        await stopManagedSidecarWithWait({
          dataDir: getDataDir(),
          skipModes: ['standalone-control'],
        });
      } catch (err) {
        console.warn(
          '[sidecar] failed stopping managed Sidecar on Thin Client transition:',
          err?.message || err
        );
      }
    } else if (!isThinClientConfig(saved) && saved.dispatchEnabled === true) {
      void sidecarWatch.check();
    }
    return jsonToolResponse({ state: await stateRuntime.buildStateForCall(db, saved, extra) });
  };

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
        controlClient: z.record(z.string(), z.any()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    handleSaveGlobalConfig
  );

  registerUiAction(
    'ui_cleanup_ephemeral_sessions',
    {
      title: 'UI Cleanup Ephemeral Sessions',
      description: 'App-only preview or cleanup of finished ephemeral dispatch sessions.',
      inputSchema: {
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
        mode: z.enum(['archive', 'delete']).optional(),
        dryRun: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const nowMs = Date.now();
      const effectiveMode =
        args?.mode || (cfg.ephemeralSessionCleanup === 'delete' ? 'delete' : 'archive');
      const result = await cleanupFinishedEphemeralSessions(db, cfg, {
        nowMs,
        hostAdapter,
        repo: args?.repo || '',
        scopeKey: args?.scopeKey || '',
        mode: effectiveMode,
        dryRun: Boolean(args?.dryRun),
        maxPerTick: 200,
      });
      return jsonToolResponse({
        ...result,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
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
      if (startSidecar) {
        if (isThinClientConfig(loadConfig())) {
          throw new Error('当前处于 Thin Client 模式，禁止启动本地 Sidecar。');
        }
        await startManagedSidecar(db, true);
      }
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
