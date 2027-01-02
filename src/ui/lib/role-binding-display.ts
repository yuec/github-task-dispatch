import type {
  AgentRuntimeStatus,
  HostRuntimeItem,
  PoolMemberConfig,
  SubscriptionConfig,
} from '@/types';
import {
  isBoundToLocalWindow,
  isMemberWindowBound,
  isRoleWindowBound,
  type TargetHostCheckContext,
} from '@/lib/binding-status';
import { formatElapsedDuration } from '@/lib/utils';
import { normalizeEphemeralSub } from '@/lib/ephemeral-specialist';

export type HostAvailabilityState = 'online' | 'runtime_unavailable' | 'offline';

export interface HostAvailabilityResult {
  state: HostAvailabilityState;
  offline: boolean;
  runtimeUnavailable: boolean;
  lastHeartbeatAt: number;
}

export type RoleHostDisplaySource = 'explicit' | 'bound' | 'center-default' | 'none';

export interface RoleHostDisplayMemberLike {
  memberId?: string;
  unit?: string;
  windowMode?: 'ephemeral' | 'bound';
  conversationId?: string;
  windowBound?: boolean;
  boundNodeId?: string;
  boundHostId?: string;
  nodeId?: string;
  hostId?: string;
  enabled?: boolean;
}

export interface ResolveRoleHostDisplayInput {
  sub: SubscriptionConfig;
  member?: RoleHostDisplayMemberLike | null;
  centerNodeId?: string;
  centerHostId?: string;
  hostRuntimes?: HostRuntimeItem[];
  controlOnline?: boolean;
  nowMs?: number;
}

export interface RoleHostDisplayResult {
  label: string;
  source: RoleHostDisplaySource;
  offline: boolean;
  rawNodeId: string;
  rawHostId: string;
}

const ONLINE_AVAILABILITY: HostAvailabilityResult = {
  state: 'online',
  offline: false,
  runtimeUnavailable: false,
  lastHeartbeatAt: 0,
};

/**
 * Determine whether a host plugin heartbeat entry is alive regardless of CLI dispatchability (`runtimeAvailable`).
 * Keeps compatibility with simplified fixtures where `ttlMs` / `lastHeartbeatAt` may be omitted.
 */
export function isHostPluginAlive(
  r: HostRuntimeItem | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!r || typeof r !== 'object') return false;
  if (r.status === 'offline') return false;
  const hasHeartbeatWindow =
    r.lastHeartbeatAt !== undefined &&
    r.lastHeartbeatAt !== null &&
    r.ttlMs !== undefined &&
    r.ttlMs !== null;
  if (hasHeartbeatWindow) {
    const hb = Number(r.lastHeartbeatAt);
    const ttl = Number(r.ttlMs);
    if (Number.isFinite(hb) && Number.isFinite(ttl) && ttl > 0) {
      if (hb + ttl <= nowMs) return false;
      if (r.online === false && r.runtimeAvailable !== false) return false;
      return r.status === 'online' || r.online === true;
    }
  }
  if (r.online === true) return true;
  if (r.status === 'online' && r.online === undefined) return true;
  return false;
}

/**
 * Evaluate host plugin availability (`online` / `runtime_unavailable` / `offline`)
 * from `hostRuntimes` while preserving the online Center exemption.
 */
export function resolveHostAvailability(
  target: { nodeId?: string; hostId?: string },
  hostRuntimes?: HostRuntimeItem[],
  ctx: TargetHostCheckContext = {}
): HostAvailabilityResult {
  const cleanNode = String(target?.nodeId || '').trim();
  const cleanHost = String(target?.hostId || '').trim();
  const cleanHostLower = cleanHost.toLowerCase();
  const centerNodeId = String(ctx?.centerNodeId || '').trim();
  const centerHostId = String(ctx?.centerHostId || '').trim();
  const centerHostLower = centerHostId.toLowerCase();
  const nowMs = ctx?.nowMs ?? Date.now();
  if ((!cleanNode && !cleanHost) || !Array.isArray(hostRuntimes)) {
    return ONLINE_AVAILABILITY;
  }
  const controlIsOnline = ctx?.controlOnline !== false;
  const isTargetCenterNode = Boolean(cleanNode) && Boolean(centerNodeId) && cleanNode === centerNodeId;
  const isTargetCenterHost =
    !cleanNode &&
    Boolean(cleanHostLower) &&
    Boolean(centerHostLower) &&
    cleanHostLower === centerHostLower;
  const isLocalCenterRow = (r: HostRuntimeItem): boolean => {
    const rNode = String(r?.nodeId || '').trim();
    return !rNode || (Boolean(centerNodeId) && rNode === centerNodeId);
  };
  const matched = hostRuntimes.filter((r) => {
    if (!r || typeof r !== 'object') return false;
    const rNode = String(r.nodeId || '').trim();
    const rHostLower = String(r.hostId || '').trim().toLowerCase();
    if (cleanNode) {
      return rNode === cleanNode && (!cleanHostLower || rHostLower === cleanHostLower);
    }
    if (isTargetCenterHost) {
      return isLocalCenterRow(r) && rHostLower === cleanHostLower;
    }
    return rHostLower === cleanHostLower;
  });
  if (matched.length > 0) {
    const aliveMatches = matched.filter((r) => isHostPluginAlive(r, nowMs));
    if (aliveMatches.length > 0) {
      const hasAvailable = aliveMatches.some((r) => r.runtimeAvailable !== false);
      const latestHb = Math.max(0, ...aliveMatches.map((r) => Number(r.lastHeartbeatAt || 0) || 0));
      return hasAvailable
        ? { state: 'online', offline: false, runtimeUnavailable: false, lastHeartbeatAt: latestHb }
        : { state: 'runtime_unavailable', offline: false, runtimeUnavailable: true, lastHeartbeatAt: latestHb };
    }
    // Keep compatibility for explicit nodeId bound to online Center even when a cached heartbeat passes TTL;
    // hostId-only Center fallback must NOT override an explicit local offline/expired heartbeat entry.
    if (controlIsOnline && isTargetCenterNode) {
      return ONLINE_AVAILABILITY;
    }
    const latestHb = Math.max(0, ...matched.map((r) => Number(r.lastHeartbeatAt || 0) || 0));
    return { state: 'offline', offline: true, runtimeUnavailable: false, lastHeartbeatAt: latestHb };
  }
  if (controlIsOnline && (isTargetCenterNode || isTargetCenterHost)) {
    return ONLINE_AVAILABILITY;
  }
  return {
    state: 'offline',
    offline: true,
    runtimeUnavailable: false,
    lastHeartbeatAt: 0,
  };
}

function resolveBoundHostLabel(
  boundHostId: string | undefined,
  boundNodeId: string | undefined,
  cleanCenterNodeId: string,
  cleanCenterHostId: string,
  offline: boolean,
  rawNodeId: string,
  rawHostId: string
): RoleHostDisplayResult {
  const boundHost = String(boundHostId || '').trim();
  if (boundHost) {
    return { label: boundHost, source: 'bound', offline, rawNodeId, rawHostId };
  }
  const boundNode = String(boundNodeId || '').trim();
  if ((!boundNode || (cleanCenterNodeId && boundNode === cleanCenterNodeId)) && cleanCenterHostId) {
    return { label: cleanCenterHostId, source: 'center-default', offline, rawNodeId, rawHostId };
  }
  if (boundNode) {
    return { label: boundNode, source: 'bound', offline, rawNodeId, rawHostId };
  }
  return { label: '', source: 'none', offline, rawNodeId, rawHostId };
}

function resolveRoleHostInternal({
  sub,
  member,
  centerNodeId = '',
  centerHostId = '',
  hostRuntimes,
  controlOnline,
  nowMs,
}: ResolveRoleHostDisplayInput): { display: RoleHostDisplayResult; availability: HostAvailabilityResult } {
  const cleanCenterNodeId = String(centerNodeId || '').trim();
  const cleanCenterHostId = String(centerHostId || '').trim();
  const subNodeId = String(sub.nodeId || '').trim();
  const memberNodeId = String(member?.nodeId || '').trim();
  const rawNodeId = memberNodeId || subNodeId;
  const rawHostId =
    memberNodeId && memberNodeId !== subNodeId
      ? String(member?.hostId || '').trim()
      : String(member?.hostId || sub.hostId || '').trim();

  // For pool roles, resolve every enabled member's effective target before aggregating instead of short-circuiting on parent target.
  if (!member && sub.routeMode === 'pool') {
    const enabledMembers = (sub.poolMembers || []).filter((m) => m.enabled !== false);
    if (enabledMembers.length > 0) {
      const memberResults = enabledMembers.map((m) =>
        resolveRoleHostInternal({
          sub,
          member: m,
          centerNodeId: cleanCenterNodeId,
          centerHostId: cleanCenterHostId,
          hostRuntimes,
          controlOnline,
          nowMs,
        })
      );
      const memberAvailabilities = memberResults.map((r) => r.availability);
      const allOffline = memberAvailabilities.every((a) => a.offline);
      const hasAnyOnline = memberAvailabilities.some((a) => !a.offline && !a.runtimeUnavailable);
      const allRuntimeUnavailable = !allOffline && !hasAnyOnline;
      const latestHb = allOffline
        ? Math.max(0, ...memberAvailabilities.map((a) => a.lastHeartbeatAt))
        : allRuntimeUnavailable
          ? Math.max(0, ...memberAvailabilities.filter((a) => !a.offline).map((a) => a.lastHeartbeatAt))
          : 0;
      const poolAvail: HostAvailabilityResult = {
        state: allOffline ? 'offline' : allRuntimeUnavailable ? 'runtime_unavailable' : 'online',
        offline: allOffline,
        runtimeUnavailable: allRuntimeUnavailable,
        lastHeartbeatAt: latestHb,
      };
      const first = memberResults[0].display;
      const sameLabel =
        Boolean(first.label) &&
        memberResults.every((r) => r.display.label === first.label);
      const sameSource = memberResults.every((r) => r.display.source === first.source);
      const sameAvailability = memberResults.every(
        (r) =>
          r.display.offline === first.offline &&
          Boolean(r.availability.runtimeUnavailable) === Boolean(memberResults[0].availability.runtimeUnavailable)
      );
      if (sameLabel && sameAvailability && (sameSource || allOffline || allRuntimeUnavailable)) {
        return {
          display: {
            label: first.label,
            source: sameSource ? first.source : 'none',
            offline: poolAvail.offline,
            rawNodeId,
            rawHostId,
          },
          availability: poolAvail,
        };
      }
      return {
        display: { label: '', source: 'none', offline: poolAvail.offline, rawNodeId, rawHostId },
        availability: poolAvail,
      };
    }
  }

  const ctx: TargetHostCheckContext = {
    centerNodeId: cleanCenterNodeId,
    centerHostId: cleanCenterHostId,
    controlOnline,
    nowMs,
  };
  const explicitAvailability = resolveHostAvailability({ nodeId: rawNodeId, hostId: rawHostId }, hostRuntimes, ctx);

  // 1. Explicit target configuration takes precedence over inferred/bound defaults.
  if (rawHostId) {
    return {
      display: { label: rawHostId, source: 'explicit', offline: explicitAvailability.offline, rawNodeId, rawHostId },
      availability: explicitAvailability,
    };
  }
  if (rawNodeId) {
    if (cleanCenterNodeId && rawNodeId === cleanCenterNodeId && cleanCenterHostId) {
      const centerAvail = resolveHostAvailability(
        { nodeId: rawNodeId, hostId: cleanCenterHostId },
        hostRuntimes,
        ctx
      );
      const effectiveAvail = centerAvail.runtimeUnavailable ? centerAvail : explicitAvailability;
      return {
        display: {
          label: cleanCenterHostId,
          source: 'center-default',
          offline: effectiveAvail.offline,
          rawNodeId,
          rawHostId,
        },
        availability: effectiveAvail,
      };
    }
    return {
      display: { label: rawNodeId, source: 'explicit', offline: explicitAvailability.offline, rawNodeId, rawHostId },
      availability: explicitAvailability,
    };
  }

  // 2. Implicit targets resolved by member or subscription mode.
  if (member) {
    if (
      member.windowMode !== 'ephemeral' &&
      isMemberWindowBound({ conversationId: member.conversationId || '', windowBound: member.windowBound })
    ) {
      const boundNode = String(member.boundNodeId || (!member.boundHostId ? sub.boundNodeId : '') || '').trim();
      const boundHost = String(member.boundHostId || '').trim();
      const boundAvail = resolveHostAvailability({ nodeId: boundNode, hostId: boundHost }, hostRuntimes, ctx);
      return {
        display: resolveBoundHostLabel(
          member.boundHostId,
          member.boundNodeId || sub.boundNodeId,
          cleanCenterNodeId,
          cleanCenterHostId,
          boundAvail.offline,
          rawNodeId,
          rawHostId
        ),
        availability: boundAvail,
      };
    }
    if (member.windowMode === 'ephemeral') {
      const centerAvail = resolveCenterDefaultRuntimeAvailability(
        cleanCenterNodeId,
        cleanCenterHostId,
        hostRuntimes,
        controlOnline,
        nowMs
      );
      return {
        display: {
          label: cleanCenterHostId,
          source: cleanCenterHostId ? 'center-default' : 'none',
          offline: false,
          rawNodeId,
          rawHostId,
        },
        availability: centerAvail,
      };
    }
    return {
      display: { label: '', source: 'none', offline: false, rawNodeId, rawHostId },
      availability: ONLINE_AVAILABILITY,
    };
  }

  if (sub.routeMode !== 'ephemeral' && isRoleWindowBound(sub)) {
    const boundNode = String(sub.boundNodeId || '').trim();
    const boundHost = String(sub.boundHostId || '').trim();
    const boundAvail = resolveHostAvailability({ nodeId: boundNode, hostId: boundHost }, hostRuntimes, ctx);
    return {
      display: resolveBoundHostLabel(
        sub.boundHostId,
        sub.boundNodeId,
        cleanCenterNodeId,
        cleanCenterHostId,
        boundAvail.offline,
        rawNodeId,
        rawHostId
      ),
      availability: boundAvail,
    };
  }

  if (sub.routeMode === 'ephemeral' || sub.routeMode === 'notify-only') {
    const centerAvail = resolveCenterDefaultRuntimeAvailability(
      cleanCenterNodeId,
      cleanCenterHostId,
      hostRuntimes,
      controlOnline,
      nowMs
    );
    return {
      display: {
        label: cleanCenterHostId,
        source: cleanCenterHostId ? 'center-default' : 'none',
        offline: false,
        rawNodeId,
        rawHostId,
      },
      availability: centerAvail,
    };
  }

  return {
    display: { label: '', source: 'none', offline: false, rawNodeId, rawHostId },
    availability: ONLINE_AVAILABILITY,
  };
}

function resolveCenterDefaultRuntimeAvailability(
  cleanCenterNodeId: string,
  cleanCenterHostId: string,
  hostRuntimes: HostRuntimeItem[] | undefined,
  controlOnline: boolean | undefined,
  nowMs?: number
): HostAvailabilityResult {
  // Never flag implicit center-default targets offline on control_offline; only surface runtime_unavailable when online.
  if (controlOnline === false || !cleanCenterNodeId || !Array.isArray(hostRuntimes)) {
    return ONLINE_AVAILABILITY;
  }
  const avail = resolveHostAvailability(
    { nodeId: cleanCenterNodeId, hostId: cleanCenterHostId },
    hostRuntimes,
    { centerNodeId: cleanCenterNodeId, centerHostId: cleanCenterHostId, controlOnline, nowMs }
  );
  return avail.runtimeUnavailable ? avail : ONLINE_AVAILABILITY;
}

/**
 * Resolve the authoritative execution/binding host badge label and offline state for a role or pool member
 * across TeamOffice, TeamSheet, and RoleDetailSheet without ever passing synthetic targets to `isTargetHostOffline`.
 */
export function resolveRoleHostDisplay(input: ResolveRoleHostDisplayInput): RoleHostDisplayResult {
  return resolveRoleHostInternal(input).display;
}

/**
 * Resolve 3-state host plugin availability (`online` / `runtime_unavailable` / `offline`) and last heartbeat time.
 */
export function resolveRoleHostAvailability(input: ResolveRoleHostDisplayInput): HostAvailabilityResult {
  return resolveRoleHostInternal(input).availability;
}

const windowDescriptions = {
  this: '已绑本窗',
  other: '已绑他窗',
  remote: '已绑远端',
  ephemeral: '自动新窗',
  unbound: '待绑定窗口',
};

export type WindowBindingKind = keyof typeof windowDescriptions;

interface BindingDisplayInput extends ResolveRoleHostDisplayInput {
  thisWindowConvId?: string;
  localNodeId?: string;
  localHostId?: string;
  isThinClient?: boolean;
  status?: AgentRuntimeStatus;
}

export interface RoleBindingHostDisplay extends Pick<RoleHostDisplayResult, 'label' | 'source' | 'offline'> {
  availability?: HostAvailabilityState;
  runtimeUnavailable?: boolean;
  lastHeartbeatAt?: number;
}

export interface RoleBindingDisplay {
  windows: WindowBindingKind[];
  host: RoleBindingHostDisplay;
  description: string;
}

export function formatHostStatusHint(
  host?: Partial<RoleBindingHostDisplay> | null,
  nowMs = Date.now()
): string {
  if (!host) return '';
  if (host.offline) {
    const hb = Number(host.lastHeartbeatAt || 0);
    const ago = hb > 0 ? formatElapsedDuration(hb, nowMs) : '';
    return ago ? `最近心跳 ${ago}前 | 请打开对应端侧插件` : '请打开对应端侧插件';
  }
  if (host.runtimeUnavailable) {
    return 'CLI 不可用，请检查对应端侧运行环境';
  }
  return '';
}

function describeHost({ source, label, offline, runtimeUnavailable }: RoleBindingHostDisplay) {
  const text = source === 'bound' ? '绑定端侧 ' + label
    : source === 'explicit' ? '指定端侧 ' + label
    : source === 'center-default' ? '默认 Center（' + label + '），未指定固定端侧'
    : label ? '目标端侧 ' + label : '未指定端侧';
  if (offline) return text + (label ? ' | 目标离线: ' + label : ' | 目标离线');
  if (runtimeUnavailable) return text + (label ? ' | CLI 不可用: ' + label : ' | CLI 不可用');
  return text;
}

export function describeRoleBindingDisplay(rawInput: BindingDisplayInput): RoleBindingDisplay {
  // lifecycle="ephemeral" always resolves to 新窗, even with a stale conversationId or per-role snapshot.
  const input = { ...rawInput, sub: normalizeEphemeralSub(rawInput.sub) };
  if (input.sub.routeMode !== 'pool' || input.member) return describeWindow(input);

  const members = (input.sub.poolMembers || []).filter(m => m.enabled !== false);
  const displays = members.map(member => describeWindow({ ...input, member }));
  const windows = [...new Set(displays.flatMap(d => d.windows))];
  const hosts = displays.map(d => d.host);
  // Keep common host label when all enabled members are offline (or runtime-unavailable)
  // on the same target even if one member came from window binding and another from explicit config.
  const first = hosts[0];
  const allOffline = hosts.length > 0 && hosts.every((h) => h.offline);
  const hasAnyOnline = hosts.some((h) => !h.offline && !h.runtimeUnavailable);
  const allUnavailable = !allOffline && hosts.length > 0 && !hasAnyOnline;
  const latestHb = allOffline
    ? Math.max(0, ...hosts.map((h) => Number(h.lastHeartbeatAt || 0) || 0))
    : allUnavailable
      ? Math.max(0, ...hosts.filter((h) => !h.offline).map((h) => Number(h.lastHeartbeatAt || 0) || 0))
      : 0;
  const sameLabel = Boolean(first?.label) && hosts.every((h) => h.label === first.label);
  const sameSource = Boolean(first) && hosts.every((h) => h.source === first.source);
  const sameAvailability = Boolean(first) && hosts.every(
    (h) =>
      h.offline === first.offline &&
      Boolean(h.runtimeUnavailable) === Boolean(first.runtimeUnavailable)
  );
  const agrees = Boolean(first) && sameLabel && sameAvailability && (sameSource || allOffline || allUnavailable);
  let host: RoleBindingHostDisplay;
  if (agrees && first) {
    host = {
      ...first,
      source: sameSource ? first.source : 'none',
      lastHeartbeatAt: allOffline || allUnavailable ? latestHb : first.lastHeartbeatAt,
    };
  } else if (first) {
    host = {
      label: '',
      source: 'none',
      offline: allOffline,
      availability: allOffline ? 'offline' : allUnavailable ? 'runtime_unavailable' : 'online',
      runtimeUnavailable: allUnavailable,
      lastHeartbeatAt: latestHb,
    };
  } else {
    const resolved = resolveRoleHostInternal(input);
    host = {
      label: resolved.display.label,
      source: resolved.display.source,
      offline: resolved.display.offline,
      availability: resolved.availability.state,
      runtimeUnavailable: resolved.availability.runtimeUnavailable,
      lastHeartbeatAt: resolved.availability.lastHeartbeatAt,
    };
  }
  const description = displays.length > 1
    ? displays.map((d, i) => members[i].unit + ' | ' + d.description).join('\n')
    : displays[0]?.description || describeHost(host);
  return { windows, host, description };
}

/** Window identity and target host are independent. Never put a conversation ID in the result. */
function describeWindow(input: BindingDisplayInput): RoleBindingDisplay {
  const { sub, member, thisWindowConvId, localNodeId, localHostId, isThinClient } = input;
  const ephemeral = sub.routeMode === 'ephemeral' || member?.windowMode === 'ephemeral';
  // A stale conversation in a snapshot must not pin an automatic or unbound window.
  const detached = ephemeral || input.status === 'unbound';
  const resolved = resolveRoleHostInternal({
    ...input,
    sub: detached && !member ? { ...sub, windowBound: false } : sub,
    member: detached && member ? { ...member, windowBound: false } : member,
  });
  const host: RoleBindingHostDisplay = {
    label: resolved.display.label,
    source: resolved.display.source,
    offline: resolved.display.offline,
    availability: resolved.availability.state,
    runtimeUnavailable: resolved.availability.runtimeUnavailable,
    lastHeartbeatAt: resolved.availability.lastHeartbeatAt,
  };
  if (sub.routeMode === 'active-pane' || sub.routeMode === 'notify-only') {
    const mode = sub.routeMode === 'active-pane' ? '当前侧栏认领' : '仅桌面通知';
    return { windows: [], host, description: mode + ' | ' + describeHost(host) };
  }

  const boundNodeId = (member?.boundNodeId || sub.boundNodeId || '').trim();
  const boundHostId = (member?.boundHostId || sub.boundHostId || '').trim();
  const currentNodeId = localNodeId?.trim() || input.centerNodeId?.trim();
  const bound = member
    ? isMemberWindowBound({ conversationId: member.conversationId || '', windowBound: member.windowBound })
    : isRoleWindowBound(sub);
  let kind: WindowBindingKind;
  if (ephemeral) {
    kind = 'ephemeral';
  } else if (!bound || input.status === 'unbound') {
    kind = 'unbound';
  } else if (boundNodeId && currentNodeId && boundNodeId !== currentNodeId) {
    kind = 'remote';
  } else {
    const here = isBoundToLocalWindow({
      conversationId: (member ?? sub).conversationId,
      boundNodeId,
      boundHostId,
      hostId: member?.hostId || sub.hostId,
    }, thisWindowConvId, localNodeId, isThinClient, localHostId);
    kind = here ? 'this' : 'other';
  }
  const details = [windowDescriptions[kind], describeHost(host)];
  if (kind === 'remote') {
    if (boundNodeId && boundNodeId !== host.label) details.push('节点 ' + boundNodeId);
    if (boundHostId && boundHostId !== host.label) details.push('窗口宿主 ' + boundHostId);
  }
  return { windows: [kind], host, description: details.join(' | ') };
}

export function safeConversationTitle(conversationId: string, titles?: Record<string, string>): string {
  const id = conversationId.trim();
  if (!id) return '';
  const raw = titles?.[id] ?? titles?.[conversationId];
  const title = typeof raw === 'string' ? raw.trim() : '';
  return title && !title.includes(id) ? title : '';
}

export function safeConversationShortId(conversationId: string): string {
  const id = conversationId.trim();
  return id.length > 8 ? id.slice(0, 8) : '';
}

export function formatBoundWindowLabel(
  conversationId: string,
  titles?: Record<string, string>,
  style: 'paren' | 'pipe' = 'paren'
): string {
  const id = conversationId.trim();
  if (!id) return '';
  const title = safeConversationTitle(id, titles);
  const shortId = safeConversationShortId(id);
  if (title) {
    if (!shortId) return title;
    return style === 'pipe' ? `${title} | 窗口 ${shortId}` : `${title} (${shortId})`;
  }
  return shortId ? `窗口 ${shortId}` : '固定窗口';
}

export function bindingWindowTitle(conversationId: string, titles: Record<string, string>): string {
  const id = conversationId.trim();
  if (!id) return '固定窗口（远端节点）';
  return safeConversationTitle(id, titles) || safeConversationShortId(id) || '固定窗口';
}
