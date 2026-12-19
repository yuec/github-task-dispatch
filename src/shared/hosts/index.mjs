import { antigravityAdapter } from './adapters/antigravity-adapter.mjs';
import { opencodeAdapter } from './adapters/opencode-adapter.mjs';
import { registerHostAdapter } from './registry.mjs';

registerHostAdapter(antigravityAdapter);
registerHostAdapter(opencodeAdapter);

export { antigravityAdapter, opencodeAdapter };
export {
  HOST_CAPABILITY_ENUMS,
  HostAdapterRegistry,
  REQUIRED_BASE_METHODS,
  getDefaultHostRegistry,
  getHostAdapter,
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
  acquireManagedSidecarLock,
  computeBackoffDelayMs,
  ensureManagedSidecarRunning,
  isProcessAlive,
  readSidecarLockMetadata,
  releaseManagedSidecarLock,
  stopManagedSidecar,
} from './sidecar-launcher.mjs';
