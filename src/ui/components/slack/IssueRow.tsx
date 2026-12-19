import { AlertCircle, CheckCircle2, Copy, ExternalLink, KeyRound, ShieldAlert, Sparkles, UserPlus } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import type { SlackChannelController } from './useSlackChannelController';

export function openManualFactoryFallback(
  ctl: Pick<
    SlackChannelController,
    | 'setUpgradeFactoryReauth'
    | 'setInlineRefreshTokenError'
    | 'setUpgradeManualApp'
    | 'setUpgradeBotTokenInput'
    | 'openExternalUrl'
    | 'onboarding'
  >,
  opts: {
    appId: string;
    installPageUrl: string;
    addedScopes: string[];
  }
) {
  ctl.setUpgradeFactoryReauth(null);
  ctl.setInlineRefreshTokenError('');
  ctl.setUpgradeManualApp({
    appId: opts.appId,
    installPageUrl:
      opts.installPageUrl || ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps',
    factoryMissing: true,
    manualReason: 'factory_expired',
    addedScopes: opts.addedScopes,
  });
  ctl.setUpgradeBotTokenInput('');
  if (opts.installPageUrl) {
    ctl.openExternalUrl(opts.installPageUrl);
  }
}

export function openManualAppNotFoundFallback(
  ctl: Pick<
    SlackChannelController,
    | 'setUpgradeAppMissing'
    | 'setUpgradeManualApp'
    | 'setUpgradeBotTokenInput'
    | 'setUpgradeAppTokenInput'
  >,
  addedScopes: string[]
) {
  ctl.setUpgradeAppMissing(null);
  ctl.setUpgradeManualApp({
    appId: '',
    installPageUrl: 'https://api.slack.com/apps',
    factoryMissing: true,
    manualReason: 'app_not_found',
    fromAppNotFound: true,
    addedScopes,
  });
  ctl.setUpgradeBotTokenInput('');
  ctl.setUpgradeAppTokenInput?.('');
}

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
    <Alert variant="destructive" className="p-2.5">
      <AlertCircle />
      <div className="min-w-0 flex-1 space-y-2">
        {title && <AlertTitle className="text-foreground">{title}</AlertTitle>}
        <AlertDescription className="space-y-2 opacity-100">
          <div className="font-medium text-destructive">{reauthErrorText}</div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            在 api.slack.com/apps 页面底部 Generate Token 获取；请勿与其他 Slack 插件共用同一条令牌
          </p>
          <Button variant="link" size="inline" asChild>
            <a
              href={ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps'}
              target="_blank"
              rel="noreferrer"
              onClick={(e) =>
                ctl.openHref(e, ctl.onboarding?.configTokensUrl || 'https://api.slack.com/apps')
              }
            >
              <span>前往 api.slack.com/apps 页面底部 Generate Token</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </Button>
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
        </AlertDescription>
      </div>
    </Alert>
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
      <Alert variant="info" className="p-2.5">
        <Spinner className="text-sky-600 dark:text-sky-400" />
        <AlertDescription className="min-w-0 flex-1 space-y-1.5 opacity-100">
          <div className="text-xs font-medium text-foreground">
            已自动打开浏览器，请在 Slack 页面点击「Allow」完成重新授权...
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1">
            <Button variant="ghost" size="xs" asChild>
              <a
                href={ctl.oauthStatus.authorizeUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => ctl.openHref(e, ctl.oauthStatus!.authorizeUrl)}
                className="text-muted-foreground hover:text-foreground"
              >
                <ExternalLink className="h-3 w-3" />
                <span>未弹出？重新打开</span>
              </a>
            </Button>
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
        </AlertDescription>
      </Alert>
    );
  }

  if (showManualUpgrade && ctl.upgradeManualApp) {
    const manual = ctl.upgradeManualApp;
    const isAppNotFoundManual =
      manual.manualReason === 'app_not_found' || Boolean(manual.fromAppNotFound);
    return (
      <Alert variant="warning" className="p-2.5">
        <ShieldAlert />
        <AlertDescription className="min-w-0 flex-1 space-y-2 opacity-100">
          <div className="text-[11px] font-medium text-foreground">
            {isAppNotFoundManual
              ? '原 Slack App 已不存在，请按以下步骤新建或选择可用 App 并更新 Bot Token：'
              : manual.manualReason === 'factory_expired'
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
              {isAppNotFoundManual
                ? '在对应 Slack App 的 OAuth & Permissions 确认上述 Scopes 并安装到工作区'
                : manual.factoryMissing || manual.manualReason === 'factory_expired'
                  ? '在 OAuth & Permissions 添加上述缺失 Scopes 并点击 Reinstall to Workspace'
                  : '在打开的页面点击 Reinstall to Workspace 确认新权限'}
            </div>
            <div>3. 粘贴重新安装后生成的新 Bot Token 并点击右侧「更新」验证</div>
          </div>
          {manual.installPageUrl && (
            <Button size="sm" className="w-full" asChild>
              <a
                href={manual.installPageUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => ctl.openHref(e, manual.installPageUrl)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>
                  {isAppNotFoundManual
                    ? '前往 Slack App 后台新建或打开可用 App'
                    : '前往 Slack App 后台并点击 Reinstall to Workspace'}
                </span>
              </a>
            </Button>
          )}
          {manual.fromAppNotFound && selectedAccount.transportMode === 'socket' && (
            <Input
              type="password"
              value={ctl.upgradeAppTokenInput || ''}
              onChange={(e) => ctl.setUpgradeAppTokenInput?.(e.target.value)}
              placeholder="可选：新 App 的 App-Level Token (xapp-...)，留空则切为 HTTP 轮询"
              className="bg-background font-mono"
            />
          )}
          <div className="flex items-center gap-1.5">
            <Input
              type="password"
              value={ctl.upgradeBotTokenInput}
              onChange={(e) => ctl.setUpgradeBotTokenInput(e.target.value)}
              placeholder="粘贴重装后的新 Bot Token (xoxb-...)"
              className="flex-1 bg-background font-mono"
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
                  appToken: ctl.upgradeAppTokenInput,
                  fromAppNotFound: Boolean(manual.fromAppNotFound),
                })
              }
            >
              {ctl.verifying ? '验证中...' : '更新'}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    );
  }

  if (showAppMissing && ctl.upgradeAppMissing) {
    const missing = ctl.upgradeAppMissing;
    const appLabel = missing.appId || selectedAccount.appId || '未知';
    return (
      <Alert variant="destructive" className="p-2.5">
        <AlertCircle />
        <AlertDescription className="min-w-0 flex-1 space-y-2 opacity-100">
          <div className="text-xs font-medium text-destructive">
            当前机器人关联的 Slack App（{appLabel}）在 Slack 后台已不存在或当前令牌无权访问，无法继续为其补齐权限。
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
              onClick={() => openManualAppNotFoundFallback(ctl, missing.addedScopes)}
            >
              <span>手动粘贴新 Bot Token</span>
            </Button>
          </div>
        </AlertDescription>
      </Alert>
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
        onFallbackManual={() =>
          openManualFactoryFallback(ctl, {
            appId: fallbackAppId,
            installPageUrl: fallbackInstallUrl,
            addedScopes: fallbackScopes,
          })
        }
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

function HealthyConnectionRow({ ctl }: { ctl: SlackChannelController }) {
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
      {ctl.errors?.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
      {ctl.notice?.area === 'issue' && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
      )}
    </div>
  );
}

interface IssueRowProps {
  ctl: SlackChannelController;
}

export function IssueRow({ ctl }: IssueRowProps) {
  const issue = ctl.topIssue;

  if (!issue) {
    return <HealthyConnectionRow ctl={ctl} />;
  }

  if (issue.kind === 'connection') {
    const isInactiveOrRevoked = /account_inactive|token_revoked|invalid_auth/i.test(issue.text);
    const isArchivedChannel = /is_archived/i.test(issue.text);
    const isChannelOrMembershipError = /channel_not_found|not_in_channel/i.test(issue.text);
    const showSwitchChannel = isChannelOrMembershipError || isArchivedChannel;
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
              {isInactiveOrRevoked && (
                <div className="text-[11px] opacity-90">
                  检测到当前 Bot 凭证已失效或未激活。若该 Bot 已停用或删除，请直接更换或新建 Bot。
                </div>
              )}
              {isArchivedChannel && (
                <div className="text-[11px] opacity-90">
                  目标频道已在 Slack 中归档，无法继续收发消息；请先在 Slack 取消归档，或直接切换/新建其他频道。
                </div>
              )}
              {isChannelOrMembershipError && (
                <div className="text-[11px] opacity-90">
                  若刚更换或重建了 Bot，私有频道需在 Slack 内重新邀请该 Bot，或切换/新建频道
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {isInactiveOrRevoked && (
                <Button type="button" size="xs" onClick={() => ctl.setEditing('bot')}>
                  更换或新建 Bot
                </Button>
              )}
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
              {showSwitchChannel && (
                <Button
                  type="button"
                  size="xs"
                  variant={isArchivedChannel ? 'default' : 'outline'}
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
        {ctl.errors?.issue && ctl.errors.issue !== issue.text && (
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
        {ctl.errors?.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
        {ctl.notice?.area === 'issue' && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
        )}
      </div>
    );
  }

  if (issue.kind === 'factory_reauth') {
    const primaryCopy =
      'Slack 配置令牌（Refresh Token）已失效，不影响当前收发，但新建 Bot 或一键补齐权限需先更新。';
    const detailText = issue.text && issue.text !== primaryCopy ? issue.text : '';
    return (
      <div className="space-y-2">
        <HealthyConnectionRow ctl={ctl} />
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="space-y-2">
            <div className="space-y-0.5">
              <div className="font-medium text-foreground">{primaryCopy}</div>
              {detailText && (
                <div className="text-[11px] text-muted-foreground">{detailText}</div>
              )}
            </div>
            <div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => ctl.setEditing('advanced')}
              >
                更新配置令牌
              </Button>
            </div>
          </AlertDescription>
        </Alert>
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
      {ctl.errors?.issue && <p className="text-[11px] text-destructive">{ctl.errors.issue}</p>}
      {ctl.notice?.area === 'issue' && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
      )}
    </div>
  );
}
