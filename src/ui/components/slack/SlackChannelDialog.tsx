import * as React from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Unlink } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Item, ItemGroup } from '@/components/ui/item';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Stepper } from '@/components/ui/stepper';
import { Switch } from '@/components/ui/switch';
import { AdvancedSettings } from './AdvancedSettings';
import { BotConnectStep } from './BotConnectStep';
import { BotIdentityCard } from './BotIdentityCard';
import { ChannelPickStep } from './ChannelPickStep';
import { IssueRow } from './IssueRow';
import { PermissionsUpgradeView } from './PermissionsUpgradeView';
import { RulesFields } from './RulesFields';
import { SlackUserAuthGuide } from './SlackUserAuthGuide';
import type { SlackChannelDialogProps, SlackSettingsRow } from './types';
import { clampChannelPollInterval, useSlackChannelController } from './useSlackChannelController';

const TRIGGER_LABELS: Record<'all' | 'mention' | 'keyword', string> = {
  all: '全部消息',
  mention: '仅 @Control',
  keyword: '关键词',
};

export function SlackChannelDialog(props: SlackChannelDialogProps) {
  const ctl = useSlackChannelController(props);

  const manageStatusBadgeVariant =
    ctl.liveHealth?.healthState === 'error'
      ? 'destructive'
      : ctl.liveHealth?.healthState === 'reconnecting'
        ? 'warning'
        : 'success';

  const botNameDisplay =
    ctl.selectedAccount?.accountName || ctl.selectedAccount?.label || ctl.accountId || '未选择';
  const botIdDisplay = ctl.selectedAccount?.botId || ctl.selectedAccount?.accountId || '';
  const selectedAvatar = ctl.selectedAccount ? ctl.accountAvatars[ctl.selectedAccount.id] || '' : '';
  const workspaceDisplay = ctl.selectedAccount?.workspaceName || 'Slack';
  const channelDisplay =
    ctl.selectedTargetObj?.kind === 'im'
      ? `私聊 @${ctl.selectedTargetObj.name}`
      : ctl.channelName
        ? `#${ctl.channelName}`
        : ctl.effectiveChannelId || '未选择';

  const toggleRow = (row: SlackSettingsRow) => {
    ctl.setEditing((prev) => (prev === row ? null : row));
  };

  const missingScopesCount = ctl.effectiveScopeGap?.missing?.length || 0;
  const hasUnknownScopes = Boolean(
    ctl.selectedAccount && (ctl.selectedAccount.scopes?.length || 0) === 0
  );
  const savedAccount = ctl.subscription?.humanChannel?.accountId
    ? props.accounts.find((a) => a.id === ctl.subscription?.humanChannel?.accountId) ||
      ctl.selectedAccount
    : ctl.selectedAccount;
  const savedTransportLabel = savedAccount?.transportMode === 'socket' ? 'Socket' : 'HTTP 轮询';
  const savedPollSec = clampChannelPollInterval(props.channelPollIntervalSec ?? 3, 3);
  const setupChannelBlocked = Boolean(
    !ctl.effectiveChannelId ||
      ctl.loadingTargets ||
      ctl.selectedTargetObj?.occupiedBySubscriptionId ||
      (!ctl.manualChannelConfirmed &&
        (!ctl.selectedTargetObj || !ctl.selectedTargetObj.isMember))
  );

  const handleClose = async () => {
    if (ctl.view === 'manage' && ctl.stagedAccountId) {
      ctl.setError(
        'general',
        '新机器人尚未绑定可用频道，请先在「频道」中完成绑定，或点击上方「取消切换」后再关闭。'
      );
      ctl.setEditing('channel');
      return;
    }
    if (ctl.view === 'manage' && ctl.keywordsDirty) {
      const ok = await ctl.flushPendingKeywords();
      if (!ok) return;
    }
    props.onClose();
  };

  return (
    <Dialog open={Boolean(ctl.subscription)} onOpenChange={(open) => !open && void handleClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2 pr-6">
            <DialogTitle>
              {ctl.view === 'permissions' ? '补齐 Slack Bot 权限' : 'Slack 沟通渠道'}
            </DialogTitle>
            {ctl.view === 'permissions' ? (
              <Badge variant={missingScopesCount > 0 || hasUnknownScopes ? 'warning' : 'success'}>
                {missingScopesCount > 0
                  ? `缺少 ${missingScopesCount} 项权限`
                  : hasUnknownScopes
                    ? '权限状态未知'
                    : '权限已齐全'}
              </Badge>
            ) : (
              ctl.view === 'manage' &&
              ctl.liveHealth?.enabled && (
                <Badge variant={manageStatusBadgeVariant}>{ctl.liveHealth.statusLabel}</Badge>
              )
            )}
          </div>
          <DialogDescription>
            {ctl.view === 'permissions'
              ? '查看缺失的权限并按指引完成补齐与重新授权'
              : ctl.view === 'manage'
                ? 'Control 通过 Slack 与你沟通的方式'
                : `为「${ctl.subscription?.name}」连接 Slack，在手机上也能与 Control 沟通`}
          </DialogDescription>
        </DialogHeader>

        {ctl.view === 'setup' && (
          <div className="border-b border-border bg-muted/20 px-4 py-2.5">
            <Stepper
              steps={[{ label: '连接机器人' }, { label: '频道与规则' }]}
              current={ctl.setupStep}
            />
          </div>
        )}

        <div className="flex-1 space-y-3.5 overflow-y-auto p-4 text-xs">
          {ctl.errors.general && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{ctl.errors.general}</AlertDescription>
            </Alert>
          )}

          {ctl.notice?.area === 'general' && (
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{ctl.notice.text}</span>
            </div>
          )}

          {ctl.view === 'setup' ? (
            ctl.setupStep === 0 ? (
              <BotConnectStep
                ctl={ctl}
                onConnected={(id) => {
                  ctl.handleSelectExistingAccount(id);
                  ctl.setSetupStep(1);
                }}
              />
            ) : (
              <div className="space-y-4">
                <ChannelPickStep ctl={ctl} />
                <RulesFields ctl={ctl} showEscalation />
              </div>
            )
          ) : ctl.view === 'permissions' ? (
            <PermissionsUpgradeView
              ctl={ctl}
              onSwitchToManage={(editRow) => {
                ctl.setView('manage');
                ctl.setEditing(editRow || null);
              }}
            />
          ) : (
            <div className="space-y-3.5">
              {/* Top Status Summary Card */}
              <BotIdentityCard
                botName={botNameDisplay}
                workspaceName={workspaceDisplay}
                avatarUrl={selectedAvatar}
                channelDisplay={channelDisplay}
                botId={botIdDisplay}
                appId={ctl.selectedAccount?.appId || ''}
                badge={
                  ctl.stagedAccountId ? (
                    <Badge variant="warning" className="shrink-0 text-[10px]">
                      待选频道（未生效）
                    </Badge>
                  ) : null
                }
              />

              {ctl.stagedAccountId && (
                <Alert variant="warning">
                  <AlertCircle />
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 flex-1">
                      新机器人 @{botNameDisplay} 尚未绑定可用频道，当前仍保持旧配置生效。请在下方邀请进群、新建或选择频道。
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => ctl.cancelStagedAccountSwitch()}
                    >
                      取消切换
                    </Button>
                  </AlertDescription>
                </Alert>
              )}

              {/* Single Top Issue or Healthy Test Row (hidden while staging a new Bot) */}
              {!ctl.stagedAccountId && <IssueRow ctl={ctl} />}

              {ctl.oauthWaiting &&
                ctl.oauthStatus?.authKind !== 'user' &&
                !ctl.oauthStatus?.existingAccountRecordId &&
                ctl.editing !== 'bot' && (
                  <Alert variant="info" className="items-center py-2">
                    <Spinner className="text-sky-600 dark:text-sky-400" />
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2 opacity-100">
                      <span className="font-medium text-foreground">
                        正在等待新 Bot 完成 Slack OAuth 授权...
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => ctl.setEditing('bot')}
                        >
                          查看
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void ctl.handleCancelOAuth()}
                        >
                          取消
                        </Button>
                      </div>
                    </AlertDescription>
                  </Alert>
                )}

              {/* 5 Immediate-Apply Settings Rows */}
              <ItemGroup>
                {/* Row 1: 机器人 */}
                <div>
                  <Item onClick={() => toggleRow('bot')}>
                    <span className="font-medium text-foreground">机器人</span>
                    <span className="ml-auto truncate text-[11px] text-muted-foreground">
                      @{botNameDisplay}
                      {ctl.selectedAccount?.botId ? (
                        <span className="ml-1 font-mono text-[10px]">
                          ({ctl.selectedAccount.botId})
                        </span>
                      ) : null}
                      {(ctl.selectedAccountOtherRepos?.length || 0) > 0 && (
                        <span className="ml-1 text-[10px]">
                          | 共用 {(ctl.selectedAccountOtherRepos?.length || 0) + 1} 仓库
                        </span>
                      )}
                    </span>
                    {ctl.editing === 'bot' ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </Item>
                  {ctl.editing === 'bot' && (
                    <div className="border-t border-border bg-muted/10 p-3">
                      <BotConnectStep
                        ctl={ctl}
                        onConnected={(id) => {
                          void ctl.switchManageAccount(id);
                        }}
                      />
                    </div>
                  )}
                </div>

                {/* Row 2: 频道 */}
                <div>
                  <Item onClick={() => toggleRow('channel')}>
                    <span className="font-medium text-foreground">频道</span>
                    <span className="ml-auto truncate text-[11px] text-muted-foreground">
                      {channelDisplay}
                    </span>
                    {ctl.editing === 'channel' ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </Item>
                  {ctl.editing === 'channel' && (
                    <div className="border-t border-border bg-muted/10 p-3">
                      <ChannelPickStep ctl={ctl} />
                    </div>
                  )}
                </div>

                {/* Row 3: 唤醒规则 */}
                <div>
                  <Item onClick={() => toggleRow('rules')}>
                    <span className="font-medium text-foreground">唤醒规则</span>
                    <span className="ml-auto truncate text-[11px] text-muted-foreground">
                      {TRIGGER_LABELS[ctl.triggerMode]}
                    </span>
                    {ctl.editing === 'rules' ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </Item>
                  {ctl.editing === 'rules' && (
                    <div className="border-t border-border bg-muted/10 p-3">
                      <RulesFields ctl={ctl} showEscalation={false} />
                    </div>
                  )}
                </div>

                {/* Row 4: 阻塞与审批提醒 (inline Switch, no expansion) */}
                <Item>
                  <Label
                    htmlFor="slack-notify-escalation"
                    className="cursor-pointer font-medium text-foreground"
                  >
                    阻塞与审批提醒
                  </Label>
                  <div className="ml-auto">
                    <Switch
                      id="slack-notify-escalation"
                      aria-label="阻塞与审批提醒"
                      checked={ctl.notifyOnEscalation}
                      disabled={ctl.saving}
                      onCheckedChange={(checked) => {
                        void ctl.applyConfig({ notifyOnEscalation: checked });
                      }}
                    />
                  </div>
                </Item>

                {/* Row 5: 个人 Slack 身份 */}
                <div>
                  <Item>
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">个人 Slack 身份</div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {ctl.workspaceUserAuth?.authorized
                          ? `${ctl.workspaceUserAuth.displayName || ctl.workspaceUserAuth.userId}${ctl.workspaceUserAuth.userName ? ` (@${ctl.workspaceUserAuth.userName})` : ''} | ${ctl.workspaceUserAuth.userId}`
                          : '未授权个人账号（仅影响侧栏直接发送消息）'}
                      </div>
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-1.5">
                      {ctl.oauthWaiting && ctl.oauthStatus?.authKind === 'user' ? (
                        <>
                          <Spinner className="h-3.5 w-3.5" />
                          <span className="text-[11px] text-muted-foreground">等待授权...</span>
                          {ctl.oauthStatus?.authorizeUrl && (
                            <Button
                              type="button"
                              size="xs"
                              variant="link"
                              className="h-auto p-0 text-[11px]"
                              onClick={() => void ctl.openExternalUrl(ctl.oauthStatus!.authorizeUrl)}
                            >
                              重新打开
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => void ctl.handleCancelOAuth()}
                          >
                            取消
                          </Button>
                        </>
                      ) : ctl.workspaceUserAuth?.authorized ? (
                        <>
                          <Badge variant="success" className="text-[10px]">
                            已授权
                          </Badge>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={ctl.userAuthBusy}
                            onClick={() => void ctl.handleDisconnectUserOAuth()}
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          >
                            撤销授权
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={ctl.userAuthBusy || !ctl.selectedAccount}
                          onClick={() => void ctl.handleStartUserOAuth()}
                        >
                          {ctl.userAuthBusy ? (
                            <>
                              <Spinner className="h-3 w-3" />
                              <span>检查凭证...</span>
                            </>
                          ) : (
                            '授权个人账号'
                          )}
                        </Button>
                      )}
                    </div>
                  </Item>
                  {!ctl.workspaceUserAuth?.authorized &&
                    !(ctl.oauthWaiting && ctl.oauthStatus?.authKind === 'user') &&
                    ctl.userAuthGuide && (
                      <div className="border-t border-border bg-muted/10 p-3">
                        <SlackUserAuthGuide
                          subscriptionId={ctl.subscription?.id || ''}
                          accountId={ctl.selectedAccount?.id || ''}
                          teamId={ctl.userAuthGuide.teamId || ''}
                          guide={ctl.userAuthGuide}
                          callUiTool={props.callUiTool}
                          onStateUpdated={props.onStateUpdated}
                          onOpenExternalUrl={ctl.openExternalUrl}
                          onAuthorized={ctl.handleUserTokenAuthorized}
                          onOAuthStarted={ctl.handleUserOAuthStarted}
                          onDismiss={() => ctl.setUserAuthGuide(null)}
                        />
                      </div>
                    )}
                </div>

                {/* Row 6: 高级 */}
                <div>
                  <Item onClick={() => toggleRow('advanced')}>
                    <span className="font-medium text-foreground">高级</span>
                    {ctl.appFactory?.authError && (
                      <Badge variant="destructive" className="ml-1.5 text-[10px]">
                        配置令牌已失效
                      </Badge>
                    )}
                    <span className="ml-auto truncate text-[11px] text-muted-foreground">
                      {savedTransportLabel} | {savedPollSec}s
                    </span>
                    {ctl.editing === 'advanced' ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                  </Item>
                  {ctl.editing === 'advanced' && (
                    <div className="border-t border-border bg-muted/10 p-3">
                      <AdvancedSettings ctl={ctl} />
                    </div>
                  )}
                </div>
              </ItemGroup>
            </div>
          )}
        </div>

        <DialogFooter className="justify-between">
          <div>
            {ctl.view === 'permissions' && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (ctl.effectiveChannelId) {
                    ctl.setView('manage');
                    ctl.setEditing(null);
                  } else {
                    ctl.setView('setup');
                    ctl.setSetupStep(ctl.accountId ? 1 : 0);
                  }
                }}
              >
                查看完整渠道设置
              </Button>
            )}

            {ctl.view === 'manage' && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={ctl.saving}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                    <span>断开</span>
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>断开外部沟通渠道？</AlertDialogTitle>
                    <AlertDialogDescription>
                      断开后 Control 将不再监听或推送 Slack 消息（已保存的 Bot 凭证会保留，可随时重新接入）。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      onClick={() => void ctl.handleDisconnect()}
                    >
                      确认断开
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}

            {ctl.view === 'setup' && ctl.setupStep > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  ctl.setError('general', '');
                  ctl.setSetupStep(0);
                }}
              >
                上一步
              </Button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {ctl.view === 'manage' || ctl.view === 'permissions' ? (
              <Button type="button" disabled={ctl.saving} onClick={() => void handleClose()}>
                完成
              </Button>
            ) : ctl.setupStep === 0 ? (
              <>
                <Button type="button" variant="outline" onClick={props.onClose}>
                  取消
                </Button>
                {ctl.accountId && ctl.botMode === 'auto' && !ctl.oauthWaiting && (
                  <Button
                    type="button"
                    onClick={() => {
                      ctl.setError('general', '');
                      ctl.setSetupStep(1);
                    }}
                  >
                    下一步
                  </Button>
                )}
              </>
            ) : (
              <Button
                type="button"
                disabled={ctl.saving || setupChannelBlocked}
                onClick={() => void ctl.handleEnable()}
              >
                {ctl.saving ? (
                  <>
                    <Spinner className="h-3.5 w-3.5" />
                    <span>启用中...</span>
                  </>
                ) : (
                  '启用'
                )}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
