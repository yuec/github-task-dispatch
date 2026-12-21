import { antigravityAdapter } from './adapters/antigravity-adapter.mjs';
import { codexAdapter } from './adapters/codex-adapter.mjs';
import { deepseekHarnessAdapter } from './adapters/deepseek-harness-adapter.mjs';
import { opencodeAdapter } from './adapters/opencode-adapter.mjs';
import { registerHostAdapter } from './registry.mjs';

registerHostAdapter(antigravityAdapter);
registerHostAdapter(codexAdapter);
registerHostAdapter(deepseekHarnessAdapter);
registerHostAdapter(opencodeAdapter);

export { antigravityAdapter, codexAdapter, deepseekHarnessAdapter, opencodeAdapter };
export {
  DEFAULT_HOST_ID,
  HOST_CAPABILITY_ENUMS,
  HostAdapterRegistry,
  REQUIRED_BASE_METHODS,
  getDefaultHostRegistry,
  getHostAdapter,
  getHostAdapters,
  listHostAdapters,
  registerHostAdapter,
  resolveActiveHostAdapter,
  validateHostAdapterContract,
} from './registry.mjs';
export {
  QUOTA_ERROR_RE,
  execHostCli,
  extractSessionIdFromOutput,
  isQuotaOrCapacityError,
  openInSystemBrowser,
  resolveBinary,
  validateExternalHttpUrl,
} from './cli-runtime.mjs';
export {
  DEFAULT_PLUGIN_DIR_NAME,
  PROTECTED_HOST_HOME_SEGMENTS,
  PROTECTED_HOST_SUBPATHS,
  isManagedHostPluginDataDir,
  isSafeHostDataDir,
  normalizeHostDataPath,
} from './data-dir-guard.mjs';
export {
  acquireManagedSidecarLock,
  computeBackoffDelayMs,
  ensureManagedSidecarRunning,
  isProcessAlive,
  listManagedSidecarOwners,
  readSidecarLockMetadata,
  registerManagedSidecarOwner,
  releaseManagedSidecarOwner,
  releaseManagedSidecarLock,
  setSidecarLifecyclePaused,
  setSidecarPaused,
  sidecarLifecyclePaused,
  sidecarPaused,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from './sidecar-launcher.mjs';
