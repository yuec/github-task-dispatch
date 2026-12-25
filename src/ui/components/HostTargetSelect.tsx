import * as React from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { HostAdapterInfo, HostRuntimeItem, HostTargetOption } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const LOCAL_DEFAULT_SELECT_VALUE = '__local_default__';

export function encodeHostTargetValue(nodeId = '', hostId = ''): string {
  const cleanNode = String(nodeId || '').trim();
  const cleanHost = String(hostId || '').trim();
  if (!cleanNode && !cleanHost) return '';
  return `${cleanNode}::${cleanHost}`;
}

export function decodeHostTargetValue(raw: string): { nodeId: string; hostId: string } {
  const val = String(raw || '').trim();
  if (!val || val === LOCAL_DEFAULT_SELECT_VALUE) {
    return { nodeId: '', hostId: '' };
  }
  const idx = val.indexOf('::');
  if (idx < 0) {
    return { nodeId: '', hostId: val };
  }
  return {
    nodeId: val.slice(0, idx).trim(),
    hostId: val.slice(idx + 2).trim(),
  };
}

function isRuntimeOnline(r: HostRuntimeItem): boolean {
  if (r.online !== undefined) return Boolean(r.online);
  return r.status === 'online';
}

export function buildHostTargetOptions({
  nodeId = '',
  hostId = '',
  controlNodeId = '',
  hostInfo,
  hostRuntimes = [],
  availableHostAdapters = [],
}: {
  nodeId?: string;
  hostId?: string;
  controlNodeId?: string;
  hostInfo?: HostAdapterInfo;
  hostRuntimes?: HostRuntimeItem[];
  availableHostAdapters?: HostAdapterInfo[];
}): HostTargetOption[] {
  const options: HostTargetOption[] = [
    {
      value: '',
      nodeId: '',
      hostId: '',
      label: '本机默认宿主 | 跟随 Control',
      online: true,
      dispatchTransport: hostInfo?.capabilities?.dispatchTransport || '',
      isLocalFallback: true,
    },
  ];
  const seen = new Set<string>(['']);
  const cleanControlNodeId = String(controlNodeId || '').trim();

  for (const rt of hostRuntimes || []) {
    const rNode = String(rt.nodeId || '').trim();
    const rHost = String(rt.hostId || '').trim();
    if (!rNode && !rHost) continue;
    const value = encodeHostTargetValue(rNode, rHost);
    if (seen.has(value)) continue;
    seen.add(value);
    const transport = rt.dispatchTransport || rt.capabilities?.dispatchTransport || '';
    const shortNode = rNode ? rNode.replace(/^node:/, '').slice(0, 8) : 'local';
    const baseName = rt.displayName || rHost || shortNode;
    options.push({
      value,
      nodeId: rNode,
      hostId: rHost,
      label: `${baseName} (${shortNode})`,
      online: isRuntimeOnline(rt),
      dispatchTransport: transport,
    });
  }

  for (const adapter of availableHostAdapters || []) {
    const aHost = String(adapter.id || '').trim();
    if (!aHost) continue;
    const value = encodeHostTargetValue(cleanControlNodeId, aHost);
    if (seen.has(value)) continue;
    seen.add(value);
    const hasOnlineRuntime = (hostRuntimes || []).some(
      (r) =>
        r.hostId === aHost &&
        (!cleanControlNodeId || r.nodeId === cleanControlNodeId) &&
        isRuntimeOnline(r)
    );
    const isCurrentLocalHost = Boolean(hostInfo?.id && hostInfo.id === aHost);
    options.push({
      value,
      nodeId: cleanControlNodeId,
      hostId: aHost,
      label: `${adapter.name || aHost} (${isCurrentLocalHost ? '本机当前' : '未连接'})`,
      online: hasOnlineRuntime || isCurrentLocalHost,
      dispatchTransport: adapter.capabilities?.dispatchTransport || '',
    });
  }

  const savedValue = encodeHostTargetValue(nodeId, hostId);
  if (savedValue && !seen.has(savedValue)) {
    const cleanNode = String(nodeId || '').trim();
    const cleanHost = String(hostId || '').trim();
    const shortNode = cleanNode ? cleanNode.replace(/^node:/, '').slice(0, 8) : 'any-node';
    const targetDesc = cleanHost ? `${cleanHost} (${shortNode})` : shortNode;
    options.push({
      value: savedValue,
      nodeId: cleanNode,
      hostId: cleanHost,
      label: `离线: ${targetDesc}`,
      online: false,
      dispatchTransport: '',
      readonly: true,
    });
  }

  return options;
}

export interface HostTargetSelectProps {
  id?: string;
  nodeId?: string;
  hostId?: string;
  controlNodeId?: string;
  hostInfo?: HostAdapterInfo;
  hostRuntimes?: HostRuntimeItem[];
  availableHostAdapters?: HostAdapterInfo[];
  disabled?: boolean;
  onChange: (next: { nodeId: string; hostId: string }) => void;
}

export function HostTargetSelect({
  id,
  nodeId = '',
  hostId = '',
  controlNodeId = '',
  hostInfo,
  hostRuntimes = [],
  availableHostAdapters = [],
  disabled = false,
  onChange,
}: HostTargetSelectProps) {
  const baseId = React.useId();
  const selectId = id || `${baseId}-host-target`;
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [manualNodeDraft, setManualNodeDraft] = React.useState(nodeId);
  const [manualHostDraft, setManualHostDraft] = React.useState(hostId);

  React.useEffect(() => {
    setManualNodeDraft(nodeId);
    setManualHostDraft(hostId);
  }, [nodeId, hostId]);

  const options = React.useMemo(
    () =>
      buildHostTargetOptions({
        nodeId,
        hostId,
        controlNodeId,
        hostInfo,
        hostRuntimes,
        availableHostAdapters,
      }),
    [nodeId, hostId, controlNodeId, hostInfo, hostRuntimes, availableHostAdapters]
  );

  const encodedCurrent = encodeHostTargetValue(nodeId, hostId);
  const selectValue = encodedCurrent || LOCAL_DEFAULT_SELECT_VALUE;
  const selectedOption = options.find((opt) => opt.value === encodedCurrent) || options[0];

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <Label htmlFor={selectId}>执行宿主目标</Label>
        {selectedOption && !selectedOption.isLocalFallback && (
          <div className="flex shrink-0 items-center gap-1">
            <Badge
              variant={selectedOption.online ? 'success' : 'warning'}
              className="px-1.5 py-0 text-[10px]"
            >
              {selectedOption.online ? '在线' : '离线'}
            </Badge>
            {selectedOption.dispatchTransport === 'pull-only' && (
              <Badge variant="outline" className="px-1.5 py-0 font-mono text-[10px]">
                pull-only
              </Badge>
            )}
          </div>
        )}
      </div>

      <Select
        value={selectValue}
        disabled={disabled}
        onValueChange={(val) => onChange(decodeHostTargetValue(val))}
      >
        <SelectTrigger id={selectId} aria-label="执行宿主目标" className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((opt) => {
            const itemVal = opt.value || LOCAL_DEFAULT_SELECT_VALUE;
            const suffixParts: string[] = [];
            if (!opt.isLocalFallback && !opt.readonly) {
              suffixParts.push(opt.online ? '在线' : '离线');
            }
            if (opt.dispatchTransport === 'pull-only') {
              suffixParts.push('pull-only');
            }
            const suffix = suffixParts.length > 0 ? ` | ${suffixParts.join(' | ')}` : '';
            return (
              <SelectItem key={itemVal} value={itemVal}>
                <span className="truncate">
                  {opt.label}
                  {suffix}
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>

      {selectedOption?.readonly && (
        <p className="min-w-0 text-[11px] text-amber-600 dark:text-amber-400">
          当前已保存目标离线（已只读保留，不会自动清空配置）。
        </p>
      )}

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            className="h-6 px-1.5 text-[11px] text-muted-foreground"
          >
            {advancedOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            <span>高级: 手动输入目标节点 / 宿主 ID</span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-1.5 space-y-2 rounded-md border border-border bg-muted/20 p-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${baseId}-manual-node`} className="text-[11px]">
                nodeId (可选)
              </Label>
              <Input
                id={`${baseId}-manual-node`}
                value={manualNodeDraft}
                disabled={disabled}
                onChange={(e) => setManualNodeDraft(e.target.value)}
                placeholder="node:0123456789abcdef"
                className="h-7 w-full min-w-0 font-mono text-[11px]"
              />
            </div>
            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${baseId}-manual-host`} className="text-[11px]">
                hostId (可选)
              </Label>
              <Input
                id={`${baseId}-manual-host`}
                value={manualHostDraft}
                disabled={disabled}
                onChange={(e) => setManualHostDraft(e.target.value)}
                placeholder="custom-host-id"
                className="h-7 w-full min-w-0 font-mono text-[11px]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              onClick={() => {
                setManualNodeDraft('');
                setManualHostDraft('');
                onChange({ nodeId: '', hostId: '' });
              }}
            >
              重置默认
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled}
              onClick={() =>
                onChange({
                  nodeId: manualNodeDraft.trim(),
                  hostId: manualHostDraft.trim(),
                })
              }
            >
              应用手动目标
            </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
