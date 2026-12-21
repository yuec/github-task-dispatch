// Kept as a thin compatibility re-export for integrations that imported the
// old host-specific module path before sidecar ownership became a capability.
import { SIDECAR_BOOT_MS, watchManagedSidecar } from './managed-sidecar.mjs';

export { SIDECAR_BOOT_MS, watchManagedSidecar };
export const watchCodexSidecar = watchManagedSidecar;
