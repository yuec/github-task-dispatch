import type {
  AppState,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelProviderMeta,
  ChannelRuntimeStatus,
  ChannelTarget,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SlackScopeGap,
  SubscriptionConfig,
} from '@/types';

export type SlackDialogFocus = '' | 'permissions' | 'channel' | 'advanced';

export type SlackSettingsRow = 'bot' | 'channel' | 'rules' | 'advanced';

export type SlackErrorArea = 'bot' | 'channel' | 'issue' | 'advanced' | 'general';

export interface CreatedManualApp {
  appId: string;
  botName: string;
  socketMode: boolean;
  installPageUrl: string;
  socketTokenPageUrl: string;
}

export interface UpgradeManualApp {
  appId: string;
  installPageUrl: string;
  factoryMissing?: boolean;
  manualReason?: 'factory_missing' | 'factory_expired';
  fromAppNotFound?: boolean;
  addedScopes: string[];
}

export interface NameTakenState {
  channelName: string;
  suggestedChannelName: string;
  customName: string;
}

export interface FallbackFromChannelState {
  originalName: string;
  resolvedName: string;
  reused: boolean;
}

export interface UpgradeFactoryReauth {
  appId: string;
  installPageUrl: string;
  addedScopes: string[];
  errorMessage: string;
}

export interface UpgradeAppMissing {
  appId: string;
  installPageUrl: string;
  addedScopes: string[];
  errorCode: string;
  errorMessage: string;
  refreshTokenSaved: boolean;
}

export interface WorkspaceUserOption {
  user_id: string;
  id?: string;
  name?: string;
  display_name?: string;
  real_name?: string;
  is_bot?: boolean;
}

export type SlackTopIssue =
  | { kind: 'connection'; text: string }
  | { kind: 'not_member'; target: ChannelTarget }
  | { kind: 'scope'; gap: SlackScopeGap | null };

export interface SlackChannelDialogProps {
  subscription: SubscriptionConfig | null;
  providers: ChannelProviderMeta[];
  accounts: ChannelAccountConfig[];
  accountAvatars?: Record<string, string>;
  appFactory?: SlackAppFactorySummary | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  initialOAuthStatus?: SlackOAuthStatus | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelPollIntervalSec?: number;
  focus?: SlackDialogFocus;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: AppState) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onClose: () => void;
  onSaved: (summary: string) => void;
}
