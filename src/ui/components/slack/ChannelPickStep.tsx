import * as React from 'react';
import { Copy, Info, Lock, RefreshCw, ShieldAlert, UserPlus } from 'lucide-react';
import { splitCsv } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { ScopeFixControls } from './IssueRow';
import { previewControlChannelName, type SlackChannelController } from './useSlackChannelController';

interface ChannelPickStepProps {
  ctl: SlackChannelController;
}

export function isRepoPrivateChannelName(name = '', recommendedName = ''): boolean {
  const cleanName = String(name || '').trim().toLowerCase();
  const cleanRecommended = String(recommendedName || '').trim().toLowerCase();
  if (!cleanName || !cleanRecommended) return false;
  if (cleanName === cleanRecommended) return true;
  const escaped = cleanRecommended.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-[2-9]\\d*$`).test(cleanName);
}

function getRepoPrivateChannelRank(name = '', recommendedName = ''): number {
  const cleanName = String(name || '').trim().toLowerCase();
  const cleanRecommended = String(recommendedName || '').trim().toLowerCase();
  if (cleanName === cleanRecommended) return 1;
  const escaped = cleanRecommended.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = cleanName.match(new RegExp(`^${escaped}-([2-9]\\d*)$`));
  return match ? Number(match[1]) : Infinity;
}

export function ChannelPickStep({ ctl }: ChannelPickStepProps) {
  const recommendedChannelName = previewControlChannelName(ctl.subscription?.repo);
  const existingRepoPrivateTarget = React.useMemo(() => {
    const candidates = ctl.targets.filter(
      (t) =>
        t.kind === 'private_channel' &&
        t.isMember &&
        !t.occupiedBySubscriptionId &&
        isRepoPrivateChannelName(t.name, recommendedChannelName)
    );
    if (candidates.length === 0) return null;
    return [...candidates].sort(
      (a, b) =>
        getRepoPrivateChannelRank(a.name, recommendedChannelName) -
        getRepoPrivateChannelRank(b.name, recommendedChannelName)
    )[0];
  }, [ctl.targets, recommendedChannelName]);
  const isRecommendedEnabled = Boolean(
    ctl.effectiveChannelId &&
      ctl.selectedTargetObj &&
      isRepoPrivateChannelName(ctl.selectedTargetObj.name, recommendedChannelName) &&
      ctl.selectedTargetObj.kind === 'private_channel' &&
      ctl.selectedTargetObj.isMember
  );
  const missingGroupsWrite =
    Boolean(ctl.createTargetScopeMissing) ||
    Boolean(ctl.effectiveScopeGap?.missing?.includes('groups:write'));
  const missingJoinScope =
    Boolean(ctl.joinTargetScopeMissing) ||
    Boolean(ctl.effectiveScopeGap?.missing?.includes('channels:join'));
  const showChannelScopeControls =
    missingGroupsWrite ||
    missingJoinScope ||
    Boolean(ctl.upgradeManualApp) ||
    Boolean(ctl.upgradeFactoryReauth) ||
    Boolean(ctl.upgradeAppMissing) ||
    (ctl.oauthWaiting && Boolean(ctl.oauthStatus?.existingAccountRecordId));
  const showInvisibleChannelRecovery = Boolean(
    ctl.channelId &&
      !ctl.showManualChannel &&
      !ctl.manualChannelConfirmed &&
      !ctl.loadingTargets &&
      ctl.targetsLoadedForAccount === ctl.accountId &&
      !ctl.selectedTargetObj
  );
  const botHandle = ctl.selectedAccount?.accountName || 'Control';
  const showFallbackSelectItem = Boolean(
    ctl.channelId &&
      !ctl.targets.some((t) => t.id === ctl.channelId) &&
      (ctl.manualChannelConfirmed || ctl.targetsLoadedForAccount !== ctl.accountId)
  );
  const hasSelectableTargets = ctl.targets.length > 0 || showFallbackSelectItem;
  const targetsLoaded =
    ctl.targetsLoadedForAccount === ctl.accountId && !ctl.loadingTargets;

  return (
    <div className="space-y-3">
      {/* 1. Recommended private channel card */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 p-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="font-medium text-foreground">专属私有频道（推荐）</div>
          <div className="text-[11px] leading-relaxed text-muted-foreground">
            只用于本仓库，频道内直接发消息即可唤醒 Control，无需 @
          </div>
        </div>
        {isRecommendedEnabled ? (
          <Badge variant="success">已启用</Badge>
        ) : existingRepoPrivateTarget ? (
          <Button
            type="button"
            size="xs"
            disabled={ctl.creatingPrivateChannel || ctl.loadingTargets || ctl.saving || !ctl.accountId}
            onClick={() => void ctl.selectChannel(existingRepoPrivateTarget)}
          >
            <Lock className="h-3 w-3" />
            <span>启用 #{existingRepoPrivateTarget.name}</span>
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            disabled={ctl.creatingPrivateChannel || ctl.loadingTargets || !ctl.accountId}
            onClick={() => void ctl.handleCreatePrivateChannel()}
          >
            {ctl.creatingPrivateChannel ? (
              <>
                <Spinner className="h-3 w-3" />
                <span>启用中...</span>
              </>
            ) : (
              <>
                <Lock className="h-3 w-3" />
                <span>启用 #{recommendedChannelName}</span>
              </>
            )}
          </Button>
        )}
      </div>

      {/* 1a. Auto-resolved suffix fallback info */}
      {ctl.fallbackFromChannel && (
        <Alert variant="info">
          <Info />
          <AlertDescription className="space-y-2">
            <div className="font-medium text-foreground">
              原频道 #{ctl.fallbackFromChannel.originalName} 已被占用，已自动
              {ctl.fallbackFromChannel.reused ? '复用' : '创建'}新私有频道 #
              {ctl.fallbackFromChannel.resolvedName}
            </div>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              旧私有频道对新建或更换后的 Bot 不可见。如需继续使用原频道 #{ctl.fallbackFromChannel.originalName} 保留历史消息，可在 Slack 中邀请该 Bot 后刷新选择。
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void ctl.handleCopyInvite(botHandle)}
              >
                <Copy className="h-3 w-3" />
                <span>{ctl.copiedInvite ? '已复制' : `复制 /invite @${botHandle} 命令`}</span>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* 1b. Name taken inline rename & create */}
      {ctl.nameTakenState && (
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="space-y-2">
            <div className="font-medium text-foreground">
              频道名 #{ctl.nameTakenState.channelName} 已被工作区中不可见或已归档的频道占用
            </div>
            <div className="text-[11px] text-muted-foreground">
              可修改频道名后一键创建新的专属私有频道并绑定（建议 #{ctl.nameTakenState.suggestedChannelName}）：
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                value={ctl.nameTakenState.customName}
                onChange={(e) =>
                  ctl.setNameTakenState((prev) =>
                    prev ? { ...prev, customName: e.target.value } : prev
                  )
                }
                placeholder={ctl.nameTakenState.suggestedChannelName}
                className="min-w-[160px] flex-1 font-mono text-[11px]"
              />
              <Button
                type="button"
                size="xs"
                disabled={
                  ctl.creatingPrivateChannel || !ctl.nameTakenState.customName.trim()
                }
                onClick={() =>
                  void ctl.handleCreatePrivateChannel(ctl.nameTakenState!.customName.trim())
                }
              >
                {ctl.creatingPrivateChannel ? '创建中...' : '创建并绑定'}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={ctl.creatingPrivateChannel}
                onClick={() => ctl.setNameTakenState(null)}
              >
                取消
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* 1c. Invisible old private channel recovery (F44) */}
      {showInvisibleChannelRecovery && (
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="space-y-2">
            <div className="font-medium text-foreground">
              频道 #{ctl.channelName || ctl.channelId} 对当前 Bot 不可见
            </div>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              若刚更换或重建了 Bot，旧私有频道需在 Slack 内重新邀请该 Bot 进群以保留原消息历史；也可直接从下方选择已有频道，或点击上方按钮新建替代私有频道。
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void ctl.handleCopyInvite(botHandle)}
              >
                <Copy className="h-3 w-3" />
                <span>{ctl.copiedInvite ? '已复制' : `复制 /invite @${botHandle} 命令`}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={ctl.loadingTargets || !ctl.accountId}
                onClick={() => void ctl.handleCheckInvisibleChannel()}
              >
                <RefreshCw className={`h-3 w-3 ${ctl.loadingTargets ? 'animate-spin' : ''}`} />
                <span>{ctl.loadingTargets ? '检查中...' : '已邀请，刷新检查'}</span>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* 2. Invite selection panel */}
      {ctl.needsInviteSelection && (
        <div className="space-y-2.5 rounded-md border border-indigo-500/30 bg-indigo-500/5 p-3">
          <div className="font-medium text-foreground">
            创建专属私有频道 #{ctl.pendingInviteChannelName || recommendedChannelName} - 选择邀请成员
          </div>

          {ctl.workspaceUsers.length > 0 ? (
            <div className="max-h-36 space-y-1.5 overflow-y-auto rounded border border-border bg-background p-2">
              {ctl.workspaceUsers.map((u) => {
                const uid = String(u.user_id || u.id || '').trim();
                if (!uid) return null;
                const checked = ctl.selectedInviteUserIds.includes(uid);
                const label = String(u.display_name || u.real_name || u.name || uid).trim();
                const checkboxId = `slack-invite-user-${uid}`;
                return (
                  <Label
                    key={uid}
                    htmlFor={checkboxId}
                    className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-[11px] font-normal hover:bg-muted/50"
                  >
                    <Checkbox
                      id={checkboxId}
                      checked={checked}
                      onCheckedChange={(nextChecked) => {
                        ctl.setSelectedInviteUserIds((prev) =>
                          nextChecked
                            ? Array.from(new Set([...prev, uid]))
                            : prev.filter((id) => id !== uid)
                        );
                      }}
                      className="h-3.5 w-3.5"
                    />
                    <span className="truncate font-medium text-foreground">{label}</span>
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                      {uid}
                    </span>
                  </Label>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              未能自动获取工作区成员列表（可能缺少 users:read 权限或尚未同步），可手动填写 Slack User ID 或跳过邀请直接创建。
            </p>
          )}

          <Input
            value={ctl.manualInviteUserIdsInput}
            onChange={(e) => ctl.setManualInviteUserIdsInput(e.target.value)}
            placeholder="手动填写 Slack User ID (逗号分隔，如 U01234567)"
            className="font-mono text-[11px]"
          />

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              disabled={
                ctl.creatingPrivateChannel ||
                (ctl.selectedInviteUserIds.length === 0 &&
                  splitCsv(ctl.manualInviteUserIdsInput).length === 0)
              }
              onClick={() => {
                const combined = Array.from(
                  new Set([
                    ...ctl.selectedInviteUserIds,
                    ...splitCsv(ctl.manualInviteUserIdsInput),
                  ])
                );
                void ctl.handleCreatePrivateChannel({ inviteUserIds: combined });
              }}
            >
              {ctl.creatingPrivateChannel ? '创建中...' : '确认创建并邀请成员'}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={ctl.creatingPrivateChannel}
              onClick={() => void ctl.handleCreatePrivateChannel({ skipInvite: true })}
            >
              跳过邀请直接创建（稍后手动 /invite）
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={ctl.creatingPrivateChannel}
              onClick={() => ctl.cancelInviteSelection()}
            >
              取消
            </Button>
          </div>
        </div>
      )}

      {/* 3. Existing channel picker */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label>或选择已有频道</Label>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            disabled={ctl.loadingTargets || !ctl.accountId}
            onClick={() => void ctl.loadTargets(ctl.accountId, { force: true })}
            title="刷新频道列表"
          >
            <RefreshCw className={`h-3 w-3 ${ctl.loadingTargets ? 'animate-spin' : ''}`} />
          </Button>
        </div>

        {!ctl.showManualChannel ? (
          <Select
            value={ctl.channelId || undefined}
            onValueChange={(val) => {
              const found = ctl.targets.find((t) => t.id === val);
              if (found) {
                void ctl.selectChannel({ id: found.id, name: found.name, kind: found.kind });
              }
            }}
            disabled={ctl.loadingTargets || !hasSelectableTargets}
          >
            <SelectTrigger>
              <SelectValue
                placeholder={
                  ctl.loadingTargets
                    ? '正在拉取频道列表...'
                    : !hasSelectableTargets && targetsLoaded
                      ? '暂无可见频道（请点上方按钮新建，或在 Slack 邀请 Bot）'
                      : '选择一个频道'
                }
              />
            </SelectTrigger>
            <SelectContent>
              {showFallbackSelectItem && (
                <SelectItem value={ctl.channelId}>
                  {ctl.channelName ? `#${ctl.channelName} (${ctl.channelId})` : ctl.channelId}
                </SelectItem>
              )}
              {ctl.targets.map((t) => {
                const occupiedSuffix = t.occupiedByRepo ? ` [已绑定 ${t.occupiedByRepo}]` : '';
                return (
                  <SelectItem
                    key={t.id}
                    value={t.id}
                    disabled={Boolean(t.occupiedBySubscriptionId)}
                  >
                    {t.kind === 'im'
                      ? `私聊 @${t.name} (1v1 DM)${occupiedSuffix}`
                      : `#${t.name} ${t.isMember ? '(已进群)' : '(未邀进群)'}${occupiedSuffix}`}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        ) : (
          <div className="flex items-center gap-1.5">
            <Input
              value={ctl.manualChannelInput}
              onChange={(e) => ctl.setManualChannelInput(e.target.value)}
              placeholder="填写频道 ID (如 C01234567)"
              className="flex-1 font-mono"
            />
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!ctl.manualChannelInput.trim() || ctl.saving}
              onClick={() =>
                void ctl.selectChannel(
                  {
                    id: ctl.manualChannelInput.trim(),
                    name: '',
                    kind: 'channel',
                  },
                  { fromManual: true }
                )
              }
            >
              确定
            </Button>
          </div>
        )}

        <div className="flex justify-end">
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto p-0 text-[11px] text-muted-foreground"
            onClick={() => ctl.setShowManualChannel((v) => !v)}
          >
            {ctl.showManualChannel ? '改从列表选择' : '手动填写频道 ID'}
          </Button>
        </div>

        {!ctl.showManualChannel &&
          targetsLoaded &&
          !showInvisibleChannelRecovery &&
          !ctl.nameTakenState &&
          (ctl.targets.length === 0 ? (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
              <div>
                当前 Bot 尚未加入任何频道，且工作区暂无可见公开频道。可点击上方「启用 #{recommendedChannelName}」新建专属私有频道；若之前已有私有频道，请在 Slack 内执行 /invite @{botHandle} 后刷新。
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => void ctl.handleCopyInvite(botHandle)}
                >
                  <Copy className="h-3 w-3" />
                  <span>{ctl.copiedInvite ? '已复制' : `复制 /invite @${botHandle}`}</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={ctl.loadingTargets || !ctl.accountId}
                  onClick={() => void ctl.loadTargets(ctl.accountId, { force: true })}
                >
                  <RefreshCw className={`h-3 w-3 ${ctl.loadingTargets ? 'animate-spin' : ''}`} />
                  <span>刷新频道列表</span>
                </Button>
              </div>
            </div>
          ) : !existingRepoPrivateTarget && !ctl.channelId ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span>
                旧私有频道（如 #{recommendedChannelName}）需在 Slack 执行 /invite @{botHandle} 后才会出现在列表中
              </span>
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto p-0 text-[11px]"
                onClick={() => void ctl.handleCopyInvite(botHandle)}
              >
                {ctl.copiedInvite ? '已复制' : '复制 /invite'}
              </Button>
            </div>
          ) : null)}
      </div>

      {/* 4. Non-member row */}
      {!ctl.showManualChannel && ctl.selectedTargetObj && !ctl.selectedTargetObj.isMember && (
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1">
              {ctl.selectedTargetObj.kind === 'private_channel'
                ? `私有频道 #${ctl.selectedTargetObj.name} 需在 Slack 内邀请 Bot`
                : `Bot 尚未加入公开频道 #${ctl.selectedTargetObj.name}`}
            </span>
            {ctl.selectedTargetObj.kind === 'private_channel' ? (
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
      )}

      {/* 5. Missing scope warning & inline scope upgrade */}
      {showChannelScopeControls && (
        <Alert variant="warning">
          <ShieldAlert />
          <AlertDescription className="space-y-2">
            <div>
              {missingGroupsWrite
                ? '创建专属私有频道需要 groups:write 权限。'
                : missingJoinScope
                  ? '自动加入公开频道需要 channels:join 权限，也可在 Slack 内手动 /invite。'
                  : '当前 Bot 权限升级处理中：'}
            </div>
            <ScopeFixControls ctl={ctl} area="channel" defaultButtonLabel="补全权限" />
          </AlertDescription>
        </Alert>
      )}

      {ctl.errors.channel && <p className="text-[11px] text-destructive">{ctl.errors.channel}</p>}
      {ctl.notice?.area === 'channel' && (
        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">{ctl.notice.text}</p>
      )}
    </div>
  );
}
