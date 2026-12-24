import { createHash } from 'node:crypto';
import { normalizeLabels, PRIORITY_ORDER } from './factory-protocol.mjs';
import { resolveScopedGithubAccountStrict } from './github-accounts.mjs';

export const MISSING_PROJECT_SCOPE_HINT = 'gh auth refresh -s project';
export const BOARD_VIEW_HINT = '默认 Table 视图如需按列查看请在 GitHub 网页切换为 Board';
export const PROJECT_SYNC_STATE_KV = 'github_project_sync_state';
export const DEFAULT_PROJECT_SCOPE_BACKOFF_MS = 15 * 60_000;
export const DEFAULT_PROJECT_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
export const DEFAULT_PROJECT_ERROR_BACKOFF_MS = 60_000;

/**
 * Factory v3 9-column status mapping (single source of truth stays in GitHub stage:* labels).
 */
export const STAGE_TO_STATUS_MAP = Object.freeze({
  'stage:spec': 'Spec',
  'stage:plan': 'Plan',
  'stage:sensor': 'Sensor',
  'stage:work': 'Work',
  'stage:judge': 'Judge',
  'stage:human-gate': 'Human Gate',
  'stage:merge-queue': 'Merge Queue',
  'stage:done': 'Done',
  'stage:blocked': 'Blocked',
});

export const SIMPLE_STAGE_TO_STATUS_MAP = Object.freeze({
  'stage:spec': 'Todo',
  'stage:plan': 'Todo',
  'stage:sensor': 'In Progress',
  'stage:work': 'In Progress',
  'stage:judge': 'Review',
  'stage:human-gate': 'Review',
  'stage:merge-queue': 'Review',
  'stage:done': 'Done',
  'stage:blocked': 'Todo',
});

export const FACTORY_V3_STATUS_COLUMNS = Object.freeze([
  { name: 'Spec', color: 'BLUE', description: '需求澄清与规格确认' },
  { name: 'Plan', color: 'PURPLE', description: '任务拆解与优先级评估' },
  { name: 'Sensor', color: 'YELLOW', description: '验收测试先行编写' },
  { name: 'Work', color: 'GREEN', description: '隔离分支编码实现' },
  { name: 'Judge', color: 'PINK', description: '独立异构验收审查' },
  { name: 'Human Gate', color: 'ORANGE', description: '等待人工审批确认' },
  { name: 'Merge Queue', color: 'BLUE', description: '排队等待合并进主干' },
  { name: 'Done', color: 'GREEN', description: '已验收闭环归档' },
  { name: 'Blocked', color: 'RED', description: '执行阻塞待介入' },
]);

export const SIMPLE_STATUS_COLUMNS = Object.freeze([
  { name: 'Todo', color: 'GRAY', description: '待处理任务' },
  { name: 'In Progress', color: 'YELLOW', description: '开发中' },
  { name: 'Review', color: 'PURPLE', description: '审查中' },
  { name: 'Done', color: 'GREEN', description: '已完成' },
]);

export const PRIORITY_COLUMNS = Object.freeze([
  { name: 'P0', color: 'RED', description: '紧急阻断级任务' },
  { name: 'P1', color: 'ORANGE', description: '高优先级任务' },
  { name: 'P2', color: 'BLUE', description: '标准优先级任务' },
  { name: 'P3', color: 'GRAY', description: '低优先级或延后优化项' },
]);

export function redactSensitiveText(raw = '') {
  return String(raw || '')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(xox[a-zA-Z]-[A-Za-z0-9-]{6,}|xapp-[A-Za-z0-9-]{6,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1[REDACTED_TOKEN]')
    .replace(/((?:token|password|secret)\s*[:=]\s*)[^\s"',;]+/gi, '$1[REDACTED_TOKEN]');
}

export function isMissingProjectScopeError(message = '') {
  const text = String(message || '');
  return (
    /missing_project_scope/i.test(text) ||
    /missing required scopes.*project/i.test(text) ||
    /INSUFFICIENT_SCOPES/i.test(text) ||
    /not been granted.*project/i.test(text) ||
    /requires?.*(?:read:)?project.*scope/i.test(text) ||
    /gh auth refresh -s (?:read:)?project/i.test(text)
  );
}

export function isGithubRateLimitError(errOrMsg = '') {
  const status = Number(errOrMsg?.status || errOrMsg?.statusCode || 0);
  if (status === 429) return true;
  const text =
    typeof errOrMsg === 'string'
      ? errOrMsg
      : `${errOrMsg?.stderr || ''}\n${errOrMsg?.message || ''}\n${errOrMsg?.stdout || ''}`;
  return /\b429\b|too many requests|secondary rate limit|rate limit(?: exceeded)?|RATE_LIMITED|abuse detection|wait a few minutes before you try again/i.test(
    text
  );
}

export function parseRetryAfterMs(errOrMsg = '') {
  const text =
    typeof errOrMsg === 'string'
      ? errOrMsg
      : `${errOrMsg?.stderr || ''}\n${errOrMsg?.message || ''}\n${errOrMsg?.stdout || ''}`;
  const match = text.match(/retry[-_ ]after\s*[:=]\s*(\d+)/i);
  if (!match) return 0;
  const sec = Number(match[1]);
  if (!Number.isFinite(sec) || sec <= 0) return 0;
  return Math.max(1000, Math.min(60 * 60_000, Math.round(sec * 1000)));
}

export function extractItemStage(item = {}) {
  const direct = String(item?.stage || '').trim();
  if (direct) return direct;
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  return (
    labels.find((l) => Object.prototype.hasOwnProperty.call(STAGE_TO_STATUS_MAP, l)) ||
    labels.find((l) => l.startsWith('stage:')) ||
    ''
  );
}

export function normalizeProjectMode(mode = '') {
  return String(mode || '').trim().toLowerCase() === 'simple' ? 'simple' : 'factory-v3';
}

export function getStatusColumnsForMode(mode = 'factory-v3') {
  return normalizeProjectMode(mode) === 'simple'
    ? SIMPLE_STATUS_COLUMNS
    : FACTORY_V3_STATUS_COLUMNS;
}

export function resolveProjectStatusForItem(item = {}, mode = 'factory-v3') {
  const normalizedMode = normalizeProjectMode(mode);
  const state = String(item?.state || '').trim().toLowerCase();
  const isMerged = Boolean(item?.is_merged || item?.merged_at || item?.pull_request?.merged_at);
  const stage = extractItemStage(item);

  if (state === 'closed' || isMerged || stage === 'stage:done') {
    return 'Done';
  }

  if (normalizedMode === 'simple') {
    if (stage && Object.prototype.hasOwnProperty.call(SIMPLE_STAGE_TO_STATUS_MAP, stage)) {
      return SIMPLE_STAGE_TO_STATUS_MAP[stage];
    }
    const kind = item?.kind === 'pr' || item?.pull_request ? 'pr' : 'issue';
    if (kind === 'pr') return 'Review';
    const leases = item?.active_leases;
    if (leases && typeof leases === 'object' && Object.keys(leases).length > 0) {
      return 'In Progress';
    }
    return 'Todo';
  }

  if (stage && Object.prototype.hasOwnProperty.call(STAGE_TO_STATUS_MAP, stage)) {
    return STAGE_TO_STATUS_MAP[stage];
  }
  return 'Spec';
}

export function resolveProjectPriorityForItem(item = {}) {
  const direct = String(item?.priority || '').trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, direct)) {
    return direct;
  }
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  for (const label of labels) {
    const upper = label.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, upper)) {
      return upper;
    }
  }
  return '';
}

export function computeProjectMirrorHash(item = {}, project = {}) {
  const payload = {
    projectId: String(project?.projectId || '').trim(),
    mode: normalizeProjectMode(project?.mode || 'factory-v3'),
    stage: extractItemStage(item),
    priority: resolveProjectPriorityForItem(item),
    state: String(item?.state || 'open').trim().toLowerCase() || 'open',
    isMerged: Boolean(item?.is_merged || item?.merged_at || item?.pull_request?.merged_at),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function pickProjectGhOpts(opts = {}) {
  return {
    ...(opts.accountId ? { accountId: opts.accountId } : {}),
    ...(opts.resolvedEnv ? { resolvedEnv: opts.resolvedEnv } : {}),
    ...(opts.cfg ? { cfg: opts.cfg } : {}),
    ...(opts.configPath ? { configPath: opts.configPath } : {}),
    ...(opts.secretsPath ? { secretsPath: opts.secretsPath } : {}),
  };
}

export function resolveProjectGhOpts(opts = {}, repo = null) {
  const base = pickProjectGhOpts(opts);
  if (base.resolvedEnv || base.accountId) return base;
  if (base.cfg && repo) {
    const scoped = resolveScopedGithubAccountStrict(base.cfg, { repo });
    if (scoped?.id) return { ...base, accountId: scoped.id };
  }
  if (repo && typeof repo === 'object' && String(repo.githubAccountId || '').trim()) {
    return { ...base, accountId: String(repo.githubAccountId).trim() };
  }
  return base;
}

export function parseJsonSafe(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function splitScopeTokens(raw = '') {
  return String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.replace(/^['"]+|['"]+$/g, '').trim())
    .filter(Boolean);
}

export function parseAuthStatusOutput(rawText = '') {
  const parsed = parseJsonSafe(rawText);
  if (parsed && typeof parsed === 'object' && parsed.hosts && typeof parsed.hosts === 'object') {
    const allAccounts = [];
    for (const hostEntries of Object.values(parsed.hosts)) {
      if (Array.isArray(hostEntries)) {
        for (const entry of hostEntries) {
          if (entry && typeof entry === 'object') allAccounts.push(entry);
        }
      }
    }
    const activeAccounts = allAccounts.filter((a) => a.active);
    const chosen = activeAccounts.length > 0 ? activeAccounts : allAccounts;
    const scopes = Array.from(
      new Set(chosen.flatMap((a) => splitScopeTokens(a.scopes || '')))
    );
    const login = String(chosen.find((a) => a.login)?.login || '').trim();
    const authenticated = chosen.some((a) => a.state === 'success' || Boolean(a.login));
    return { parsedJson: true, authenticated, login, scopes };
  }

  const text = String(rawText || '');
  const scopeMatches = [];
  for (const m of text.matchAll(/(?:Token\s+)?scopes:\s*([^\r\n]+)/gi)) {
    scopeMatches.push(...splitScopeTokens(m[1]));
  }
  const scopes = Array.from(new Set(scopeMatches));
  const loginMatch = text.match(/Logged in to [^\s]+ account ([^\s(]+)/i);
  const login = loginMatch ? String(loginMatch[1]).trim() : '';
  const authenticated =
    scopes.length > 0 ||
    Boolean(login) ||
    /Logged in to /i.test(text);
  return { parsedJson: false, authenticated, login, scopes };
}

export function buildUpdateSingleSelectFieldQuery(desiredColumns, existingOptions = []) {
  const existingByName = new Map(
    (Array.isArray(existingOptions) ? existingOptions : [])
      .filter((o) => o && o.name)
      .map((o) => [String(o.name).trim().toLowerCase(), o])
  );

  const optionLiterals = desiredColumns.map((col) => {
    const prev = existingByName.get(col.name.toLowerCase());
    const parts = [];
    if (prev?.id) {
      parts.push(`id: ${JSON.stringify(String(prev.id))}`);
    }
    parts.push(`name: ${JSON.stringify(col.name)}`);
    parts.push(`color: ${col.color}`);
    parts.push(`description: ${JSON.stringify(col.description || '')}`);
    return `{ ${parts.join(', ')} }`;
  });

  return `mutation($fieldId: ID!, $name: String!) {
  updateProjectV2Field(input: {
    fieldId: $fieldId,
    name: $name,
    singleSelectOptions: [${optionLiterals.join(', ')}]
  }) {
    projectV2Field {
      ... on ProjectV2SingleSelectField {
        id
        name
        options {
          id
          name
        }
      }
    }
  }
}`;
}

export function extractOptionIdsMap(field, desiredColumns) {
  const options = Array.isArray(field?.options) ? field.options : [];
  const byLower = new Map(
    options
      .filter((o) => o?.id && o?.name)
      .map((o) => [String(o.name).trim().toLowerCase(), o])
  );
  const out = {};
  for (const col of desiredColumns) {
    const match = byLower.get(col.name.toLowerCase());
    if (match?.id) {
      out[col.name] = String(match.id);
    }
  }
  return out;
}

export function hasAllDesiredOptions(field, desiredColumns) {
  const existingNames = new Set(
    (Array.isArray(field?.options) ? field.options : [])
      .map((o) => String(o?.name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  return desiredColumns.every((col) => existingNames.has(col.name.toLowerCase()));
}
