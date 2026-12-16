import * as React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { PoolMemberConfig, RouteMode, SubscriptionConfig } from '@/types';
import { splitCsv } from '@/lib/utils';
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

interface RoleSettingsFormProps {
  sub: SubscriptionConfig;
  repos: string[];
  onSave: (sub: SubscriptionConfig) => Promise<void>;
  onDelete: (subscriptionId: string) => Promise<void>;
}

export function RoleSettingsForm({
  sub,
  repos,
  onSave,
  onDelete,
}: RoleSettingsFormProps) {
  const [form, setForm] = React.useState<SubscriptionConfig>(() => structuredClone(sub));
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    setForm(structuredClone(sub));
  }, [sub]);

  const updateMember = (idx: number, patch: Partial<PoolMemberConfig>) => {
    const next = [...form.poolMembers];
    next[idx] = { ...next[idx], ...patch };
    setForm({ ...form, poolMembers: next });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave(form);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <SheetBody className="space-y-3 text-xs">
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

          <div className="space-y-1">
            <Label>路由模式</Label>
            <Select
              value={form.routeMode}
              onValueChange={(val) => setForm({ ...form, routeMode: val as RouteMode })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pool">pool (多人调度池)</SelectItem>
                <SelectItem value="per-role">per-role (固定窗口)</SelectItem>
                <SelectItem value="ephemeral">ephemeral (自动新开窗口)</SelectItem>
                <SelectItem value="active-pane">active-pane (当前窗格)</SelectItem>
                <SelectItem value="notify-only">notify-only (仅桌面通知)</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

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

        <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
          <Label className="cursor-pointer">启用该角色订阅</Label>
          <Switch
            checked={form.enabled}
            onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
          />
        </div>

        {form.routeMode === 'per-role' && (
          <div className="space-y-1">
            <Label>目标会话 UUID (Conversation ID)</Label>
            <Input
              value={form.conversationId}
              onChange={(e) => setForm({ ...form, conversationId: e.target.value })}
              placeholder="UUID / conversation_id"
              className="font-mono"
            />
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
              value={form.fallbackModels.join(', ')}
              onChange={(e) => setForm({ ...form, fallbackModels: splitCsv(e.target.value) })}
              placeholder="flash, flash_lite"
              className="font-mono"
            />
          </div>
        </div>

        <div className="space-y-1">
          <Label>Playbook 路径 (可选)</Label>
          <Input
            value={form.playbookPath}
            onChange={(e) => setForm({ ...form, playbookPath: e.target.value })}
            placeholder="factory/playbooks/worker.md"
            className="font-mono"
          />
        </div>

        <Separator />

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>必须满足标签 (ALL)</Label>
            <Input
              value={form.rules.allLabels.join(', ')}
              onChange={(e) =>
                setForm({ ...form, rules: { ...form.rules, allLabels: splitCsv(e.target.value) } })
              }
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label>命中任一标签 (ANY)</Label>
            <Input
              value={form.rules.anyLabels.join(', ')}
              onChange={(e) =>
                setForm({ ...form, rules: { ...form.rules, anyLabels: splitCsv(e.target.value) } })
              }
              className="font-mono"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>排除标签 (NOT)</Label>
            <Input
              value={form.rules.excludeLabels.join(', ')}
              onChange={(e) =>
                setForm({
                  ...form,
                  rules: { ...form.rules, excludeLabels: splitCsv(e.target.value) },
                })
              }
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label>Wake 标记 IDs</Label>
            <Input
              value={form.rules.wakeAgentIds.join(', ')}
              onChange={(e) =>
                setForm({
                  ...form,
                  rules: { ...form.rules, wakeAgentIds: splitCsv(e.target.value) },
                })
              }
              className="font-mono"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-x-4 gap-y-2 pt-1">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={form.rules.itemKinds.includes('issue')}
              onChange={(e) => {
                const hasPr = form.rules.itemKinds.includes('pr');
                const nextKinds: Array<'issue' | 'pr'> = e.target.checked
                  ? hasPr
                    ? ['issue', 'pr']
                    : ['issue']
                  : ['pr'];
                setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
              }}
            />
            <span>监听 Issue</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={form.rules.itemKinds.includes('pr')}
              onChange={(e) => {
                const hasIssue = form.rules.itemKinds.includes('issue');
                const nextKinds: Array<'issue' | 'pr'> = e.target.checked
                  ? hasIssue
                    ? ['issue', 'pr']
                    : ['pr']
                  : ['issue'];
                setForm({ ...form, rules: { ...form.rules, itemKinds: nextKinds } });
              }}
            />
            <span>监听 PR</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={Boolean(form.rules.matchAllOpen)}
              onChange={(e) =>
                setForm({ ...form, rules: { ...form.rules, matchAllOpen: e.target.checked } })
              }
            />
            <span>无标签全量匹配</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={form.rules.allowSelfWakeMarkers}
              onChange={(e) =>
                setForm({
                  ...form,
                  rules: { ...form.rules, allowSelfWakeMarkers: e.target.checked },
                })
              }
            />
            <span>单账号跨角色唤醒</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={form.rules.respectLeases}
              onChange={(e) =>
                setForm({ ...form, rules: { ...form.rules, respectLeases: e.target.checked } })
              }
            />
            <span>识别 factory:lease</span>
          </label>

          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={form.rules.bestOf2Enabled}
              onChange={(e) =>
                setForm({ ...form, rules: { ...form.rules, bestOf2Enabled: e.target.checked } })
              }
            />
            <span>Best-of-2 双槽调度</span>
          </label>
        </div>

        {form.routeMode === 'pool' && (
          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex items-center justify-between font-semibold">
              <span>Worker Pool 成员 ({form.poolMembers.length})</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  setForm({
                    ...form,
                    poolMembers: [
                      ...form.poolMembers,
                      {
                        memberId: `worker-${form.poolMembers.length + 1}`,
                        unit: `Worker-${form.poolMembers.length + 1}`,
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
                  })
                }
              >
                <Plus className="h-3 w-3" />
                <span>添加成员</span>
              </Button>
            </div>

            {form.poolMembers.map((m, idx) => (
              <div
                key={m.memberId}
                className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2"
              >
                <div className="grid grid-cols-3 gap-1.5">
                  <Input
                    value={m.unit}
                    onChange={(e) => updateMember(idx, { unit: e.target.value })}
                    placeholder="Unit (Worker-A)"
                    className="h-7"
                  />
                  <Input
                    value={m.model}
                    onChange={(e) => updateMember(idx, { model: e.target.value })}
                    placeholder="Model"
                    className="h-7 font-mono"
                  />
                  <Input
                    value={m.modelFamily}
                    onChange={(e) => updateMember(idx, { modelFamily: e.target.value })}
                    placeholder="Family"
                    className="h-7"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <Select
                    value={m.windowMode || (m.conversationId ? 'bound' : 'ephemeral')}
                    onValueChange={(val) =>
                      updateMember(idx, {
                        windowMode: val as 'ephemeral' | 'bound',
                        ...(val === 'ephemeral' ? { conversationId: '' } : {}),
                      })
                    }
                  >
                    <SelectTrigger className="h-7 w-24">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ephemeral">自动新开</SelectItem>
                      <SelectItem value="bound">固定窗口</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    value={m.conversationId}
                    onChange={(e) =>
                      updateMember(idx, {
                        conversationId: e.target.value,
                        windowMode: e.target.value.trim() ? 'bound' : m.windowMode,
                      })
                    }
                    placeholder={
                      m.windowMode === 'ephemeral' ? '免绑定 (自动新开)' : 'Conversation ID'
                    }
                    disabled={m.windowMode === 'ephemeral'}
                    className="h-7 flex-1 font-mono"
                  />
                  <Input
                    value={m.capabilities.join(', ')}
                    onChange={(e) => updateMember(idx, { capabilities: splitCsv(e.target.value) })}
                    placeholder="caps"
                    className="h-7 w-24 font-mono"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-destructive"
                    onClick={() =>
                      setForm({
                        ...form,
                        poolMembers: form.poolMembers.filter((_, i) => i !== idx),
                      })
                    }
                    aria-label="移除成员"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SheetBody>

      <SheetFooter className="justify-between">
        <div>
          {form.id && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除角色</span>
                </Button>
              </AlertDialogTrigger>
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
                    onClick={async () => {
                      setSaving(true);
                      try {
                        await onDelete(form.id);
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
          )}
        </div>

        <Button type="submit" size="sm" disabled={saving}>
          {saving ? '保存中...' : '保存'}
        </Button>
      </SheetFooter>
    </form>
  );
}
