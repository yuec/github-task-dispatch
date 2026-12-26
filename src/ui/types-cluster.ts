export type ControlConnectionState = 'online' | 'control_offline';

export interface HostRuntimeCapabilities {
  dispatchTransport?: 'cli-session' | 'pull-only' | string;
  livenessProbe?: string;
  uiSurface?: string;
  lifecycleHooks?: string;
  sidecarHost?: string;
  sidecarControl?: string;
  receiptProbe?: string;
  replyRelay?: string;
  sessionCleanup?: string;
}

export interface HostRuntimeItem {
  nodeId: string;
  hostId: string;
  displayName?: string;
  dispatchTransport?: 'cli-session' | 'pull-only' | string;
  uiSurface?: string;
  sidecarControl?: string;
  pid?: number;
  runtimeAvailable?: boolean;
  capabilities?: HostRuntimeCapabilities;
  lastHeartbeatAt?: number;
  ttlMs?: number;
  status?: 'online' | 'offline' | string;
  online?: boolean;
}

export interface ClusterDiagnosticItem {
  code: string;
  iface?: string;
  family?: string;
  message?: string;
  guidance?: string;
  tsMs?: number;
}

export interface HostTargetOption {
  value: string;
  nodeId: string;
  hostId: string;
  label: string;
  online: boolean;
  dispatchTransport: 'cli-session' | 'pull-only' | string;
  readonly?: boolean;
  isLocalFallback?: boolean;
}

export interface ControlClientConfig {
  discoveryMode?: 'lan' | 'manual' | 'disabled' | string;
  manualUrl?: string;
  expectedPubKeyFp?: string;
  registryUrl?: string;
}

export interface ControlServerConfig {
  enabled: boolean;
  host?: string;
  port?: number;
  displayName?: string;
}

export interface ControlRuntimeSummary {
  listening: boolean;
  url: string;
  host: string;
  port: number;
  pid: number | null;
  mode: string;
  nodeId: string;
  instanceBootId: string;
  pubKeyFp: string;
  displayName: string;
  lastError: string;
  startedAt?: number;
  updatedAt?: number;
}

export interface PairedPeerItem {
  nodeId: string;
  pubKeyFp: string;
  displayName: string;
  locality: string;
  pairedAt: number;
  revokedAt: number | null;
}
