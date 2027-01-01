export type RouteMode = 'pool' | 'per-role' | 'ephemeral' | 'active-pane' | 'notify-only';
export type RoleKind = 'control' | 'planner' | 'sensor' | 'worker' | 'judge' | 'custom';
export type EphemeralSessionCleanupMode = 'archive' | 'keep' | 'delete';
import type { ClusterConflictSummary, ClusterDiagnosticItem, ClusterRole, ControlClientConfig, ControlConnectionState, ControlRuntimeSummary, ControlServerConfig, HostAdapterCapabilities, HostAdapterInfo, HostRuntimeItem, HostRuntimeStatus, LocalRepoProjection, PendingRebindRecord, ScopeMappingItem } from './types-cluster';
import type { PendingQuickReplyThread } from '@/lib/boss-todos';
import type { EphemeralReceipt, EphemeralSpecialistProjection, RoleLifecycle, SpecialistConfig } from './types-ephemeral';
import type { ApprovalMode, RepoApprovalStateView } from './types/approval-mode';
export type { ApprovalMode, RepoApprovalStateView, SingleAccountReason } from './types/approval-mode';
export type * from './types-ephemeral';
export type { PendingQuickReplyThread };
export type { ClusterConflictSummary, ClusterDiagnosticItem, ClusterGuardState, ClusterRole, ControlClientConfig, ControlConnectionState, ControlRuntimeSummary, ControlServerConfig, HostAdapterCapabilities, HostAdapterInfo, HostRuntimeItem, HostRuntimeStatus, HostTargetOption, LocalRepoProjection, PairedPeerItem, PendingRebindRecord, ScopeMappingItem } from './types-cluster';

export interface PoolMemberConfig {
  memberId: string;
  unit: string;
  windowMode?: 'ephemeral' | 'bound';
  conversationId: string;
  model: string;
  fallbackModels: string[];
  modelFamily: string;
  capabilities: string[];
  maxConcurrent: number;
  enabled: boolean;
  githubAccountId?: string;
  nodeId?: string; hostId?: string;
  windowBound?: boolean; boundNodeId?: string; boundHostId?: string;
}

export interface SubscriptionRulesConfig {
  itemKinds: Array<'issue' | 'pr'>;
  matchAllOpen?: boolean;
  allLabels: string[];
  anyLabels: string[];
  excludeLabels: string[];
  wakeAgentIds: string[];
  watchMentions: string[];
  allowSelfWakeMarkers: boolean;
  respectLeases: boolean;
  bestOf2Enabled: boolean;
  bestOf2Slots: string[];
  assignees?: string[];
  unassignedOnly?: boolean;
  claimReadback?: boolean;
  maxRework?: number;
}

export interface HumanChannelConfig {
  enabled: boolean;
  provider: string;
  accountId: string;
  channelId: string;
  channelName: string;
  triggerMode: 'mention' | 'keyword' | 'all';
  triggerKeywords: string[];
  notifyOnEscalation: boolean;
  ackReaction?: boolean;
  maxAutomatedHops: number;
}

export interface ChannelTarget {
  id: string;
  name: string;
  kind: string;
  isMember: boolean;
  userId?: string;
  memberCount?: number;
  occupiedByRepo?: string;
  occupiedBySubscriptionId?: string;
}

export interface ChannelAccountConfig {
  id: string;
  provider: string;
  label: string;
  appId?: string;
  workspaceId: string;
  workspaceName: string;
  accountId: string;
  botId: string;
  accountName: string;
  installerUserId?: string;
  scopes: string[];
  avatarUrl?: string;
  tokenMask: string;
  transportMode?: 'polling' | 'socket';
  hasAppToken?: boolean;
  appTokenMask?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelCredentialField {
  key: string;
  label: string;
  type: 'text' | 'password';
  required?: boolean;
  placeholder?: string;
  helpText?: string;
}

export interface ChannelOnboardingMeta {
  appFactorySupported?: boolean;
  configTokensUrl?: string;
  createAppLabel: string;
  createAppUrl: string;
  socketCreateAppUrl?: string;
  requiredBotScopes: string[];
  appLevelScopes?: string[];
  socketBotEvents?: string[];
  steps: string[];
  socketSteps?: string[];
}

export interface SlackWorkspaceFactorySummary {
  workspaceName?: string;
  configured: boolean;
  hasRefreshToken: boolean;
  refreshTokenMask: string;
  tokenMask: string;
  teamId: string;
  userId: string;
  expiresAt: number;
  oauthRedirectUri: string;
  authError: { code?: string; message?: string; updatedAt?: number } | null;
  updatedAt: number;
}

export interface SlackAppFactorySummary extends SlackWorkspaceFactorySummary {
  workspaces?: SlackWorkspaceFactorySummary[];
}

export interface SlackScopeGap {
  missing: string[];
  uses: string[];
}

export interface SlackUserAuthMeta {
  authorized: boolean;
  userId: string;
  userName?: string;
  displayName: string;
  teamId: string;
  teamName?: string;
  scopes: string[];
  appId?: string;
  updatedAt?: number;
}

export interface SlackOAuthStatus {
  status: 'idle' | 'waiting' | 'exchanging' | 'succeeded' | 'failed' | 'expired' | 'cancelled' | string;
  authKind?: 'bot' | 'user';
  subscriptionId?: string;
  teamId?: string;
  appId: string;
  botName: string;
  label: string;
  socketMode: boolean;
  authorizeUrl: string;
  redirectUri: string;
  localCallbackUrl: string;
  port: number;
  error: string;
  accountRecordId: string;
  existingAccountRecordId?: string;
  accountName: string;
  workspaceName: string;
  userId?: string;
  displayName?: string;
  expiresAt: number;
  updatedAt: number;
}

export interface ChannelProviderMeta {
  id: string;
  name: string;
  status: string;
  description: string;
  capabilities: {
    inbound: boolean;
    outbound: boolean;
    threads: boolean;
    mentions: boolean;
    channelDiscovery: boolean;
    attachments?: boolean;
    reactions?: boolean;
  };
  credentialFields: ChannelCredentialField[];
  onboarding?: ChannelOnboardingMeta | null;
}

export interface ChannelRuntimeStatus {
  accountId: string;
  provider: string;
  transportMode: 'polling' | 'socket';
  status: string;
  lastError: string;
  connectedAt: number;
  lastEventAt: number;
  nextRetryAt: number;
  retryCount: number;
  subscriptionIds: string[];
  updatedAt: number;
}

export interface ChannelCursorInfo {
  subscription_id: string;
  provider: string;
  channel_id: string;
  cursor: string;
  last_poll_at: number;
  last_error: string;
  updated_at: number;
}

export interface ChannelInboxItem {
  id: number;
  event_key: string;
  subscription_id: string;
  provider: string;
  channel_id: string;
  message_id: string;
  thread_id: string;
  sender_id: string;
  sender_name: string;
  text_preview: string;
  matched_reason: string;
  status: 'pending' | 'waiting_target' | 'claimed' | 'sent' | 'failed' | 'dismissed' | string;
  retry_count: number;
  max_retries: number;
  next_retry_at: number;
  last_error: string;
  ack_reacted: boolean;
  created_at: number;
  updated_at: number;
}

export interface ChannelInboxSummary {
  pendingCount: number;
  waitingTargetCount: number;
  failedCount: number;
  blockedHopCount?: number;
  items: ChannelInboxItem[];
}

export interface SubscriptionConfig {
  id: string;
  scopeKey?: string;
  gitHost?: string;
  accountId?: string;
  repo: string;
  name: string;
  description?: string;
  unit: string;
  role: RoleKind;
  enabled: boolean;
  routeMode: RouteMode;
  conversationId: string;
  maxConcurrent: number;
  model: string;
  fallbackModels: string[];
  playbookPath: string;
  promptTemplate: string;
  cooldownSec: number;
  rules: SubscriptionRulesConfig;
  poolMembers: PoolMemberConfig[];
  humanChannel?: HumanChannelConfig;
  githubAccountId?: string;
  nodeId?: string; hostId?: string;
  windowBound?: boolean; boundNodeId?: string; boundHostId?: string;
  lifecycle?: RoleLifecycle; specialist?: SpecialistConfig; isTemplate?: boolean;
}

export interface RepoGithubProjectConfig {
  enabled: boolean;
  number: number;
  projectId: string;
  url: string;
  title: string;
  statusFieldId: string;
  priorityFieldId: string;
  statusOptionIds: Record<string, string>;
  priorityOptionIds: Record<string, string>;
  mode: 'factory-v3' | 'simple' | '';
}

export interface RepoConfig {
  id: string;
  scopeKey?: string;
  gitHost?: string;
  accountId?: string;
  repo: string;
  alias: string;
  localPath: string;
  enabled: boolean;
  factoryConfigPath: string;
  allowSelfWakeMarkers: boolean;
  strictPriorityBarrier?: boolean;
  githubAccountId?: string;
  githubProject?: RepoGithubProjectConfig;
  approvalMode?: ApprovalMode; autoMergeAllowSingleAccount?: boolean;
}

export type GithubAccountSource = 'gh-cli' | 'token';

export interface GithubAccountConfig {
  id: string;
  label: string;
  login: string;
  host: string;
  source: GithubAccountSource;
  createdAt?: number;
  updatedAt?: number;
}

export interface GithubAccountAuthEntry {
  ok: boolean;
  login: string;
  name?: string;
  error: string;
  code?: string;
  accountId?: string;
  checkedAt?: number;
}

export interface DiscoveredGhAccount {
  host: string;
  login: string;
  active?: boolean;
  source: 'gh-cli';
  scopes?: string[];
  registeredAccountId?: string;
}

export interface IdentityMismatchEntry {
  scopeKey?: string;
  gitHost?: string;
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  actionType: 'factory_lease' | 'pr_author' | 'judge_review' | 'judge_comment' | string;
  entityUid: string;
  slot?: string;
  unit?: string;
  role?: string;
  subscriptionId?: string;
  accountId: string;
  expectedLogin: string;
  actualLogin: string;
  linkedIssueNumbers?: number[];
  dedupKey: string;
  message?: string;
  detectedAt?: number;
  blocked?: boolean;
}

export interface DispatcherConfig {
  version: number;
  dispatchEnabled: boolean;
  strictPriorityBarrier?: boolean;
  pollIntervalSec: number;
  channelPollIntervalSec?: number;
  defaultModel: string;
  defaultFallbackModels: string[];
  notifyDesktop: boolean;
  defaultOccupancyTtlMin: number;
  ephemeralSessionCleanup?: EphemeralSessionCleanupMode;
  ephemeralSessionCleanupUpdatedAt?: number;
  repos: RepoConfig[];
  subscriptions: SubscriptionConfig[];
  githubAccounts?: GithubAccountConfig[];
  channelAccounts?: ChannelAccountConfig[];
  controlServer?: ControlServerConfig;
  controlClient?: ControlClientConfig;
  channelFactoryMeta?: {
    slack?: {
      oauthRedirectUri?: string;
    };
  };
}

export interface LeaseRecord {
  issue?: number;
  slot?: string;
  unit?: string;
  machine?: string;
  model?: string;
  nonce?: string;
  acquiredAt?: string;
  expiresAt?: string;
  status?: string;
}

export type DependencyState = 'ready' | 'blocked' | 'cycle';

export interface BlockedByRef {
  repo?: string;
  number: number;
  title?: string;
  state?: string;
  stage?: string;
  htmlUrl?: string;
}

export interface TaskItem {
  scope_key?: string;
  scopeKey?: string;
  repo: string;
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  body: string;
  state: string;
  is_draft: boolean;
  is_merged: boolean;
  author_login: string;
  html_url: string;
  labels: string[];
  assignees?: string[];
  stage: string;
  priority: string;
  priority_rank: number;
  track: string;
  is_best_of_2: boolean;
  has_winner: boolean;
  has_human_override: boolean;
  active_leases: Record<string, LeaseRecord>;
  dependencyState?: DependencyState;
  blockedByOpen?: BlockedByRef[];
  cyclePeers?: number[];
  humanGateEnteredAt?: number;
  blockedEnteredAt?: number;
  lastHumanReplyAt?: number;
  updated_at_iso: string;
  updated_at_ms: number;
}

export interface TaskEvent {
  repo: string;
  number: number;
  event_uid: string;
  event_type: string;
  author_login: string;
  is_bot: boolean;
  review_state: string;
  body: string;
  created_at_iso: string;
  created_at_ms: number;
}

export interface OccupancyItem {
  scope_key?: string;
  scopeKey?: string;
  member_id: string;
  subscription_id: string;
  repo: string;
  number: number;
  slot: string;
  conversation_id: string;
  unit: string;
  acquired_at: number;
  expires_at: number;
  status: string;
}

export interface DispatchLogItem {
  scope_key?: string;
  scopeKey?: string;
  id: number;
  event_key: string;
  subscription_id: string;
  repo: string;
  number: number;
  unit: string;
  slot: string;
  route_mode: string;
  target_conversation_id: string;
  model_requested: string;
  model_used: string;
  fallback_attempts: Array<{ model: string; ok: boolean; error?: string }>;
  rule_reason: string;
  status: string;
  detail: string;
  prompt_preview: string;
  retry_count: number;
  created_at: number;
  updated_at: number;
}

export interface WorkspaceContext {
  localPath: string;
  gitHost?: string;
  scopeKey?: string;
  repo: string;
  hasFactoryConfig: boolean;
  factoryConfigPath: string;
}

export interface SidecarHealth {
  running: boolean;
  status: string;
  pauseReason?: 'manual' | 'lifecycle';
  lastTickAt: number;
  lastError: string;
  updatedAt: number;
  stale: boolean;
}

export interface ChannelAttachmentItem {
  id: string;
  name: string;
  title?: string;
  mimeType: string;
  filetype?: string;
  size: number;
  isImage: boolean;
}

export interface ChannelLinkedTaskMeta {
  repo: string;
  number: number;
  kind: 'issue' | 'pr' | string;
  title: string;
  state: string;
}

export interface ChannelReplyTarget {
  messageId: string;
  senderName: string;
  textPreview: string;
  issueNumber?: number;
  repo?: string;
}

export interface ChannelMessageReplyTo {
  messageId: string;
  senderName: string;
  textPreview: string;
  issueNumber?: number;
}

export interface ChannelMessageItem {
  subscription_id: string;
  provider: string;
  channel_id: string;
  message_id: string;
  thread_id: string;
  sender_id: string;
  sender_name: string;
  senderAvatarDataUrl?: string;
  bot_id: string;
  is_bot: boolean;
  isSelfBot: boolean;
  direction: 'inbound' | 'outbound' | string;
  text: string;
  created_at_ms: number;
  replyCount: number;
  latestReplyAtMs: number;
  linkedTask: ChannelLinkedTaskMeta | null;
  inboxStatus: string;
  inboxId: number | null;
  inboxError: string;
  attachments: ChannelAttachmentItem[];
  quickReplies?: string[];
  source?: string; noDecision?: boolean;
  issueNumber?: number;
  targetIssueNumber?: number;
  replyToMessageId?: string;
  replyTo?: ChannelMessageReplyTo | null;
  raw?: {
    source?: string; noDecision?: boolean;
    quickReplies?: string[];
    issueNumber?: number;
    targetIssueNumber?: number;
    replyToMessageId?: string;
    repo?: string;
  };
}

export interface ChannelUserItem {
  id: string;
  name: string;
  displayName: string;
  realName: string;
  botId?: string;
  isSelfBot?: boolean;
  avatarDataUrl?: string;
  isBot: boolean;
}

export interface TaskChannelThreadItem {
  scope_key?: string;
  scopeKey?: string;
  repo: string;
  number: number;
  subscription_id: string;
  provider: string;
  channel_id: string;
  thread_id: string;
  created_at: number;
  updated_at: number;
}

export interface ChannelAttachmentPreview {
  loading?: boolean;
  loaded?: boolean;
  fileId: string;
  name?: string;
  mimeType?: string;
  size?: number;
  isImage?: boolean;
  localPath?: string;
  inlineImage?: boolean;
  dataUrl?: string;
  tooLarge?: boolean;
  missingScope?: boolean;
  error?: string;
}

export interface PendingOutgoingFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  isImage: boolean;
  previewUrl?: string;
  base64: string;
}

export interface BindEventRecord {
  subscriptionId: string;
  memberId?: string;
  conversationId?: string;
  windowMode?: string;
  noop?: boolean;
  boundAt: number;
}

export interface BindingWaitState {
  subscriptionId: string;
  memberId: string;
  unitLabel: string;
  prevConvId: string;
  startedAt: number;
}

export interface BindWindowTarget {
  subscriptionId: string;
  memberId: string;
  label: string;
  role?: RoleKind;
  routeMode?: RouteMode;
  nodeId?: string;
  hostId?: string;
  boundNodeId?: string;
  boundHostId?: string;
  model?: string;
  fallbackModels?: string[];
  currentMode: 'bound' | 'ephemeral' | 'other';
  currentConvId: string;
  windowBound?: boolean;
}

export interface RepoLabelInfo {
  name: string;
  color: string;
  description: string;
}

export interface LabelSyncResult {
  repo: string;
  dryRun?: boolean;
  existingCount?: number;
  desiredCount?: number;
  skippedExisting?: string[];
  created?: string[];
  failed?: Array<{ name: string; error: string }>;
  syncedCount?: number;
  failedCount?: number;
}

export interface FactoryConfigDriftInfo {
  scopeKey?: string;
  gitHost?: string;
  accountId?: string;
  repo?: string;
  lastImportedHash?: string;
  latestHash?: string;
  latestSource?: string;
  hasUpdate?: boolean;
  dismissedHash?: string;
  lastImportedAt?: number;
  lastCheckedAt?: number;
}

export interface IdentifiedSessionInfo {
  nonce: string;
  conversationId: string;
  repo?: string;
  localPath?: string;
  hasFactoryConfig?: boolean;
  factoryConfigPath?: string;
  identifiedAt: number;
}

export type PipelineStepState = 'done' | 'active' | 'pending' | 'blocked';

export interface TaskPipelineStep {
  key: string;
  label: string;
  state: PipelineStepState;
}

export interface TaskPipelineProgress {
  stepIndex: number;
  totalSteps: number;
  currentStage: string;
  stageLabel: string;
  isBlocked: boolean;
  steps: TaskPipelineStep[];
}

export type AgentRuntimeStatus = 'busy' | 'stalled' | 'idle' | 'unbound' | 'disabled';

export type TaskLivenessState = 'running' | 'idle_grace' | 'stalled' | 'unknown';

export interface AgentActiveTask {
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  htmlUrl: string;
  stage: string;
  priority: string;
  assignees?: string[];
  slot: string;
  unit?: string;
  memberId?: string;
  conversationId?: string;
  acquiredAt: number;
  expiresAt: number;
  source?: 'occupancy' | 'github_lease';
  liveness?: TaskLivenessState;
  isStalled?: boolean;
  conversationRunState?: string;
  lastActiveAt?: number;
  inactiveSinceAt?: number;
  dependencyState?: DependencyState;
  blockedByOpen?: BlockedByRef[];
  cyclePeers?: number[];
  progress: TaskPipelineProgress;
}

export interface AgentPendingTask {
  number: number;
  kind: 'issue' | 'pr';
  title: string;
  htmlUrl: string;
  stage: string;
  priority: string;
  priorityRank: number;
  assignees?: string[];
  queuedBusy: boolean;
  updatedAtMs: number;
  dependencyState?: DependencyState;
  blockedByOpen?: BlockedByRef[];
  cyclePeers?: number[];
  progress: TaskPipelineProgress;
}

export interface PoolMemberRuntimeState {
  memberId: string;
  unit: string;
  windowMode: 'ephemeral' | 'bound';
  conversationId: string;
  windowBound?: boolean; boundNodeId?: string; boundHostId?: string;
  model: string;
  modelFamily: string;
  capabilities: string[];
  maxConcurrent: number;
  enabled: boolean;
  status: AgentRuntimeStatus;
  conversationRunState?: string;
  lastActiveAt?: number;
  isStalled?: boolean;
  stalledCount?: number;
  activeTasks: AgentActiveTask[];
}

export interface AgentRoleState {
  subscriptionId: string;
  repo: string;
  unit: string;
  name: string;
  role: RoleKind;
  routeMode: RouteMode;
  enabled: boolean;
  model: string;
  conversationId: string;
  windowBound?: boolean; boundNodeId?: string; boundHostId?: string;
  maxConcurrent: number;
  status: AgentRuntimeStatus;
  conversationRunState?: string;
  isConversationActive?: boolean;
  lastActiveAt?: number;
  isStalled?: boolean;
  stalledCount?: number;
  claimedInboxCount?: number;
  busyCount: number;
  idleCount: number;
  readyCount: number;
  totalMembers: number;
  memberStates: PoolMemberRuntimeState[];
  activeTasks: AgentActiveTask[];
  pendingTasks: AgentPendingTask[];
  pendingInboxCount: number;
  pendingCount: number;
}

export interface RepoSyncSummary {
  githubLastPollAt: number;
  sidecarLastTickAt: number;
  sidecarRunning: boolean;
  channelLastPollAt: number;
  activeAgentCount: number;
  totalAgentCount: number;
}

export interface AppState {
  version: string;
  config: DispatcherConfig;
  configuredScopeKeys?: string[];
  currentConversationId: string;
  workspaceContext: WorkspaceContext | null;
  sessionRepo?: string;
  sessionScopeKey?: string;
  identifiedSession?: IdentifiedSessionInfo | null;
  factoryConfigDrift?: Record<string, FactoryConfigDriftInfo>;
  conversationTitles?: Record<string, string>;
  lastBindEvent?: BindEventRecord | null;
  channelProviders?: ChannelProviderMeta[];
  channelAccountAvatars?: Record<string, string>;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelInboxSummary?: ChannelInboxSummary;
  channelInboxItems?: ChannelInboxItem[];
  channelPreview?: {
    repo: string;
    subscriptionId: string;
    accountId: string;
    channelId: string;
    sender: string;
    text: string;
    isReply: boolean;
    createdAtMs: number;
  } | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  taskChannelThreads?: TaskChannelThreadItem[];
  pendingQuickReplyThreads?: PendingQuickReplyThread[];
  channelAppFactory?: {
    slack?: SlackAppFactorySummary;
  };
  channelUserAuth?: {
    slack?: Record<string, SlackUserAuthMeta>;
  };
  channelOAuthStatus?: SlackOAuthStatus | null;
  sidecar: SidecarHealth;
  schemaVersion?: number;
  sidecarPause?: { paused: boolean; lifecyclePaused: boolean };
  unconfirmedDeliveries?: number;
  auth: { ok: boolean; login: string; error: string };
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  identityMismatches?: Record<string, Record<string, IdentityMismatchEntry>>;
  hostInfo?: HostAdapterInfo;
  toolchain: {
    gh: { bin: string; found: boolean };
    git: { bin: string; found: boolean };
    agentapi: { bin: string; found: boolean; source?: string };
    hostRuntime?: HostRuntimeStatus;
  };
  syncStates: Record<string, { repo: string; last_poll_at: number; last_error: string }>;
  tasks: TaskItem[]; tasksTruncated?: boolean;
  occupancies: OccupancyItem[]; stageSummary?: Record<string, number>;
  dispatchLogs: DispatchLogItem[];
  pendingPaneCount?: number;
  agentStates?: Record<string, AgentRoleState[]>;
  pendingRebinds?: PendingRebindRecord[];
  ephemeralSpecialists?: EphemeralSpecialistProjection[]; ephemeralReceipts?: EphemeralReceipt[];
  syncSummary?: Record<string, RepoSyncSummary>;
  dependencySummary?: Record<string, unknown>;
  localConversations?: unknown[];
  initialFocus?: { repo?: string; scopeKey?: string; subscriptionId?: string; view?: string };
  controlMode?: string; connectionState?: ControlConnectionState; readonlySnapshot?: boolean; controlOnline?: boolean;
  controlServer?: ControlServerConfig; controlRuntime?: ControlRuntimeSummary | null; pairedPeersCount?: number;
  lastSyncedAt?: number; offlineReason?: string; localNodeId?: string; centerNodeId?: string; centerHostId?: string; controlNodeId?: string; controlEpoch?: number;
  clusterId?: string; clusterRole?: ClusterRole; maxKnownEpoch?: number; fencedReason?: string; conflict?: ClusterConflictSummary | null; fencedAt?: number | null; localRepos?: LocalRepoProjection[];
  activeScopeKey?: string; scopeKey?: string; scope?: { scopeKey?: string } | null; scopeResyncing?: boolean; scopeError?: string; directoryHash?: string;
  hostRuntimes?: HostRuntimeItem[]; availableHostAdapters?: HostAdapterInfo[];
  networkDiagnostics?: ClusterDiagnosticItem[]; discoveryDiagnostics?: ClusterDiagnosticItem[];
  repoApprovalStates?: Record<string, RepoApprovalStateView>;
}

export type BusinessFlowReceiptState = 'verified' | 'failed' | 'stale' | 'unverified';
export type BusinessFlowImpactChange = 'add' | 'modify' | 'remove' | 'conflict';
export type BusinessFlowNodeType = 'action' | 'decision' | 'wait' | 'outcome';

export interface BusinessFlowScenario { id: string; title: string; given: string; when: string; then: string; }
export type BusinessFlowActor = string | { id: string; label?: string; name?: string; description?: string };
export interface BusinessFlowNode {
  id: string; type: BusinessFlowNodeType; label: string; actor: string;
  description?: string; rules?: string[]; scenarios?: BusinessFlowScenario[];
}
export interface BusinessFlowEdge { id: string; from: string; to: string; condition?: string; }
export interface BusinessFlowSpec {
  version: number; id: string; title: string; goal: string; status: 'draft' | 'confirmed';
  actors: BusinessFlowActor[]; nodes: BusinessFlowNode[]; edges: BusinessFlowEdge[];
}
export interface BusinessFlowNodeEval {
  nodeId: string; status: BusinessFlowReceiptState; reason: string; isStale: boolean; hasFailed: boolean;
  scenarioCount: number; passedCount: number; failedCount: number; unverifiedCount: number;
  scenarios: Array<{ id: string; title: string; status: 'passed' | 'failed' | 'unverified'; message?: string; evidence?: string }>;
}
export interface BusinessFlowReceiptEvaluation {
  flowId: string; status: BusinessFlowReceiptState; isStale: boolean; hasFailed: boolean;
  currentCommitSha: string | null; receiptCommitSha: string | null;
  counts: { verified: number; failed: number; stale: number; unverified: number; totalNodes: number };
  nodes: Record<string, BusinessFlowNodeEval>; nodeList: BusinessFlowNodeEval[];
}
export interface BusinessFlowImpactItemRef {
  sourceKey: string; kind: 'issue' | 'pr'; number: number; title: string;
  stage?: string; priority?: string; htmlUrl?: string; change: BusinessFlowImpactChange; note?: string;
}
export interface BusinessFlowHighlightInfo {
  change: BusinessFlowImpactChange; conflict: boolean; sources: string[]; items: BusinessFlowImpactItemRef[];
}
export interface BusinessFlowInFlightSummary {
  hasInFlight: boolean; hasConflicts: boolean;
  counts: { add: number; modify: number; remove: number; conflict: number };
  nodes: Record<string, BusinessFlowHighlightInfo>; edges: Record<string, BusinessFlowHighlightInfo>;
  virtualAddedNodes: Array<{ id: string; change: BusinessFlowImpactChange; conflict: boolean; note: string; items: BusinessFlowImpactItemRef[] }>;
  relatedItems: Array<{ kind: 'issue' | 'pr'; number: number; title: string; stage?: string; priority?: string; htmlUrl?: string; changes: Array<{ targetType: 'node' | 'edge'; targetId: string; change: BusinessFlowImpactChange; note: string }> }>;
}
export interface BusinessFlowDiff {
  flowId: string; hasChanges: boolean; untrackedInHead?: boolean;
  metaChanges: Array<{ field: string; before: any; after: any }>;
  nodes: {
    added: Array<{ id: string; after: BusinessFlowNode }>;
    modified: Array<{
      id: string; changedFields: string[]; before: BusinessFlowNode; after: BusinessFlowNode;
      ruleChanges: { added: string[]; removed: string[] };
      scenarioChanges: { added: BusinessFlowScenario[]; modified: Array<{ id: string; before: BusinessFlowScenario; after: BusinessFlowScenario }>; removed: BusinessFlowScenario[] };
    }>;
    removed: Array<{ id: string; before: BusinessFlowNode }>;
  };
  edges: {
    added: Array<{ id: string; after: BusinessFlowEdge }>;
    modified: Array<{ id: string; changedFields: string[]; before: BusinessFlowEdge; after: BusinessFlowEdge }>;
    removed: Array<{ id: string; before: BusinessFlowEdge }>;
  };
  counts: { nodesAdded: number; nodesModified: number; nodesRemoved: number; edgesAdded: number; edgesModified: number; edgesRemoved: number };
  summary: string;
}
export interface BusinessFlowViewItem {
  flow: BusinessFlowSpec; receiptPath: string; receiptError: string; gitError?: string;
  receiptEvaluation: BusinessFlowReceiptEvaluation; workingDiff: BusinessFlowDiff | null;
  inFlight: BusinessFlowInFlightSummary; mermaid: string;
}
export interface BusinessFlowValidationFailure {
  flowId: string; fileName: string; errors: Array<{ code: string; path: string; message: string }>;
}
export interface BusinessFlowsListResponse {
  ok: boolean; repo: string; localPath: string; localPathMissing: boolean; flowsDirExists: boolean;
  currentCommitSha: string | null; gitError?: string; flows: BusinessFlowViewItem[]; invalidFlows: BusinessFlowValidationFailure[];
  impactParseErrors?: Array<{ key: string; number: number; kind: string; message: string }>;
  hasConflicts: boolean;
}
export interface BusinessFlowMutationResponse extends BusinessFlowsListResponse {
  createdFlowId?: string; confirmedFlowId?: string; flowId?: string; filePath?: string; mdFilePath?: string;
  error?: string; errorCode?: string; localDraftCreated?: boolean; localDraftExisted?: boolean; issueCreated?: boolean;
  issue?: { number: number; title: string; htmlUrl: string; stage: string };
  existingIssue?: { number: number; title: string; htmlUrl: string };
}
export interface BusinessFlowHistoryEntry {
  commitSha: string; shortSha?: string; committedAt: string; author: string; authorEmail: string;
  subject: string; prs: number[]; issues: number[]; filePath: string; deleted?: boolean; parseError?: string;
  diff: BusinessFlowDiff | null;
  itemRefs?: Record<string, { kind: 'issue' | 'pr'; number: number; title: string; state: string; stage: string; htmlUrl: string }>;
}
export interface BusinessFlowHistoryPayload {
  ok: boolean; flowId: string; filePath: string; existsOnDisk: boolean; isShallow: boolean;
  shallowCheckWarning?: string; shallowNotice?: string; totalEntries: number; truncatedByLimit: boolean;
  entries: BusinessFlowHistoryEntry[];
}
export interface BusinessFlowDetailResponse {
  ok: boolean; repo: string; flowId: string; currentCommitSha: string | null; gitError?: string;
  detail: BusinessFlowViewItem | null;
  validationErrors: Array<{ code: string; path: string; message: string }>;
  history: BusinessFlowHistoryPayload;
}
