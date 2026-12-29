import * as React from 'react';
import { AlertCircle, ArrowRight, FolderGit2, Pencil, Plus, Trash2 } from 'lucide-react';
import type {
  AppState,
  ControlClientConfig,
  LocalRepoProjection,
  ScopeMappingItem,
} from '@/types';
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
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useToast } from '@/components/ui/toaster';
import { normalizeScopeMappings } from '../../../shared/cluster/discovery-config.mjs';

export interface ScopeMappingSectionProps {
  open?: boolean;
  clusterId?: string;
  controlClient?: ControlClientConfig;
  localRepos?: LocalRepoProjection[];
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onStateUpdated: (next: AppState) => void;
}

export function ScopeMappingSection({
  open = true,
  clusterId = '',
  controlClient,
  localRepos = [],
  readonly = false,
  callUiTool,
  onStateUpdated,
}: ScopeMappingSectionProps) {
  const { toast } = useToast();
  const baseId = React.useId();
  const savedMappings = React.useMemo(
    () => (Array.isArray(controlClient?.scopeMappings) ? controlClient.scopeMappings : []),
    [controlClient?.scopeMappings]
  );
  const safeLocalRepos = React.useMemo(
    () => (Array.isArray(localRepos) ? localRepos : []),
    [localRepos]
  );

  const defaultLocalScope = React.useMemo(() => {
    const enabled = safeLocalRepos.find((r) => r.enabled);
    return enabled?.scopeKey || safeLocalRepos[0]?.scopeKey || '';
  }, [safeLocalRepos]);

  const [clusterDraft, setClusterDraft] = React.useState(clusterId);
  const [remoteDraft, setRemoteDraft] = React.useState('');
  const [localDraft, setLocalDraft] = React.useState(defaultLocalScope);
  const [editingIndex, setEditingIndex] = React.useState<number | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');
  const [deleteTargetIndex, setDeleteTargetIndex] = React.useState<number | null>(null);
  const clusterDirtyRef = React.useRef(false);

  React.useEffect(() => {
    if (!open) {
      clusterDirtyRef.current = false;
      setEditingIndex(null);
      setClusterDraft(clusterId || '');
      setRemoteDraft('');
      setLocalDraft(defaultLocalScope);
      setErrorMsg('');
      setDeleteTargetIndex(null);
      return;
    }
    if (editingIndex === null && clusterId && !clusterDirtyRef.current) {
      setClusterDraft(clusterId);
    }
  }, [open, clusterId, editingIndex, defaultLocalScope]);

  React.useEffect(() => {
    if (editingIndex === null && defaultLocalScope && !safeLocalRepos.some((r) => r.scopeKey === localDraft)) {
      setLocalDraft(defaultLocalScope);
    }
  }, [defaultLocalScope, editingIndex, localDraft, safeLocalRepos]);

  const persistMappings = async (nextMappings: ScopeMappingItem[], successTitle: string) => {
    if (readonly || saving) return false;
    let normalized: ScopeMappingItem[];
    try {
      normalized = normalizeScopeMappings(nextMappings);
    } catch (err: any) {
      setErrorMsg(`映射格式或规则无效: ${err?.message || 'Invalid scopeMappings'}`);
      return false;
    }

    setSaving(true);
    setErrorMsg('');
    try {
      const res = await callUiTool('ui_save_config', {
        controlClient: { scopeMappings: normalized },
      });
      if (res?.state) {
        onStateUpdated(res.state);
      }
      if (res?.ok === false) {
        setErrorMsg(String(res.error || res.code || '保存作用域映射失败'));
        return false;
      }
      toast({ title: successTitle });
      return true;
    } catch (err: any) {
      setErrorMsg(String(err?.message || '保存作用域映射失败'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const resetForm = () => {
    clusterDirtyRef.current = false;
    setEditingIndex(null);
    setClusterDraft(clusterId || '');
    setRemoteDraft('');
    setLocalDraft(defaultLocalScope);
  };

  const handleSaveMapping = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (readonly || saving) return;

    const candidate: ScopeMappingItem = {
      clusterId: String(clusterDraft || '').trim(),
      remoteScopeKey: String(remoteDraft || '').trim(),
      localScopeKey: String(localDraft || '').trim(),
    };
    if (!candidate.localScopeKey || !safeLocalRepos.some((r) => r.scopeKey === candidate.localScopeKey)) {
      setErrorMsg('映射目标无效: 请选择本机已配置的授权仓库 scopeKey');
      return;
    }

    const nextList =
      editingIndex !== null && editingIndex >= 0 && editingIndex < savedMappings.length
        ? savedMappings.map((item, idx) => (idx === editingIndex ? candidate : item))
        : [...savedMappings, candidate];

    const ok = await persistMappings(
      nextList,
      editingIndex !== null ? '作用域映射已更新' : '作用域映射已添加'
    );
    if (ok) resetForm();
  };

  const handleConfirmDelete = async () => {
    if (deleteTargetIndex === null) return;
    const targetIdx = deleteTargetIndex;
    const nextList = savedMappings.filter((_, idx) => idx !== targetIdx);
    const ok = await persistMappings(nextList, '作用域映射已删除');
    if (ok) {
      setDeleteTargetIndex(null);
      if (editingIndex === targetIdx) resetForm();
    }
  };

  return (
    <div className="space-y-2.5 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium">
          <FolderGit2 className="h-3.5 w-3.5 text-muted-foreground" />
          <span>远端显式作用域映射</span>
          <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
            {savedMappings.length}
          </Badge>
        </div>
        <span className="text-[10px] text-muted-foreground">
          仅作用于本机 controlClient.scopeMappings
        </span>
      </div>

      {safeLocalRepos.length === 0 ? (
        <EmptyState
          icon={<FolderGit2 className="h-6 w-6" />}
          title="尚未配置本地授权仓库"
          description="请先在本机通过 dispatch repo add 添加并授权本地仓库路径，再配置远端显式作用域映射。"
          className="py-5"
        />
      ) : (
        <>
          <div className="space-y-1">
            <div className="text-[10px] font-medium text-muted-foreground">
              本机已配置仓库 ({safeLocalRepos.length})
            </div>
            <div className="flex flex-wrap gap-1.5">
              {safeLocalRepos.map((repo) => (
                <div
                  key={repo.scopeKey}
                  className="flex max-w-full flex-wrap items-center gap-1 rounded border border-border bg-muted/40 px-2 py-1 text-[10px]"
                >
                  <code className="break-all font-mono text-foreground">{repo.scopeKey}</code>
                  <Badge variant={repo.enabled ? 'success' : 'secondary'} className="px-1 py-0 text-[9px]">
                    {repo.enabled ? '已启用' : '已停用'}
                  </Badge>
                  {!repo.hasLocalPath && (
                    <Badge variant="warning" className="px-1 py-0 text-[9px]">
                      无本地路径
                    </Badge>
                  )}
                  {repo.hasGithubAccount && (
                    <Badge variant="outline" className="px-1 py-0 text-[9px]">
                      独立账号
                    </Badge>
                  )}
                </div>
              ))}
            </div>
          </div>

          <form onSubmit={(e) => void handleSaveMapping(e)} className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-2.5">
            <div className="space-y-2">
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-cluster-id`} className="text-[11px]">
                  clusterId
                </Label>
                <Input
                  id={`${baseId}-cluster-id`}
                  value={clusterDraft}
                  onChange={(e) => {
                    clusterDirtyRef.current = true;
                    setErrorMsg('');
                    setClusterDraft(e.target.value);
                  }}
                  placeholder="cluster:..."
                  disabled={readonly || saving}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${baseId}-remote-scope`} className="text-[11px]">
                  remoteScopeKey 远端作用域
                </Label>
                <Input
                  id={`${baseId}-remote-scope`}
                  aria-label="remoteScopeKey 远端作用域"
                  value={remoteDraft}
                  onChange={(e) => {
                    setErrorMsg('');
                    setRemoteDraft(e.target.value);
                  }}
                  placeholder="github.com|acct-center|owner/repo"
                  disabled={readonly || saving}
                  className="h-7 font-mono text-[11px]"
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-local-scope`} className="text-[11px]">
                localScopeKey 本地目标仓库
              </Label>
              <Select
                value={localDraft}
                onValueChange={(val) => {
                  setErrorMsg('');
                  setLocalDraft(val);
                }}
                disabled={readonly || saving}
              >
                <SelectTrigger id={`${baseId}-local-scope`} className="h-7 font-mono text-[11px]">
                  <SelectValue placeholder="选择本地 scopeKey" />
                </SelectTrigger>
                <SelectContent>
                  {safeLocalRepos.map((repo) => (
                    <SelectItem key={repo.scopeKey} value={repo.scopeKey} className="font-mono text-[11px]">
                      {repo.scopeKey}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {editingIndex !== null && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    setErrorMsg('');
                    resetForm();
                  }}
                >
                  取消编辑
                </Button>
              )}
              <Button
                type="button"
                size="xs"
                disabled={readonly || saving}
                onClick={() => void handleSaveMapping()}
              >
                <Plus className="h-3 w-3" />
                <span>{saving ? '保存中...' : editingIndex !== null ? '保存映射' : '添加映射'}</span>
              </Button>
            </div>
          </form>
        </>
      )}

      {errorMsg && (
        <Alert variant="destructive" className="py-2">
          <AlertCircle />
          <AlertDescription className="text-[11px] [overflow-wrap:anywhere]">
            {errorMsg}
          </AlertDescription>
        </Alert>
      )}

      {savedMappings.length > 0 && (
        <div className="space-y-1.5">
          {savedMappings.map((item, idx) => (
            <div
              key={`${item.clusterId}-${item.remoteScopeKey}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-[11px]"
            >
              <div className="min-w-0 flex-1 space-y-0.5 [overflow-wrap:anywhere]">
                <div className="font-mono text-[10px] text-muted-foreground">
                  {item.clusterId}
                </div>
                <div className="flex flex-wrap items-center gap-1 font-mono text-[10px]">
                  <span className="break-all">{item.remoteScopeKey}</span>
                  <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                  <span className="break-all font-medium text-foreground">{item.localScopeKey}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="编辑映射"
                  disabled={readonly || saving || safeLocalRepos.length === 0}
                  onClick={() => {
                    clusterDirtyRef.current = true;
                    setErrorMsg('');
                    setEditingIndex(idx);
                    setClusterDraft(item.clusterId);
                    setRemoteDraft(item.remoteScopeKey);
                    setLocalDraft(item.localScopeKey);
                  }}
                >
                  <Pencil className="h-3 w-3" />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="删除映射"
                  disabled={readonly || saving}
                  onClick={() => {
                    setErrorMsg('');
                    setDeleteTargetIndex(idx);
                  }}
                >
                  <Trash2 className="h-3 w-3 text-destructive" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <AlertDialog
        open={deleteTargetIndex !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !saving) setDeleteTargetIndex(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除作用域映射？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后，来自远端集群的该仓库派发将回退为唯一同仓自动匹配或触发 fail-closed 拦截。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {errorMsg && (
            <Alert variant="destructive" className="py-2">
              <AlertCircle />
              <AlertDescription className="text-[11px] opacity-100 text-red-900 dark:text-red-200 [overflow-wrap:anywhere]">
                {errorMsg}
              </AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={saving}
              onClick={() => {
                setErrorMsg('');
                setDeleteTargetIndex(null);
              }}
            >
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={saving}
              onClick={(e) => {
                e?.preventDefault?.();
                void handleConfirmDelete();
              }}
            >
              {saving ? '删除中...' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
