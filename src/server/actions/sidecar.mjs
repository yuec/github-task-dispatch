import { z } from 'zod';
import { loadConfig, saveConfig, withConfigLock } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { checkGhAuth } from '../../shared/github-sync.mjs';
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
  registerUiAction(
    'ui_toggle_dispatch',
    {
      title: 'UI Toggle Auto Dispatch',
      description: 'App-only global auto-dispatch and polling toggle.',
      inputSchema: {
        dispatchEnabled: z.boolean().optional(),
        pollIntervalSec: z.number().optional(),
        channelPollIntervalSec: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const saved = await withConfigLock(async () => {
        const cfg = loadConfig();
        return saveConfig({
          ...cfg,
          ...(args.dispatchEnabled !== undefined ? { dispatchEnabled: args.dispatchEnabled } : {}),
          ...(args.pollIntervalSec !== undefined ? { pollIntervalSec: args.pollIntervalSec } : {}),
          ...(args.channelPollIntervalSec !== undefined
            ? { channelPollIntervalSec: args.channelPollIntervalSec }
            : {}),
        });
      });
      if (args.dispatchEnabled === true) void sidecarWatch.check();
      return jsonToolResponse({ state: await stateRuntime.buildStateForCall(db, saved, extra) });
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
      if (startSidecar) await startManagedSidecar(db, true);
      const nowMs = Date.now();
      const auth = await checkGhAuth();
      db.setKv('gh_auth_cache', { ...auth, checkedAt: nowMs }, nowMs);
      const latestCfg = loadConfig();
      const githubAccountsAuth = {};
      for (const acct of latestCfg.githubAccounts || []) {
        if (!acct?.id) continue;
        githubAccountsAuth[acct.id] = await checkGhAuth({
          db,
          cfg: latestCfg,
          accountId: acct.id,
          nowMs,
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
