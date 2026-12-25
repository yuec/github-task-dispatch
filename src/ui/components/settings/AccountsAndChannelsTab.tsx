import * as React from 'react';
import { AlertCircle, Info, KeyRound, Search, Trash2, UserCheck } from 'lucide-react';
import type {
  AppState,
  ChannelAccountConfig,
  ChannelCursorInfo,
  ChannelProviderMeta,
  ChannelRuntimeStatus,
  DiscoveredGhAccount,
  GithubAccountAuthEntry,
  GithubAccountConfig,
  IdentityMismatchEntry,
  RepoConfig,
  SlackAppFactorySummary,
  SlackOAuthStatus,
  SlackScopeGap,
  SlackUserAuthMeta,
  SubscriptionConfig,
} from '@/types';
import {
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
} from '@/lib/status';
import { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
import type { SlackDialogFocus } from '@/components/slack/types';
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
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toaster';
import type { SettingsBeforeCloseRef } from './types';

const DEFAULT_GH_SELECT_VALUE = '__default__';

export interface AccountsAndChannelsTabProps {
  open: boolean;
  repoConfig: RepoConfig | null;
  subscriptions: SubscriptionConfig[];
  allSubscriptions?: SubscriptionConfig[];
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  channelProviders?: ChannelProviderMeta[];
  channelAccounts?: ChannelAccountConfig[];
  channelAccountAvatars?: Record<string, string>;
  channelAppFactory?: SlackAppFactorySummary | null;
  channelScopeGaps?: Record<string, SlackScopeGap>;
  channelUserAuth?: Record<string, SlackUserAuthMeta>;
  channelOAuthStatus?: SlackOAuthStatus | null;
  channelCursors?: ChannelCursorInfo[];
  channelRuntimeStatus?: Record<string, ChannelRuntimeStatus>;
  channelPollIntervalSec?: number;
  channelSubId?: string;
  channelFocus?: SlackDialogFocus;
  channelFocusKey?: number;
  beforeCloseRef?: SettingsBeforeCloseRef;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
  onClose: () => void;
  onOpenExternalUrl?: (url: string) => void | Promise<boolean>;
  onChannelSaved?: (summary: string) => void;
}

export function AccountsAndChannelsTab({
  open,
  repoConfig,
  subscriptions,
  allSubscriptions = [],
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
  channelSubId = '',
  channelFocus = '',
  channelFocusKey = 0,
  beforeCloseRef,
  callUiTool,
  onStateUpdated,
  onClose,
  onOpenExternalUrl,
  onChannelSaved,
}: AccountsAndChannelsTabProps) {
  const { toast } = useToast();
  const [savingAccount, setSavingAccount] = React.useState(false);
  const [bindingDiscoveredKey, setBindingDiscoveredKey] = React.useState('');
  const [discoveringAccounts, setDiscoveringAccounts] = React.useState(false);
  const [discoveredAccounts, setDiscoveredAccounts] = React.useState<DiscoveredGhAccount[] | null>(
    null
  );
  const [verifyingAccountId, setVerifyingAccountId] = React.useState('');
  const [removingAccountId, setRemovingAccountId] = React.useState('');
  const [patOpen, setPatOpen] = React.useState(false);
  const [patToken, setPatToken] = React.useState('');
  const [patHost, setPatHost] = React.useState('github.com');
  const [patLabel, setPatLabel] = React.useState('');
  const [savingPat, setSavingPat] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');
  const [selectedChannelSubId, setSelectedChannelSubId] = React.useState(channelSubId);

  React.useEffect(() => {
    if (!open) {
      setPatToken('');
      return;
    }
    setDiscoveredAccounts(null);
    setPatOpen(false);
    setPatToken('');
    setPatHost('github.com');
    setPatLabel('');
    setErrorMsg('');
  }, [open, repoConfig?.scopeKey, repoConfig?.repo]);

  React.useEffect(() => {
    setSelectedChannelSubId(channelSubId);
  }, [channelSubId, channelFocusKey, repoConfig?.scopeKey, repoConfig?.repo]);

  const selectedAccountId = String(repoConfig?.githubAccountId || '').trim();
  const effectiveAccount = repoConfig
    ? resolveEffectiveGithubAccount({
        repoConfig,
        githubAccounts,
        githubAccountsAuth,
        defaultAuth,
      })
    : null;
  const repoMismatches = repoConfig ? listRepoIdentityMismatches(identityMismatches) : [];

  const handleChangeRepoAccount = async (nextVal: string) => {
    if (!repoConfig) return;
    const nextAccountId = nextVal === DEFAULT_GH_SELECT_VALUE ? '' : nextVal;
    if (nextAccountId === selectedAccountId) return;
    setSavingAccount(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_repo', {
        repo: repoConfig.repo,
        ...(repoConfig.scopeKey ? { scopeKey: repoConfig.scopeKey } : {}),
        githubAccountId: nextAccountId,
      });
      if (res?.state) onStateUpdated(res.state);
      const acct = githubAccounts.find((a) => a.id === nextAccountId);
      toast(
        nextAccountId
          ? `已绑定 GitHub 账户 @${acct?.login || nextAccountId}`
          : '已切换为系统默认 gh'
      );
    } catch (err: any) {
      const msg = err?.message || '更新仓库 GitHub 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '切换账户失败', description: msg });
    } finally {
      setSavingAccount(false);
    }
  };

  const handleBindDiscoveredAccount = async (discovered: DiscoveredGhAccount) => {
    const key = `${discovered.host}:${discovered.login}`;
    setSavingAccount(true);
    setBindingDiscoveredKey(key);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_add_github_account', {
        source: 'gh-cli',
        host: discovered.host || 'github.com',
        login: discovered.login,
        ...(repoConfig
          ? {
              bindRepo: repoConfig.repo,
              ...(repoConfig.scopeKey ? { bindScopeKey: repoConfig.scopeKey } : {}),
            }
          : {}),
      });
      if (res?.state) onStateUpdated(res.state);
      setDiscoveredAccounts(null);
      toast({
        title: repoConfig ? '已绑定本机 gh 账户' : '已添加本机 gh 账户',
        description: repoConfig
          ? `${repoConfig.repo} -> @${discovered.login}`
          : `@${discovered.login}`,
      });
    } catch (err: any) {
      const msg = err?.message || '绑定本机 gh 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '绑定账户失败', description: msg });
    } finally {
      setSavingAccount(false);
      setBindingDiscoveredKey('');
    }
  };

  const handleDiscoverGhAccounts = async () => {
    setDiscoveringAccounts(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_discover_github_accounts', {});
      const list: DiscoveredGhAccount[] = Array.isArray(res?.accounts) ? res.accounts : [];
      if (list.length === 1) {
        await handleBindDiscoveredAccount(list[0]);
        return;
      }
      setDiscoveredAccounts(list);
      if (list.length === 0) {
        toast('未检测到本机 gh auth 已登录账户');
      }
    } catch (err: any) {
      const msg = err?.message || '发现本机 gh 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '发现账户失败', description: msg });
    } finally {
      setDiscoveringAccounts(false);
    }
  };

  const handleSubmitPat = async (e: React.FormEvent) => {
    e.preventDefault();
    const tokenValue = patToken.trim();
    if (!tokenValue) return;
    setPatToken('');
    setSavingPat(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_add_github_account', {
        source: 'token',
        host: patHost.trim() || 'github.com',
        ...(patLabel.trim() ? { label: patLabel.trim() } : {}),
        token: tokenValue,
        ...(repoConfig
          ? {
              bindRepo: repoConfig.repo,
              ...(repoConfig.scopeKey ? { bindScopeKey: repoConfig.scopeKey } : {}),
            }
          : {}),
      });
      if (res?.state) onStateUpdated(res.state);
      setPatOpen(false);
      setPatLabel('');
      setPatHost('github.com');
      const login = res?.account?.login ? `@${res.account.login}` : 'PAT 账户';
      toast({
        title: repoConfig ? 'GitHub PAT 已验证并绑定' : 'GitHub PAT 已验证并保存',
        description: repoConfig ? `${repoConfig.repo} -> ${login}` : login,
      });
    } catch (err: any) {
      const msg = err?.message || '验证并绑定 PAT 失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: 'PAT 绑定失败', description: msg });
    } finally {
      setSavingPat(false);
    }
  };

  const handleVerifyAccount = async (accountId: string) => {
    if (!accountId) return;
    setVerifyingAccountId(accountId);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_verify_github_account', {
        accountId,
      });
      if (res?.state) onStateUpdated(res.state);
      if (res?.ok) {
        toast({
          title: 'GitHub 账户鉴权正常',
          description: `@${res?.result?.login || effectiveAccount?.login || accountId}`,
        });
      } else {
        const msg = res?.result?.error || 'GitHub 账户鉴权失效';
        setErrorMsg(msg);
        toast({ variant: 'destructive', title: '鉴权失效', description: msg });
      }
    } catch (err: any) {
      const msg = err?.message || '验证账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '验证失败', description: msg });
    } finally {
      setVerifyingAccountId('');
    }
  };

  const handleRemoveAccount = async (accountId: string) => {
    if (!accountId) return;
    setRemovingAccountId(accountId);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_remove_github_account', {
        accountId,
        unbind: true,
      });
      if (res?.state) onStateUpdated(res.state);
      toast('已移除 GitHub 账户并解除绑定');
    } catch (err: any) {
      const msg = err?.message || '移除 GitHub 账户失败';
      setErrorMsg(msg);
      toast({ variant: 'destructive', title: '移除失败', description: msg });
    } finally {
      setRemovingAccountId('');
    }
  };

  const channelSubs = React.useMemo(
    () =>
      subscriptions.filter(
        (s) =>
          s.role === 'control' ||
          Boolean(s.humanChannel?.enabled || s.humanChannel?.accountId || s.humanChannel?.channelId) ||
          (Boolean(channelSubId) && s.id === channelSubId)
      ),
    [subscriptions, channelSubId]
  );

  const selectedChannelSub = React.useMemo(() => {
    if (channelSubs.length === 0) return null;
    if (selectedChannelSubId) {
      const explicit = channelSubs.find((s) => s.id === selectedChannelSubId);
      if (explicit) return explicit;
    }
    return channelSubs.find((s) => s.role === 'control') || channelSubs[0];
  }, [channelSubs, selectedChannelSubId]);

  const handleSwitchChannelSub = async (nextSubId: string) => {
    if (nextSubId === selectedChannelSub?.id) return;
    if (beforeCloseRef?.current) {
      const ok = await beforeCloseRef.current();
      if (!ok) return;
    }
    setSelectedChannelSubId(nextSubId);
  };

  const verifyingAny = Boolean(verifyingAccountId);
  const removingAny = Boolean(removingAccountId);

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <Badge variant="secondary">全局账户池</Badge>
        {repoConfig && <Badge variant="outline">仓库默认绑定</Badge>}
        <span>管理 GitHub 账户池与 Control 外部沟通渠道</span>
      </div>

      {errorMsg && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{errorMsg}</AlertDescription>
        </Alert>
      )}

      {/* Section 1: GitHub Accounts */}
      <div className="space-y-2 rounded-lg border border-border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="font-medium">GitHub 账户</span>
            <Badge variant="secondary" className="text-[10px]">
              {repoConfig ? '全局池 + 仓库绑定' : '全局池'}
            </Badge>
          </div>
          {repoConfig && effectiveAccount ? (
            effectiveAccount.authFailed ? (
              <Badge variant="destructive" className="shrink-0">
                {effectiveAccount.missing ? '账号缺失' : '鉴权失效'}
              </Badge>
            ) : effectiveAccount.account ? (
              <Badge variant="success" className="shrink-0 font-mono">
                @{effectiveAccount.login} (
                {effectiveAccount.account.source === 'token' ? 'PAT' : 'gh-cli'})
              </Badge>
            ) : (
              <Badge variant="outline" className="shrink-0">
                系统默认 gh{effectiveAccount.login ? ` (@${effectiveAccount.login})` : ''}
              </Badge>
            )
          ) : (
            <Badge variant="outline" className="shrink-0">
              已保存 {githubAccounts.length} 个
            </Badge>
          )}
        </div>

        {!repoConfig && (
          <div className="text-[11px] text-muted-foreground">
            未打开仓库，以下操作管理全局 GitHub 账户池（打开仓库后可绑定为默认账户）。
          </div>
        )}

        {repoConfig && effectiveAccount?.authFailed && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{effectiveAccount.error}</AlertDescription>
          </Alert>
        )}

        {repoConfig && repoMismatches.length > 0 && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>
              检测到 {repoMismatches.length} 条身份回读串号告警（如 #{repoMismatches[0].number} 预期 @
              {repoMismatches[0].expectedLogin}，实际 @{repoMismatches[0].actualLogin}），受影响任务已标记
              stage:blocked。
            </AlertDescription>
          </Alert>
        )}

        {repoConfig && effectiveAccount && (
          <Select
            value={selectedAccountId || DEFAULT_GH_SELECT_VALUE}
            disabled={savingAccount || verifyingAny || removingAny}
            onValueChange={(val) => void handleChangeRepoAccount(val)}
          >
            <SelectTrigger aria-label="仓库 GitHub 账户">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_GH_SELECT_VALUE}>
                系统默认 gh{defaultAuth?.login ? ` (@${defaultAuth.login})` : ''}
              </SelectItem>
              {githubAccounts.map((acct) => (
                <SelectItem key={acct.id} value={acct.id}>
                  {acct.label || acct.login} (@{acct.login} |{' '}
                  {acct.source === 'token' ? 'PAT' : 'gh-cli'}
                  {acct.host && acct.host !== 'github.com' ? ` | ${acct.host}` : ''})
                </SelectItem>
              ))}
              {effectiveAccount.missing && selectedAccountId && (
                <SelectItem value={selectedAccountId}>缺失账号 ({selectedAccountId})</SelectItem>
              )}
            </SelectContent>
          </Select>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={discoveringAccounts || savingAccount || savingPat}
            onClick={() => void handleDiscoverGhAccounts()}
          >
            {discoveringAccounts ? <Spinner className="h-3 w-3" /> : <Search className="h-3 w-3" />}
            <span>
              {discoveringAccounts
                ? '发现中...'
                : repoConfig
                  ? '一键发现并绑定 gh 账户'
                  : '一键发现 gh 账户'}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={savingPat}
            onClick={() => {
              setPatOpen((v) => !v);
              if (patOpen) setPatToken('');
            }}
          >
            <KeyRound className="h-3 w-3" />
            <span>{patOpen ? '收起 PAT 录入' : '录入 PAT'}</span>
          </Button>
          {repoConfig && selectedAccountId && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={verifyingAny || removingAny}
                onClick={() => void handleVerifyAccount(selectedAccountId)}
              >
                {verifyingAccountId === selectedAccountId ? (
                  <Spinner className="h-3 w-3" />
                ) : (
                  <UserCheck className="h-3 w-3" />
                )}
                <span>{verifyingAccountId === selectedAccountId ? '验证中...' : '验证'}</span>
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={removingAny || verifyingAny}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    {removingAccountId === selectedAccountId ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    <span>{removingAccountId === selectedAccountId ? '移除中...' : '移除'}</span>
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>移除 GitHub 账户？</AlertDialogTitle>
                    <AlertDialogDescription>
                      将删除已保存的账户配置与本地密钥，并自动解除其在仓库和角色上的绑定。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      disabled={removingAny}
                      onClick={() => void handleRemoveAccount(selectedAccountId)}
                    >
                      确认移除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          )}
        </div>

        {!repoConfig && githubAccounts.length > 0 && (
          <div className="space-y-1 rounded border border-border bg-muted/20 p-2">
            {githubAccounts.map((acct) => (
              <div
                key={acct.id}
                className="flex items-center justify-between gap-2 rounded bg-background px-2 py-1"
              >
                <span className="min-w-0 truncate font-mono text-[11px]">
                  @{acct.login} ({acct.source === 'token' ? 'PAT' : 'gh-cli'}
                  {acct.host && acct.host !== 'github.com' ? ` | ${acct.host}` : ''})
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={verifyingAny || removingAny}
                    onClick={() => void handleVerifyAccount(acct.id)}
                  >
                    {verifyingAccountId === acct.id ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <UserCheck className="h-3 w-3" />
                    )}
                    <span>{verifyingAccountId === acct.id ? '验证中...' : '验证'}</span>
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={removingAny || verifyingAny}
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      >
                        {removingAccountId === acct.id ? (
                          <Spinner className="h-3 w-3" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                        <span>{removingAccountId === acct.id ? '移除中...' : '移除'}</span>
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>移除 GitHub 账户？</AlertDialogTitle>
                        <AlertDialogDescription>
                          将删除已保存的账户配置与本地密钥，并自动解除其在仓库和角色上的绑定。
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>取消</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          disabled={removingAny}
                          onClick={() => void handleRemoveAccount(acct.id)}
                        >
                          确认移除
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              </div>
            ))}
          </div>
        )}

        {discoveredAccounts !== null && (
          <div className="space-y-1.5 rounded border border-border bg-muted/30 p-2">
            {discoveredAccounts.length === 0 ? (
              <div className="text-[11px] text-muted-foreground">
                未检测到本机 gh auth 已登录账户；可执行{' '}
                <code className="font-mono">gh auth login</code> 后重试，或使用上方录入 PAT。
              </div>
            ) : (
              <>
                <div className="text-[11px] text-muted-foreground">
                  发现 {discoveredAccounts.length} 个本机 gh 账户，
                  {repoConfig ? '点击即可绑定到当前仓库:' : '点击即可加入全局账户池:'}
                </div>
                <div className="space-y-1">
                  {discoveredAccounts.map((d) => (
                    <div
                      key={`${d.host}:${d.login}`}
                      className="flex items-center justify-between gap-2 rounded bg-background px-2 py-1"
                    >
                      <span className="min-w-0 truncate font-mono text-[11px]">
                        @{d.login}
                        {d.host && d.host !== 'github.com' ? ` (${d.host})` : ''}
                        {d.active ? ' | 当前活跃' : ''}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={savingAccount}
                        onClick={() => void handleBindDiscoveredAccount(d)}
                      >
                        {bindingDiscoveredKey === `${d.host}:${d.login}` && (
                          <Spinner className="h-3 w-3" />
                        )}
                        <span>
                          {bindingDiscoveredKey === `${d.host}:${d.login}`
                            ? repoConfig
                              ? '绑定中...'
                              : '添加中...'
                            : repoConfig
                              ? '绑定'
                              : '添加'}
                        </span>
                      </Button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {patOpen && (
          <form
            onSubmit={(e) => void handleSubmitPat(e)}
            className="space-y-1.5 rounded border border-border bg-muted/30 p-2"
          >
            <Input
              type="password"
              autoComplete="off"
              value={patToken}
              onChange={(e) => setPatToken(e.target.value)}
              placeholder="粘贴细粒度 PAT (提交后立即清空，永不回显)"
              aria-label="GitHub PAT Token"
              className="font-mono text-[11px]"
            />
            <div className="grid grid-cols-2 gap-1.5">
              <Input
                value={patHost}
                onChange={(e) => setPatHost(e.target.value)}
                placeholder="Host (默认 github.com)"
                aria-label="GitHub Host"
                className="font-mono text-[11px]"
              />
              <Input
                value={patLabel}
                onChange={(e) => setPatLabel(e.target.value)}
                placeholder="备注名称 (可选)"
                aria-label="账户备注名称"
                className="text-[11px]"
              />
            </div>
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={savingPat}
                onClick={() => {
                  setPatToken('');
                  setPatOpen(false);
                }}
              >
                取消
              </Button>
              <Button type="submit" size="xs" disabled={savingPat || !patToken.trim()}>
                {savingPat && <Spinner className="h-3 w-3" />}
                <span>
                  {savingPat ? '验证中...' : repoConfig ? '验证并绑定' : '验证并保存'}
                </span>
              </Button>
            </div>
          </form>
        )}
      </div>

      {/* Section 2: Control Human Channel (Slack) */}
      <div className="space-y-2.5 rounded-lg border border-border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="font-medium">Control 外部沟通渠道</span>
            <Badge variant="secondary" className="text-[10px]">
              仓库级
            </Badge>
          </div>
          <span className="text-[10px] text-muted-foreground">Bot 凭证可在全局跨仓库复用</span>
        </div>

        {!repoConfig ? (
          <Alert>
            <Info />
            <AlertDescription>
              外部沟通渠道按仓库角色绑定，请先打开或接入仓库后再配置 Slack 渠道。
            </AlertDescription>
          </Alert>
        ) : !selectedChannelSub ? (
          <Alert>
            <Info />
            <AlertDescription>
              当前仓库暂无 Control 角色，请先在团队或工作流配置中添加 Control 角色后再接入 Slack。
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-2.5">
            {channelSubs.length > 1 && (
              <Select
                value={selectedChannelSub.id}
                onValueChange={(val) => void handleSwitchChannelSub(val)}
              >
                <SelectTrigger aria-label="选择渠道对应角色">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {channelSubs.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name} ({s.unit})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <SlackChannelPanel
              key={`${selectedChannelSub.id}:${channelFocusKey}`}
              subscription={selectedChannelSub}
              allSubscriptions={allSubscriptions}
              providers={channelProviders}
              accounts={channelAccounts}
              accountAvatars={channelAccountAvatars}
              appFactory={channelAppFactory}
              channelScopeGaps={channelScopeGaps}
              channelUserAuth={channelUserAuth}
              initialOAuthStatus={channelOAuthStatus}
              channelCursors={channelCursors}
              channelRuntimeStatus={channelRuntimeStatus}
              channelPollIntervalSec={channelPollIntervalSec}
              focus={channelFocus}
              beforeCloseRef={beforeCloseRef}
              callUiTool={callUiTool}
              onStateUpdated={onStateUpdated}
              onOpenExternalUrl={onOpenExternalUrl}
              onClose={onClose}
              onSaved={(summary) => onChannelSaved?.(summary)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
