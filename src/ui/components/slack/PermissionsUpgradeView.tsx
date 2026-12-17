import * as React from 'react';
import { AlertCircle, Check, CheckCircle2, Copy, ShieldAlert } from 'lucide-react';
import { RoleAvatar } from '@/components/RoleAvatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScopeFixControls } from './IssueRow';
import type { SlackSettingsRow } from './types';
import type { SlackChannelController } from './useSlackChannelController';

interface PermissionsUpgradeViewProps {
  ctl: SlackChannelController;
  onSwitchToManage: (editRow?: SlackSettingsRow | null) => void;
}

export function PermissionsUpgradeView({
  ctl,
  onSwitchToManage,
}: PermissionsUpgradeViewProps) {
  const [copiedBotId, setCopiedBotId] = React.useState(false);

  const account = ctl.selectedAccount;
  const botName = account?.accountName || account?.label || ctl.accountId || '未选择';
  const botIdDisplay = account?.botId || account?.accountId || '';
  const appIdDisplay = account?.appId || '';
  const selectedAvatar = account ? ctl.accountAvatars[account.id] || '' : '';
  const workspaceDisplay = account?.workspaceName || 'Slack';

  const missingList = ctl.effectiveScopeGap?.missing || [];
  const usesText = ctl.effectiveScopeGap?.uses?.length
    ? ctl.effectiveScopeGap.uses.join('、')
    : '发送图片/文件、查看附件或管理专属私有频道';

  const healthError =
    ctl.liveHealth?.healthState === 'error' ? ctl.liveHealth.errorText || '连接异常' : '';
  const isInactiveOrRevoked = /account_inactive|token_revoked|invalid_auth/i.test(healthError);

  const showDefaultSteps =
    !ctl.oauthWaiting &&
    !ctl.upgradeFactoryReauth &&
    !ctl.upgradeManualApp &&
    !ctl.appFactory?.authError;
  const showActionBox =
    missingList.length > 0 ||
    ctl.oauthWaiting ||
    Boolean(ctl.upgradeFactoryReauth) ||
    Boolean(ctl.upgradeManualApp);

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

  return (
    <div className="space-y-3.5 text-xs">
      {/* 1. Target Bot Identity Strip */}
      <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/25 px-3 py-2.5">
        <RoleAvatar role="control" size="md" imageUrl={selectedAvatar} label={botName} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="truncate font-medium text-foreground">
            @{botName}（{workspaceDisplay}）
          </div>
          {(botIdDisplay || appIdDisplay) && (
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <span className="truncate">
                {botIdDisplay ? `Bot ID: ${botIdDisplay}` : ''}
                {appIdDisplay ? `${botIdDisplay ? ' | ' : ''}App ID: ${appIdDisplay}` : ''}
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

      {/* 2. Secondary Connection Warning (non-blocking for scope remediation) */}
      {healthError && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription className="space-y-2">
            <div className="font-medium">{healthError}</div>
            {isInactiveOrRevoked && (
              <div className="text-[11px] leading-relaxed text-destructive/90">
                检测到当前 Bot 凭证已失效或未激活。完成下方权限补全与重新授权可同步刷新凭证；若该 Bot 已停用，也可直接更换或新建 Bot。
              </div>
            )}
            <div className="pt-0.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onSwitchToManage('bot')}
              >
                更换或新建 Bot
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* 3. Missing Scopes Card or All-Clear Confirmation */}
      {missingList.length > 0 ? (
        <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/5 p-3">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>当前缺少以下 Slack 权限</span>
          </div>
          <div className="text-[11px] text-muted-foreground">受影响功能：{usesText}</div>
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {missingList.map((scope) => (
              <Badge key={scope} variant="outline" className="bg-background font-mono text-[10px]">
                {scope}
              </Badge>
            ))}
          </div>
        </div>
      ) : !ctl.oauthWaiting && !ctl.upgradeFactoryReauth && !ctl.upgradeManualApp ? (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-3 text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>当前 Bot 所需权限已全部齐全，可以关闭此窗口继续使用。</span>
        </div>
      ) : null}

      {/* 4. Step-by-Step Action Box */}
      {showActionBox && (
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
          <div className="text-xs font-medium text-foreground">处理步骤</div>
          {showDefaultSteps && (
            <div className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
              <div>
                1. 点击下方「一键补齐权限并前往授权」，插件将自动更新该 Bot 的权限配置并打开浏览器。
              </div>
              <div>
                2. 在浏览器打开的 Slack 授权页点击「Allow」，授权完成后本窗口会自动刷新。
              </div>
            </div>
          )}
          <ScopeFixControls
            ctl={ctl}
            area="issue"
            defaultButtonLabel="一键补齐权限并前往授权"
          />
          {ctl.errors.issue && (
            <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>
          )}
          {ctl.notice?.area === 'issue' && (
            <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
          )}
        </div>
      )}
    </div>
  );
}
