import * as React from 'react';
import { AlertCircle, CheckCircle2, FolderOpen, Info, RefreshCw } from 'lucide-react';
import type { AppState } from '@/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Stepper } from '@/components/ui/stepper';
import { Switch } from '@/components/ui/switch';

const FACTORY_INIT_STEPS = [{ label: '选项' }, { label: '确认' }];

interface FactoryInitDialogProps {
  repo: string;
  scopeKey?: string;
  initialLocalPath: string;
  hasExistingSubs: boolean;
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onClose: () => void;
  onSuccess: (nextState: AppState | null, summary: string) => void;
}

export function FactoryInitDialog({
  repo,
  scopeKey = '',
  initialLocalPath,
  hasExistingSubs,
  readonly = false,
  callUiTool,
  onClose,
  onSuccess,
}: FactoryInitDialogProps) {
  const [localPath, setLocalPath] = React.useState(initialLocalPath);
  const [syncLabels, setSyncLabels] = React.useState(true);
  const [writeScaffold, setWriteScaffold] = React.useState(true);
  const [overwrite, setOverwrite] = React.useState(false);
  const [replaceExisting, setReplaceExisting] = React.useState(hasExistingSubs);
  const [createGithubProject, setCreateGithubProject] = React.useState(false);
  const [preview, setPreview] = React.useState<any>(null);
  const [loadingPreview, setLoadingPreview] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [pickingDir, setPickingDir] = React.useState(false);
  const [autoDetectedPath, setAutoDetectedPath] = React.useState(Boolean(initialLocalPath));
  const [validatedInputPath, setValidatedInputPath] = React.useState<string | null>(null);
  const [modalError, setModalError] = React.useState('');

  const userEditedPathRef = React.useRef(Boolean(initialLocalPath));
  const lastLoadedPathRef = React.useRef<string | null>(null);
  const previewReqIdRef = React.useRef(0);
  const latestInitialLocalPathRef = React.useRef(initialLocalPath);
  latestInitialLocalPathRef.current = initialLocalPath;
  const latestHasExistingSubsRef = React.useRef(hasExistingSubs);
  latestHasExistingSubsRef.current = hasExistingSubs;

  const loadPreview = React.useCallback(async () => {
    if (!repo) return;
    const reqId = ++previewReqIdRef.current;
    setLoadingPreview(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_init_factory', {
        repo,
        ...(scopeKey ? { scopeKey } : {}),
        localPath,
        syncLabels,
        writeScaffold,
        overwrite,
        applySubscriptions: true,
        replaceExisting,
        createGithubProject,
        dryRun: true,
      });
      if (reqId !== previewReqIdRef.current) return;
      const initRes = res?.initResult || null;
      setPreview(initRes);
      if (!userEditedPathRef.current && initRes?.localPath && initRes.localPath !== localPath) {
        lastLoadedPathRef.current = initRes.localPath;
        setLocalPath(initRes.localPath);
        setValidatedInputPath(initRes.localPath);
        setAutoDetectedPath(Boolean(initRes.autoDetected || initRes.localPathValid));
      } else {
        setValidatedInputPath(localPath);
        if (initRes?.localPathValid && initRes?.autoDetected) {
          setAutoDetectedPath(true);
        }
      }
    } catch (err: any) {
      if (reqId !== previewReqIdRef.current) return;
      setModalError(err?.message || '加载预览失败');
    } finally {
      if (reqId === previewReqIdRef.current) {
        setLoadingPreview(false);
      }
    }
  }, [
    callUiTool,
    repo,
    scopeKey,
    localPath,
    syncLabels,
    writeScaffold,
    overwrite,
    replaceExisting,
    createGithubProject,
  ]);

  React.useEffect(() => {
    if (!repo) return;
    if (lastLoadedPathRef.current !== null && lastLoadedPathRef.current === localPath) {
      lastLoadedPathRef.current = null;
      return;
    }
    const timer = setTimeout(() => {
      void loadPreview();
    }, 180);
    return () => clearTimeout(timer);
  }, [loadPreview, repo, localPath]);

  const handlePickDirectory = async () => {
    setPickingDir(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_pick_directory', {
        defaultPath: localPath || undefined,
        prompt: `选择 ${repo} 本地仓库目录`,
      });
      if (res?.ok && res?.path) {
        userEditedPathRef.current = true;
        lastLoadedPathRef.current = null;
        setAutoDetectedPath(false);
        setLocalPath(res.path);
      } else if (res?.unsupported || (res?.error && !res?.canceled)) {
        setModalError(res.error || '当前系统不支持弹窗选目录，请直接粘贴本地绝对路径');
      }
    } catch (err: any) {
      setModalError(err?.message || '打开文件夹选择器失败');
    } finally {
      setPickingDir(false);
    }
  };

  const handleConfirm = async () => {
    setSubmitting(true);
    setModalError('');
    try {
      const res = await callUiTool('ui_init_factory', {
        repo,
        ...(scopeKey ? { scopeKey } : {}),
        localPath,
        syncLabels,
        writeScaffold,
        overwrite,
        applySubscriptions: true,
        replaceExisting,
        createGithubProject,
        dryRun: false,
      });
      const r = res?.initResult;
      const parts = [
        syncLabels || writeScaffold
          ? `已为 ${repo} 完成 Factory v3 初始化`
          : `已为 ${repo} 套用 Factory v3 五角色规则`,
      ];
      if (r?.labelResult) {
        parts.push(`标签 ${r.labelResult.syncedCount}/${r.labelResult.total}`);
      }
      if (Array.isArray(r?.fileResults) && r.fileResults.length > 0) {
        const created = r.fileResults.filter(
          (f: any) => f.action === 'created' || f.action === 'overwritten'
        ).length;
        const skipped = r.fileResults.filter((f: any) => f.action === 'skipped_exists').length;
        parts.push(`写入 ${created} 份文件${skipped ? `（跳过已有 ${skipped} 份）` : ''}`);
      }
      if (r?.labelResult?.failedCount > 0) {
        parts.push(`${r.labelResult.failedCount} 个标签同步失败`);
      }
      if (r?.githubProjectResult) {
        if (r.githubProjectResult.ok && r.githubProjectResult.project?.number) {
          parts.push(`已关联 GitHub 看板 #${r.githubProjectResult.project.number}`);
        } else if (r.githubProjectResult.skipped) {
          parts.push(
            `GitHub 看板已跳过（可执行 ${r.githubProjectResult.hint || 'gh auth refresh -s project'}）`
          );
        }
      }
      onSuccess(res?.state || null, parts.join('，'));
    } catch (err: any) {
      setModalError(err?.message || '初始化失败');
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    !readonly &&
    !submitting &&
    !loadingPreview &&
    (!writeScaffold || Boolean(preview?.localPathValid));

  const submitLabel = submitting
    ? '执行中...'
    : !syncLabels && !writeScaffold
      ? '仅套用五角色规则'
      : '确认初始化';

  const [step, setStep] = React.useState<0 | 1>(0);
  React.useEffect(() => {
    previewReqIdRef.current += 1;
    const nextPath = latestInitialLocalPathRef.current;
    const nextHasSubs = latestHasExistingSubsRef.current;
    setLocalPath(nextPath);
    setSyncLabels(true);
    setWriteScaffold(true);
    setOverwrite(false);
    setReplaceExisting(nextHasSubs);
    setCreateGithubProject(false);
    setPreview(null);
    setLoadingPreview(false);
    setSubmitting(false);
    setPickingDir(false);
    setAutoDetectedPath(Boolean(nextPath));
    setValidatedInputPath(null);
    setModalError('');
    setStep(0);
    userEditedPathRef.current = Boolean(nextPath);
    lastLoadedPathRef.current = null;
  }, [repo]);

  return (
    <Dialog open={Boolean(repo)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>配置 / 初始化 Factory v3</DialogTitle>
          <DialogDescription className="font-mono">{repo}</DialogDescription>
        </DialogHeader>

        <div className="border-b border-border px-4 py-2.5">
          <Stepper steps={FACTORY_INIT_STEPS} current={step} />
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          {modalError && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription>{modalError}</AlertDescription>
            </Alert>
          )}

          {step === 0 && (
            <fieldset disabled={Boolean(readonly)} className="space-y-2.5 disabled:opacity-75">
              <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <Label htmlFor="factory-sync-labels" className="cursor-pointer font-medium">
                    同步 {preview?.labelsPlan?.length || 23} 个标准 GitHub 标签
                  </Label>
                  <div className="text-[11px] text-muted-foreground">
                    幂等补齐 stage:* / P0-P3 / track:* / mode:best-of-2 / rc:* / 叫停，不删已有标签
                  </div>
                </div>
                <Switch
                  id="factory-sync-labels"
                  aria-label="同步标准 GitHub 标签"
                  checked={syncLabels}
                  onCheckedChange={setSyncLabels}
                />
              </div>

              <div className="space-y-2.5 rounded-lg border border-border p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <Label htmlFor="factory-write-scaffold" className="cursor-pointer font-medium">
                      生成本地 factory/ 脚手架（8 份文件）
                    </Label>
                    <div className="text-[11px] text-muted-foreground">
                      含 config.json、5 份角色手册、advisories.md 与独立锁脚本 lease.mjs
                    </div>
                  </div>
                  <Switch
                    id="factory-write-scaffold"
                    aria-label="生成本地 factory/ 脚手架"
                    checked={writeScaffold}
                    onCheckedChange={setWriteScaffold}
                  />
                </div>

                {writeScaffold && (
                  <div className="space-y-2 rounded-md bg-muted/40 p-2.5">
                    <Label htmlFor="factory-local-path">本地仓库路径</Label>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id="factory-local-path"
                        value={localPath}
                        onChange={(e) => {
                          userEditedPathRef.current = true;
                          lastLoadedPathRef.current = null;
                          setAutoDetectedPath(false);
                          setLocalPath(e.target.value);
                        }}
                        placeholder="填写该仓库本地目录（如 /Users/.../repo）"
                        className="min-w-0 flex-1 font-mono"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={pickingDir || loadingPreview}
                        onClick={handlePickDirectory}
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        <span>{pickingDir ? '选择中...' : '选择...'}</span>
                      </Button>
                    </div>

                    {preview?.localPathValid && autoDetectedPath && (
                      <div className="flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>已自动识别本机仓库目录</span>
                      </div>
                    )}

                    {preview && !preview.localPathValid && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-300">
                        {preview.localPathHint || '请输入有效的本地仓库目录'}
                      </div>
                    )}

                    <Label
                      htmlFor="factory-overwrite"
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-normal text-muted-foreground"
                    >
                      <Checkbox
                        id="factory-overwrite"
                        checked={overwrite}
                        onCheckedChange={(checked) => setOverwrite(Boolean(checked))}
                      />
                      <span>覆盖已有同名文件（默认跳过不覆盖）</span>
                    </Label>
                  </div>
                )}
              </div>

              {hasExistingSubs && (
                <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <Label htmlFor="factory-replace-existing" className="cursor-pointer font-medium">
                      替换该仓库已有角色订阅
                    </Label>
                    <div className="text-[11px] text-muted-foreground">
                      移除极简模式等旧订阅，切换为 Factory v3 五角色流水线
                    </div>
                  </div>
                  <Switch
                    id="factory-replace-existing"
                    aria-label="替换该仓库已有角色订阅"
                    checked={replaceExisting}
                    onCheckedChange={setReplaceExisting}
                  />
                </div>
              )}

              <div className="flex items-start justify-between gap-3 rounded-lg border border-border p-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <Label htmlFor="factory-create-github-project" className="cursor-pointer font-medium">
                    同时创建并关联 GitHub Projects 看板
                  </Label>
                  <div className="text-[11px] text-muted-foreground">
                    单向镜像 stage:* 到 9 列看板（需执行 <code className="font-mono">gh auth refresh -s project</code> 授权；默认 Table 视图，如需按列查看请在 GitHub 网页切换为 Board）
                  </div>
                </div>
                <Switch
                  id="factory-create-github-project"
                  aria-label="同时创建并关联 GitHub Projects 看板"
                  checked={createGithubProject}
                  onCheckedChange={setCreateGithubProject}
                />
              </div>
            </fieldset>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <Alert variant="info">
                <Info />
                <AlertDescription>
                  安全边界：仅写入本地工作区与幂等补齐 GitHub 标签，绝不自动执行 git commit 或 git push。
                </AlertDescription>
              </Alert>

              {writeScaffold && preview && !preview.localPathValid && (
                <Alert variant="warning">
                  <AlertCircle />
                  <AlertDescription>
                    {preview.localPathHint || '请输入有效的本地仓库目录'}
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  {loadingPreview ? '正在更新执行计划...' : '执行计划预览'}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={loadingPreview}
                  onClick={() => void loadPreview()}
                >
                  <RefreshCw className={`h-3 w-3 ${loadingPreview ? 'animate-spin' : ''}`} />
                  <span>刷新预览</span>
                </Button>
              </div>

              {!syncLabels && !writeScaffold && !createGithubProject && (
                <div className="rounded-lg border border-border bg-muted/30 p-3 text-muted-foreground">
                  未启用同步标签与生成本地脚手架，本次仅套用五角色流水线订阅规则。
                </div>
              )}

              {preview && (syncLabels || writeScaffold || createGithubProject) && (
                <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
                  {syncLabels && Array.isArray(preview.labelsPlan) && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-muted-foreground">
                        GitHub 标签 ({preview.labelsPlan.length})
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {preview.labelsPlan.map((lbl: any) => (
                          <Badge key={lbl.name} variant="secondary" className="font-mono">
                            {lbl.name}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  )}

                  {writeScaffold && Array.isArray(preview.filesPlan) && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-muted-foreground">
                        本地脚手架文件 ({preview.filesPlan.length})
                      </div>
                      <div className="max-h-64 space-y-1 overflow-y-auto pr-1">
                        {preview.filesPlan.map((f: any) => (
                          <div key={f.relPath} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                            <span className="truncate">{f.relPath}</span>
                            <Badge
                              variant={
                                f.action === 'skip_exists'
                                  ? 'warning'
                                  : f.action === 'overwrite'
                                    ? 'destructive'
                                    : 'success'
                              }
                            >
                              {f.action === 'skip_exists' ? '已存在跳过' : f.action === 'overwrite' ? '覆盖' : '新建'}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {createGithubProject && (
                    <div className="space-y-1">
                      <div className="text-[11px] text-muted-foreground">
                        GitHub Projects v2 看板（单向镜像）
                      </div>
                      <div className="text-[11px] text-foreground">
                        将创建或复用同名 9 列看板并关联仓库（若缺少 <code className="font-mono">gh auth refresh -s project</code> 权限将优雅跳过，不阻塞初始化；默认 Table 视图可在 GitHub 网页切换为 Board）
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="justify-between">
          <div>
            {step === 1 && (
              <Button type="button" variant="outline" onClick={() => setStep(0)}>
                上一步
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              取消
            </Button>
            {step === 0 ? (
              <Button
                type="button"
                disabled={
                  writeScaffold &&
                  (!localPath.trim() ||
                    loadingPreview ||
                    (validatedInputPath !== null && validatedInputPath !== localPath) ||
                    Boolean(preview && !preview.localPathValid))
                }
                onClick={() => {
                  void loadPreview();
                  setStep(1);
                }}
              >
                下一步
              </Button>
            ) : (
              <Button disabled={!canSubmit} onClick={handleConfirm}>
                {submitLabel}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
