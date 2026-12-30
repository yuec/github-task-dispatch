import type { AgentRuntimeStatus } from '@/types';
import {
  isBoundToLocalWindow,
  isMemberWindowBound,
  isRoleWindowBound,
  resolveRoleHostDisplay,
  type ResolveRoleHostDisplayInput,
  type RoleHostDisplayResult,
} from '@/lib/binding-status';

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

export interface RoleBindingDisplay {
  windows: WindowBindingKind[];
  host: Pick<RoleHostDisplayResult, 'label' | 'source' | 'offline'>;
  description: string;
}

function describeHost({ source, label, offline }: RoleBindingDisplay['host']) {
  const text = source === 'bound' ? '绑定端侧 ' + label
    : source === 'explicit' ? '指定端侧 ' + label
    : source === 'center-default' ? '默认 Center（' + label + '），未指定固定端侧'
    : '未指定端侧';
  return offline ? text + ' | 目标离线' : text;
}

export function describeRoleBindingDisplay(input: BindingDisplayInput): RoleBindingDisplay {
  if (input.sub.routeMode !== 'pool' || input.member) return describeWindow(input);

  const members = (input.sub.poolMembers || []).filter(m => m.enabled !== false);
  const displays = members.map(member => describeWindow({ ...input, member }));
  const windows = [...new Set(displays.flatMap(d => d.windows))];
  const hosts = displays.map(d => d.host);
  // The same host name can come from pins and defaults. Only show a common
  // capsule when the enabled members agree on both source and availability.
  const first = hosts[0];
  const host: RoleBindingDisplay['host'] = first && hosts.some(h =>
    h.label !== first.label || h.source !== first.source || h.offline !== first.offline
  ) ? { label: '', source: 'none', offline: false } : first ?? resolveRoleHostDisplay(input);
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
  const host = resolveRoleHostDisplay({
    ...input,
    sub: detached && !member ? { ...sub, windowBound: false } : sub,
    member: detached && member ? { ...member, windowBound: false } : member,
  });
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
