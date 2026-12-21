import { Check, Copy, ExternalLink, KeyRound, Sparkles, Trash2 } from 'lucide-react';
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
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Item, ItemGroup } from '@/components/ui/item';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Spinner } from '@/components/ui/spinner';
import type { SlackChannelController } from './useSlackChannelController';

interface BotConnectStepProps {
  ctl: SlackChannelController;
  onConnected: (accountId: string) => void;
}

export function BotConnectStep({ ctl, onConnected }: BotConnectStepProps) {
  const showTokenInput =
    !ctl.appFactory?.configured || Boolean(ctl.appFactory?.authError) || ctl.editingFactoryToken;
  const credentialFields = (ctl.providerMeta?.credentialFields || []).filter(
    (f) => f.key !== 'appToken'
  );
  const manualFields =
    credentialFields.length > 0
      ? credentialFields
      : [
          {
            key: 'botToken',
            label: 'Bot Token (xoxb-...)',
            placeholder: 'xoxb-...',
            helpText: '',
            type: 'password',
          },
        ];

  return (
    <div className="space-y-3">
      {ctl.providerAccounts.length > 0 && (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-muted-foreground">已连接的机器人</div>
          <ItemGroup>
            {ctl.providerAccounts.map((a) => {
              const isSelected = a.id === ctl.accountId;
              const boundEntries = ctl.accountBindingsMap?.[a.id] || [];
              const boundRepos = Array.from(
                new Set(boundEntries.map((b) => b.repo).filter(Boolean))
              );
              const otherBoundRepos = boundRepos.filter((r) => r !== ctl.subscription?.repo);
              const runtimeErr = String(ctl.channelRuntimeStatus?.[a.id]?.lastError || '');
              const isDeadAccount =
                /account_inactive|token_revoked|invalid_auth/i.test(runtimeErr) ||
                (isSelected &&
                  ctl.liveHealth?.healthState === 'error' &&
                  /account_inactive|token_revoked|invalid_auth/i.test(
                    ctl.liveHealth.errorText || ''
                  ));
              return (
                <Item
                  key={a.id}
                  onClick={() => onConnected(a.id)}
                  className={isSelected ? 'bg-primary/5' : ''}
                >
                  <RoleAvatar
                    role="control"
                    size="sm"
                    imageUrl={ctl.accountAvatars[a.id]}
                    label={a.label || a.accountName || a.id}
                  />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="truncate font-medium text-foreground">
                      {a.label || a.accountName || a.id}
                    </div>
                    <div
                      className="truncate font-mono text-[11px] text-muted-foreground"
                      title={boundRepos.length > 0 ? `已绑定仓库: ${boundRepos.join(', ')}` : undefined}
                    >
                      {a.workspaceName || 'Slack'}
                      {a.botId
                        ? ` | Bot ID: ${a.botId}`
                        : a.accountId
                          ? ` | User ID: ${a.accountId}`
                          : ''}
                      {a.appId ? ` | App: ${a.appId}` : ''}
                      {a.tokenMask ? ` | ${a.tokenMask}` : ''}
                      {boundRepos.length > 0
                        ? ` | 已绑定 ${boundRepos.length} 仓库 (${boundRepos.join(', ')})`
                        : ''}
                    </div>
                  </div>
                  <div
                    className="flex shrink-0 items-center gap-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {isSelected && <Check className="h-3.5 w-3.5 text-primary" />}
                    {(!isSelected || isDeadAccount) && (
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6 text-destructive hover:bg-destructive/10"
                            title="移除该凭证"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent onClick={(e) => e.stopPropagation()}>
                          <AlertDialogHeader>
                            <AlertDialogTitle>确认移除该渠道凭证？</AlertDialogTitle>
                            <AlertDialogDescription>
                              {otherBoundRepos.length > 0
                                ? `该机器人正被以下其他仓库共用：${otherBoundRepos.join('、')}。移除后这些仓库的 Slack 渠道都将断开并清空消息游标，确定继续？`
                                : isSelected
                                  ? '该失效凭证当前正被绑定，移除后将断开当前渠道并回到重新连接步骤。'
                                  : '移除后当前账号绑定将失效，如需恢复需重新验证令牌。'}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>取消</AlertDialogCancel>
                            <AlertDialogAction
                              variant="destructive"
                              onClick={() => void ctl.handleDeleteAccount(a.id)}
                            >
                              确认移除
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    )}
                  </div>
                </Item>
              );
            })}
          </ItemGroup>
          <div className="flex items-center gap-2 pt-1">
            <Separator className="flex-1" />
            <span className="shrink-0 text-[10px] text-muted-foreground">或新建一个</span>
            <Separator className="flex-1" />
          </div>
        </div>
      )}

      {ctl.botMode === 'auto' ? (
        <div className="space-y-2.5">
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="space-y-1">
              <Label htmlFor="slack-bot-name">Bot 名称</Label>
              <Input
                id="slack-bot-name"
                value={ctl.botNameInput}
                onChange={(e) => {
                  ctl.setBotNameInput(e.target.value);
                  ctl.setDuplicateBotAccount(null);
                }}
                placeholder="Control"
              />
              {ctl.botNameError && (
                <p className="text-[11px] text-destructive">{ctl.botNameError}</p>
              )}
            </div>

            {ctl.factoryWorkspaces?.length > 0 && (
              <div className="space-y-1">
                <Label htmlFor="slack-factory-workspace">Slack 工作区</Label>
                <Select
                  value={ctl.workspaceValue}
                  onValueChange={ctl.chooseWorkspace}
                  disabled={ctl.creatingApp || ctl.oauthWaiting || Boolean(ctl.createdManualApp)}
                >
                  <SelectTrigger id="slack-factory-workspace">
                    <SelectValue placeholder="选择要创建 Bot 的工作区" />
                  </SelectTrigger>
                  <SelectContent>
                    {ctl.factoryWorkspaces.map((w) => (
                      <SelectItem key={w.teamId} value={w.teamId}>
                        {w.workspaceName ? `${w.workspaceName} (${w.teamId})` : w.teamId}
                      </SelectItem>
                    ))}
                    <SelectItem value="new">添加其他工作区</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {ctl.workspaceRequired ? null : showTokenInput ? (
              <div className="space-y-1.5 rounded-md border border-border bg-background p-2.5">
                <Label htmlFor="slack-factory-refresh-token">Slack 配置令牌（Refresh Token）</Label>
                {ctl.appFactory?.authError && (
                  <p className="text-[11px] font-medium text-destructive">
                    {ctl.appFactory.authError.message ||
                      '当前 Slack 配置令牌已失效或被吊销，请重新生成并粘贴新的 Refresh Token'}
                  </p>
                )}
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  每个工作区只需配置一次，新项目会自动复用。请使用该工作区在 Slack 生成的专用令牌。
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
                    <span>前往 api.slack.com/apps 获取令牌</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </Button>
                <Input
                  id="slack-factory-refresh-token"
                  type="password"
                  value={ctl.factoryTokenInput}
                  onChange={(e) => ctl.setFactoryTokenInput(e.target.value)}
                  placeholder="xoxe-1-..."
                  className="font-mono"
                />
                {ctl.appFactory?.configured && !ctl.appFactory.authError && ctl.editingFactoryToken && (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        ctl.setEditingFactoryToken(false);
                        ctl.setFactoryTokenInput('');
                      }}
                    >
                      取消更换
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">
                  使用已保存的配置令牌 {ctl.appFactory?.refreshTokenMask || '已保存'}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => ctl.setEditingFactoryToken(true)}
                >
                  更换
                </Button>
              </div>
            )}

            {ctl.errors.bot && <p className="text-[11px] text-destructive">{ctl.errors.bot}</p>}
            {ctl.notice?.area === 'bot' && (
              <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                {ctl.notice.text}
              </p>
            )}

            {ctl.duplicateBotAccount && (
              <Alert variant="warning">
                <AlertDescription className="space-y-2">
                  <div>
                    工作区已存在同名 Bot「{ctl.duplicateBotAccount.accountName || ctl.duplicateBotAccount.label}」
                    {ctl.duplicateBotAccount.tokenMask
                      ? ` (${ctl.duplicateBotAccount.tokenMask})`
                      : ''}
                    。
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      onClick={() => {
                        const existingId = ctl.duplicateBotAccount?.id || '';
                        ctl.setDuplicateBotAccount(null);
                        if (existingId) onConnected(existingId);
                      }}
                    >
                      直接复用该 Bot
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={ctl.creatingApp}
                      onClick={() => void ctl.handleCreateSlackBotApp(true)}
                    >
                      仍创建新 Bot
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => ctl.setDuplicateBotAccount(null)}
                    >
                      取消
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {ctl.oauthWaiting &&
              !ctl.oauthStatus?.existingAccountRecordId &&
              ctl.oauthStatus?.authorizeUrl && (
              <Alert variant="info" className="p-2.5">
                <Spinner className="text-sky-600 dark:text-sky-400" />
                <AlertDescription className="min-w-0 flex-1 space-y-1.5 opacity-100">
                  <div className="text-xs font-medium text-foreground">
                    已自动打开浏览器，请在 Slack 页面点击「Allow」完成授权...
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
            )}

            {ctl.createdManualApp && (
              <Alert variant="success" className="p-2.5">
                <AlertDescription className="min-w-0 flex-1 space-y-2.5 opacity-100">
                  <div className="text-[11px] font-medium text-foreground">
                    已创建应用「{ctl.createdManualApp.botName}」，安装后请粘贴 Bot Token：
                  </div>
                  <Button variant="outline" size="sm" asChild>
                    <a
                      href={ctl.createdManualApp.installPageUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => ctl.openHref(e, ctl.createdManualApp!.installPageUrl)}
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>未弹出？重新打开安装页</span>
                    </a>
                  </Button>
                  <div className="space-y-1.5">
                    <Input
                      type="password"
                      value={ctl.createdBotTokenInput}
                      onChange={(e) => ctl.setCreatedBotTokenInput(e.target.value)}
                      placeholder="粘贴安装后生成的 Bot Token (xoxb-...)"
                      className="bg-background font-mono"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={ctl.verifying}
                        onClick={() => ctl.cancelCreatedManualApp()}
                      >
                        取消 / 更换名称
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={ctl.verifying || !ctl.createdBotTokenInput.trim()}
                        onClick={() => {
                          void (async () => {
                            const newId = await ctl.handleSaveManualAccount({
                              appId: ctl.createdManualApp!.appId,
                              botToken: ctl.createdBotTokenInput,
                            });
                            if (newId) onConnected(newId);
                          })();
                        }}
                      >
                        {ctl.verifying ? '验证中...' : '验证并完成连接'}
                      </Button>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {!ctl.oauthWaiting && !ctl.createdManualApp && !ctl.duplicateBotAccount && (
              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={
                  ctl.creatingApp ||
                  ctl.workspaceRequired ||
                  Boolean(ctl.botNameError) ||
                  !ctl.botNameInput.trim() ||
                  (showTokenInput && !ctl.factoryTokenInput.trim())
                }
                onClick={() => void ctl.handleCreateSlackBotApp(false)}
              >
                {ctl.creatingApp ? (
                  <>
                    <Spinner className="h-3.5 w-3.5" />
                    <span>正在创建并打开浏览器...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>创建并授权</span>
                  </>
                )}
              </Button>
            )}
          </div>

          <div className="flex justify-end">
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto p-0 text-[11px] text-muted-foreground"
              onClick={() => {
                ctl.setBotMode('manual');
                ctl.setError('bot', '');
              }}
            >
              已有 Bot Token？手动接入
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
            <div className="space-y-1">
              <Label htmlFor="slack-manual-label">连接备注名称 (可选)</Label>
              <Input
                id="slack-manual-label"
                value={ctl.accountLabel}
                onChange={(e) => ctl.setAccountLabel(e.target.value)}
                placeholder="如: Control 机器人"
              />
            </div>

            {manualFields.map((field) => (
              <div key={field.key} className="space-y-1">
                <Label htmlFor={`slack-cred-${field.key}`}>{field.label}</Label>
                <Input
                  id={`slack-cred-${field.key}`}
                  type={field.type === 'password' ? 'password' : 'text'}
                  value={ctl.credValues[field.key] || ''}
                  onChange={(e) =>
                    ctl.setCredValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  placeholder={field.placeholder || ''}
                  className="font-mono"
                />
                {field.helpText && (
                  <p className="text-[11px] text-muted-foreground">{field.helpText}</p>
                )}
              </div>
            ))}

            <div className="space-y-1">
              <Label htmlFor="slack-cred-appToken">App-Level Token (xapp-...，可选)</Label>
              <Input
                id="slack-cred-appToken"
                type="password"
                value={ctl.credValues.appToken || ''}
                onChange={(e) =>
                  ctl.setCredValues((prev) => ({ ...prev, appToken: e.target.value }))
                }
                placeholder="xapp-..."
                className="font-mono"
              />
              <p className="text-[11px] text-muted-foreground">
                填写 xapp-... 可保留或启用长连接模式；留空则使用 HTTP 轮询（后续也可在「高级」中配置）。
              </p>
            </div>

            {ctl.onboardingUrl && (
              <Button variant="link" size="inline" asChild>
                <a
                  href={ctl.onboardingUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => ctl.openHref(e, ctl.onboardingUrl)}
                >
                  <span>打开预填 Manifest 创建页</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              </Button>
            )}

            {ctl.errors.bot && <p className="text-[11px] text-destructive">{ctl.errors.bot}</p>}
            {ctl.notice?.area === 'bot' && (
              <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                {ctl.notice.text}
              </p>
            )}

            <div className="flex justify-end pt-0.5">
              <Button
                type="button"
                size="sm"
                disabled={ctl.verifying}
                onClick={() => {
                  void (async () => {
                    const newId = await ctl.handleSaveManualAccount();
                    if (newId) onConnected(newId);
                  })();
                }}
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>{ctl.verifying ? '验证中...' : '验证并连接'}</span>
              </Button>
            </div>
          </div>

          <div className="flex justify-end">
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto p-0 text-[11px] text-muted-foreground"
              onClick={() => {
                ctl.setBotMode('auto');
                ctl.setError('bot', '');
              }}
            >
              返回自动创建
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
