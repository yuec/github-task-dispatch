import { isolateProcessHostEnv } from './env-isolation.mjs';

export const GLOBAL_HOST_ISOLATION_SYMBOL = Symbol.for(
  'github-task-dispatch.test.global-host-isolation'
);

/**
 * Initialize process-wide host environment isolation once per process PID.
 * Reuses `isolateProcessHostEnv` from `./env-isolation.mjs` and cleans up the
 * temporary directory on `exit` only when `ownerPid === process.pid`.
 */
export function ensureGlobalHostIsolation() {
  const existing = globalThis[GLOBAL_HOST_ISOLATION_SYMBOL];
  if (existing && existing.ownerPid === process.pid) {
    return existing;
  }

  const isolation = isolateProcessHostEnv({ prefix: 'gtd-global-host-iso-' });
  const state = {
    ownerPid: process.pid,
    root: isolation.root,
    homeDir: isolation.homeDir,
    codexHome: isolation.codexHome,
    restore: isolation.restore,
  };
  globalThis[GLOBAL_HOST_ISOLATION_SYMBOL] = state;

  process.once('exit', () => {
    if (state.ownerPid !== process.pid) return;
    try {
      state.restore();
    } catch (err) {
      if (process.env.GTD_DEBUG === '1') {
        console.error('[global-host-isolation] cleanup failed:', err?.message || err);
      }
    }
  });

  return state;
}

export const globalHostIsolation = ensureGlobalHostIsolation();
