import * as React from 'react';
import { AlertCircle, Check, CheckCircle2, Copy, ShieldAlert } from 'lucide-react';
import { RoleAvatar } from '@/components/RoleAvatar';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { RefreshTokenRecoveryCard, ScopeFixControls } from './IssueRow';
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
  const hasUnknownScopes = Boolean(account && (account.scopes?.length || 0) === 0);
  const usesText = ctl.effectiveScopeGap?.uses?.length
    ? ctl.effectiveScopeGap.uses.join('、')
    : '发送图片/文件、查看附件或管理专属私有频道';

  const healthError =
    ctl.liveHealth?.healthState === 'error' ? ctl.liveHealth.errorText || '连接异常' : '';
  const isInactiveOrRevoked = /account_inactive|token_revoked|invalid_auth/i.test(healthError);

  const needsRefreshTokenFix =
    Boolean(ctl.upgradeFactoryReauth) || Boolean(ctl.appFactory?.authError);

  const fallbackAppId = ctl.upgradeFactoryReauth?.appId || appIdDisplay;
  const fallbackInstallUrl =
    ctl.upgradeFactoryReauth?.installPageUrl ||
    (fallbackAppId ? `https://api.slack.com/apps/${encodeURIComponent(fallbackAppId)}/oauth` : '');
  const fallbackScopes = ctl.upgradeFactoryReauth?.addedScopes?.length
    ? ctl.upgradeFactoryReauth.addedScopes
    : missingList;

  const openManualFallback = () => {
    ctl.setUpgradeFactoryReauth(null);
    ctl.setInlineRefreshTokenError('');
    ctl.setUpgradeManualApp({
      appId: fallbackAppId,
      installPageUrl:
        fallbackInstallUrl || ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps',
      factoryMissing: true,
      manualReason: 'factory_expired',
      addedScopes: fallbackScopes,
    });
    ctl.setUpgradeBotTokenInput('');
    if (fallbackInstallUrl) {
      ctl.openExternalUrl(fallbackInstallUrl);
    }
  };

  const hasScopeSection =
    !ctl.upgradeAppMissing &&
    (missingList.length > 0 ||
      hasUnknownScopes ||
      ctl.oauthWaiting ||
      Boolean(ctl.upgradeManualApp));
  const showDefaultSteps =
    !needsRefreshTokenFix &&
    !ctl.oauthWaiting &&
    !ctl.upgradeManualApp &&
    !ctl.upgradeAppMissing;
  const isAllClear =
    Boolean(account) &&
    !needsRefreshTokenFix &&
    !healthError &&
    !ctl.upgradeAppMissing &&
    !hasUnknownScopes &&
    missingList.length === 0 &&
    !ctl.oauthWaiting &&
    !ctl.upgradeManualApp;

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

      {/* 2. Top-level Confirmation Banner (persists cleanly after an issue card disappears) */}
      {ctl.notice?.area === 'issue' && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 px-3 py-2 text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span className="font-medium">{ctl.notice.text}</span>
        </div>
      )}

      {/* 3. Independent Issue Card 1: Refresh Token Recovery (disappears immediately once updated) */}
      {needsRefreshTokenFix && !ctl.upgradeManualApp && !ctl.oauthWaiting && (
        <RefreshTokenRecoveryCard
          ctl={ctl}
          area="issue"
          title="配置令牌（Refresh Token）已失效"
          onFallbackManual={openManualFallback}
        />
      )}

      {/* 4. Independent Issue Card 2: Bot / Slack App Health or Missing App */}
      {ctl.upgradeAppMissing ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription className="space-y-2">
            <div className="font-medium">
              当前机器人关联的 Slack App（
              {ctl.upgradeAppMissing.appId || appIdDisplay || '未知'}
              ）在 Slack 后台已不存在或当前令牌无权管理，无法继续为其补齐权限。
            </div>
            {ctl.upgradeAppMissing.errorMessage && (
              <div className="font-mono text-[10px] text-destructive/85">
                {ctl.upgradeAppMissing.errorMessage}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <Button
                type="button"
                size="xs"
                onClick={() => {
                  ctl.setUpgradeAppMissing(null);
                  onSwitchToManage('bot');
                }}
              >
                更换或新建 Bot
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  const missing = ctl.upgradeAppMissing!;
                  ctl.setUpgradeAppMissing(null);
                  ctl.setUpgradeManualApp({
                    appId: '',
                    installPageUrl: 'https://api.slack.com/apps',
                    factoryMissing: true,
                    manualReason: 'factory_expired',
                    fromAppNotFound: true,
                    addedScopes: missing.addedScopes,
                  });
                  ctl.setUpgradeBotTokenInput('');
                }}
              >
                手动粘贴新 Bot Token
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : (
        healthError && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription className="space-y-2">
              <div className="font-medium">{healthError}</div>
              {isInactiveOrRevoked && (
                <div className="text-[11px] leading-relaxed text-destructive/90">
                  检测到当前 Bot 凭证已失效或未激活。若该 Bot 所属应用仍存在，完成下方权限补全与重新授权可同步刷新凭证；若已停用或删除，请直接更换或新建 Bot。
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
        )
      )}

      {/* 5. Independent Issue Card 3: Missing Scopes & Action Box */}
      {hasScopeSection && (
        <>
          {missingList.length > 0 ? (
            <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/5 p-3">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>当前缺少以下 Slack 权限</span>
              </div>
              <div className="text-[11px] text-muted-foreground">受影响功能：{usesText}</div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {missingList.map((scope) => (
                  <Badge
                    key={scope}
                    variant="outline"
                    className="bg-background font-mono text-[10px]"
                  >
                    {scope}
                  </Badge>
                ))}
              </div>
            </div>
          ) : (
            hasUnknownScopes && (
              <div className="space-y-1.5 rounded-lg border border-amber-500/35 bg-amber-500/5 p-3">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>权限状态未知（未记录当前 Scopes）</span>
                </div>
                <div className="text-[11px] text-muted-foreground">
                  当前 Bot 凭证未记录已授权的权限列表，可直接点击下方按钮核对并补齐所需权限（{usesText}）。
                </div>
              </div>
            )
          )}

          <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
            <div className="text-xs font-medium text-foreground">处理步骤</div>
            {needsRefreshTokenFix && !ctl.oauthWaiting && !ctl.upgradeManualApp ? (
              <div className="space-y-2 text-[11px] leading-relaxed text-muted-foreground">
                <div>
                  请先完成上方 Refresh Token 更新，更新后即可一键补齐权限；或直接改用手动前往 App 后台补充。
                </div>
                <div>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="px-0 text-[11px]"
                    onClick={openManualFallback}
                  >
                    改用手动前往 App 后台补充
                  </Button>
                </div>
              </div>
            ) : (
              <>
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
              </>
            )}
          </div>
        </>
      )}

      {/* 6. All-Clear State */}
      {isAllClear && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-3 text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>当前 Bot 状态正常且所需权限已全部齐全，可以关闭此窗口继续使用。</span>
        </div>
      )}
    </div>
  );
}
