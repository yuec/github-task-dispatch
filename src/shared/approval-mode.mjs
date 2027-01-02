import { normalizeRepoSlug, resolveScopeComponents } from './scope-key.mjs';

export const APPROVAL_MODES = ['strict', 'balanced', 'risk-only', 'full-auto'];
export const DEFAULT_APPROVAL_MODE = 'risk-only';

const HARD_FLOOR_PREFIXES = [
  'factory/',
  '.github/workflows/',
  'skills/',
];

const HARD_FLOOR_EXACT_PATHS = new Set([
  'package.json',
  'package-lock.json',
  'src/shared/db/schema.mjs',
  'src/shared/db/migrations.mjs',
  'src/shared/channels/secret-store.mjs',
  'src/shared/channels/outgoing-files.mjs',
  'src/shared/channels/control-contract.mjs',
  'src/shared/channels/engine/human-gate-suppression.mjs',
  'src/shared/github-accounts.mjs',
  'src/shared/scope-key.mjs',
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'rules/agents.md',
  'scripts/install-local.mjs',
  'scripts/install-preflight.mjs',
  'scripts/codex-plugin.mjs',
  'scripts/static-hygiene.mjs',
  'scripts/file-size-baseline.json',
  'bin/dispatch.mjs',
  'src/shared/factory-scaffold.mjs',
  'src/shared/merge-queue-gates.mjs',
  'src/cli/merge-queue.mjs',
  'src/cli/merge-queue-worktree.mjs',
  'src/shared/auto-merge-queue.mjs',
  'src/shared/config.mjs',
  'src/sidecar/daemon.mjs',
  // Explicitly added hard floor paths in #449 r3
  'src/shared/approval-mode.mjs',
  'src/server/actions/repo.mjs',
  'src/shared/operations/repos.mjs',
  'src/server/mcp-server.mjs',
  'src/shared/cluster/pairing.mjs',
  'src/shared/cluster/identity.mjs',
  'src/shared/cluster/epoch-guard.mjs',
  'src/shared/cluster/peer-revoke.mjs',
  'src/shared/cluster/scope-mapping.mjs',
  'src/shared/cluster/envelope.mjs',
  'src/shared/cluster/target-binding.mjs',
  'src/control/server.mjs',
  'src/control/tls-pin.mjs',
  'src/control/scopes-check.mjs',
  'src/control/state-projection.mjs',
  'src/control/peer-routes.mjs',
  'src/control/repo-routes.mjs',
]);

const DB_MIGRATION_FILE_RE = /^src\/shared\/db\/migration-[^/]+\.mjs$/;

const NON_FLOOR_CONTROLLED_PREFIXES = [
  'src/shared/hosts/',
  'src/shared/cluster/',
  'src/control/',
  'src/server/',
  'adapters/',
];

const POLICY_MATRIX = {
  strict: {
    mode: 'strict',
    autoMergeLowRisk: false,
    autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: true,
    escalateRoutineTasks: true,
  },
  balanced: {
    mode: 'balanced',
    autoMergeLowRisk: false,
    autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: false,
    escalateRoutineTasks: false,
  },
  'risk-only': {
    mode: 'risk-only',
    autoMergeLowRisk: true,
    autoMergeNonFloorControlled: false,
    requireHumanApprovedMarker: false,
    escalateRoutineTasks: false,
  },
  'full-auto': {
    mode: 'full-auto',
    autoMergeLowRisk: true,
    autoMergeNonFloorControlled: true,
    requireHumanApprovedMarker: false,
    escalateRoutineTasks: false,
  },
};

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function normalizeLogin(raw = '') {
  return String(raw || '').trim().replace(/^@+/, '').toLowerCase();
}

function normalizeRepoPath(rawPath) {
  const normalized = String(rawPath || '').trim().replaceAll('\\', '/');
  if (!normalized) return { empty: true, hasDotDot: false, lower: '' };
  const rawSegments = normalized.split('/');
  const hasDotDot = rawSegments.includes('..');
  const cleanSegments = rawSegments.filter((seg) => seg !== '' && seg !== '.');
  if (cleanSegments.length === 0) return { empty: true, hasDotDot, lower: '' };
  const rel = `${cleanSegments.join('/')}${normalized.endsWith('/') ? '/' : ''}`;
  return { empty: false, hasDotDot, lower: rel.toLowerCase() };
}

/**
 * Return true only when `rawMode` matches one of the 4 canonical approval modes.
 */
export function isValidApprovalMode(rawMode) {
  return typeof rawMode === 'string' && APPROVAL_MODES.includes(rawMode);
}

/**
 * Resolve `rawMode` to a valid approval mode, defaulting missing or invalid values to `risk-only`.
 */
export function resolveApprovalMode(rawMode) {
  return isValidApprovalMode(rawMode) ? rawMode : DEFAULT_APPROVAL_MODE;
}

/**
 * Normalize repository approval fields without emitting legacy `autoMergeQueue`.
 */
export function normalizeRepoApprovalFields(raw = {}) {
  return {
    approvalMode: resolveApprovalMode(raw?.approvalMode),
    ...(raw?.autoMergeAllowSingleAccount === true ? { autoMergeAllowSingleAccount: true } : {}),
  };
}

/**
 * Resolve effective enforcement flags for a repository's approval mode configuration.
 */
export function resolveRepoApprovalPolicy(repoConfig = {}) {
  const mode = resolveApprovalMode(repoConfig?.approvalMode);
  const base = POLICY_MATRIX[mode];
  return {
    ...base,
    allowSingleAccount: repoConfig?.autoMergeAllowSingleAccount === true,
  };
}

/**
 * Return true if `rawPath` hits the permanent hard safety floor (blocked even in `full-auto`).
 */
export function isHardFloorRepoPath(rawPath) {
  const { empty, hasDotDot, lower } = normalizeRepoPath(rawPath);
  if (empty) return false;
  if (hasDotDot) return true;
  if (HARD_FLOOR_EXACT_PATHS.has(lower) || DB_MIGRATION_FILE_RE.test(lower)) {
    return true;
  }
  return HARD_FLOOR_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Return true if `rawPath` is a non-floor controlled path (blocked below `full-auto`).
 */
export function isNonFloorControlledRepoPath(rawPath) {
  const { empty, lower } = normalizeRepoPath(rawPath);
  if (empty || isHardFloorRepoPath(rawPath)) return false;
  return NON_FLOOR_CONTROLLED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * Evaluate PR changed files against the two-tier controlled-path contract for `approvalMode`.
 */
export function evaluateHighRiskFilesForMode({ files, truncated, approvalMode = DEFAULT_APPROVAL_MODE } = {}) {
  const policy = resolveRepoApprovalPolicy({ approvalMode });
  if (truncated === true || !Array.isArray(files) || files.length >= 3000) {
    return fail('PR_FILES_TRUNCATED', 'PR changed file list is truncated or reached the 3000-file pagination ceiling');
  }
  const matchedFiles = [];
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.filename !== 'string' || normalizeRepoPath(entry.filename).empty) {
      return fail('INVALID_PR_FILES', `Invalid PR file entry at index ${i}: missing valid filename`);
    }
    if (entry.previous_filename != null && (typeof entry.previous_filename !== 'string' || normalizeRepoPath(entry.previous_filename).empty)) {
      return fail('INVALID_PR_FILES', `Invalid PR previous_filename at index ${i}`);
    }
    for (const filePath of [entry.filename, entry.previous_filename].filter(Boolean)) {
      if (isHardFloorRepoPath(filePath) || (!policy.autoMergeNonFloorControlled && isNonFloorControlledRepoPath(filePath))) {
        matchedFiles.push(String(filePath));
      }
    }
  }
  if (matchedFiles.length > 0) {
    return fail('HIGH_RISK_FILES_DETECTED', `PR touches controlled high-risk file(s): ${matchedFiles.join(', ')}`, { matchedFiles });
  }
  return { ok: true, checkedCount: files.length };
}

/**
 * Single source of truth summary lines for permanent hard-floor restrictions (no secrets or local paths).
 */
export function buildHardFloorSummaryLines() {
  return [
    'DB 与迁移：src/shared/db/schema.mjs、migrations.mjs、migration-*.mjs',
    '凭证与渠道安全：secret-store.mjs、outgoing-files.mjs、control-contract.mjs、human-gate-suppression.mjs',
    '账号、作用域与审批守卫：approval-mode.mjs、github-accounts.mjs、scope-key.mjs、repo.mjs、repos.mjs',
    '集群配对、TLS 与 Control 鉴权投影：pairing/identity/epoch-guard/peer-revoke/scope-mapping/envelope/target-binding、control/server/tls-pin/scopes-check/state-projection/peer-routes/repo-routes',
    '合并门禁、配置与宿主入口：merge-queue-gates.mjs、cli/merge-queue.mjs、auto-merge-queue.mjs、config.mjs、daemon.mjs、mcp-server.mjs、bin/dispatch.mjs',
    '依赖、插件清单与规则技能：package.json、package-lock.json、plugin/mcp_config/hooks.json、rules/agents.md、factory/、.github/workflows/、skills/、scripts/*',
    '结构性拦截：.. 路径遍历、PR 文件列表截断 (>= 3000)、强推与不可逆删除',
  ];
}

/**
 * Build concise (< 180 chars) actionable error text for AUTO_MERGE_SINGLE_ACCOUNT_BLOCKED.
 */
export function buildSingleAccountBlockedMessage(prNumber) {
  const prLabel = prNumber ? `PR #${prNumber} ` : '';
  return `${prLabel}当前为单账号自审，已拦截自动合入。请绑定独立 Judge 账号，或在仓库设置页勾选「允许单账号自审自动合入」。`;
}

/**
 * Enforce explicit secondary confirmation when transitioning a repository into `full-auto`.
 */
export function assertFullAutoTransitionConfirmed({ prevMode, nextMode, confirmFullAuto } = {}) {
  if (prevMode !== 'full-auto' && nextMode === 'full-auto' && confirmFullAuto !== true) {
    const err = new Error('Switching approvalMode to "full-auto" requires explicit confirmFullAuto: true');
    err.code = 'FULL_AUTO_CONFIRM_REQUIRED';
    throw err;
  }
}

function subscriptionHasLabel(sub, label) {
  const all = Array.isArray(sub?.rules?.allLabels) ? sub.rules.allLabels : [];
  const any = Array.isArray(sub?.rules?.anyLabels) ? sub.rules.anyLabels : [];
  return all.includes(label) || any.includes(label);
}

/**
 * Compute scopeKey-isolated Judge/Worker account separation and single-account status.
 */
export function resolveRepoAccountIsolation(cfg, { repoSlug = '', scopeKey = '' } = {}) {
  const cleanScopeKey = String(scopeKey || '').trim();
  const scopeParsedRepo = cleanScopeKey ? String(resolveScopeComponents({ scopeKey: cleanScopeKey })?.repo || '').trim().toLowerCase() : '';
  const cleanRepo = (normalizeRepoSlug(repoSlug || '') || String(repoSlug || '').trim()).toLowerCase() || scopeParsedRepo;

  const accounts = Array.isArray(cfg?.githubAccounts) ? cfg.githubAccounts : [];
  const accountsById = new Map(accounts.filter((a) => a && a.id).map((a) => [a.id, a]));
  const enabledAccountCount = accounts.filter((a) => a && a.id && a.enabled !== false).length;

  const repos = Array.isArray(cfg?.repos) ? cfg.repos : [];
  const repoConfig = cleanScopeKey
    ? repos.find((r) => r && (String(r.scopeKey || '').trim() || resolveScopeComponents(r)?.scopeKey || '') === cleanScopeKey)
    : repos.find((r) => r && (normalizeRepoSlug(r.repo || '') || String(r.repo || '').trim()).toLowerCase() === cleanRepo);

  const judgeLogins = new Set();
  const workerLogins = new Set();
  const addAccountLogin = (targetSet, accountId) => {
    const cleanId = String(accountId || '').trim();
    if (!cleanId) return;
    const acct = accountsById.get(cleanId);
    if (!acct || acct.enabled === false) return;
    const login = normalizeLogin(acct.login || '');
    if (login) targetSet.add(login);
  };

  for (const sub of Array.isArray(cfg?.subscriptions) ? cfg.subscriptions : []) {
    if (!sub || sub.enabled === false) continue;
    const subScopeKey = String(sub.scopeKey || '').trim();
    const subRepoLower = (normalizeRepoSlug(sub.repo || '') || String(sub.repo || '').trim()).toLowerCase();
    if (cleanScopeKey) {
      if (!subScopeKey || subScopeKey !== cleanScopeKey) continue;
    } else if (cleanRepo && subRepoLower !== cleanRepo) {
      continue;
    }

    const subRole = String(sub.role || '').trim().toLowerCase();
    const isJudge = subRole === 'judge' || (subRole === 'custom' && subscriptionHasLabel(sub, 'stage:judge'));
    const isWorker = subRole === 'worker' || (subRole === 'custom' && subscriptionHasLabel(sub, 'stage:work'));

    if (isJudge) {
      addAccountLogin(judgeLogins, sub.githubAccountId || repoConfig?.githubAccountId);
      for (const member of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (member && member.enabled !== false) addAccountLogin(judgeLogins, member.githubAccountId);
      }
    }
    if (isWorker) {
      addAccountLogin(workerLogins, sub.githubAccountId || repoConfig?.githubAccountId);
      for (const member of Array.isArray(sub.poolMembers) ? sub.poolMembers : []) {
        if (member && member.enabled !== false) addAccountLogin(workerLogins, member.githubAccountId);
      }
    }
  }

  const expectedJudgeLogins = [...judgeLogins];
  const expectedWorkerLogins = [...workerLogins];
  let singleSharedAccount = false;
  let multiAccountRequired = false;
  let isSingleAccountRepo = false;

  if (expectedWorkerLogins.length > 0) {
    singleSharedAccount = expectedWorkerLogins.every(
      (w) => expectedJudgeLogins.length === 1 && expectedJudgeLogins[0] === w
    );
    multiAccountRequired = !singleSharedAccount;
    isSingleAccountRepo = expectedJudgeLogins.length === 0 || singleSharedAccount;
  } else {
    multiAccountRequired = enabledAccountCount > 1;
    isSingleAccountRepo =
      expectedJudgeLogins.length === 0 ||
      (expectedJudgeLogins.length <= 1 && enabledAccountCount <= 1);
  }

  let singleAccountReason = '';
  if (expectedJudgeLogins.length === 0) {
    singleAccountReason = 'no_judge_account';
  } else if (singleSharedAccount) {
    singleAccountReason = 'shared_worker_judge_account';
  } else if (isSingleAccountRepo) {
    singleAccountReason = 'single_global_account';
  }

  return {
    expectedJudgeLogins,
    workerLogins: expectedWorkerLogins,
    enabledAccountCount,
    singleSharedAccount,
    multiAccountRequired,
    isSingleAccountRepo,
    singleAccountReason,
  };
}

/**
 * Build the sanitized approval state view for a single repository configuration.
 */
export function buildRepoApprovalState(cfg, repoConfig) {
  const scope = resolveScopeComponents(repoConfig);
  const scopeKey = String(repoConfig?.scopeKey || scope?.scopeKey || '').trim();
  const repoSlug = String(repoConfig?.repo || scope?.repo || '').trim();
  const policy = resolveRepoApprovalPolicy(repoConfig);
  const isolation = resolveRepoAccountIsolation(cfg, { repoSlug, scopeKey });
  return {
    approvalMode: policy.mode,
    allowSingleAccount: policy.allowSingleAccount,
    isSingleAccountRepo: isolation.isSingleAccountRepo,
    singleAccountReason: isolation.singleAccountReason,
    hardFloorItems: buildHardFloorSummaryLines(),
  };
}

/**
 * Project sanitized approval state views keyed by `scopeKey` (optionally filtered to `onlyScopeKey`).
 */
export function projectRepoApprovalStatesMap(cfg, onlyScopeKey = '') {
  const filterKey = String(onlyScopeKey || '').trim();
  const out = {};
  for (const repoConfig of Array.isArray(cfg?.repos) ? cfg.repos : []) {
    if (!repoConfig || typeof repoConfig !== 'object') continue;
    const scopeKey = String(repoConfig.scopeKey || resolveScopeComponents(repoConfig)?.scopeKey || '').trim();
    if (!scopeKey) continue;
    if (filterKey && scopeKey !== filterKey) continue;
    out[scopeKey] = buildRepoApprovalState(cfg, repoConfig);
  }
  return out;
}
