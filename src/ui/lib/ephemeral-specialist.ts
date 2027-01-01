import type {
  AgentActiveTask,
  AgentRoleState,
  AgentRuntimeStatus,
  EphemeralReceipt,
  EphemeralSpecialistProjection,
  SpecialistCleanupPolicy,
  SpecialistConfig,
  SpecialistHeterogeneityWarning,
  SubscriptionConfig,
  SubscriptionRulesConfig,
} from '@/types';

/** Shared copy for every surface that hides fixed-window binding for ephemeral roles. */
export const EPHEMERAL_GUIDANCE = '临时岗位：每次任务自动新开干净窗口，用完自动归档';

/** Dedicated 1:1 pixel portrait (assets/office-challenger.webp, motion 6-idle / 6-busy). */
export const EPHEMERAL_PORTRAIT = 6;
/** Generic custom roles keep the existing atlas portrait. */
export const CUSTOM_PORTRAIT = 4;

const AUTHOR_ROLES = new Set(['worker', 'planner']);

export function isEphemeralRole(sub?: Pick<SubscriptionConfig, 'lifecycle'> | null): boolean {
  return sub?.lifecycle === 'ephemeral';
}

/**
 * Ephemeral roles can never keep a fixed window. A stale snapshot may still carry
 * routeMode "per-role" or a leftover conversationId; drop both before any display logic.
 */
export function normalizeEphemeralSub<T extends SubscriptionConfig>(sub: T): T {
  if (!isEphemeralRole(sub)) return sub;
  return {
    ...sub,
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    poolMembers: [],
  };
}

export function resolveSpecialistConfig(raw?: Partial<SpecialistConfig> | null): SpecialistConfig {
  const rounds = Number(raw?.maxRounds);
  return {
    readOnly: true,
    triggerStage: 'stage:judge',
    cleanupPolicy: normalizeCleanupPolicy(raw?.cleanupPolicy),
    maxRounds: Number.isFinite(rounds) && rounds > 0 ? Math.min(10, Math.trunc(rounds)) : 2,
    builtinTemplate: raw?.builtinTemplate === 'challenger' ? 'challenger' : '',
  };
}

/** Any unknown or forbidden value (including "delete") collapses to archive. */
export function normalizeCleanupPolicy(raw: unknown): SpecialistCleanupPolicy {
  return String(raw || '').trim().toLowerCase() === 'keep' ? 'keep' : 'archive';
}

export function cleanupPolicyLabel(policy: unknown): string {
  return normalizeCleanupPolicy(policy) === 'keep' ? '保留会话' : '自动归档';
}

export function buildEphemeralRules(triggerStage = 'stage:judge'): SubscriptionRulesConfig {
  return {
    itemKinds: ['pr'],
    matchAllOpen: false,
    allLabels: [triggerStage || 'stage:judge'],
    anyLabels: [],
    excludeLabels: ['stage:blocked'],
    wakeAgentIds: [],
    watchMentions: [],
    allowSelfWakeMarkers: true,
    respectLeases: true,
    bestOf2Enabled: false,
    bestOf2Slots: [],
    assignees: [],
    unassignedOnly: false,
  };
}

export function formatSpecialistTriggerPreview(sub: SubscriptionConfig): string {
  const spec = resolveSpecialistConfig(sub.specialist);
  return `关联 PR（Issue 进入 ${spec.triggerStage} 时触发） | 最大往返: ${spec.maxRounds} 轮 | 权限: 仅只读评审`;
}

function sameScope(a: SubscriptionConfig, b: SubscriptionConfig): boolean {
  if (a.scopeKey && b.scopeKey) return a.scopeKey === b.scopeKey;
  return (a.repo || '') === (b.repo || '');
}

/**
 * UI mirror of the server-side heterogeneity check: an ephemeral reviewer sharing the
 * same host + model with an enabled author role (Worker / Planner) is flagged, never blocked.
 */
export function evaluateSpecialistHeterogeneity(
  sub: SubscriptionConfig,
  subs: SubscriptionConfig[] = [],
  centerHostId = ''
): SpecialistHeterogeneityWarning | null {
  const host = String(sub.hostId || centerHostId || '').trim().toLowerCase();
  const model = String(sub.model || '').trim();
  if (!isEphemeralRole(sub) || !host || !model) return null;
  for (const other of subs) {
    if (!other || other.id === sub.id || other.enabled === false || isEphemeralRole(other)) continue;
    if (!AUTHOR_ROLES.has(other.role) || !sameScope(sub, other)) continue;
    const members = other.routeMode === 'pool' && other.poolMembers?.length
      ? other.poolMembers.filter((m) => m.enabled !== false)
          .map((m) => ({ unit: m.unit || other.unit, hostId: m.hostId || other.hostId, model: m.model || other.model }))
      : [{ unit: other.unit || other.name, hostId: other.hostId, model: other.model }];
    for (const m of members) {
      const mHost = String(m.hostId || centerHostId || '').trim().toLowerCase();
      if (mHost === host && String(m.model || '').trim().toLowerCase() === model.toLowerCase()) {
        const unit = m.unit || 'Worker';
        return {
          sameHostModel: true,
          matchedUnit: unit,
          hostId: host,
          model,
          message: `${sub.name || sub.unit} 当前与 ${unit} 同宿主（${host}）且同模型（${model}），建议切换不同宿主或模型以保证独立挑战视角。`,
        };
      }
    }
  }
  return null;
}

export interface GuestDesk {
  agent: AgentRoleState;
  member: undefined;
  status: AgentRuntimeStatus;
  name: string;
  tasks: AgentActiveTask[];
  portrait: number;
  guestSub: SubscriptionConfig;
  lifecycle: 'ephemeral';
  leaving?: boolean;
}

function projectionToSub(
  p: EphemeralSpecialistProjection,
  { isTemplate = false, centerHostId = '' } = {}
): SubscriptionConfig {
  const spec = resolveSpecialistConfig(p.specialist);
  const cleanCenterHost = String(centerHostId || '').trim().toLowerCase();
  const cleanHost = String(p.hostId || '').trim();
  const cleanNode = String(p.nodeId || '').trim();
  const inheritCenterDefault =
    isTemplate &&
    !cleanNode &&
    (!cleanHost || (cleanCenterHost && cleanHost.toLowerCase() === cleanCenterHost));
  return {
    id: p.subscriptionId, scopeKey: p.scopeKey, repo: p.repo, name: p.name || p.unit || 'Challenger',
    ...(isTemplate ? { description: 'PR 进入验收前执行独立只读挑战评审，用完自动归档', isTemplate: true } : {}),
    unit: p.unit || p.name || 'Challenger', role: 'custom',
    enabled: p.enabled, routeMode: 'ephemeral', conversationId: '', maxConcurrent: 1, model: p.model || 'pro',
    fallbackModels: p.fallbackModels || [], playbookPath: '', promptTemplate: '', cooldownSec: 0,
    rules: buildEphemeralRules(spec.triggerStage),
    poolMembers: [],
    nodeId: inheritCenterDefault ? '' : cleanNode,
    hostId: inheritCenterDefault ? '' : cleanHost,
    lifecycle: 'ephemeral', specialist: spec,
  } as SubscriptionConfig;
}

/** Merge unsaved built-in ephemeral templates (e.g. Challenger) into TeamSheet without duplicating persisted rows. */
export function mergeTeamSubscriptions(
  subscriptions: SubscriptionConfig[] = [],
  ephemeralSpecialists: EphemeralSpecialistProjection[] = [],
  centerHostId = ''
): SubscriptionConfig[] {
  const existingIds = new Set(subscriptions.map((s) => s.id).filter(Boolean));
  const hasPersistedChallenger = subscriptions.some(
    (s) => isEphemeralRole(s) && s.specialist?.builtinTemplate === 'challenger'
  );
  const extras: SubscriptionConfig[] = [];
  for (const p of ephemeralSpecialists) {
    if (!p?.isTemplate) continue;
    if (existingIds.has(p.subscriptionId)) continue;
    if (p.specialist?.builtinTemplate === 'challenger' && hasPersistedChallenger) continue;
    extras.push(projectionToSub(p, { isTemplate: true, centerHostId }));
  }
  return extras.length > 0 ? [...subscriptions, ...extras] : subscriptions;
}

/**
 * Only an in-flight guest takes a seat. Idle, disabled, or template specialists never
 * reserve a 7th empty desk in the office.
 */
export function buildGuestDesks(
  specialists: EphemeralSpecialistProjection[] | undefined,
  subscriptions: Map<string, SubscriptionConfig>,
  titles: Record<number, string> = {}
): GuestDesk[] {
  return (specialists || [])
    .filter((p) => !p.isTemplate && p.enabled !== false && p.activeGuest?.active && p.activeGuest.issueNumber > 0)
    .map((p) => {
      const guest = p.activeGuest!;
      const sub = normalizeEphemeralSub(subscriptions.get(p.subscriptionId) ?? projectionToSub(p));
      const name = sub.name || p.name || p.unit;
      const stageLabel = `只读评审 ${guest.round || 1}/${guest.maxRounds || resolveSpecialistConfig(p.specialist).maxRounds}`;
      const task: AgentActiveTask = {
        number: guest.issueNumber, kind: 'pr', title: titles[guest.issueNumber] || '只读挑战评审', htmlUrl: '',
        stage: 'stage:judge', priority: '', slot: 'ephemeral', unit: p.unit, acquiredAt: 0,
        expiresAt: guest.deadlineMs, source: 'occupancy',
        progress: { stepIndex: 0, totalSteps: 0, currentStage: 'stage:judge', stageLabel, isBlocked: false, steps: [] },
      };
      const agent: AgentRoleState = {
        subscriptionId: p.subscriptionId, repo: p.repo, unit: p.unit, name, role: sub.role || 'custom',
        routeMode: 'ephemeral', enabled: true, model: p.model, conversationId: '', maxConcurrent: 1,
        status: 'busy', busyCount: 1, idleCount: 0, readyCount: 0, totalMembers: 1, memberStates: [],
        activeTasks: [task], pendingTasks: [], pendingInboxCount: 0, pendingCount: 0,
      };
      return { agent, member: undefined, status: 'busy', name, tasks: [task], portrait: EPHEMERAL_PORTRAIT, guestSub: sub, lifecycle: 'ephemeral' };
    });
}

export type ReceiptTone = 'success' | 'info' | 'warning' | 'destructive';

/**
 * Four primary receipt states (已归档 / 已保留 / 归档失败 / 熔断) plus neutral fallbacks for
 * runs that never produced a session. Conversation and session IDs are never part of the label.
 */
export function describeReceiptState(r: EphemeralReceipt): { label: string; tone: ReceiptTone } {
  const status = String(r.status || '');
  // circuit_broken | circuit_break_pending | circuit_break_failed
  if (/^circuit_br(?:oken|eak)/.test(status) || /^circuit_br(?:oken|eak)/.test(String(r.errorCode || ''))) {
    return { label: '熔断', tone: 'destructive' };
  }
  if (r.cleanupStatus === 'archive_failed' || status === 'archive_failed' || r.errorCode === 'archive_failed') {
    return { label: '归档失败', tone: 'warning' };
  }
  if (r.cleanupStatus === 'kept') return { label: '已保留', tone: 'info' };
  if (r.cleanupStatus === 'archived') return { label: '已归档', tone: 'success' };
  if (status === 'completed') return { label: '已完成', tone: 'success' };
  return { label: '未完成', tone: 'destructive' };
}
