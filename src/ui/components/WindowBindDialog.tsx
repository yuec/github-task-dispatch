import * as React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import type { BindWindowTarget } from '@/types';
import { formatRoleAlreadyBoundError, getPerRoleBindGuard } from '@/lib/per-role-bind-guard';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { RadioCard, RadioGroup } from '@/components/ui/radio-group';
import { Spinner } from '@/components/ui/spinner';

interface LocalConvItem {
  id: string;
  title: string;
  runState: string;
}

interface WindowBindDialogProps {
  target: BindWindowTarget | null;
  currentWindowOccupiedBy?: string;
  currentPaneUnavailable?: boolean;
  readonly?: boolean;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  onClose: () => void;
  onBindCurrent: (target: BindWindowTarget) => void;
  onBindFixedId: (target: BindWindowTarget, convId: string, convTitle?: string) => Promise<void>;
  onSwitchEphemeral: (target: BindWindowTarget) => Promise<void>;
}

export function WindowBindDialog({
  target,
  currentWindowOccupiedBy = '',
  currentPaneUnavailable = false,
  readonly = false,
  callUiTool,
  onClose,
  onBindCurrent,
  onBindFixedId,
  onSwitchEphemeral,
}: WindowBindDialogProps) {
  const [choice, setChoice] = React.useState<'current' | 'existing' | 'ephemeral'>('current');
  const [loading, setLoading] = React.useState(false);
  const [listLoaded, setListLoaded] = React.useState(false);
  const [listError, setListError] = React.useState('');
  const [available, setAvailable] = React.useState(false);
  const [convs, setConvs] = React.useState<LocalConvItem[]>([]);
  const [selectedConvId, setSelectedConvId] = React.useState('');
  const [showManual, setShowManual] = React.useState(false);
  const [manualId, setManualId] = React.useState('');
  const [busyAction, setBusyAction] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState('');

  const latestOccupiedByRef = React.useRef(currentWindowOccupiedBy);
  latestOccupiedByRef.current = currentWindowOccupiedBy;
  const latestPaneUnavailableRef = React.useRef(currentPaneUnavailable);
  latestPaneUnavailableRef.current = currentPaneUnavailable;
  const listReqSeqRef = React.useRef(0);

  const loadConversations = React.useCallback(async () => {
    const seq = ++listReqSeqRef.current;
    setLoading(true);
    setListError('');
    try {
      const res = await callUiTool('ui_list_conversations', {});
      if (seq !== listReqSeqRef.current) return;
      if (res?.isError || res?.ok === false) {
        throw new Error(res?.error || res?.message || '读取对话列表失败');
      }
      setAvailable(Boolean(res?.available));
      setConvs(Array.isArray(res?.conversations) ? res.conversations : []);
      setListLoaded(true);
    } catch (err: any) {
      if (seq !== listReqSeqRef.current) return;
      setAvailable(false);
      setConvs([]);
      setListError(err?.message || '读取对话列表失败');
      setListLoaded(true);
    } finally {
      if (seq === listReqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [callUiTool]);

  React.useEffect(() => {
    if (!target) {
      listReqSeqRef.current += 1;
      setLoading(false);
      setListLoaded(false);
      setListError('');
      setAvailable(false);
      setConvs([]);
      return;
    }
    const isBoundPerRoleTarget = getPerRoleBindGuard(target).isBoundPerRole;
    const isEphemDefault = target.currentMode === 'ephemeral' && !target.currentConvId;
    const occupied = Boolean(latestOccupiedByRef.current);
    const paneUnavailable = Boolean(latestPaneUnavailableRef.current);
    setChoice(
      isBoundPerRoleTarget
        ? 'existing'
        : isEphemDefault
          ? 'ephemeral'
          : occupied || paneUnavailable
            ? 'existing'
            : 'current'
    );
    setSelectedConvId(target.currentConvId || '');
    setShowManual(false);
    setManualId('');
    setErrorMsg('');
    setListLoaded(false);
    setListError('');
    setAvailable(false);
    setConvs([]);
    void loadConversations();
    return () => {
      listReqSeqRef.current += 1;
    };
  }, [target, loadConversations]);

  const convTitlesMap = React.useMemo(
    () => Object.fromEntries(convs.map((c) => [c.id, c.title])),
    [convs]
  );
  const bindGuard = getPerRoleBindGuard(target, { conversationTitles: convTitlesMap });
  const effectiveExistingId = showManual && manualId.trim() ? manualId.trim() : selectedConvId;
  const boundConvId = String(target?.currentConvId || '').trim();
  const isIdempotentSameWindow = Boolean(
    bindGuard.isBoundPerRole &&
      choice === 'existing' &&
      boundConvId &&
      effectiveExistingId.trim() === boundConvId
  );
  const canConfirm =
    !readonly &&
    !busyAction &&
    (bindGuard.isBoundPerRole
      ? isIdempotentSameWindow
      : !(choice === 'current' && currentPaneUnavailable) &&
        (choice !== 'existing' || Boolean(effectiveExistingId.trim())));

  const handleConfirm = async () => {
    if (readonly || !target || !canConfirm) return;
    if (choice === 'current') {
      onClose();
      onBindCurrent(target);
      return;
    }
    setBusyAction(true);
    setErrorMsg('');
    try {
      if (choice === 'ephemeral') {
        await onSwitchEphemeral(target);
      } else {
        const picked = convs.find((c) => c.id === effectiveExistingId);
        await onBindFixedId(target, effectiveExistingId, picked?.title);
      }
      onClose();
    } catch (err: any) {
      const isAlreadyBound =
        err?.code === 'ROLE_ALREADY_BOUND' || err?.errorCode === 'ROLE_ALREADY_BOUND';
      setErrorMsg(isAlreadyBound ? formatRoleAlreadyBoundError(err) : err?.message || '设置窗口失败');
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <Dialog open={Boolean(target)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>为「{target?.label}」设置接收窗口</DialogTitle>
          <DialogDescription>
            选择将任务投递到固定对话窗口，或来活时自动新开独立窗口。
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="flex-1 space-y-3 overflow-y-auto p-4">
            {bindGuard.isBoundPerRole && (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertDescription className="text-[11px] leading-snug">
                  已绑定至 {bindGuard.boundSummary}，仅支持确认当前已绑定窗口；如需更换或设为自动新开，请先手动解绑。
                </AlertDescription>
              </Alert>
            )}
            {errorMsg && (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription>{errorMsg}</AlertDescription>
              </Alert>
            )}
            <RadioGroup
              value={choice}
              disabled={readonly}
              onValueChange={(v) => {
                if (v === 'current' && (currentPaneUnavailable || bindGuard.isBoundPerRole)) return;
                if (v === 'ephemeral' && bindGuard.isBoundPerRole) return;
                setChoice(v as 'current' | 'existing' | 'ephemeral');
                if (errorMsg) setErrorMsg('');
              }}
              className="gap-2.5"
            >
              {/* Option 1: Current conversation */}
              <RadioCard
                value="current"
                disabled={readonly || currentPaneUnavailable || bindGuard.isBoundPerRole}
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <span>当前对话</span>
                    {currentWindowOccupiedBy ? (
                      <Badge variant="warning">已占用</Badge>
                    ) : currentPaneUnavailable ? (
                      <Badge variant="secondary">当前不可用</Badge>
                    ) : (
                      <Badge variant="success">推荐</Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    向当前正在打开的左侧对话发送自动握手指令并绑定
                  </p>
                  {currentWindowOccupiedBy ? (
                    <p className="pt-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                      当前对话正由 {currentWindowOccupiedBy} 占用，选择后将替换为 {target.label}
                    </p>
                  ) : currentPaneUnavailable ? (
                    <p className="pt-0.5 text-[11px] text-muted-foreground">
                      当前不在活跃对话窗格中，建议选择已有对话或自动新开窗口
                    </p>
                  ) : null}
                </div>
              </RadioCard>

              {/* Option 2: Pick existing conversation */}
              <RadioCard value="existing">
                <div className="space-y-2">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold">选择已有对话</div>
                    <p className="text-[11px] text-muted-foreground">
                      将任务投递到本机运行中的指定对话窗口
                    </p>
                  </div>

                  {choice === 'existing' && (
                    <div
                      className="space-y-2 pt-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {loading || (!listLoaded && !listError) ? (
                        <div className="flex items-center justify-center gap-2 rounded-md border border-dashed py-4 text-xs text-muted-foreground">
                          <Spinner className="h-3.5 w-3.5" />
                          <span>正在读取对话列表...</span>
                        </div>
                      ) : listError ? (
                        <Alert variant="destructive" className="flex items-center justify-between gap-2 py-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                            <AlertDescription className="min-w-0 truncate text-[11px]">
                              {listError}
                            </AlertDescription>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="shrink-0 bg-background"
                            onClick={() => void loadConversations()}
                          >
                            <RefreshCw className="h-3 w-3" />
                            <span>重试</span>
                          </Button>
                        </Alert>
                      ) : available && convs.length > 0 ? (
                        <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
                          {convs.map((c) => {
                            const selected = effectiveExistingId === c.id && !(showManual && manualId.trim());
                            return (
                              <button
                                key={c.id}
                                type="button"
                                onClick={() => {
                                  setSelectedConvId(c.id);
                                  setManualId('');
                                }}
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                                  selected
                                    ? 'border-primary bg-primary/10'
                                    : 'border-border bg-background hover:bg-muted/50'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-xs font-medium">{c.title}</div>
                                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                                    {c.id.slice(0, 12)}
                                  </div>
                                </div>
                                {selected && (
                                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-primary" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="rounded-md border border-dashed px-2.5 py-2.5 text-[11px] text-muted-foreground">
                          暂未检测到运行中的对话列表，请展开下方手动输入对话 ID。
                        </div>
                      )}

                      <Collapsible open={showManual} onOpenChange={setShowManual}>
                        <CollapsibleTrigger asChild>
                          <Button
                            type="button"
                            variant="link"
                            size="xs"
                            className="h-auto p-0 text-[11px] text-muted-foreground"
                          >
                            {showManual ? (
                              <ChevronDown className="h-3 w-3" />
                            ) : (
                              <ChevronRight className="h-3 w-3" />
                            )}
                            <span>手动输入对话 ID</span>
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent className="pt-1.5">
                          <Input
                            value={manualId}
                            disabled={readonly}
                            onChange={(e) => setManualId(e.target.value)}
                            placeholder="粘贴会话 UUID..."
                            className="font-mono"
                          />
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  )}
                </div>
              </RadioCard>

              {/* Option 3: Ephemeral auto-new-window */}
              <RadioCard value="ephemeral" disabled={readonly || bindGuard.isBoundPerRole}>
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold">每个任务自动新开窗口</div>
                  <p className="text-[11px] text-muted-foreground">
                    每次来活自动创建干净独立对话，上下文互不串台（免绑定）
                  </p>
                </div>
              </RadioCard>
            </RadioGroup>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busyAction} onClick={onClose}>
            取消
          </Button>
          <Button size="sm" disabled={!canConfirm} onClick={() => void handleConfirm()}>
            {busyAction && <Spinner className="h-3.5 w-3.5" />}
            <span>{busyAction ? '保存中...' : '确认'}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
