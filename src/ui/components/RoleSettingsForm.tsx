import * as React from 'react';
import { AlertCircle, AlertTriangle, Plus, RefreshCw, Tag, Trash2 } from 'lucide-react';
import type {
  GithubAccountAuthEntry,
  GithubAccountConfig,
  HostAdapterInfo,
  HostRuntimeItem,
  IdentityMismatchEntry,
  PoolMemberConfig,
  RepoConfig,
  RepoLabelInfo,
  RouteMode,
  SubscriptionConfig,
} from '@/types';
import { HostTargetSelect } from '@/components/HostTargetSelect';
import { EphemeralRoleCleanupFields, EphemeralRoleNotice, RoleLifecycleField, applyLifecycleChoice } from '@/components/EphemeralRoleFields';
import {
  applyExternalSubscriptionSync,
  buildRoleSubmitPayload,
  createDirtyBindings,
  resolveSelectedTargetTransport,
  type DirtyBindingsState,
} from '@/components/role-settings-bindings';
import {
  detectJudgeWorkerSameLoginHint,
  filterMismatchesForRole,
  isRoleWindowBound,
  listRepoIdentityMismatches,
  resolveEffectiveGithubAccount,
} from '@/lib/status';
import { formatRoleAlreadyBoundError } from '@/lib/per-role-bind-guard';
import { splitCsv } from '@/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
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
import { Separator } from '@/components/ui/separator';
import { SheetBody, SheetFooter } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';

const INHERIT_GH_SELECT_VALUE = '__inherit__';

interface RoleSettingsFormProps {
  sub: SubscriptionConfig;
  repos: string[];
  repoConfig?: RepoConfig | null;
  allRepoSubs?: SubscriptionConfig[];
  githubAccounts?: GithubAccountConfig[];
  githubAccountsAuth?: Record<string, GithubAccountAuthEntry>;
  defaultAuth?: { ok: boolean; login: string; error: string };
  identityMismatches?: Record<string, IdentityMismatchEntry>;
  hostInfo?: HostAdapterInfo;
  controlNodeId?: string;
  centerHostId?: string;
  hostRuntimes?: HostRuntimeItem[];
  availableHostAdapters?: HostAdapterInfo[];
  readonly?: boolean;
  repoLabels?: RepoLabelInfo[];
  loadingRepoLabels?: boolean;
  onRefreshRepoLabels?: () => void;
  onSave: (sub: SubscriptionConfig, opts?: { syncMissingLabels?: boolean }) => Promise<void>;
  onDelete: (subscriptionId: string) => Promise<void>;
}

export function RoleSettingsForm({
  sub,
  repos,
  repoConfig = null,
  allRepoSubs,
  githubAccounts = [],
  githubAccountsAuth = {},
  defaultAuth,
  identityMismatches = {},
  hostInfo,
  controlNodeId = '',
  centerHostId = '',
  hostRuntimes = [],
  availableHostAdapters = [],
  readonly = false,
  repoLabels = [],
  loadingRepoLabels = false,
  onRefreshRepoLabels,
  onSave,
  onDelete,
}: RoleSettingsFormProps) {
  const formId = React.useId();
  const [form, setForm] = React.useState<SubscriptionConfig>(() => structuredClone(sub));
  const selectedTargetTransport = resolveSelectedTargetTransport({
    nodeId: form.nodeId,
    hostId: form.hostId,
    controlNodeId,
    hostInfo,
    hostRuntimes,
    availableHostAdapters,
  });
  const isPullOnlyHost = selectedTargetTransport === 'pull-only';
  const isRolePerRoleBoundLocked =
    sub.routeMode === 'per-role' && isRoleWindowBound(sub) && sub.lifecycle !== 'ephemeral';
  const isRoleRemoteBoundMasked =
    isRolePerRoleBoundLocked && !sub.conversationId;
  const isEphemeral = form.lifecycle === 'ephemeral';
  const [fallbackModelsDraft, setFallbackModelsDraft] = React.useState(() =>
    (sub.fallbackModels || []).join(', ')
  );
  const [allLabelsDraft, setAllLabelsDraft] = React.useState(() =>
    (sub.rules?.allLabels || []).join(', ')
  );
  const [anyLabelsDraft, setAnyLabelsDraft] = React.useState(() =>
    (sub.rules?.anyLabels || []).join(', ')
  );
  const [excludeLabelsDraft, setExcludeLabelsDraft] = React.useState(() =>
    (sub.rules?.excludeLabels || []).join(', ')
  );
  const [wakeAgentIdsDraft, setWakeAgentIdsDraft] = React.useState(() =>
    (sub.rules?.wakeAgentIds || []).join(', ')
  );
  const [assigneesDraft, setAssigneesDraft] = React.useState(() =>
    (sub.rules?.assignees || []).join(', ')
  );
  const [memberCapsDrafts, setMemberCapsDrafts] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(
      (sub.poolMembers || []).map((m) => [m.memberId, (m.capabilities || []).join(', ')])
    )
  );
  const [saving, setSaving] = React.useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');
  React.useEffect(() => {
    if (readonly) setDeleteConfirmOpen(false);
  }, [readonly]);
  const [syncMissingLabels, setSyncMissingLabels] = React.useState(true);
  const [activeLabelField, setActiveLabelField] = React.useState<'all' | 'any' | 'exclude'>('all');

  const lastSyncedSubRef = React.useRef<SubscriptionConfig>(structuredClone(sub));
  const dirtyBindingsRef = React.useRef<DirtyBindingsState>(createDirtyBindings());

  const resetDirtyBindings = React.useCallback((source: SubscriptionConfig) => {
    lastSyncedSubRef.current = structuredClone(source);
    dirtyBindingsRef.current = createDirtyBindings();
  }, []);

  const syncFromSub = React.useCallback(
    (source: SubscriptionConfig) => {
      const cloned = structuredClone(source);
      setForm(cloned);
      setFallbackModelsDraft((cloned.fallbackModels || []).join(', '));
      setAllLabelsDraft((cloned.rules?.allLabels || []).join(', '));
      setAnyLabelsDraft((cloned.rules?.anyLabels || []).join(', '));
      setExcludeLabelsDraft((cloned.rules?.excludeLabels || []).join(', '));
      setWakeAgentIdsDraft((cloned.rules?.wakeAgentIds || []).join(', '));
      setAssigneesDraft((cloned.rules?.assignees || []).join(', '));
      setMemberCapsDrafts(
        Object.fromEntries(
          (cloned.poolMembers || []).map((m) => [m.memberId, (m.capabilities || []).join(', ')])
        )
      );
      setErrorMsg('');
      resetDirtyBindings(cloned);
    },
    [resetDirtyBindings]
  );

  const prevSubIdRef = React.useRef(sub.id);
  React.useEffect(() => {
    if (prevSubIdRef.current !== sub.id) {
      prevSubIdRef.current = sub.id;
      syncFromSub(sub);
      return;
    }

    const prevSynced = lastSyncedSubRef.current;
    const dirty = dirtyBindingsRef.current;
    setForm((prev) => {
      const updated = applyExternalSubscriptionSync({ prevForm: prev, sub, prevSynced, dirty });
      return updated ?? prev;
    });

    lastSyncedSubRef.current = structuredClone(sub);
  }, [sub.id, sub, syncFromSub]);

  const updateMember = (idx: number, patch: Partial<PoolMemberConfig>) => {
    setForm((prev) => {
      const next = [...prev.poolMembers];
      const current = next[idx];
      if (!current) return prev;
      if ('conversationId' in patch || 'windowMode' in patch) {
        dirtyBindingsRef.current.memberIds.add(current.memberId);
      }
      next[idx] = { ...current, ...patch };
      return { ...prev, poolMembers: next };
    });
  };

  const buildSubmitPayload = (): SubscriptionConfig =>
    buildRoleSubmitPayload({
      form,
      sub,
      lastSyncedSub: lastSyncedSubRef.current,
      dirty: dirtyBindingsRef.current,
      fallbackModelsDraft,
      allLabelsDraft,
      anyLabelsDraft,
      excludeLabelsDraft,
      wakeAgentIdsDraft,
      assigneesDraft,
      memberCapsDrafts,
    });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (readonly) return;
    const payload = buildSubmitPayload();
    setSaving(true);
    setErrorMsg('');
    try {
      await onSave(payload, { syncMissingLabels });
      syncFromSub(payload);
    } catch (err: any) {
      const isAlreadyBound =
        err?.code === 'ROLE_ALREADY_BOUND' || err?.errorCode === 'ROLE_ALREADY_BOUND';
      setErrorMsg(
        isAlreadyBound ? formatRoleAlreadyBoundError(err) : err?.message || '保存角色设置失败'
      );
    } finally {
      setSaving(false);
    }
  };

  const existingLabelSet = React.useMemo(
    () => new Set(repoLabels.map((l) => l.name.toLowerCase())),
    [repoLabels]
  );

  const referencedLabels = React.useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of [
      ...splitCsv(allLabelsDraft),
      ...splitCsv(anyLabelsDraft),
      ...splitCsv(excludeLabelsDraft),
    ]) {
      const lower = item.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(item);
    }
    return out;
  }, [allLabelsDraft, anyLabelsDraft, excludeLabelsDraft]);

  const missingLabelsPreview = React.useMemo(() => {
    if (repoLabels.length === 0) return [];
    return referencedLabels.filter((name) => !existingLabelSet.has(name.toLowerCase()));
  }, [referencedLabels, repoLabels.length, existingLabelSet]);

  const activeDraftValue =
    activeLabelField === 'any'
      ? anyLabelsDraft
      : activeLabelField === 'exclude'
        ? excludeLabelsDraft
        : allLabelsDraft;

  const activeLabelToken = React.useMemo(() => {
    const parts = activeDraftValue.split(',');
    return (parts[parts.length - 1] || '').trim().toLowerCase();
  }, [activeDraftValue]);

  const suggestedRepoLabels = React.useMemo(() => {
    if (repoLabels.length === 0) return [];
    const currentTokens = new Set(splitCsv(activeDraftValue).map((x) => x.toLowerCase()));
    const unadded = repoLabels.filter((l) => !currentTokens.has(l.name.toLowerCase()));
    if (!activeLabelToken) {
      return unadded.slice(0, 10);
    }
    const matching = unadded.filter((l) => l.name.toLowerCase().includes(activeLabelToken));
    if (matching.length > 0) {
      return matching.slice(0, 10);
    }
    return unadded.slice(0, 10);
  }, [repoLabels, activeDraftValue, activeLabelToken]);

  const appendSuggestedLabel = (labelName: string) => {
    const mergeCsv = (raw: string) => {
      const current = splitCsv(raw);
      if (current.some((item) => item.toLowerCase() === labelName.toLowerCase())) {
        return current;
      }
      return [...current, labelName];
    };
    if (activeLabelField === 'any') {
      const next = mergeCsv(anyLabelsDraft);
      setAnyLabelsDraft(next.join(', '));
      setForm((prev) => ({ ...prev, rules: { ...prev.rules, anyLabels: next } }));
    } else if (activeLabelField === 'exclude') {
      const next = mergeCsv(excludeLabelsDraft);
      setExcludeLabelsDraft(next.join(', '));
      setForm((prev) => ({ ...prev, rules: { ...prev.rules, excludeLabels: next } }));
    } else {
      const next = mergeCsv(allLabelsDraft);
      setAllLabelsDraft(next.join(', '));
      setForm((prev) => ({ ...prev, rules: { ...prev.rules, allLabels: next } }));
    }
  };

  const effectiveAccount = resolveEffectiveGithubAccount({
    repoConfig,
    subscription: form,
    githubAccounts,
    githubAccountsAuth,
    defaultAuth,
  });
  const repoFallbackAccount = resolveEffectiveGithubAccount({
    repoConfig,
    githubAccounts,
    githubAccountsAuth,
    defaultAuth,
  });
  const repoFallbackLabel = repoFallbackAccount.account
    ? `@${repoFallbackAccount.login}`
    : repoFallbackAccount.missing && repoFallbackAccount.accountId
      ? `缺失账号 (${repoFallbackAccount.accountId})`
      : `系统默认 gh${repoFallbackAccount.login ? ` (@${repoFallbackAccount.login})` : ''}`;
  const repoMismatchList = React.useMemo(
    () => listRepoIdentityMismatches(identityMismatches),
    [identityMismatches]
  );
  const roleMismatches = React.useMemo(
    () => filterMismatchesForRole(repoMismatchList, form),
    [repoMismatchList, form]
  );
  const memberAuthFailures = React.useMemo(
    () =>
      (form.poolMembers || [])
        .map((m) => ({
          member: m,
          eff: resolveEffectiveGithubAccount({
            repoConfig,
            subscription: form,
            member: m,
            githubAccounts,
            githubAccountsAuth,
            defaultAuth,
          }),
        }))
        .filter((item) => item.member.enabled !== false && item.eff.authFailed),
    [form, repoConfig, githubAccounts, githubAccountsAuth, defaultAuth]
  );
  const effectiveRepoSubs = React.useMemo(() => {
    const base = Array.isArray(allRepoSubs) && allRepoSubs.length > 0 ? allRepoSubs : [sub];
    const hasCurrent = base.some((s) => s.id === form.id && Boolean(form.id));
    if (hasCurrent) {
      return base.map((s) => (s.id === form.id ? form : s));
    }
    return [...base.filter((s) => s.id !== sub.id), form];
  }, [allRepoSubs, sub, form]);
  const judgeWorkerOverlap = React.useMemo(
    () =>
      detectJudgeWorkerSameLoginHint({
        repoConfig,
        subscriptions: effectiveRepoSubs,
        githubAccounts,
        githubAccountsAuth,
        defaultAuth,
      }),
    [repoConfig, effectiveRepoSubs, githubAccounts, githubAccountsAuth, defaultAuth]
  );
  const showJudgeWorkerOverlapHint =
    judgeWorkerOverlap.hasOverlap &&
    (form.role === 'worker' ||
      form.role === 'sensor' ||
      form.role === 'judge' ||
      (form.role === 'custom' &&
        ((form.rules?.allLabels || []).includes('stage:judge') ||
          (form.rules?.anyLabels || []).includes('stage:judge'))));

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <SheetBody className="space-y-3 text-xs">
        {errorMsg && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{errorMsg}</AlertDescription>
          </Alert>
        )}
        {(effectiveAccount.authFailed || memberAuthFailures.length > 0) && (
          <Alert variant="destructive">
            <AlertCircle />
            <div>
              <AlertTitle>GitHub 账户鉴权失效</AlertTitle>
              <AlertDescription className="space-y-0.5 text-[11px]">
                {effectiveAccount.authFailed && <div>{effectiveAccount.error}</div>}
                {memberAuthFailures.map(({ member, eff }) => (
                  <div key={member.memberId}>
                    {member.unit}: {eff.error}
                  </div>
                ))}
              </AlertDescription>
            </div>
          </Alert>
        )}
        {roleMismatches.length > 0 && (
          <Alert variant="destructive">
            <AlertTriangle />
            <div>
              <AlertTitle>身份回读串号告警 ({roleMismatches.length})</AlertTitle>
              <AlertDescription className="space-y-0.5 text-[11px]">
                {roleMismatches.slice(0, 3).map((m) => (
                  <div key={m.dedupKey} className="font-mono">
                    #{m.number} ({m.actionType}) 预期 @{m.expectedLogin} | 实际 @{m.actualLogin}
                  </div>
                ))}
              </AlertDescription>
            </div>
          </Alert>
        )}
        {showJudgeWorkerOverlapHint && (
          <Alert variant="warning">
            <AlertTriangle />
            <div>
              <AlertTitle>多账号同号提示</AlertTitle>
              <AlertDescription className="text-[11px]">
                Judge 与 Worker 当前均解析到{' '}
                <span className="font-mono">
                  {judgeWorkerOverlap.overlappingLogins.map((l) => `@${l}`).join(', ')}
                </span>
                ，GitHub 不允许同账号审批自己的 PR；建议为 Judge 或 Worker 绑定独立 GitHub 账户。
              </AlertDescription>
            </div>
          </Alert>
        )}
        <fieldset disabled={Boolean(readonly)} className="min-w-0 space-y-3 disabled:opacity-75">
        {!sub.id && <RoleLifecycleField value={isEphemeral ? 'ephemeral' : 'resident'} onChange={(next) => {
          const updated = applyLifecycleChoice(form, next, sub);
          setForm(updated);
          setAllLabelsDraft((updated.rules?.allLabels || []).join(', '));
          setAnyLabelsDraft((updated.rules?.anyLabels || []).join(', '));
          setExcludeLabelsDraft((updated.rules?.excludeLabels || []).join(', '));
          setWakeAgentIdsDraft((updated.rules?.wakeAgentIds || []).join(', '));
          setAssigneesDraft((updated.rules?.assignees || []).join(', '));
        }} />}
        {isEphemeral && <EphemeralRoleNotice form={form} subs={effectiveRepoSubs} centerHostId={centerHostId} />}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>所属仓库</Label>
            <Select
              value={form.repo}
              onValueChange={(val) => setForm({ ...form, repo: val })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {repos.map((r) => (
                  <SelectItem key={r} value={r}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!isEphemeral && (
          <div className="space-y-1">
            <Label>路由模式</Label>
            <Select
              value={form.routeMode}
              disabled={isRolePerRoleBoundLocked}
              onValueChange={(val) => {
                if (isRolePerRoleBoundLocked) return;
                dirtyBindingsRef.current.routeMode = true;
                setForm({ ...form, routeMode: val as RouteMode });
              }}
            >
              <SelectTrigger aria-label="路由模式" disabled={isRolePerRoleBoundLocked}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pool" disabled={isPullOnlyHost}>
                  pool (多人调度池)
                </SelectItem>
                <SelectItem value="per-role" disabled={isPullOnlyHost}>
                  per-role (固定窗口)
                </SelectItem>
                <SelectItem value="ephemeral" disabled={isPullOnlyHost}>
                  ephemeral (自动新开窗口)
                </SelectItem>
                <SelectItem value="active-pane">active-pane (当前窗格)</SelectItem>
                <SelectItem value="notify-only">notify-only (仅桌面通知)</SelectItem>
              </SelectContent>
            </Select>
            {isRolePerRoleBoundLocked && (
              <p className="text-[11px] text-muted-foreground">
                {isRoleRemoteBoundMasked
                  ? '当前窗口已绑定在远端节点，请先前往「概览」通过「解除」解除绑定后再切换路由模式。'
                  : '当前角色已绑定固定窗口，请先前往「概览」通过「解除」解除绑定后再切换路由模式。'}
              </p>
            )}
            {isPullOnlyHost && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400">
                当前目标宿主 ({form.hostId || hostInfo?.name || hostInfo?.id}) 仅支持拉取模式 (pull-only)，暂不支持自动创建或注入对话窗口；已保存的旧模式将保留。
              </p>
            )}
          </div>
          )}
        </div>

        <HostTargetSelect
          id={`${formId}-host-target`}
          nodeId={form.nodeId || ''}
          hostId={form.hostId || ''}
          controlNodeId={controlNodeId}
          hostInfo={hostInfo}
          hostRuntimes={hostRuntimes}
          availableHostAdapters={availableHostAdapters}
          disabled={readonly || isRolePerRoleBoundLocked}
          onChange={({ nodeId, hostId }) => {
            if (isRolePerRoleBoundLocked) return;
            dirtyBindingsRef.current.nodeId = true;
            dirtyBindingsRef.current.hostId = true;
            setForm((prev) => ({ ...prev, nodeId, hostId }));
          }}
        />

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>显示名称</Label>
            <Input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label>Unit 单元标识</Label>
            <Input
              value={form.unit}
              onChange={(e) => setForm({ ...form, unit: e.target.value })}
            />
          </div>
        </div>

        <div className="space-y-1">
          <Label>角色职责说明</Label>
          <Input
            value={form.description || ''}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
            placeholder="简要说明该角色负责哪类任务"
          />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
          <Label htmlFor={`${formId}-enabled`} className="cursor-pointer">
            启用该角色订阅
          </Label>
          <Switch
            id={`${formId}-enabled`}
            aria-label="启用该角色订阅"
            checked={form.enabled}
            onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
          />
        </div>
        {sub.isTemplate && !form.enabled && (
          <p className="text-[11px] text-muted-foreground">当前为内置只读模板，开启「启用该角色订阅」并保存后才会持久化生效。</p>
        )}

        {form.routeMode === 'per-role' && !isEphemeral && (
            <div className="space-y-1">
              <Label htmlFor={`${formId}-conversation-id`}>目标会话 UUID (Conversation ID)</Label>
              <Input
                id={`${formId}-conversation-id`}
                value={form.conversationId}
                readOnly={isRolePerRoleBoundLocked}
                onChange={(e) => {
                  if (isRolePerRoleBoundLocked) return;
                  dirtyBindingsRef.current.conversationId = true;
                  setForm({ ...form, conversationId: e.target.value });
                }}
                placeholder={
                  isRoleRemoteBoundMasked
                    ? '远端节点已绑定（已脱敏，请在「概览」点击解除）'
                    : 'UUID / conversation_id'
                }
                className={`font-mono${isRolePerRoleBoundLocked ? ' bg-muted/50 text-muted-foreground' : ''}`}
              />
              {isRolePerRoleBoundLocked && (
                <p className="text-[11px] text-muted-foreground">
                  {isRoleRemoteBoundMasked
                    ? '当前窗口已绑定在远端节点，请前往「概览」通过「解除」按钮解除绑定。'
                    : '当前窗口已绑定，请前往「概览」通过「解除」按钮解除绑定。'}
                </p>
              )}
            </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>主模型</Label>
            <Input
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value })}
              placeholder="inherit / pro / flash"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label>降级回退链 (逗号分隔)</Label>
            <Input
              value={fallbackModelsDraft}
              onChange={(e) => setFallbackModelsDraft(e.target.value)}
              onBlur={() => setForm((prev) => ({ ...prev, fallbackModels: splitCsv(fallbackModelsDraft) }))}
              placeholder="flash, flash_lite"
              className="font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>Playbook 路径 (可选)</Label>
            <Input
              value={form.playbookPath}
              onChange={(e) => setForm({ ...form, playbookPath: e.target.value })}
              placeholder="factory/playbooks/worker.md"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-1.5">
              <Label htmlFor={`${formId}-github-account`}>GitHub 账户</Label>
              {effectiveAccount.authFailed ? (
                <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                  {effectiveAccount.missing ? '账号缺失' : '鉴权失效'}
                </Badge>
              ) : effectiveAccount.login ? (
                <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
                  @{effectiveAccount.login}
                </Badge>
              ) : null}
            </div>
            <Select
              value={form.githubAccountId || INHERIT_GH_SELECT_VALUE}
              onValueChange={(val) =>
                setForm({
                  ...form,
                  githubAccountId: val === INHERIT_GH_SELECT_VALUE ? '' : val,
                })
              }
            >
              <SelectTrigger id={`${formId}-github-account`} aria-label="角色 GitHub 账户">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={INHERIT_GH_SELECT_VALUE}>
                  继承仓库账号 ({repoFallbackLabel})
                </SelectItem>
                {githubAccounts.map((acct) => (
                  <SelectItem key={acct.id} value={acct.id}>
                    {acct.label || acct.login} (@{acct.login} |{' '}
                    {acct.source === 'token' ? 'PAT' : 'gh-cli'})
                  </SelectItem>
                ))}
                {form.githubAccountId &&
                  !githubAccounts.some((a) => a.id === form.githubAccountId) && (
                    <SelectItem value={form.githubAccountId}>
                      缺失账号 ({form.githubAccountId})
                    </SelectItem>
                  )}
              </SelectContent>
            </Select>
          </div>
        </div>

        {!isEphemeral && (<>
        <Separator />

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>必须满足标签 (ALL)</Label>
            <Input
              value={allLabelsDraft}
              onFocus={() => setActiveLabelField('all')}
              onChange={(e) => setAllLabelsDraft(e.target.value)}
              onBlur={() =>
                setForm((prev) => ({
                  ...prev,
                  rules: { ...prev.rules, allLabels: splitCsv(allLabelsDraft) },
                }))
              }
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label>命中任一标签 (ANY)</Label>
            <Input
              value={anyLabelsDraft}
              onFocus={() => setActiveLabelField('any')}
              onChange={(e) => setAnyLabelsDraft(e.target.value)}
              onBlur={() =>
                setForm((prev) => ({
                  ...prev,
                  rules: { ...prev.rules, anyLabels: splitCsv(anyLabelsDraft) },
                }))
              }
              className="font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>排除标签 (NOT)</Label>
            <Input
              value={excludeLabelsDraft}
              onFocus={() => setActiveLabelField('exclude')}
              onChange={(e) => setExcludeLabelsDraft(e.target.value)}
              onBlur={() =>
                setForm((prev) => ({
                  ...prev,
                  rules: { ...prev.rules, excludeLabels: splitCsv(excludeLabelsDraft) },
                }))
              }
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label>Wake 标记 IDs</Label>
            <Input
              value={wakeAgentIdsDraft}
              onChange={(e) => setWakeAgentIdsDraft(e.target.value)}
              onBlur={() =>
                setForm((prev) => ({
                  ...prev,
                  rules: { ...prev.rules, wakeAgentIds: splitCsv(wakeAgentIdsDraft) },
                }))
              }
              className="font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${formId}-assignees`}>负责 Assignee (领地分片)</Label>
            <Input
              id={`${formId}-assignees`}
              value={assigneesDraft}
              onChange={(e) => setAssigneesDraft(e.target.value)}
              onBlur={() =>
                setForm((prev) => ({
                  ...prev,
                  rules: {
                    ...prev.rules,
                    assignees: splitCsv(assigneesDraft).map((s) => s.replace(/^@+/, '').toLowerCase()),
                  },
                }))
              }
              placeholder="alice, bob (留空表示不按 Assignee 分片)"
              className="font-mono"
            />
          </div>
          <div className="flex items-end pb-1.5">
            <Label
              htmlFor={`${formId}-unassigned-only`}
              className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
            >
              <Checkbox
                id={`${formId}-unassigned-only`}
                aria-label="包含未指派任务 (unassignedOnly)"
                checked={Boolean(form.rules.unassignedOnly)}
                onCheckedChange={(checked) =>
                  setForm({
                    ...form,
                    rules: { ...form.rules, unassignedOnly: Boolean(checked) },
                  })
                }
              />
              <span>包含未指派任务 (unassignedOnly)</span>
            </Label>
          </div>
        </div>

        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label
              htmlFor={`${formId}-sync-missing-labels`}
              className="flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-foreground"
            >
              <Tag className="h-3 w-3 shrink-0 text-muted-foreground" />
              <span>保存时自动补齐缺失 GitHub 标签（只增不删）</span>
            </Label>
            <div className="flex shrink-0 items-center gap-2">
              {onRefreshRepoLabels && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={loadingRepoLabels}
                  onClick={() => onRefreshRepoLabels()}
                  title="刷新仓库标签列表"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingRepoLabels ? 'animate-spin' : ''}`} />
                </Button>
              )}
              <Switch
                id={`${formId}-sync-missing-labels`}
                checked={syncMissingLabels}
                onCheckedChange={setSyncMissingLabels}
                aria-label="保存时自动补齐缺失 GitHub 标签"
              />
            </div>
          </div>

          {missingLabelsPreview.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[11px]">
              <span className="text-amber-600 dark:text-amber-400">
                {syncMissingLabels ? '保存后将自动创建:' : '仓库暂缺以下标签:'}
              </span>
              {missingLabelsPreview.map((name) => (
                <Badge key={name} variant="warning" className="font-mono">
                  {name}
                </Badge>
              ))}
            </div>
          )}

          {suggestedRepoLabels.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] text-muted-foreground">
                点击插入仓库已有标签到「
                {activeLabelField === 'any'
                  ? 'ANY'
                  : activeLabelField === 'exclude'
                    ? 'NOT'
                    : 'ALL'}
                」:
              </div>
              <div className="flex flex-wrap gap-1">
                {suggestedRepoLabels.map((l) => (
                  <Button
                    key={l.name}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-5 px-1.5 font-mono text-[10px]"
                    onClick={() => appendSuggestedLabel(l.name)}
                  >
                    + {l.name}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-x-4 gap-y-2 pt-1">
          <Label
            htmlFor={`${formId}-kind-issue`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-kind-issue`}
              aria-label="监听 Issue"
              checked={form.rules.itemKinds.includes('issue')}
              onCheckedChange={(checked) => {
                const hasPr = form.rules.itemKinds.includes('pr');
                const nextKinds: Array<'issue' | 'pr'> = checked
                  ? hasPr
                    ? ['issue', 'pr']
                    : ['issue']
                  : ['pr'];
                setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
              }}
            />
            <span>监听 Issue</span>
          </Label>

          <Label
            htmlFor={`${formId}-kind-pr`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-kind-pr`}
              aria-label="监听 PR"
              checked={form.rules.itemKinds.includes('pr')}
              onCheckedChange={(checked) => {
                const hasIssue = form.rules.itemKinds.includes('issue');
                const nextKinds: Array<'issue' | 'pr'> = checked
                  ? hasIssue
                    ? ['issue', 'pr']
                    : ['pr']
                  : ['issue'];
                setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
              }}
            />
            <span>监听 PR</span>
          </Label>

          <Label
            htmlFor={`${formId}-match-all-open`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-match-all-open`}
              aria-label="无标签全量匹配"
              checked={Boolean(form.rules.matchAllOpen)}
              onCheckedChange={(checked) =>
                setForm({ ...form, rules: { ...form.rules, matchAllOpen: checked } })
              }
            />
            <span>无标签全量匹配</span>
          </Label>

          <Label
            htmlFor={`${formId}-self-wake`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-self-wake`}
              aria-label="单账号跨角色唤醒"
              checked={form.rules.allowSelfWakeMarkers}
              onCheckedChange={(checked) =>
                setForm({
                  ...form,
                  rules: { ...form.rules, allowSelfWakeMarkers: checked },
                })
              }
            />
            <span>单账号跨角色唤醒</span>
          </Label>

          <Label
            htmlFor={`${formId}-respect-leases`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-respect-leases`}
              aria-label="识别 factory:lease"
              checked={form.rules.respectLeases}
              onCheckedChange={(checked) =>
                setForm({ ...form, rules: { ...form.rules, respectLeases: checked } })
              }
            />
            <span>识别 factory:lease</span>
          </Label>

          <Label
            htmlFor={`${formId}-best-of-2`}
            className="inline-flex cursor-pointer items-center gap-1.5 font-normal"
          >
            <Checkbox
              id={`${formId}-best-of-2`}
              aria-label="Best-of-2 双槽调度"
              checked={form.rules.bestOf2Enabled}
              onCheckedChange={(checked) =>
                setForm({ ...form, rules: { ...form.rules, bestOf2Enabled: checked } })
              }
            />
            <span>Best-of-2 双槽调度</span>
          </Label>
        </div>
        </>)}
        {isEphemeral && <EphemeralRoleCleanupFields form={form} formId={formId} onChange={setForm} />}

        {form.routeMode === 'pool' && (
          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center justify-between gap-2 font-semibold">
              <span>Worker Pool 成员 ({form.poolMembers.length})</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="shrink-0"
                onClick={() => {
                  const usedIds = new Set(form.poolMembers.map((m) => m.memberId));
                  const usedUnits = new Set(form.poolMembers.map((m) => m.unit.toLowerCase()));
                  let nextIdx = 1;
                  while (usedIds.has(`worker-${nextIdx}`) || usedUnits.has(`worker-${nextIdx}`)) {
                    nextIdx += 1;
                  }
                  const newMemberId = `worker-${nextIdx}`;
                  const newUnit = `Worker-${nextIdx}`;
                  dirtyBindingsRef.current.poolStructure = true;
                  dirtyBindingsRef.current.memberIds.add(newMemberId);
                  setMemberCapsDrafts((prev) => ({ ...prev, [newMemberId]: '' }));
                  setForm({
                    ...form,
                    poolMembers: [
                      ...form.poolMembers,
                      {
                        memberId: newMemberId,
                        unit: newUnit,
                        windowMode: 'ephemeral',
                        conversationId: '',
                        model: 'inherit',
                        fallbackModels: ['flash'],
                        modelFamily: '',
                        capabilities: [],
                        maxConcurrent: 1,
                        enabled: true,
                      },
                    ],
                  });
                }}
              >
                <Plus className="h-3 w-3" />
                <span>添加成员</span>
              </Button>
            </div>

            {form.poolMembers.map((m, idx) => {
              const memberEff = resolveEffectiveGithubAccount({
                repoConfig,
                subscription: form,
                member: m,
                githubAccounts,
                githubAccountsAuth,
                defaultAuth,
              });
              const memberMismatches = filterMismatchesForRole(repoMismatchList, form, m);
              const subFallbackLabel = effectiveAccount.account
                ? `@${effectiveAccount.login}`
                : effectiveAccount.missing && effectiveAccount.accountId
                  ? `缺失账号 (${effectiveAccount.accountId})`
                  : `继承仓库 (${repoFallbackLabel})`;
              const isMemberRemoteBoundMasked = Boolean(m.windowBound && !m.conversationId);
              return (
              <div
                key={m.memberId}
                className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2"
              >
                <div className="grid grid-cols-3 gap-1.5">
                  <Input
                    value={m.unit}
                    onChange={(e) => updateMember(idx, { unit: e.target.value })}
                    placeholder="Unit (Worker-A)"
                    className="h-7 min-w-0"
                  />
                  <Input
                    value={m.model}
                    onChange={(e) => updateMember(idx, { model: e.target.value })}
                    placeholder="Model"
                    className="h-7 min-w-0 font-mono"
                  />
                  <Input
                    value={m.modelFamily}
                    onChange={(e) => updateMember(idx, { modelFamily: e.target.value })}
                    placeholder="Family"
                    className="h-7 min-w-0"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Select
                    value={m.windowMode || (m.conversationId || m.windowBound ? 'bound' : 'ephemeral')}
                    disabled={isMemberRemoteBoundMasked}
                    onValueChange={(val) => {
                      if (isMemberRemoteBoundMasked) return;
                      updateMember(idx, {
                        windowMode: val as 'ephemeral' | 'bound',
                        ...(val === 'ephemeral' ? { conversationId: '' } : {}),
                      });
                    }}
                  >
                    <SelectTrigger
                      aria-label={`${m.unit} 窗口模式`}
                      disabled={isMemberRemoteBoundMasked}
                      className="h-7 w-24 shrink-0"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ephemeral">自动新开</SelectItem>
                      <SelectItem value="bound">固定窗口</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    value={m.conversationId}
                    readOnly={isMemberRemoteBoundMasked}
                    aria-label={`${m.unit} Conversation ID`}
                    onChange={(e) => {
                      if (isMemberRemoteBoundMasked) return;
                      updateMember(idx, {
                        conversationId: e.target.value,
                        windowMode: e.target.value.trim() ? 'bound' : m.windowMode,
                      });
                    }}
                    placeholder={
                      isMemberRemoteBoundMasked
                        ? '远端已绑定（已脱敏，请点「更换 / 解除」）'
                        : m.windowMode === 'ephemeral'
                          ? '免绑定 (自动新开)'
                          : 'Conversation ID'
                    }
                    disabled={m.windowMode === 'ephemeral' && !isMemberRemoteBoundMasked}
                    className={`h-7 min-w-0 flex-1 basis-28 font-mono${isMemberRemoteBoundMasked ? ' bg-muted/50 text-muted-foreground' : ''}`}
                  />
                  <Input
                    value={memberCapsDrafts[m.memberId] ?? m.capabilities.join(', ')}
                    onChange={(e) => {
                      const val = e.target.value;
                      setMemberCapsDrafts((prev) => ({ ...prev, [m.memberId]: val }));
                    }}
                    onBlur={(e) => updateMember(idx, { capabilities: splitCsv(e.target.value) })}
                    placeholder="caps"
                    className="h-7 w-24 min-w-0 shrink-0 font-mono"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-destructive"
                    onClick={() => {
                      dirtyBindingsRef.current.poolStructure = true;
                      dirtyBindingsRef.current.memberIds.add(m.memberId);
                      setMemberCapsDrafts((prev) => {
                        const next = { ...prev };
                        delete next[m.memberId];
                        return next;
                      });
                      setForm({
                        ...form,
                        poolMembers: form.poolMembers.filter((_, i) => i !== idx),
                      });
                    }}
                    aria-label="移除成员"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                {isMemberRemoteBoundMasked && (
                  <p className="text-[10px] text-muted-foreground">
                    该成员窗口已绑定在远端节点，请前往「概览」通过「更换 / 解除」按钮变更绑定。
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  <Select
                    value={m.githubAccountId || INHERIT_GH_SELECT_VALUE}
                    onValueChange={(val) =>
                      updateMember(idx, {
                        githubAccountId: val === INHERIT_GH_SELECT_VALUE ? '' : val,
                      })
                    }
                  >
                    <SelectTrigger
                      aria-label={`${m.unit} GitHub 账户`}
                      className="h-7 min-w-0 flex-1 text-[11px]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={INHERIT_GH_SELECT_VALUE}>
                        继承角色/仓库 ({subFallbackLabel})
                      </SelectItem>
                      {githubAccounts.map((acct) => (
                        <SelectItem key={acct.id} value={acct.id}>
                          {acct.label || acct.login} (@{acct.login})
                        </SelectItem>
                      ))}
                      {m.githubAccountId &&
                        !githubAccounts.some((a) => a.id === m.githubAccountId) && (
                          <SelectItem value={m.githubAccountId}>
                            缺失账号 ({m.githubAccountId})
                          </SelectItem>
                        )}
                    </SelectContent>
                  </Select>
                  {memberEff.authFailed ? (
                    <Badge variant="destructive" className="shrink-0 px-1.5 py-0 text-[10px]">
                      鉴权失效
                    </Badge>
                  ) : memberMismatches.length > 0 ? (
                    <Badge variant="destructive" className="shrink-0 px-1.5 py-0 text-[10px]">
                      串号告警
                    </Badge>
                  ) : memberEff.login ? (
                    <Badge variant="outline" className="shrink-0 px-1.5 py-0 font-mono text-[10px]">
                      @{memberEff.login}
                    </Badge>
                  ) : null}
                </div>
              </div>
              );
            })}
          </div>
        )}
        </fieldset>
      </SheetBody>

      <SheetFooter className="justify-between">
        <div>
          {form.id && !sub.isTemplate && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={readonly || saving}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => setDeleteConfirmOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除角色</span>
              </Button>
              <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>确认删除角色「{form.name}」？</AlertDialogTitle>
                    <AlertDialogDescription>
                      将删除该角色的订阅规则和本地调度状态，此操作不可撤销。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      disabled={readonly || saving}
                      onClick={async () => {
                        if (readonly) {
                          setDeleteConfirmOpen(false);
                          return;
                        }
                        setDeleteConfirmOpen(false);
                        setSaving(true);
                        setErrorMsg('');
                        try {
                          await onDelete(form.id);
                        } catch (err: any) {
                          setErrorMsg(err?.message || '删除角色失败');
                        } finally {
                          setSaving(false);
                        }
                      }}
                    >
                      确认删除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          )}
        </div>

        <Button type="submit" size="sm" disabled={readonly || saving || Boolean(sub.isTemplate && !form.enabled)}>
          {saving ? '保存中...' : '保存'}
        </Button>
      </SheetFooter>
    </form>
  );
}
