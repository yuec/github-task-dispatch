import type * as React from 'react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelProviderMeta,
  ChannelRuntimeStatus,
  ClusterConflictSummary,
  ClusterDiagnosticItem,
  ClusterRole,
  ControlConnectionState,
  ControlRuntimeSummary,
  ControlServerConfig,
  DispatcherConfig,
  EphemeralSessionCleanupMode,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  HostAdapterInfo,
  IdentityMismatchEntry,
  LocalRepoProjection,
  RepoApprovalStateView,
  RepoConfig,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SlackScopeGap,
  SlackUserAuthMeta,
  SubscriptionConfig,
} from '@/types';
import type { SlackDialogFocus } from '@/components/slack/types';
import type { DisconnectNoticeState } from '@/components/DisconnectNoticeBanner';
import type { ThinClientDisconnectOutcome } from '@/hooks/useThinClientDisconnect';

export type SettingsTabId = 'repo' | 'accounts' | 'session' | 'connection';

export interface OpenSettingsOptions {
  tab?: SettingsTabId;
  focus?: SlackDialogFocus;
  channelSubId?: string;
}

export interface SettingsDialogProps {
  open: boolean;
  activeTab?: SettingsTabId;
  defaultTab?: SettingsTabId;
  onTabChange?: (tab: SettingsTabId) => void;
  channelSubId?: string;
  channelFocus?: SlackDialogFocus;
  channelFocusKey?: number;
  repoConfig: RepoConfig | null;
  repoApprovalStates?: Record<string, RepoApprovalStateView>;
  subscriptions: SubscriptionConfig[];
  allSubscriptions?: SubscriptionConfig[];
  workspaceLocalPath?: string;
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  channelProviders?: ChannelProviderMeta[];
  channelAccounts?: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  channelAppFactory?: SlackAppFactorySummary | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  channelUserAuth?: Record<string, SlackUserAuthMeta>;
  channelOAuthStatus?: SlackOAuthStatus | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelPollIntervalSec?: number;
  ephemeralSessionCleanup?: EphemeralSessionCleanupMode;
  globalConfig?: Partial<DispatcherConfig>;
  hostInfo?: HostAdapterInfo;
  controlMode?: string;
  connectionState?: ControlConnectionState | string;
  readonlySnapshot?: boolean;
  controlServer?: ControlServerConfig;
  controlRuntime?: ControlRuntimeSummary | null;
  pairedPeersCount?: number;
  lastSyncedAt?: number;
  offlineReason?: string;
  centerNodeId?: string;
  localNodeId?: string;
  controlEpoch?: number;
  clusterId?: string;
  clusterRole?: ClusterRole;
  maxKnownEpoch?: number;
  fencedReason?: string;
  conflict?: ClusterConflictSummary | null;
  fencedAt?: number | null;
  localRepos?: LocalRepoProjection[];
  networkDiagnostics?: ClusterDiagnosticItem[];
  readonly?: boolean;
  stateEpochRef?: React.MutableRefObject<number>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onDisconnectNotice: (notice: DisconnectNoticeState | null) => void;
  disconnecting: boolean;
  disconnectError: string;
  disconnectSuccessSeq: number;
  onClearDisconnectError: () => void;
  onDisconnectThinClient: () => Promise<ThinClientDisconnectOutcome>;
  onPairingCompleted: () => void;
  onClose: () => void;
  onOpenFactoryInit: (repo: string) => void;
  onDeleteRepo: (repo: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => void | Promise<boolean>;
  onChannelSaved?: (summary: string) => void;
}

export interface SettingsBeforeCloseRef {
  current: (() => boolean | Promise<boolean>) | null;
}
