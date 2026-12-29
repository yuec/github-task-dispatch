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

export type ClusterRole = 'center' | 'fenced_standby' | 'split_brain_conflict' | string;

export interface ClusterConflictSummary {
  reason?: string;
  source?: string;
  localNodeId?: string;
  remoteNodeId?: string;
  localCenterNodeId?: string;
  remoteCenterNodeId?: string;
  localClusterId?: string;
  remoteClusterId?: string;
  localBootId?: string;
  remoteBootId?: string;
  localEpoch?: number;
  remoteEpoch?: number;
  maxKnownEpoch?: number;
  detectedAt?: number;
  httpsPort?: number;
  localPubKeyFpPrefix?: string;
  remotePubKeyFpPrefix?: string;
}

export interface ScopeMappingItem {
  clusterId: string;
  remoteScopeKey: string;
  localScopeKey: string;
}

export interface LocalRepoProjection {
  scopeKey: string;
  gitHost: string;
  repo: string;
  accountId: string;
  enabled: boolean;
  hasLocalPath: boolean;
  hasGithubAccount: boolean;
}

export interface ClusterGuardState {
  clusterId?: string;
  clusterRole?: ClusterRole;
  maxKnownEpoch?: number;
  fencedReason?: string;
  conflict?: ClusterConflictSummary | null;
  fencedAt?: number | null;
  localRepos?: LocalRepoProjection[];
}

export interface ControlClientConfig {
  discoveryMode?: 'lan' | 'manual' | 'disabled' | string;
  manualUrl?: string;
  expectedPubKeyFp?: string;
  registryUrl?: string;
  remoteDispatchEnabled?: boolean;
  scopeMappings?: ScopeMappingItem[];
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

export interface HostAdapterCapabilities {
  dispatchTransport: 'cli-session' | 'pull-only';
  livenessProbe: 'api' | 'none';
  uiSurface: 'mcp-apps-sidebar' | 'native-sidebar' | 'external-or-none';
  lifecycleHooks: 'native-hook' | 'none';
  sidecarHost: 'native-sidecar' | 'managed-child';
  sidecarControl: 'native' | 'panel-managed' | 'external-managed';
  receiptProbe: 'api' | 'none';
  replyRelay: 'bridge-event' | 'none';
  sessionCleanup?: 'archive-and-delete' | 'archive-only' | 'none';
}

export interface HostAdapterInfo {
  id: string;
  name: string;
  capabilities: HostAdapterCapabilities;
}

export interface HostRuntimeStatus {
  id: string;
  label: string;
  bin: string;
  found: boolean;
  source?: string;
}

export interface PendingRebindRecord {
  subscriptionId: string;
  memberId: string;
  scopeKey: string;
  targetNodeId: string;
  targetHostId: string;
  targetConversationId: string;
  windowMode: 'ephemeral' | 'bound' | 'unbind' | string;
  model?: string;
  fallbackModels?: string[];
  requestedByNodeId?: string;
  requestedByHostId?: string;
  requestedAtMs: number;
  revision: number;
  reason: string;
}
