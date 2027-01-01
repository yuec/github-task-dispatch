export type ApprovalMode = 'strict' | 'balanced' | 'risk-only' | 'full-auto';

export type SingleAccountReason =
  | ''
  | 'no_judge_account'
  | 'shared_worker_judge_account'
  | 'single_global_account';

export interface RepoApprovalStateView {
  approvalMode: ApprovalMode;
  allowSingleAccount: boolean;
  isSingleAccountRepo: boolean;
  singleAccountReason: SingleAccountReason;
  hardFloorItems: string[];
}

export interface ApprovalModeMeta {
  value: ApprovalMode;
  label: string;
  badgeText: string;
  badgeVariant: 'secondary' | 'outline' | 'info' | 'warning';
  summary: string;
}

export const APPROVAL_MODE_OPTIONS: ApprovalModeMeta[] = [
  {
    value: 'strict',
    label: '严格审批',
    badgeText: 'strict',
    badgeVariant: 'secondary',
    summary: '全部 PR 须经人工在 GitHub 评论 <!-- gtd:approved --> 后才可入队合入，常规任务亦不自动合入。',
  },
  {
    value: 'balanced',
    label: '平衡模式',
    badgeText: 'balanced',
    badgeVariant: 'outline',
    summary: '低风险 PR 仍需人工确认合入（无需 <!-- gtd:approved -->），高风险与受控目录强制人工审批。',
  },
  {
    value: 'risk-only',
    label: '仅高风险审批（默认）',
    badgeText: 'risk-only',
    badgeVariant: 'info',
    summary: '低风险 PR 经 Judge 验绿后自动合入，高风险及受控目录保持人工审批门禁。',
  },
  {
    value: 'full-auto',
    label: '全自动模式（保留安全底线）',
    badgeText: '全自动模式',
    badgeVariant: 'warning',
    summary: '非安全底线受控路径经 Judge 验绿后自动合入，永久安全底线始终强制人工审批。',
  },
];

export const DEFAULT_HARD_FLOOR_ITEMS: string[] = [
  'DB 与迁移：src/shared/db/schema.mjs、migrations.mjs、migration-*.mjs',
  '凭证与渠道安全：secret-store.mjs、outgoing-files.mjs、control-contract.mjs、human-gate-suppression.mjs',
  '账号、作用域与审批守卫：approval-mode.mjs、github-accounts.mjs、scope-key.mjs、repo.mjs、repos.mjs',
  '集群配对、TLS 与 Control 鉴权投影：pairing/identity/epoch-guard/peer-revoke/scope-mapping/envelope/target-binding、control/server/tls-pin/scopes-check/state-projection/peer-routes/repo-routes',
  '合并门禁、配置与宿主入口：merge-queue-gates.mjs、cli/merge-queue.mjs、auto-merge-queue.mjs、config.mjs、daemon.mjs、mcp-server.mjs、bin/dispatch.mjs',
  '依赖、插件清单与规则技能：package.json、package-lock.json、plugin/mcp_config/hooks.json、rules/agents.md、factory/、.github/workflows/、skills/、scripts/*',
  '结构性拦截：.. 路径遍历、PR 文件列表截断 (>= 3000)、强推与不可逆删除',
];

export function resolveUiApprovalMode(raw?: string): ApprovalMode {
  if (raw === 'strict' || raw === 'balanced' || raw === 'risk-only' || raw === 'full-auto') {
    return raw;
  }
  return 'risk-only';
}

export function getApprovalModeMeta(mode: ApprovalMode): ApprovalModeMeta {
  return (
    APPROVAL_MODE_OPTIONS.find((item) => item.value === mode) || APPROVAL_MODE_OPTIONS[2]
  );
}

export function getSingleAccountReasonText(reason: SingleAccountReason | string): string {
  if (reason === 'shared_worker_judge_account') {
    return 'Worker 与 Judge 共用同一 GitHub 账号';
  }
  if (reason === 'single_global_account') {
    return '仅配置了单个全局 GitHub 账号';
  }
  if (reason === 'no_judge_account') {
    return '尚未配置独立 Judge GitHub 账号';
  }
  return '当前处于单账号模式';
}
