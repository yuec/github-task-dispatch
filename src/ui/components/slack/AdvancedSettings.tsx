import { ExternalLink, Info } from 'lucide-react';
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
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { DEFAULT_OAUTH_REDIRECT_URI, type SlackChannelController } from './useSlackChannelController';

interface AdvancedSettingsProps {
  ctl: SlackChannelController;
}

export function AdvancedSettings({ ctl }: AdvancedSettingsProps) {
  const showTokenEditor =
    !ctl.appFactory?.configured || Boolean(ctl.appFactory?.authError) || ctl.editingFactoryToken;

  return (
    <div className="space-y-3">
      {ctl.errors?.advanced && <p className="text-[11px] text-destructive">{ctl.errors.advanced}</p>}
      {ctl.notice?.area === 'advanced' && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
      )}

      {/* 1. 接收方式 */}
      <div className="space-y-1.5">
        <Label>接收方式</Label>
        <div className="flex items-center gap-1.5">
          <Select
            value={ctl.transportMode}
            onValueChange={(v) => ctl.setTransportMode(v as 'polling' | 'socket')}
          >
            <SelectTrigger className="flex-1">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="polling">HTTP 轮询（默认）</SelectItem>
              <SelectItem value="socket">Socket Mode 实时长连接</SelectItem>
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={ctl.saving || !ctl.selectedAccount}
            onClick={() => void ctl.applyTransport()}
          >
            应用
          </Button>
        </div>

        {ctl.transportMode === 'socket' && (
          <div className="space-y-1 pt-1">
            <Label htmlFor="slack-adv-app-token">App-Level Token (xapp-...)</Label>
            <Input
              id="slack-adv-app-token"
              type="password"
              value={ctl.appToken}
              onChange={(e) => ctl.setAppToken(e.target.value)}
              placeholder={
                ctl.selectedAccount?.hasAppToken
                  ? `已保存 (${ctl.selectedAccount.appTokenMask || 'xapp-...'})，留空保持不变`
                  : 'xapp-...'
              }
              className="font-mono"
            />
            <p className="text-[11px] text-muted-foreground">
              在 Slack App Basic Information -&gt; App-Level Tokens 生成，勾选 connections:write。
            </p>
          </div>
        )}

        {(ctl.selectedAccountOtherRepos?.length || 0) > 0 && (
          <Alert variant="info">
            <Info />
            <AlertDescription className="space-y-1 text-[11px] leading-relaxed">
              <div>
                此 Bot 正被 {(ctl.selectedAccountOtherRepos?.length || 0) + 1} 个仓库共用（
                {[ctl.subscription?.repo, ...(ctl.selectedAccountOtherRepos || [])]
                  .filter(Boolean)
                  .join('、')}
                ），接收方式、权限与轮询节奏会对共用仓库统一生效。
              </div>
              {ctl.selectedAccount?.transportMode !== 'socket' && (
                <div>
                  多仓库共享 Bot 时，HTTP 轮询会自动拉宽节拍以避免触发 Slack 429 限流；建议开启 Socket Mode（填写 xapp-...）获得全仓库零延迟实时监听。
                </div>
              )}
            </AlertDescription>
          </Alert>
        )}
      </div>

      <Separator />

      {/* 2. 轮询间隔 */}
      <div className="space-y-1.5">
        <Label htmlFor="slack-adv-poll-sec">轮询间隔（秒）</Label>
        <div className="flex items-center gap-1.5">
          <Input
            id="slack-adv-poll-sec"
            type="number"
            min={3}
            max={300}
            value={ctl.pollIntervalSecInput}
            onChange={(e) => ctl.setPollIntervalSecInput(e.target.value)}
            placeholder="3"
            className="flex-1 font-mono"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={ctl.saving}
            onClick={() => void ctl.applyPollInterval()}
          >
            应用
          </Button>
        </div>
      </div>

      <Separator />

      {/* 3. Slack 配置令牌 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label>Slack 配置令牌</Label>
          {ctl.appFactory?.configured ? (
            ctl.appFactory.authError ? (
              <Badge variant="destructive">已失效</Badge>
            ) : (
              <Badge variant="success">已就绪</Badge>
            )
          ) : (
            <Badge variant="secondary">未配置</Badge>
          )}
        </div>

        {ctl.appFactory?.teamId && (
          <p className="break-words text-[11px] text-muted-foreground">
            {ctl.appFactory.workspaceName || '工作区'} ({ctl.appFactory.teamId}) 的项目共用此令牌
          </p>
        )}

        {ctl.appFactory?.authError && (
          <p className="text-[11px] text-destructive">
            {ctl.appFactory.authError.message ||
              '配置令牌已失效或被吊销，请重新生成并粘贴新的 Refresh Token'}
          </p>
        )}

        {showTokenEditor ? (
          <div className="space-y-2">
            <Input
              type="password"
              value={ctl.factoryTokenInput}
              onChange={(e) => ctl.setFactoryTokenInput(e.target.value)}
              placeholder="粘贴 Refresh Token (xoxe-1-...)"
              className="font-mono"
            />
            <div className="flex items-center justify-end gap-1.5">
              {ctl.appFactory?.configured && !ctl.appFactory.authError && ctl.editingFactoryToken && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    ctl.setEditingFactoryToken(false);
                    ctl.setFactoryTokenInput('');
                  }}
                >
                  取消
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                disabled={ctl.savingFactory || !ctl.factoryTokenInput.trim()}
                onClick={() => void ctl.handleSaveAppFactory(false)}
              >
                {ctl.savingFactory ? '验证中...' : '验证并保存'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="truncate font-mono text-muted-foreground">
              {ctl.appFactory?.refreshTokenMask || '已保存'}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => ctl.setEditingFactoryToken(true)}
              >
                更换
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button type="button" size="xs" variant="ghost" className="text-destructive">
                    清除
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>清除 App Factory 配置令牌？</AlertDialogTitle>
                    <AlertDialogDescription>
                      清除后，此工作区的所有项目下次自动创建 Bot 或升级权限时都需要重新配置。已连接的 Bot 和频道将保留。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      onClick={() => void ctl.handleSaveAppFactory(true)}
                    >
                      确认清除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div>
        )}

        {ctl.errors?.factory && <p className="text-[11px] text-destructive">{ctl.errors.factory}</p>}
        {ctl.notice?.area === 'factory' && (
          <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
        )}
      </div>

      <Separator />

      {/* 4. OAuth 回调地址 */}
      <div className="space-y-1.5">
        <Label htmlFor="slack-adv-redirect-uri">OAuth 回调地址</Label>
        <Input
          id="slack-adv-redirect-uri"
          value={ctl.factoryUriInput}
          onChange={(e) => ctl.setFactoryUriInput(e.target.value)}
          placeholder={DEFAULT_OAUTH_REDIRECT_URI}
          className="font-mono text-[11px]"
        />
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={ctl.savingFactory}
            onClick={() =>
              void ctl.handleSaveRedirectUri(ctl.appFactory?.oauthRedirectUri ? 'manual' : '')
            }
          >
            {ctl.appFactory?.oauthRedirectUri ? '切换为手动复制安装' : '恢复默认一键授权'}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={ctl.savingFactory}
            onClick={() => void ctl.handleSaveRedirectUri()}
          >
            保存地址
          </Button>
        </div>
      </div>

      {ctl.selectedAccount?.appId && (
        <>
          <Separator />
          <Button variant="link" size="inline" asChild>
            <a
              href={`https://api.slack.com/apps/${ctl.selectedAccount.appId}/oauth`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) =>
                ctl.openHref(e, `https://api.slack.com/apps/${ctl.selectedAccount!.appId}/oauth`)
              }
            >
              <span>打开 Slack App 后台</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </Button>
        </>
      )}
    </div>
  );
}
