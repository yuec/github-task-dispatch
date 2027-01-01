import * as React from 'react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { isRemoteCenterFenced } from '@/lib/scope';
import { AccountsAndChannelsTab } from './AccountsAndChannelsTab';
import { ControlConnectionTab } from './ControlConnectionTab';
import { RepoGeneralTab } from './RepoGeneralTab';
import { SessionScheduleTab } from './SessionScheduleTab';
import type { SettingsDialogProps, SettingsTabId } from './types';

export function SettingsDialog({
  open,
  activeTab: controlledTab,
  defaultTab,
  onTabChange,
  channelSubId = '',
  channelFocus = '',
  channelFocusKey = 0,
  repoConfig,
  repoApprovalStates = {},
  subscriptions,
  allSubscriptions = [],
  workspaceLocalPath = '',
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  channelProviders = [],
  channelAccounts = [],
  channelAccountAvatars = {},
  channelAppFactory = null,
  channelScopeGaps = {},
  channelUserAuth = {},
  channelOAuthStatus = null,
  channelCursors = [],
  channelRuntimeStatus = {},
  channelPollIntervalSec = 3,
  ephemeralSessionCleanup = 'archive',
  globalConfig,
  hostInfo,
  controlMode = 'control',
  connectionState = 'online',
  readonlySnapshot = false,
  controlServer,
  controlRuntime = null,
  pairedPeersCount = 0,
  lastSyncedAt = 0,
  offlineReason = '',
  centerNodeId = '',
  localNodeId = '',
  controlEpoch = 0,
  clusterId = '',
  clusterRole = 'center',
  maxKnownEpoch = 0,
  fencedReason = '',
  conflict = null,
  fencedAt = null,
  localRepos = [],
  networkDiagnostics = [],
  readonly = false,
  stateEpochRef,
  callUiTool,
  onStateUpdated,
  onDisconnectNotice,
  disconnecting,
  disconnectError,
  disconnectSuccessSeq,
  onClearDisconnectError,
  onDisconnectThinClient,
  onPairingCompleted,
  onClose,
  onOpenFactoryInit,
  onDeleteRepo,
  onOpenExternalUrl,
  onChannelSaved,
}: SettingsDialogProps) {
  const [uncontrolledTab, setUncontrolledTab] = React.useState<SettingsTabId>(
    defaultTab ?? (repoConfig ? 'repo' : 'session')
  );
  const beforeCloseRef = React.useRef<(() => boolean | Promise<boolean>) | null>(null);

  React.useEffect(() => {
    if (!open || controlledTab !== undefined) return;
    setUncontrolledTab(defaultTab ?? (repoConfig ? 'repo' : 'session'));
  }, [open, controlledTab, defaultTab, Boolean(repoConfig)]);

  const isOffline = connectionState === 'control_offline' || Boolean(readonlySnapshot);
  const isRemoteReadonly = Boolean(readonly || isOffline);
  const isBusinessReadonly = Boolean(
    isRemoteReadonly ||
      isRemoteCenterFenced({ controlMode, connectionState, readonlySnapshot, clusterRole })
  );
  const rawTab = controlledTab ?? uncontrolledTab;
  const effectiveTab: SettingsTabId = !repoConfig && rawTab === 'repo' ? 'session' : rawTab;

  const setTab = React.useCallback(
    (next: SettingsTabId) => {
      if (controlledTab === undefined) {
        setUncontrolledTab(next);
      }
      onTabChange?.(next);
    },
    [controlledTab, onTabChange]
  );

  const handleTabChange = (next: SettingsTabId) => {
    if (next === 'repo' && !repoConfig) return;
    if (effectiveTab === 'accounts' && next !== 'accounts' && beforeCloseRef.current) {
      const res = beforeCloseRef.current();
      if (res === false) return;
      if (res !== true) {
        void res.then((ok) => {
          if (ok) setTab(next);
        });
        return;
      }
    }
    setTab(next);
  };

  const handleRequestClose = async () => {
    if (beforeCloseRef.current) {
      const ok = await beforeCloseRef.current();
      if (!ok) {
        if (effectiveTab !== 'accounts') setTab('accounts');
        return;
      }
    }
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && void handleRequestClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="shrink-0">设置中心</DialogTitle>
            {effectiveTab === 'connection' || effectiveTab === 'session' || !repoConfig ? (
              <Badge variant="secondary" className="shrink-0 text-[10px]">
                全局设置
              </Badge>
            ) : (
              <Badge variant="outline" className="min-w-0 truncate font-mono text-[11px]">
                {repoConfig.repo}
              </Badge>
            )}
          </div>
          <DialogDescription>
            {effectiveTab === 'connection'
              ? '全局宿主连接、配对与网络诊断（覆盖本机全部托管仓库）'
              : effectiveTab === 'session' && repoConfig
                ? '全局会话、轮询与调度策略（作用于本机所有仓库）'
                : repoConfig
                  ? '按模块管理仓库配置、账户渠道与全局会话策略'
                  : '未打开仓库，当前仅可配置全局账户与会话策略'}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={effectiveTab}
          onValueChange={(val) => handleTabChange(val as SettingsTabId)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList className="h-auto shrink-0 flex-wrap gap-x-1 gap-y-0.5 py-1 sm:flex-nowrap">
            <TabsTrigger
              value="repo"
              disabled={!repoConfig}
              className={cn(
                'px-1.5 py-1.5 text-[11px] sm:px-2',
                !repoConfig && 'cursor-not-allowed opacity-50'
              )}
              title={!repoConfig ? '无活跃仓库时仅可配置全局设置' : undefined}
            >
              <span>常规与仓库</span>
              <Badge variant="secondary" className="hidden px-1 py-0 text-[9px] sm:inline-flex">
                仓库级
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="accounts" className="px-1.5 py-1.5 text-[11px] sm:px-2">
              <span>账户与渠道</span>
              <Badge variant="secondary" className="hidden px-1 py-0 text-[9px] sm:inline-flex">
                全局/仓库
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="session" className="px-1.5 py-1.5 text-[11px] sm:px-2">
              <span>会话与调度</span>
              <Badge variant="secondary" className="hidden px-1 py-0 text-[9px] sm:inline-flex">
                全局
              </Badge>
            </TabsTrigger>
            <TabsTrigger value="connection" className="px-1.5 py-1.5 text-[11px] sm:px-2">
              <span>连接与诊断</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent
            value="repo"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-xs"
          >
            <fieldset disabled={isBusinessReadonly} className={cn('min-w-0', isBusinessReadonly && 'pointer-events-none opacity-60')}>
            <RepoGeneralTab
              open={open}
              repoConfig={repoConfig}
              repoApprovalStates={repoApprovalStates}
              subscriptions={subscriptions}
              workspaceLocalPath={workspaceLocalPath}
              readonly={isBusinessReadonly}
              callUiTool={callUiTool}
              onStateUpdated={onStateUpdated}
              onClose={onClose}
              onOpenFactoryInit={onOpenFactoryInit}
              onDeleteRepo={onDeleteRepo}
              onOpenExternalUrl={onOpenExternalUrl}
            />
            </fieldset>
          </TabsContent>

          <TabsContent
            value="accounts"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-xs"
          >
            <fieldset disabled={isBusinessReadonly} className={cn('min-w-0', isBusinessReadonly && 'pointer-events-none opacity-60')}>
            <AccountsAndChannelsTab
              open={open}
              repoConfig={repoConfig}
              subscriptions={subscriptions}
              allSubscriptions={allSubscriptions}
              githubAccounts={githubAccounts}
              githubAccountsAuth={githubAccountsAuth}
              defaultAuth={defaultAuth}
              identityMismatches={identityMismatches}
              channelProviders={channelProviders}
              channelAccounts={channelAccounts}
              channelAccountAvatars={channelAccountAvatars}
              channelAppFactory={channelAppFactory}
              channelScopeGaps={channelScopeGaps}
              channelUserAuth={channelUserAuth}
              channelOAuthStatus={channelOAuthStatus}
              channelCursors={channelCursors}
              channelRuntimeStatus={channelRuntimeStatus}
              channelPollIntervalSec={channelPollIntervalSec}
              channelSubId={channelSubId}
              channelFocus={channelFocus}
              channelFocusKey={channelFocusKey}
              beforeCloseRef={beforeCloseRef}
              callUiTool={callUiTool}
              onStateUpdated={onStateUpdated}
              onClose={onClose}
              onOpenExternalUrl={onOpenExternalUrl}
              onChannelSaved={onChannelSaved}
            />
            </fieldset>
          </TabsContent>

          <TabsContent
            value="session"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-xs"
          >
            <fieldset disabled={isBusinessReadonly} className={cn('min-w-0', isBusinessReadonly && 'pointer-events-none opacity-60')}>
            <SessionScheduleTab
              open={open}
              activeRepo={repoConfig?.repo || ''}
              activeScopeKey={repoConfig?.scopeKey || ''}
              globalConfig={globalConfig}
              channelPollIntervalSec={channelPollIntervalSec}
              ephemeralSessionCleanup={ephemeralSessionCleanup}
              hostInfo={hostInfo}
              callUiTool={callUiTool}
              onStateUpdated={onStateUpdated}
            />
            </fieldset>
          </TabsContent>

          <TabsContent
            value="connection"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-xs"
          >
            <ControlConnectionTab
              open={open}
              controlMode={controlMode}
              connectionState={connectionState}
              readonlySnapshot={readonlySnapshot}
              controlServer={controlServer ?? globalConfig?.controlServer}
              controlRuntime={controlRuntime}
              pairedPeersCount={pairedPeersCount}
              lastSyncedAt={lastSyncedAt}
              offlineReason={offlineReason}
              centerNodeId={centerNodeId}
              localNodeId={localNodeId}
              controlEpoch={controlEpoch}
              clusterId={clusterId}
              clusterRole={clusterRole}
              maxKnownEpoch={maxKnownEpoch}
              fencedReason={fencedReason}
              conflict={conflict}
              fencedAt={fencedAt}
              localRepos={localRepos}
              controlClient={globalConfig?.controlClient}
              diagnostics={networkDiagnostics}
              subscriptions={allSubscriptions.length > 0 ? allSubscriptions : subscriptions}
              readonly={readonly}
              stateEpochRef={stateEpochRef}
              callUiTool={callUiTool}
              onStateUpdated={onStateUpdated}
              onDisconnectNotice={onDisconnectNotice}
              disconnecting={disconnecting}
              disconnectError={disconnectError}
              disconnectSuccessSeq={disconnectSuccessSeq}
              onClearDisconnectError={onClearDisconnectError}
              onDisconnectThinClient={onDisconnectThinClient}
              onPairingCompleted={onPairingCompleted}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
