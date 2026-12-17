import { AlertCircle, CheckCircle2, Copy, ExternalLink, KeyRound, ShieldAlert, Sparkles, UserPlus } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import type { SlackChannelController } from './useSlackChannelController';

interface RefreshTokenRecoveryCardProps {
  ctl: SlackChannelController;
  area: 'issue' | 'channel';
  title?: string;
  onFallbackManual?: () => void;
}

export function RefreshTokenRecoveryCard({
  ctl,
  area,
  title = '',
  onFallbackManual,
}: RefreshTokenRecoveryCardProps) {
  const reauthErrorText =
    ctl.inlineRefreshTokenError ||
    ctl.upgradeFactoryReauth?.errorMessage ||
    ctl.appFactory?.authError?.message ||
    'Slack Refresh Token 无效或已被使用/吊销，请在 api.slack.com/apps 重新生成一对配置令牌';

  return (
    <div className="space-y-2 rounded-md border border-destructive/35 bg-destructive/5 p-2.5">
      {title && <div className="text-xs font-medium text-foreground">{title}</div>}
      <div className="flex items-start gap-2 text-xs font-medium text-destructive">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{reauthErrorText}</span>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        在 api.slack.com/apps 页面底部 Generate Token 获取；请勿与其他 Slack 插件共用同一条令牌
      </p>
      <a
        href={ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps'}
        target="_blank"
        rel="noreferrer"
        onClick={(e) =>
          ctl.openHref(e, ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps')
        }
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-primary hover:underline"
      >
        <span>前往 api.slack.com/apps 页面底部 Generate Token</span>
        <ExternalLink className="h-3 w-3" />
      </a>
      <Input
        type="password"
        value={ctl.inlineRefreshTokenInput}
        onChange={(e) => {
          ctl.setInlineRefreshTokenInput(e.target.value);
          if (ctl.inlineRefreshTokenError) ctl.setInlineRefreshTokenError('');
        }}
        placeholder="粘贴新的 Refresh Token (xoxe-1-...)"
        className="bg-background font-mono"
      />
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {onFallbackManual ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={ctl.savingFactory || ctl.upgradingScopes}
            onClick={onFallbackManual}
          >
            <span>改用手动前往 App 后台补充</span>
          </Button>
        ) : (
          <span />
        )}
        <Button
          type="button"
          size="xs"
          disabled={ctl.savingFactory || !ctl.inlineRefreshTokenInput.trim()}
          onClick={() => void ctl.handleSaveInlineRefreshToken(area)}
        >
          {ctl.savingFactory ? (
            <>
              <Spinner className="h-3 w-3" />
              <span>验证并更新中...</span>
            </>
          ) : (
            <>
              <KeyRound className="h-3 w-3" />
              <span>验证并更新 Refresh Token</span>
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

interface ScopeFixControlsProps {
  ctl: SlackChannelController;
  area: 'issue' | 'channel';
  defaultButtonLabel?: string;
}

export function ScopeFixControls({
  ctl,
  area,
  defaultButtonLabel = '补全权限并授权',
}: ScopeFixControlsProps) {
  const selectedAccount = ctl.selectedAccount;
  if (!selectedAccount) return null;

  const showReauthWaiting =
    ctl.oauthWaiting &&
    Boolean(ctl.oauthStatus?.existingAccountRecordId) &&
    ctl.oauthStatus?.authorizeUrl &&
    ctl.editing !== 'bot';
  const showManualUpgrade =
    ctl.upgradeManualApp &&
    (!ctl.upgradeManualApp.appId ||
      ctl.upgradeManualApp.appId === selectedAccount.appId ||
      !selectedAccount.appId);
  const showAppMissing = !showReauthWaiting && !showManualUpgrade && Boolean(ctl.upgradeAppMissing);
  const showFactoryReauth =
    !showReauthWaiting &&
    !showManualUpgrade &&
    !showAppMissing &&
    (Boolean(ctl.upgradeFactoryReauth) ||
      (Boolean(ctl.effectiveScopeGap) && Boolean(ctl.appFactory?.authError)));

  if (showReauthWaiting && ctl.oauthStatus?.authorizeUrl) {
    return (
      <div className="space-y-1.5 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-2.5">
        <div className="flex items-center gap-2 text-xs font-medium text-foreground">
          <Spinner className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span>已自动打开浏览器，请在 Slack 页面点击「Allow」完成重新授权...</span>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1">
          <a
            href={ctl.oauthStatus.authorizeUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => ctl.openHref(e, ctl.oauthStatus!.authorizeUrl)}
            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ExternalLink className="h-3 w-3" />
            <span>未弹出？重新打开</span>
          </a>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void ctl.copyAuthLink(ctl.oauthStatus!.authorizeUrl)}
          >
            <Copy className="h-3 w-3" />
            <span>复制链接</span>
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
      </div>
    );
  }

  if (showManualUpgrade && ctl.upgradeManualApp) {
    const manual = ctl.upgradeManualApp;
    return (
      <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5">
        <div className="text-[11px] font-medium text-foreground">
          {manual.manualReason === 'factory_expired'
            ? 'Config Refresh Token 已失效，请按以下步骤手动完成权限补齐：'
            : manual.factoryMissing
              ? '尚未配置 App Factory Refresh Token，请按以下步骤手动完成权限补齐：'
              : 'Manifest 权限已自动更新，请按以下步骤完成重装并更新 Token：'}
        </div>
        <div className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
          <div>
            1. 打开 Slack App 后台
            {manual.addedScopes.length > 0 && (
              <span className="ml-1 font-mono text-[10px]">
                (Bot Token Scopes: {manual.addedScopes.join(', ')})
              </span>
            )}
          </div>
          <div>
            2.{' '}
            {manual.factoryMissing || manual.manualReason === 'factory_expired'
              ? '在 OAuth & Permissions 添加上述缺失 Scopes 并点击 Reinstall to Workspace'
              : '在打开的页面点击 Reinstall to Workspace 确认新权限'}
          </div>
          <div>3. 粘贴重新安装后生成的新 Bot Token 并点击右侧「更新」验证</div>
        </div>
        {manual.installPageUrl && (
          <a
            href={manual.installPageUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => ctl.openHref(e, manual.installPageUrl)}
            className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>前往 Slack App 后台并点击 Reinstall to Workspace</span>
          </a>
        )}
        <div className="flex items-center gap-1.5">
          <Input
            type="password"
            value={ctl.upgradeBotTokenInput}
            onChange={(e) => ctl.setUpgradeBotTokenInput(e.target.value)}
            placeholder="粘贴重装后的新 Bot Token (xoxb-...)"
            className="flex-1 font-mono"
          />
          <Button
            type="button"
            size="xs"
            disabled={ctl.verifying || !ctl.upgradeBotTokenInput.trim()}
            onClick={() =>
              void ctl.handleSaveManualAccount({
                accountRecordId: selectedAccount.id,
                appId: manual.fromAppNotFound ? '' : manual.appId || selectedAccount.appId,
                botToken: ctl.upgradeBotTokenInput,
              })
            }
          >
            {ctl.verifying ? '验证中...' : '更新'}
          </Button>
        </div>
      </div>
    );
  }

  if (showAppMissing && ctl.upgradeAppMissing) {
    const missing = ctl.upgradeAppMissing;
    const appLabel = missing.appId || selectedAccount.appId || '未知';
    return (
      <div className="space-y-2 rounded-md border border-destructive/35 bg-destructive/5 p-2.5">
        <div className="flex items-start gap-2 text-xs font-medium text-destructive">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            当前机器人关联的 Slack App（{appLabel}）在 Slack 后台已不存在或当前令牌无权访问，无法继续为其补齐权限。
          </span>
        </div>
        {missing.errorMessage && (
          <div className="font-mono text-[10px] text-muted-foreground">{missing.errorMessage}</div>
        )}
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <Button
            type="button"
            size="xs"
            onClick={() => {
              ctl.setUpgradeAppMissing(null);
              if (ctl.view === 'setup') {
                ctl.setSetupStep(0);
              } else {
                ctl.setView('manage');
                ctl.setEditing('bot');
              }
            }}
          >
            <span>更换或新建 Bot</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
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
            <span>手动粘贴新 Bot Token</span>
          </Button>
        </div>
      </div>
    );
  }

  if (showFactoryReauth) {
    const fallbackAppId = ctl.upgradeFactoryReauth?.appId || selectedAccount.appId || '';
    const fallbackInstallUrl =
      ctl.upgradeFactoryReauth?.installPageUrl ||
      (fallbackAppId ? `https://api.slack.com/apps/${encodeURIComponent(fallbackAppId)}/oauth` : '');
    const fallbackScopes = ctl.upgradeFactoryReauth?.addedScopes?.length
      ? ctl.upgradeFactoryReauth.addedScopes
      : ctl.effectiveScopeGap?.missing || [];

    return (
      <RefreshTokenRecoveryCard
        ctl={ctl}
        area={area}
        onFallbackManual={() => {
          ctl.setUpgradeFactoryReauth(null);
          ctl.setInlineRefreshTokenError('');
          ctl.setUpgradeManualApp({
            appId: fallbackAppId,
            installPageUrl:
              fallbackInstallUrl ||
              ctl.onboarding?.configTokensUrl ||
              'https://api.slack.com/apps',
            factoryMissing: true,
            manualReason: 'factory_expired',
            addedScopes: fallbackScopes,
          });
          ctl.setUpgradeBotTokenInput('');
          if (fallbackInstallUrl) {
            ctl.openExternalUrl(fallbackInstallUrl);
          }
        }}
      />
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      <Button
        type="button"
        size="xs"
        disabled={ctl.upgradingScopes}
        onClick={() => void ctl.handleUpgradeScopes()}
      >
        {ctl.upgradingScopes ? (
          <>
            <Spinner className="h-3 w-3" />
            <span>正在补全并打开浏览器...</span>
          </>
        ) : (
          <>
            <Sparkles className="h-3 w-3" />
            <span>{defaultButtonLabel}</span>
          </>
        )}
      </Button>
    </div>
  );
}

interface IssueRowProps {
  ctl: SlackChannelController;
}

export function IssueRow({ ctl }: IssueRowProps) {
  const issue = ctl.topIssue;

  if (!issue) {
    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>连接正常</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={!ctl.effectiveChannelId || ctl.testing || ctl.saving}
            onClick={() => void ctl.handleTestSend()}
          >
            {ctl.testing ? '发送中...' : '发送测试'}
          </Button>
        </div>
        {ctl.errors.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
        {ctl.notice?.area === 'issue' && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
        )}
      </div>
    );
  }

  if (issue.kind === 'connection') {
    const isChannelOrMembershipError = /channel_not_found|not_in_channel/i.test(issue.text);
    const isNotMember = Boolean(
      !ctl.showManualChannel && ctl.selectedTargetObj && !ctl.selectedTargetObj.isMember
    );
    const botHandle = ctl.selectedAccount?.accountName || 'Control';
    const showPublicJoin =
      isNotMember && ctl.selectedTargetObj?.kind !== 'private_channel';
    const showInviteCopy =
      isChannelOrMembershipError ||
      (isNotMember && ctl.selectedTargetObj?.kind === 'private_channel');

    return (
      <div className="space-y-1.5">
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription className="space-y-2">
            <div className="space-y-1">
              <div>{issue.text}</div>
              {isChannelOrMembershipError && (
                <div className="text-[11px] opacity-90">
                  若刚更换或重建了 Bot，私有频道需在 Slack 内重新邀请该 Bot，或切换/新建频道
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {showPublicJoin && (
                <Button
                  type="button"
                  size="xs"
                  disabled={ctl.joiningChannel || ctl.loadingTargets}
                  onClick={() => void ctl.handleJoinChannel()}
                >
                  <UserPlus className="h-3 w-3" />
                  <span>{ctl.joiningChannel ? '加入中...' : '让 Bot 加入'}</span>
                </Button>
              )}
              {showInviteCopy && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void ctl.handleCopyInvite(botHandle)}
                >
                  <Copy className="h-3 w-3" />
                  <span>
                    {ctl.copiedInvite ? '已复制' : `复制 /invite @${botHandle} 命令`}
                  </span>
                </Button>
              )}
              {isChannelOrMembershipError && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => ctl.setEditing('channel')}
                >
                  切换 / 新建频道
                </Button>
              )}
              {ctl.effectiveScopeGap && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => ctl.setView('permissions')}
                >
                  补齐缺失权限
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={!ctl.effectiveChannelId || ctl.testing || ctl.saving}
                onClick={() => void ctl.handleTestSend()}
              >
                {ctl.testing ? '测试中...' : '重新测试'}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
        {ctl.errors.issue && ctl.errors.issue !== issue.text && (
          <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>
        )}
        {ctl.notice?.area === 'issue' && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
        )}
      </div>
    );
  }

  if (issue.kind === 'not_member') {
    const isPrivate = issue.target.kind === 'private_channel';
    return (
      <div className="space-y-1.5">
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1">
              {isPrivate
                ? `Bot 尚未加入私有频道 #${issue.target.name}`
                : `Bot 尚未加入公开频道 #${issue.target.name}`}
            </span>
            {isPrivate ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void ctl.handleCopyInvite(ctl.selectedAccount?.accountName || 'Control')}
              >
                <Copy className="h-3 w-3" />
                <span>{ctl.copiedInvite ? '已复制' : '复制 /invite 命令'}</span>
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                disabled={ctl.joiningChannel || ctl.loadingTargets}
                onClick={() => void ctl.handleJoinChannel()}
              >
                <UserPlus className="h-3 w-3" />
                <span>{ctl.joiningChannel ? '加入中...' : '让 Bot 加入'}</span>
              </Button>
            )}
          </AlertDescription>
        </Alert>
        {ctl.errors.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
        {ctl.notice?.area === 'issue' && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
        )}
      </div>
    );
  }

  const usesText = issue.gap?.uses?.length ? issue.gap.uses.join('、') : '补充所需 Slack 权限';
  const missingList = issue.gap?.missing || [];

  return (
    <div className="space-y-1.5">
      <Alert variant="warning">
        <ShieldAlert />
        <AlertDescription className="space-y-2">
          <div className="font-medium text-foreground">缺少权限：{usesText}</div>
          {missingList.length > 0 && (
            <div className="font-mono text-[10px] text-muted-foreground">
              {missingList.join(', ')}
            </div>
          )}
          <ScopeFixControls ctl={ctl} area="issue" defaultButtonLabel="补全权限并授权" />
        </AlertDescription>
      </Alert>
      {ctl.errors.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
      {ctl.notice?.area === 'issue' && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
      )}
    </div>
  );
}
