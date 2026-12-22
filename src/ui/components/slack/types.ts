import type * as React from 'react';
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
  SlackUserAuthMeta,
  SubscriptionConfig,
} from '@/types';

export type SlackDialogFocus = '' | 'permissions' | 'bot' | 'channel' | 'advanced';

export type SlackSettingsRow = 'bot' | 'channel' | 'rules' | 'advanced';

export type SlackErrorArea = 'bot' | 'channel' | 'issue' | 'advanced' | 'factory' | 'general';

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
  manualReason?: 'factory_missing' | 'factory_expired' | 'app_not_found';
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
  | { kind: 'scope'; gap: SlackScopeGap | null }
  | { kind: 'factory_reauth'; text: string };

export interface AccountBindingEntry {
  repo: string;
  subscriptionId: string;
  name: string;
  channelId: string;
  channelName: string;
}

export interface SlackUserAuthGuideInfo {
  appId?: string;
  teamId?: string;
  factoryConfigured?: boolean;
  scopesUpdated?: boolean;
  installPageUrl?: string;
  generalPageUrl?: string;
  error?: string;
}

export interface SlackChannelPanelProps {
  subscription: SubscriptionConfig | null;
  allSubscriptions?: SubscriptionConfig[];
  providers: ChannelProviderMeta[];
  accounts: ChannelAccountConfig[];
  accountAvatars?: Record<string, string>;
  appFactory?: SlackAppFactorySummary | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  channelUserAuth?: Record<string, SlackUserAuthMeta>;
  initialOAuthStatus?: SlackOAuthStatus | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelPollIntervalSec?: number;
  focus?: SlackDialogFocus;
  beforeCloseRef?: React.MutableRefObject<(() => boolean | Promise<boolean>) | null>;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (nextState: AppState) => void;
  onOpenExternalUrl?: (url: string) => Promise<boolean> | void;
  onClose: () => void;
  onSaved: (summary: string) => void;
}
