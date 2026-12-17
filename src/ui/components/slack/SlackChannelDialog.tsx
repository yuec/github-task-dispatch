import * as React from 'react';
import { AlertCircle, Check, CheckCircle2, ChevronDown, ChevronRight, Copy, Unlink } from 'lucide-react';
import { RoleAvatar } from '@/components/RoleAvatar';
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
import { Spinner } from '@/components/ui/spinner';
import { Stepper } from '@/components/ui/stepper';
import { Switch } from '@/components/ui/switch';
import { AdvancedSettings } from './AdvancedSettings';
import { BotConnectStep } from './BotConnectStep';
import { ChannelPickStep } from './ChannelPickStep';
import { IssueRow } from './IssueRow';
import { PermissionsUpgradeView } from './PermissionsUpgradeView';
import { RulesFields } from './RulesFields';
import type { SlackChannelDialogProps, SlackSettingsRow } from './types';
import { useSlackChannelController } from './useSlackChannelController';

const TRIGGER_LABELS: Record<'all' | 'mention' | 'keyword', string> = {
  all: '全部消息',
  mention: '仅 @Control',
  keyword: '关键词',
};

export function SlackChannelDialog(props: SlackChannelDialogProps) {
  const ctl = useSlackChannelController(props);
  const [copiedBotId, setCopiedBotId] = React.useState(false);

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

  const handleCopyBotId = async () => {
    if (!botIdDisplay) return;
    try {
      await navigator.clipboard?.writeText(botIdDisplay);
      setCopiedBotId(true);
      setTimeout(() => setCopiedBotId(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const missingScopesCount = ctl.effectiveScopeGap?.missing?.length || 0;

  return (
    <Dialog open={Boolean(ctl.subscription)} onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-2 pr-6">
            <DialogTitle>
              {ctl.view === 'permissions' ? '补齐 Slack Bot 权限' : 'Slack 沟通渠道'}
            </DialogTitle>
            {ctl.view === 'permissions' ? (
              <Badge variant={missingScopesCount > 0 ? 'warning' : 'success'}>
                {missingScopesCount > 0 ? `缺少 ${missingScopesCount} 项权限` : '权限已齐全'}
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
              <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/25 px-3 py-2.5 text-xs">
                <RoleAvatar
                  role="control"
                  size="md"
                  imageUrl={selectedAvatar}
                  label={botNameDisplay}
                />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="truncate font-medium text-foreground">
                    @{botNameDisplay}（{workspaceDisplay}） → {channelDisplay}
                  </div>
                  {(botIdDisplay || ctl.selectedAccount?.appId) && (
                    <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                      <span className="truncate">
                        {botIdDisplay ? `Bot ID: ${botIdDisplay}` : ''}
                        {ctl.selectedAccount?.appId
                          ? `${botIdDisplay ? ' | ' : ''}App ID: ${ctl.selectedAccount.appId}`
                          : ''}
                      </span>
                      {botIdDisplay && (
                        <button
                          type="button"
                          onClick={() => void handleCopyBotId()}
                          aria-label="复制 Bot ID"
                          title="复制 Bot ID"
                          className="inline-flex cursor-pointer items-center rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          {copiedBotId ? (
                            <Check className="h-3 w-3 text-emerald-600" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Single Top Issue or Healthy Test Row */}
              <IssueRow ctl={ctl} />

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
                          if (id === ctl.accountId) {
                            ctl.setEditing(null);
                            return;
                          }
                          void ctl.applyConfig({ accountId: id });
                          ctl.setEditing('channel');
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
                  <span className="font-medium text-foreground">阻塞与审批提醒</span>
                  <div className="ml-auto">
                    <Switch
                      checked={ctl.notifyOnEscalation}
                      disabled={ctl.saving}
                      onCheckedChange={(checked) => {
                        ctl.setNotifyOnEscalation(checked);
                        void ctl.applyConfig({ notifyOnEscalation: checked });
                      }}
                    />
                  </div>
                </Item>

                {/* Row 5: 高级 */}
                <div>
                  <Item onClick={() => toggleRow('advanced')}>
                    <span className="font-medium text-foreground">高级</span>
                    <span className="ml-auto truncate text-[11px] text-muted-foreground">
                      {ctl.transportMode === 'socket' ? 'Socket' : 'HTTP 轮询'} |{' '}
                      {ctl.resolvedPollSec}s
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
                  ctl.setView('manage');
                  ctl.setEditing(null);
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
              <Button type="button" onClick={props.onClose}>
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
                disabled={ctl.saving || !ctl.effectiveChannelId}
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
