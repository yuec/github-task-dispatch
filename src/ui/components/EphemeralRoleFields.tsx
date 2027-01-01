import * as React from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import type { RoleLifecycle, SpecialistCleanupPolicy, SubscriptionConfig } from '@/types';
import {
  buildEphemeralRules,
  EPHEMERAL_GUIDANCE,
  evaluateSpecialistHeterogeneity,
  formatSpecialistTriggerPreview,
  normalizeCleanupPolicy,
  resolveSpecialistConfig,
} from '@/lib/ephemeral-specialist';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { RadioCard, RadioGroup } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/** Only archive (default) and keep are selectable. Physical session deletion is never offered. */
const CLEANUP_OPTIONS: Array<{ value: SpecialistCleanupPolicy; label: string }> = [
  { value: 'archive', label: '自动归档 (archive，默认)' },
  { value: 'keep', label: '保留会话供复核 (keep)' },
];

/**
 * Switch a draft role between resident and ephemeral. Ephemeral drafts drop every fixed
 * window field and default to archive cleanup with read-only review.
 */
export function applyLifecycleChoice(
  form: SubscriptionConfig,
  next: RoleLifecycle,
  original: SubscriptionConfig
): SubscriptionConfig {
  if (next === 'ephemeral') {
    const spec = resolveSpecialistConfig(form.specialist);
    const isUntouchedWorkerDefault = form.role === 'worker' && form.unit === 'Worker';
    return {
      ...form,
      role: 'custom',
      ...(isUntouchedWorkerDefault ? { unit: 'Reviewer' } : {}),
      lifecycle: 'ephemeral',
      routeMode: 'ephemeral',
      conversationId: '',
      windowBound: false,
      boundNodeId: '',
      boundHostId: '',
      poolMembers: [],
      specialist: spec,
      rules: buildEphemeralRules(spec.triggerStage),
    };
  }
  const restoreWorkerUnit = form.role === 'custom' && form.unit === 'Reviewer' && original.unit === 'Worker';
  return {
    ...form,
    role: original.lifecycle === 'ephemeral' ? 'custom' : original.role,
    ...(restoreWorkerUnit ? { unit: 'Worker' } : {}),
    rules: original.lifecycle === 'ephemeral' ? form.rules : structuredClone(original.rules),
    specialist: undefined,
    lifecycle: 'resident',
    routeMode: original.lifecycle === 'ephemeral' ? 'per-role' : original.routeMode,
  };
}

/** The single lifecycle RadioGroup shown only when creating a new custom role. */
export function RoleLifecycleField({
  value,
  onChange,
}: {
  value: RoleLifecycle;
  onChange: (next: RoleLifecycle) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label>岗位类型</Label>
      <RadioGroup
        value={value}
        onValueChange={(next) => onChange(next === 'ephemeral' ? 'ephemeral' : 'resident')}
        className="grid-cols-1 gap-2 sm:grid-cols-2"
      >
        <RadioCard value="resident">
          <div className="font-medium text-foreground">固定岗位</div>
          <div className="text-[11px] text-muted-foreground">常驻工位，支持绑窗</div>
        </RadioCard>
        <RadioCard value="ephemeral">
          <div className="flex flex-wrap items-center gap-1 font-medium text-foreground">
            <span>临时岗位</span>
            <Badge variant="info" className="text-[10px]">新窗</Badge>
          </div>
          <div className="text-[11px] text-muted-foreground">免绑定，用完自动归档</div>
        </RadioCard>
      </RadioGroup>
    </div>
  );
}

/** Top-of-form notices for ephemeral roles: optional heterogeneity hint plus fixed guidance. */
export function EphemeralRoleNotice({
  form,
  subs,
  centerHostId = '',
}: {
  form: SubscriptionConfig;
  subs: SubscriptionConfig[];
  centerHostId?: string;
}) {
  const warning = React.useMemo(
    () => evaluateSpecialistHeterogeneity(form, subs, centerHostId),
    [form, subs, centerHostId]
  );
  return (
    <>
      {warning && (
        <Alert variant="warning">
          <AlertTriangle />
          <div>
            <AlertTitle>未形成异构</AlertTitle>
            <AlertDescription className="text-[11px]">{warning.message}</AlertDescription>
          </div>
        </Alert>
      )}
      <Alert>
        <Info />
        <AlertDescription className="text-[11px] text-muted-foreground">{EPHEMERAL_GUIDANCE}</AlertDescription>
      </Alert>
    </>
  );
}

/** Incremental ephemeral-only fields: cleanup policy selector and read-only trigger preview. */
export function EphemeralRoleCleanupFields({
  form,
  formId,
  onChange,
}: {
  form: SubscriptionConfig;
  formId: string;
  onChange: (next: SubscriptionConfig) => void;
}) {
  const spec = resolveSpecialistConfig(form.specialist);
  return (
    <div className="space-y-2.5">
      <div className="space-y-1">
        <Label htmlFor={`${formId}-cleanup-policy`}>会话回收策略</Label>
        <Select
          value={spec.cleanupPolicy}
          onValueChange={(val) =>
            onChange({ ...form, specialist: { ...spec, cleanupPolicy: normalizeCleanupPolicy(val) } })
          }
        >
          <SelectTrigger id={`${formId}-cleanup-policy`} aria-label="会话回收策略">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CLEANUP_OPTIONS.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label>触发规则预览</Label>
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
          {formatSpecialistTriggerPreview(form)}
        </div>
      </div>
    </div>
  );
}
