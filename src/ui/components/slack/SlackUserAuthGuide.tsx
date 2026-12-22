import * as React from 'react';
import { AlertCircle, ArrowUpRight, ChevronDown, ChevronRight, KeyRound } from 'lucide-react';
import type { AppState, SlackOAuthStatus } from '@/types';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import type { SlackUserAuthGuideInfo } from './types';

export interface SlackUserAuthGuideProps {
  subscriptionId?: string;
  accountId?: string;
  teamId?: string;
  guide: SlackUserAuthGuideInfo;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated?: (nextState: AppState) => void;
  onOpenExternalUrl?: (url: string) => Promise<unknown> | void;
  onAuthorized?: (res: any) => void;
  onOAuthStarted?: (oauthStatus: SlackOAuthStatus, browserOpened?: boolean) => void;
  onDismiss?: () => void;
  fallbackAction?: React.ReactNode;
  className?: string;
}

export function SlackUserAuthGuide({
  subscriptionId = '',
  accountId = '',
  teamId = '',
  guide,
  callUiTool,
  onStateUpdated,
  onOpenExternalUrl,
  onAuthorized,
  onOAuthStarted,
  onDismiss,
  fallbackAction,
  className,
}: SlackUserAuthGuideProps) {
  const [userTokenInput, setUserTokenInput] = React.useState('');
  const [savingToken, setSavingToken] = React.useState(false);
  const [tokenError, setTokenError] = React.useState('');

  const [clientOpen, setClientOpen] = React.useState(false);
  const [clientIdInput, setClientIdInput] = React.useState('');
  const [clientSecretInput, setClientSecretInput] = React.useState('');
  const [savingClient, setSavingClient] = React.useState(false);
  const [clientError, setClientError] = React.useState('');

  const resolvedTeamId = String(guide.teamId || teamId || '').trim();
  const resolvedAppId = String(guide.appId || '').trim();
  const installPageUrl =
    guide.installPageUrl ||
    (resolvedAppId
      ? `https://api.slack.com/apps/${encodeURIComponent(resolvedAppId)}/oauth`
      : 'https://api.slack.com/apps');
  const generalPageUrl =
    guide.generalPageUrl ||
    (resolvedAppId
      ? `https://api.slack.com/apps/${encodeURIComponent(resolvedAppId)}/general`
      : 'https://api.slack.com/apps');

  const openExternal = async (url: string) => {
    if (!url) return;
    if (onOpenExternalUrl) {
      await onOpenExternalUrl(url);
    } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleSaveUserToken = async () => {
    if (savingToken) return;
    const cleanToken = userTokenInput.trim();
    if (!cleanToken) {
      setTokenError('请先粘贴 User OAuth Token (xoxp-...)');
      return;
    }
    if (!cleanToken.startsWith('xoxp-')) {
      setTokenError('个人授权仅支持 User OAuth Token (xoxp-...)，请勿粘贴 Bot Token (xoxb-...)');
      return;
    }
    setSavingToken(true);
    setTokenError('');
    try {
      const res = await callUiTool('ui_channel_save_user_token', {
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
        userToken: cleanToken,
      });
      if (res?.state && onStateUpdated) {
        onStateUpdated(res.state as AppState);
      }
      if (res?.ok === false) {
        setTokenError(String(res.error || 'User Token 验证失败，请检查权限与工作区'));
        return;
      }
      setUserTokenInput('');
      setTokenError('');
      onAuthorized?.(res);
    } catch (err: any) {
      setTokenError(String(err?.message || '验证 User Token 失败'));
    } finally {
      setSavingToken(false);
    }
  };

  const handleSaveOAuthClient = async () => {
    if (savingClient) return;
    const cleanClientId = clientIdInput.trim();
    const cleanClientSecret = clientSecretInput.trim();
    if (!cleanClientId || !cleanClientSecret) {
      setClientError('请填写完整的 Client ID 与 Client Secret');
      return;
    }
    setSavingClient(true);
    setClientError('');
    try {
      const res = await callUiTool('ui_channel_save_oauth_client', {
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
        clientId: cleanClientId,
        clientSecret: cleanClientSecret,
        autoOpenBrowser: true,
      });
      if (res?.state && onStateUpdated) {
        onStateUpdated(res.state as AppState);
      }
      if (res?.mode === 'oauth' && res?.oauthStatus) {
        setClientIdInput('');
        setClientSecretInput('');
        setClientError('');
        if (!res.browserOpened && res.oauthStatus?.authorizeUrl) {
          await openExternal(String(res.oauthStatus.authorizeUrl));
        }
        onOAuthStarted?.(res.oauthStatus as SlackOAuthStatus, Boolean(res.browserOpened));
        return;
      }
      setClientError(String(res?.error || '保存 Client 凭证并启动 OAuth 失败'));
    } catch (err: any) {
      setClientError(String(err?.message || '保存 Client 凭证失败'));
    } finally {
      setSavingClient(false);
    }
  };

  return (
    <div className={cn('space-y-2.5 text-xs', className)}>
      <div className="space-y-1.5 rounded-md border border-border bg-background p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRound className="h-3.5 w-3.5 text-primary" />
            <span>粘贴 User OAuth Token (xoxp-...)</span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void openExternal(installPageUrl)}
          >
            <span>打开 Slack 应用 OAuth 页面</span>
            <ArrowUpRight className="h-3 w-3" />
          </Button>
        </div>

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {guide.scopesUpdated
            ? '已通过 App Factory 为该应用自动补齐 User Token Scopes（chat:write、files:write），请打开上方页面点击 Install / Reinstall to Workspace 后复制生成的 User OAuth Token (xoxp-...)：'
            : '无需重建 Bot：打开上方页面后，在 User Token Scopes 添加 chat:write、files:write，点击 Install / Reinstall to Workspace 并复制 User OAuth Token (xoxp-...)：'}
        </p>

        {tokenError && (
          <Alert variant="destructive" className="py-1.5">
            <AlertCircle />
            <AlertDescription>{tokenError}</AlertDescription>
          </Alert>
        )}

        <div className="flex items-center gap-1.5">
          <Input
            type="password"
            value={userTokenInput}
            onChange={(e) => {
              setUserTokenInput(e.target.value);
              if (tokenError) setTokenError('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSaveUserToken();
              }
            }}
            placeholder="xoxp-..."
            aria-label="User OAuth Token (xoxp-...)"
            className="h-7 flex-1 font-mono text-[11px]"
          />
          <Button
            type="button"
            size="xs"
            disabled={savingToken || !userTokenInput.trim()}
            onClick={() => void handleSaveUserToken()}
          >
            {savingToken ? (
              <>
                <Spinner className="h-3 w-3" />
                <span>验证中...</span>
              </>
            ) : (
              <span>验证并完成授权</span>
            )}
          </Button>
        </div>
      </div>

      <Collapsible open={clientOpen} onOpenChange={setClientOpen}>
        <div className="rounded-md border border-border/80 bg-muted/20 px-2.5 py-1.5">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-1.5 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground"
            >
              {clientOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>改为补填 Client ID / Secret 自动授权</span>
            </button>
          </CollapsibleTrigger>

          <CollapsibleContent className="mt-2 space-y-2 border-t border-border/60 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>保存后将保留现有 Bot 凭证，并自动拉起浏览器个人 OAuth。</span>
              <Button
                type="button"
                size="xs"
                variant="link"
                className="h-auto p-0 text-[11px]"
                onClick={() => void openExternal(generalPageUrl)}
              >
                <span>查看 App Credentials</span>
                <ArrowUpRight className="h-3 w-3" />
              </Button>
            </div>

            {clientError && (
              <Alert variant="destructive" className="py-1.5">
                <AlertCircle />
                <AlertDescription>{clientError}</AlertDescription>
              </Alert>
            )}

            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="slack-user-oauth-client-id" className="text-[11px]">
                  Client ID
                </Label>
                <Input
                  id="slack-user-oauth-client-id"
                  value={clientIdInput}
                  onChange={(e) => {
                    setClientIdInput(e.target.value);
                    if (clientError) setClientError('');
                  }}
                  placeholder="填入 Client ID"
                  aria-label="Client ID"
                  className="h-7 font-mono text-[11px]"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="slack-user-oauth-client-secret" className="text-[11px]">
                  Client Secret
                </Label>
                <Input
                  id="slack-user-oauth-client-secret"
                  type="password"
                  value={clientSecretInput}
                  onChange={(e) => {
                    setClientSecretInput(e.target.value);
                    if (clientError) setClientError('');
                  }}
                  placeholder="填入 Client Secret"
                  aria-label="Client Secret"
                  className="h-7 font-mono text-[11px]"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <Button
                type="button"
                size="xs"
                disabled={savingClient || !clientIdInput.trim() || !clientSecretInput.trim()}
                onClick={() => void handleSaveOAuthClient()}
              >
                {savingClient ? (
                  <>
                    <Spinner className="h-3 w-3" />
                    <span>保存并启动授权...</span>
                  </>
                ) : (
                  <span>保存并立即授权</span>
                )}
              </Button>
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>

      {(fallbackAction || onDismiss) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div>{fallbackAction}</div>
          {onDismiss && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-muted-foreground"
              onClick={onDismiss}
            >
              收起
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
