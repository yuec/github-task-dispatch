import * as React from 'react';
import { Trash2 } from 'lucide-react';
import type { PoolMemberConfig, RouteMode, SubscriptionConfig } from '@/types';
import { splitCsv } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SheetContent,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

interface RoleSettingsSheetProps {
  sub: SubscriptionConfig | null;
  repos: string[];
  onClose: () => void;
  onSave: (sub: SubscriptionConfig) => Promise<void>;
  onDelete: (subscriptionId: string) => Promise<void>;
}

export function RoleSettingsSheet({
  sub,
  repos,
  onClose,
  onSave,
  onDelete,
}: RoleSettingsSheetProps) {
  const [form, setForm] = React.useState<SubscriptionConfig | null>(sub);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    setForm(sub ? structuredClone(sub) : null);
    setConfirmDelete(false);
  }, [sub]);

  const updateMember = (idx: number, patch: Partial<PoolMemberConfig>) => {
    if (!form) return;
    const next = [...form.poolMembers];
    next[idx] = { ...next[idx], ...patch };
    setForm({ ...form, poolMembers: next });
  };

  return (
    <Dialog open={Boolean(sub)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent>
        <DialogHeader>
          <DialogTitle>{form?.id ? `设置角色: ${form.name}` : '新增自定义角色'}</DialogTitle>
          <DialogDescription>
            配置角色路由模式、模型回退链、标签匹配规则与 Pool 成员。
          </DialogDescription>
        </DialogHeader>

        {form && (
          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-medium">所属仓库</label>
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
                <label className="font-medium">路由模式</label>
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

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-medium">显示名称</label>
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label className="font-medium">Unit 单元标识</label>
                <Input
                  value={form.unit}
                  onChange={(e) => setForm({ ...form, unit: e.target.value })}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="font-medium">角色职责说明</label>
              <Input
                value={form.description || ''}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="简要说明该角色负责哪类任务"
              />
            </div>

            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
              <span>启用该角色订阅</span>
              <Switch
                checked={form.enabled}
                onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
              />
            </div>

            {form.routeMode === 'per-role' && (
              <div className="space-y-1">
                <label className="font-medium">目标会话 UUID (Conversation ID)</label>
                <Input
                  value={form.conversationId}
                  onChange={(e) => setForm({ ...form, conversationId: e.target.value })}
                  placeholder="UUID / conversation_id"
                  className="font-mono"
                />
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-medium">主模型</label>
                <Input
                  value={form.model}
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                  placeholder="inherit / pro / flash"
                  className="font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="font-medium">降级回退链 (逗号分隔)</label>
                <Input
                  value={form.fallbackModels.join(', ')}
                  onChange={(e) => setForm({ ...form, fallbackModels: splitCsv(e.target.value) })}
                  placeholder="flash, flash_lite"
                  className="font-mono"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="font-medium">Playbook 路径 (可选)</label>
              <Input
                value={form.playbookPath}
                onChange={(e) => setForm({ ...form, playbookPath: e.target.value })}
                placeholder="factory/playbooks/worker.md"
                className="font-mono"
              />
            </div>

            <Separator />

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-medium">必须满足标签 (ALL)</label>
                <Input
                  value={form.rules.allLabels.join(', ')}
                  onChange={(e) =>
                    setForm({ ...form, rules: { ...form.rules, allLabels: splitCsv(e.target.value) } })
                  }
                  className="font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="font-medium">命中任一标签 (ANY)</label>
                <Input
                  value={form.rules.anyLabels.join(', ')}
                  onChange={(e) =>
                    setForm({ ...form, rules: { ...form.rules, anyLabels: splitCsv(e.target.value) } })
                  }
                  className="font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-medium">排除标签 (NOT)</label>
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
                <label className="font-medium">Wake 标记 IDs</label>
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
                    + 添加成员
                  </Button>
                </div>

                {form.poolMembers.map((m, idx) => (
                  <div key={m.memberId} className="space-y-1.5 rounded-md border border-border bg-muted/40 p-2">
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
                        placeholder={m.windowMode === 'ephemeral' ? '免绑定 (自动新开)' : 'Conversation ID'}
                        disabled={m.windowMode === 'ephemeral'}
                        className="h-7 flex-1 font-mono"
                      />
                      <Input
                        value={m.capabilities.join(', ')}
                        onChange={(e) => updateMember(idx, { capabilities: splitCsv(e.target.value) })}
                        placeholder="caps"
                        className="h-7 w-28 font-mono"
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
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="justify-between">
          <div>
            {form?.id && (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={saving}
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
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmDelete(false)}
                  >
                    保留
                  </Button>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除角色</span>
                </Button>
              )
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button
              disabled={saving || !form}
              onClick={async () => {
                if (!form) return;
                setSaving(true);
                try {
                  await onSave(form);
                } finally {
                  setSaving(false);
                }
              }}
            >
              保存配置
            </Button>
          </div>
        </DialogFooter>
      </SheetContent>
    </Dialog>
  );
}
