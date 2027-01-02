import { createHash } from 'node:crypto';
import { normalizeHandleArray, normalizeRepoSlug, ROLES } from './config.mjs';
import { stripMarkdownCodeRegions, stripMarkdownCodeRegionsStrict } from './factory-protocol-markdown.mjs';
import { canCrossStageTakeOver, promoteConfirmedTakeoverRecords } from './lease-takeover.mjs';
import { buildScopeId, parseScopeKey, resolveSubscriptionScopeKey } from './scope-key.mjs';
import {
  assertEphemeralSpecialistTransition,
  assertEphemeralSpecialistValid,
  normalizeSpecialistConfig,
} from './ephemeral-specialist.mjs';

export { stripMarkdownCodeRegions };

export const LEASE_RE = /<!--\s*factory:lease\s*(\{[\s\S]*?\})\s*-->/g;
export const WAKE_RE =
  /<!--\s*wake:([a-zA-Z0-9_-]+):([a-zA-Z0-9_.:-]+)(?:\s+from=([^\s>]+))?\s*-->/gi;
export const HUMAN_OVERRIDE_RE = /<!--\s*factory:human-override\s*-->/i;

export const PRIORITY_ORDER = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export const STAGE_LABELS = [
  'stage:spec',
  'stage:plan',
  'stage:sensor',
  'stage:work',
  'stage:judge',
  'stage:human-gate',
  'stage:merge-queue',
  'stage:blocked',
  'stage:done',
];

/**
 * 23 standard Factory v3 GitHub labels (stage, priority, track, mode, root-cause, guard).
 * Strictly zero U+00B7 and zero private/customer identifiers.
 */
export const STANDARD_FACTORY_LABELS = [
  // Stages (9)
  { name: 'stage:spec', color: '0EA5E9', description: 'Factory stage: 需求澄清与规格确认 (Control)' },
  { name: 'stage:plan', color: '6366F1', description: 'Factory stage: 任务拆解与优先级评估 (Planner)' },
  { name: 'stage:sensor', color: 'F59E0B', description: 'Factory stage: 验收测试先行编写 (Sensor)' },
  { name: 'stage:work', color: '10B981', description: 'Factory stage: 隔离分支编码实现 (Worker Pool)' },
  { name: 'stage:judge', color: '8B5CF6', description: 'Factory stage: 独立异构验收审查 (Judge)' },
  { name: 'stage:human-gate', color: 'E11D48', description: 'Factory stage: 等待人工审批确认 (Control)' },
  { name: 'stage:merge-queue', color: '14B8A6', description: 'Factory stage: 排队等待合并进主干 (Control)' },
  { name: 'stage:blocked', color: 'DC2626', description: 'Factory stage: 执行阻塞待介入 (Control)' },
  { name: 'stage:done', color: '16A34A', description: 'Factory stage: 已验收闭环归档' },

  // Priorities (4)
  { name: 'P0', color: 'B91C1C', description: '紧急阻断级任务，优先调度' },
  { name: 'P1', color: 'EA580C', description: '高优先级任务' },
  { name: 'P2', color: '0284C7', description: '标准优先级任务' },
  { name: 'P3', color: '64748B', description: '低优先级或延后优化项' },

  // Tracks (2)
  { name: 'track:fast', color: '22C55E', description: '快速通道: 小改动/低风险直接实施并验证' },
  { name: 'track:full', color: '2563EB', description: '完整通道: 按 Spec/Plan/Sensor/Work/Judge 全流程执行' },

  // Modes (2)
  { name: 'mode:best-of-2', color: 'C026D3', description: '双 Coder 异构并行竞优模式' },
  { name: 'best-of-2:winner', color: 'A21CAF', description: 'Best-of-2 优胜方案已选定' },

  // Root-cause / RSI (5)
  { name: 'rc:spec', color: 'FB7185', description: '返工归因: 需求口径或规格不明确' },
  { name: 'rc:split', color: 'F472B6', description: '返工归因: 任务拆分粒度或边界问题' },
  { name: 'rc:ui', color: 'E879F9', description: '返工归因: 界面交互或视觉走查问题' },
  { name: 'rc:code', color: 'F97316', description: '返工归因: 代码实现或逻辑缺陷' },
  { name: 'rc:ci-ops', color: '94A3B8', description: '返工归因: 构建、环境或 CI 运维问题' },

  // Pause guard (1)
  { name: '叫停', color: '991B1B', description: '人工紧急叫停，暂停一切自动派发' },
];

const STANDARD_LABELS_BY_LOWER = new Map(
  STANDARD_FACTORY_LABELS.map((l) => [l.name.toLowerCase(), l])
);

function sanitizeHexColor(rawColor) {
  const clean = String(rawColor || '').trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(clean) ? clean.toUpperCase() : '';
}

/**
 * Infer default color and description for a workflow label while respecting explicit overrides.
 */
export function inferDefaultLabelSpec(rawLabel) {
  const isObj = rawLabel && typeof rawLabel === 'object' && !Array.isArray(rawLabel);
  const name = String(isObj ? rawLabel.name : rawLabel || '').trim();
  if (!name) return null;

  const std = STANDARD_LABELS_BY_LOWER.get(name.toLowerCase()) || null;
  const lower = name.toLowerCase();
  const explicitColor = isObj ? sanitizeHexColor(rawLabel.color) : '';
  const explicitDesc = isObj ? String(rawLabel.description || '').trim() : '';

  let defaultColor = '6366F1';
  let defaultDesc = 'Factory workflow label';

  if (std) {
    defaultColor = std.color;
    defaultDesc = std.description;
  } else if (lower.startsWith('stage:')) {
    defaultColor = '0EA5E9';
    defaultDesc = 'Factory custom stage label';
  } else if (lower.startsWith('rc:')) {
    defaultColor = 'F97316';
    defaultDesc = 'Factory root-cause label';
  } else if (lower.startsWith('track:')) {
    defaultColor = '2563EB';
    defaultDesc = 'Factory track label';
  } else if (lower.startsWith('mode:')) {
    defaultColor = 'C026D3';
    defaultDesc = 'Factory mode label';
  } else if (lower.startsWith('cap:')) {
    defaultColor = '14B8A6';
    defaultDesc = 'Factory capability label';
  } else if (lower.startsWith('risk:')) {
    defaultColor = 'DC2626';
    defaultDesc = 'Factory risk label';
  } else if (lower === 'p0') {
    defaultColor = 'B91C1C';
  } else if (lower === 'p1') {
    defaultColor = 'EA580C';
  } else if (lower === 'p2') {
    defaultColor = '0284C7';
  } else if (lower === 'p3') {
    defaultColor = '64748B';
  }

  return {
    name,
    color: explicitColor || defaultColor,
    description: (explicitDesc || defaultDesc).slice(0, 100),
    hasExplicitMeta: Boolean(explicitColor || explicitDesc),
  };
}

/**
 * Collect deduplicated desired GitHub labels for a repository across factory/config.json and subscriptions.
 */
export function collectDesiredLabelsForRepo({
  subscriptions = [],
  factoryConfig = null,
  extraLabels = [],
  includeStandard = false,
} = {}) {
  const byLower = new Map();

  const registerEntry = (raw, { priority = false } = {}) => {
    const spec = inferDefaultLabelSpec(raw);
    if (!spec) return;
    const key = spec.name.toLowerCase();
    const existing = byLower.get(key);
    if (!existing) {
      byLower.set(key, spec);
      return;
    }
    if (priority && spec.hasExplicitMeta) {
      byLower.set(key, {
        name: existing.name,
        color: spec.color || existing.color,
        description: spec.description || existing.description,
        hasExplicitMeta: true,
      });
    } else if (!existing.hasExplicitMeta && spec.hasExplicitMeta) {
      byLower.set(key, {
        ...existing,
        color: spec.color,
        description: spec.description,
        hasExplicitMeta: true,
      });
    }
  };

  if (Array.isArray(factoryConfig?.labels)) {
    for (const item of factoryConfig.labels) {
      registerEntry(item, { priority: true });
    }
  }
  if (includeStandard) {
    for (const std of STANDARD_FACTORY_LABELS) {
      registerEntry(std);
    }
  }
  if (Array.isArray(factoryConfig?.stages)) {
    for (const stage of factoryConfig.stages) {
      registerEntry(stage);
    }
  }

  const customRoles = [
    ...(Array.isArray(factoryConfig?.units?.customRoles) ? factoryConfig.units.customRoles : []),
    ...(Array.isArray(factoryConfig?.customRoles) ? factoryConfig.customRoles : []),
  ];
  for (const cr of customRoles) {
    if (!cr || typeof cr !== 'object' || cr.enabled === false) continue;
    const rules = cr.rules && typeof cr.rules === 'object' ? cr.rules : cr;
    for (const arr of [rules.allLabels, rules.anyLabels, rules.excludeLabels]) {
      if (!Array.isArray(arr)) continue;
      for (const name of arr) registerEntry(name);
    }
  }

  for (const sub of Array.isArray(subscriptions) ? subscriptions : []) {
    if (!sub || sub.enabled === false) continue;
    const rules = sub.rules || {};
    for (const arr of [rules.allLabels, rules.anyLabels, rules.excludeLabels]) {
      if (!Array.isArray(arr)) continue;
      for (const name of arr) registerEntry(name);
    }
  }

  for (const item of Array.isArray(extraLabels) ? extraLabels : []) {
    registerEntry(item);
  }

  return Array.from(byLower.values()).map(({ name, color, description }) => ({
    name,
    color,
    description,
  }));
}

function stableSortValue(val) {
  if (Array.isArray(val)) return val.map(stableSortValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) {
        out[k] = stableSortValue(val[k]);
      }
    }
    return out;
  }
  return val;
}

/**
 * Compute deterministic SHA-256 hash of a factory/config.json document for drift detection.
 */
export function computeFactoryConfigHash(factoryConfig) {
  if (!factoryConfig || typeof factoryConfig !== 'object') return '';
  const canonical = JSON.stringify(stableSortValue(factoryConfig));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function normalizeLabels(rawLabels = []) {
  const list = typeof rawLabels === 'string' ? (() => { try { return JSON.parse(rawLabels); } catch { return []; } })() : rawLabels;
  return (Array.isArray(list) ? list : [])
    .map((l) => (typeof l === 'string' ? l : l?.name || ''))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseLeaseRecords(events = []) {
  const records = [];
  for (const ev of events) {
    const rawBody = typeof ev === 'string' ? ev : ev?.body || '';
    if (!rawBody) continue;
    const body = stripMarkdownCodeRegions(rawBody);
    for (const match of body.matchAll(LEASE_RE)) {
      try {
        const obj = JSON.parse(match[1]);
        records.push({
          ...obj,
          slot: String(obj.slot || 'default'),
          commentId: ev?.commentId || ev?.id || ev?.event_uid || null,
          createdAt: ev?.created_at_iso || ev?.created_at || obj.acquiredAt || null,
          githubUser: ev?.author_login || ev?.user?.login || null,
        });
      } catch {
        // Ignore malformed lease tags
      }
    }
  }
  return records;
}

/**
 * Resolve currently active lease per slot using exact Factory v3 CAS semantics:
 * - First active non-expired claim wins the slot;
 * - Renewal with same nonce + unit refreshes expiration;
 * - Explicit release/expired record clears the slot only on strict nonce match (or when slot is empty).
 */
export function getActiveLeasesBySlot(events = [], nowMs = Date.now(), opts = null) {
  const bySlot = {};
  const supersededNonces = new Set();
  const takeoverCtx = opts?.takeoverCtx || null;
  const records = promoteConfirmedTakeoverRecords(parseLeaseRecords(events), takeoverCtx);

  for (const r of records) {
    const slot = r.slot || 'default';
    const current = bySlot[slot] || null;

    if (r.status === 'released' || r.status === 'expired') {
      const nonceMatches = Boolean(current?.nonce && r.nonce && r.nonce === current.nonce);
      if (!current || nonceMatches) delete bySlot[slot];
      continue;
    }

    if (r.status === 'active') {
      if (r.nonce && supersededNonces.has(`${slot}\0${r.nonce}`)) continue;
      const expMs = Date.parse(r.expiresAt || '');
      const expired = !Number.isFinite(expMs) || expMs <= nowMs;
      if (expired) {
        const acqMs = Date.parse(r.acquiredAt || r.createdAt || '');
        const evalMs = Number.isFinite(acqMs) ? acqMs : expMs - 1;
        if (current?.nonce && r.nonce && current.nonce === r.nonce) delete bySlot[slot];
        else if (takeoverCtx && current && Number.isFinite(expMs) && evalMs < expMs && canCrossStageTakeOver(current, r, takeoverCtx, evalMs)) {
          if (current.nonce) supersededNonces.add(`${slot}\0${current.nonce}`);
          delete bySlot[slot];
        }
        continue;
      }
      if (!current || (current.nonce && r.nonce && current.nonce === r.nonce && current.unit === r.unit)) {
        bySlot[slot] = r;
      } else if (canCrossStageTakeOver(current, r, takeoverCtx, nowMs)) {
        if (current.nonce) supersededNonces.add(`${slot}\0${current.nonce}`);
        bySlot[slot] = r;
      }
    }
  }

  return bySlot;
}

export function getExpiredLeases(events = [], nowMs = Date.now()) {
  const records = parseLeaseRecords(events);
  const releasedAfterIndex = new Set();
  for (let i = 0; i < records.length; i += 1) {
    const ri = records[i];
    if (ri.status !== 'active') continue;
    const riSlot = ri.slot || 'default';
    for (let j = i + 1; j < records.length; j += 1) {
      const rj = records[j];
      if (rj.status !== 'released' && rj.status !== 'expired') continue;
      if ((rj.slot || 'default') !== riSlot) continue;
      if (ri.nonce && rj.nonce === ri.nonce) {
        releasedAfterIndex.add(i);
        break;
      }
    }
  }

  const holderBySlot = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    const slot = r.slot || 'default';
    const holder = holderBySlot.get(slot) || null;

    if (r.status === 'released' || r.status === 'expired') {
      const nonceMatches = Boolean(holder?.nonce && r.nonce && r.nonce === holder.nonce);
      if (holder && nonceMatches) {
        holderBySlot.delete(slot);
      }
      continue;
    }

    if (r.status !== 'active') continue;

    if (!holder) {
      holderBySlot.set(slot, r);
      continue;
    }

    if (holder.nonce && r.nonce === holder.nonce && (!holder.unit || !r.unit || holder.unit === r.unit)) {
      holderBySlot.set(slot, r);
      continue;
    }

    const holderExpMs = Date.parse(holder.expiresAt || '');
    const acqMs = Date.parse(r.acquiredAt || r.createdAt || '');
    const rExpMs = Date.parse(r.expiresAt || '');
    const holderExpiredAtAcq =
      !Number.isFinite(holderExpMs) ||
      (Number.isFinite(acqMs) && acqMs >= holderExpMs);
    // Only fall back to wall-clock takeover when event acquisition time is missing
    // and this active claim was never explicitly released/expired as a CAS backoff.
    const fallbackTakeover =
      !Number.isFinite(acqMs) &&
      !releasedAfterIndex.has(i) &&
      Number.isFinite(holderExpMs) &&
      holderExpMs <= nowMs &&
      Number.isFinite(rExpMs) &&
      rExpMs > nowMs;
    if (holderExpiredAtAcq || fallbackTakeover) {
      holderBySlot.set(slot, r);
    }
  }

  const expired = [];
  for (const [slot, r] of holderBySlot.entries()) {
    if (r.status !== 'active') continue;
    const expMs = Date.parse(r.expiresAt || '');
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push({ slot, ...r });
    }
  }
  return expired;
}

export function parseWakeMarkers(text = '') {
  const markers = [];
  const raw = stripMarkdownCodeRegionsStrict(text, { stripBlockquotes: true });
  if (!raw) return markers;
  for (const m of raw.matchAll(WAKE_RE)) {
    const delivery = String(m[2] || '').trim();
    if (!delivery || /^\.+$/.test(delivery) || delivery.includes('..')) continue;
    markers.push({
      agentId: String(m[1] || '').toLowerCase(),
      delivery,
      fromUnit: String(m[3] || '').trim(),
      raw: m[0],
    });
  }
  return markers;
}

export function hasHumanOverride(text = '') {
  return HUMAN_OVERRIDE_RE.test(stripMarkdownCodeRegions(text));
}

export function extractHumanOverrides(events = []) {
  const out = [];
  for (const ev of events) {
    const body = String(ev?.body || '');
    if (!hasHumanOverride(body)) continue;
    const cleaned = body
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    out.push({
      eventUid: ev?.event_uid || String(ev?.id || ''),
      authorLogin: ev?.author_login || ev?.user?.login || 'human',
      createdAtIso: ev?.created_at_iso || ev?.created_at || '',
      excerpt: cleaned.slice(0, 320),
    });
  }
  return out;
}

export function extractItemSignals(item, events = [], nowMs = Date.now(), opts = null) {
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  const stage = labels.find((l) => STAGE_LABELS.includes(l)) || labels.find((l) => l.startsWith('stage:')) || '';
  const priority =
    labels.find((l) => Object.prototype.hasOwnProperty.call(PRIORITY_ORDER, l)) || '';
  const priorityRank = priority ? PRIORITY_ORDER[priority] : 99;
  const track = labels.find((l) => l.startsWith('track:')) || '';
  const isBestOf2 = labels.includes('mode:best-of-2');
  const hasWinner = labels.includes('best-of-2:winner');
  const isHighRisk = labels.includes('risk:high');
  const requiredCaps = labels.filter((l) => l.startsWith('cap:'));
  const rcLabels = labels.filter((l) => l.startsWith('rc:'));
  const activeLeases = getActiveLeasesBySlot(events, nowMs, opts);
  const expiredLeases = getExpiredLeases(events, nowMs);
  const humanOverrides = extractHumanOverrides(events);

  return {
    labels,
    stage,
    priority,
    priorityRank,
    track,
    isBestOf2,
    hasWinner,
    isHighRisk,
    requiredCaps,
    rcLabels,
    activeLeases,
    expiredLeases,
    hasHumanOverride: humanOverrides.length > 0,
    humanOverrides,
  };
}

function detectIdentityMode(units = {}) {
  const logins = new Set();
  if (units.control?.github) logins.add(String(units.control.github).toLowerCase());
  if (units.planner?.github) logins.add(String(units.planner.github).toLowerCase());
  if (units.sensor?.github) logins.add(String(units.sensor.github).toLowerCase());
  for (const w of units.workers || []) {
    if (w?.github) logins.add(String(w.github).toLowerCase());
  }
  for (const j of units.judges || []) {
    if (j?.github) logins.add(String(j.github).toLowerCase());
  }
  if (logins.size <= 1) return { mode: 'single-account', logins: [...logins] };
  return { mode: 'multi-account', logins: [...logins] };
}

function findExistingSub(existingSubscriptions = [], repo, id, role) {
  return (
    existingSubscriptions.find((s) => s.repo === repo && s.id === id) ||
    existingSubscriptions.find((s) => s.repo === repo && s.role === role) ||
    null
  );
}

function mergeTerritoryRules(rawRole, prevSub) {
  const rawRules = rawRole?.rules && typeof rawRole.rules === 'object' ? rawRole.rules : {};
  const hasExplicitAssignees = Array.isArray(rawRules.assignees);
  const assignees = normalizeHandleArray(
    hasExplicitAssignees ? rawRules.assignees : prevSub?.rules?.assignees || []
  );
  const explicitUnassigned = rawRules.unassignedOnly;
  const unassignedOnly =
    explicitUnassigned !== undefined
      ? Boolean(explicitUnassigned)
      : Boolean(prevSub?.rules?.unassignedOnly);
  const explicitClaimReadback = rawRules.claimReadback;
  const claimReadback =
    typeof explicitClaimReadback === 'boolean'
      ? explicitClaimReadback
      : typeof prevSub?.rules?.claimReadback === 'boolean'
        ? prevSub.rules.claimReadback
        : undefined;
  const rawMaxRework = rawRules.maxRework ?? rawRole?.maxRework ?? prevSub?.rules?.maxRework;
  const parsedMaxRework = Number(rawMaxRework);
  const hasMaxRework =
    rawMaxRework !== undefined &&
    rawMaxRework !== null &&
    rawMaxRework !== '' &&
    Number.isInteger(parsedMaxRework) &&
    parsedMaxRework > 0;
  return {
    assignees,
    unassignedOnly,
    ...(typeof claimReadback === 'boolean' ? { claimReadback } : {}),
    ...(hasMaxRework ? { maxRework: parsedMaxRework } : {}),
  };
}

/**
 * Convert a Factory v3 `factory/config.json` document into clean Role & Worker Pool subscriptions,
 * preserving already-bound conversationIds and model overrides on re-import.
 */
export function parseFactoryConfigToSubscriptions(
  factoryConfig,
  { repo = '', scopeKey = '', localPath = '', existingSubscriptions = [] } = {}
) {
  const parsedScope = scopeKey ? parseScopeKey(scopeKey) : null;
  const resolvedRepo = normalizeRepoSlug(repo || parsedScope?.repo || factoryConfig?.repo);
  if (!resolvedRepo) {
    throw new Error('Cannot determine owner/repo from factory/config.json or argument');
  }
  const units = factoryConfig?.units || {};
  const identityInfo = detectIdentityMode(units);
  const allowSelfWakeMarkers = identityInfo.mode === 'single-account';
  const useScopedId = Boolean(
    parsedScope && (parsedScope.gitHost !== 'github.com' || !parsedScope.isDefaultAccount)
  );
  const repoSlugKey = useScopedId
    ? buildScopeId(parsedScope.scopeKey)
    : resolvedRepo.replace('/', '__');
  const existingForRepo = existingSubscriptions.filter((s) =>
    parsedScope ? resolveSubscriptionScopeKey(s) === parsedScope.scopeKey : s.repo === resolvedRepo
  );

  const built = [];

  // 1. Control
  {
    const canonicalId = `sub:${repoSlugKey}:control`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, canonicalId, 'control');
    const id = prev?.id || canonicalId;
    built.push({
      id,
      repo: resolvedRepo,
      name: 'Control',
      description: '项目总控：负责需求澄清、阻塞排查、人工审批卡点与合并队列。建议绑定到你的常驻总控对话窗口。',
      unit: units.control?.id || 'Control',
      role: 'control',
      enabled: true,
      routeMode: prev?.routeMode || 'per-role',
      conversationId: prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || 1,
      model: prev?.model || 'pro',
      fallbackModels: prev?.fallbackModels?.length ? prev.fallbackModels : ['flash'],
      playbookPath: prev?.playbookPath || 'factory/playbooks/control.md',
      promptTemplate: prev?.promptTemplate || '',
      cooldownSec: 15,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: [],
        anyLabels: ['stage:spec', 'stage:human-gate', 'stage:blocked', 'stage:merge-queue'],
        excludeLabels: ['叫停'],
        wakeAgentIds: ['control'],
        watchMentions: [],
        allowSelfWakeMarkers,
        respectLeases: false,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(units.control, prev),
      },
      poolMembers: [],
      nodeId: units.control?.nodeId ?? prev?.nodeId ?? '',
      hostId: units.control?.hostId ?? prev?.hostId ?? '',
      ...(prev?.humanChannel ? { humanChannel: prev.humanChannel } : {}),
    });
  }

  // 2. Planner
  if (units.planner) {
    const canonicalId = `sub:${repoSlugKey}:planner`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, canonicalId, 'planner');
    const id = prev?.id || canonicalId;
    built.push({
      id,
      repo: resolvedRepo,
      name: 'Planner',
      description: '需求拆分师：将需求拆解为边界清晰的开发切片，补齐 P0-P3 优先级与验收标准。推荐按任务自动新开窗口（免绑定）。',
      unit: units.planner?.id || 'Planner',
      role: 'planner',
      enabled: true,
      routeMode: prev?.routeMode || 'ephemeral',
      conversationId: prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || 1,
      model: prev?.model || 'pro',
      fallbackModels: prev?.fallbackModels?.length ? prev.fallbackModels : ['flash'],
      playbookPath: prev?.playbookPath || 'factory/playbooks/planner.md',
      promptTemplate: prev?.promptTemplate || '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:plan'],
        anyLabels: [],
        excludeLabels: ['stage:blocked', '叫停'],
        wakeAgentIds: ['planner'],
        watchMentions: [],
        allowSelfWakeMarkers,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(units.planner, prev),
      },
      poolMembers: [],
      nodeId: units.planner?.nodeId ?? prev?.nodeId ?? '',
      hostId: units.planner?.hostId ?? prev?.hostId ?? '',
    });
  }

  // 3. Sensor
  if (units.sensor) {
    const canonicalId = `sub:${repoSlugKey}:sensor`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, canonicalId, 'sensor');
    const id = prev?.id || canonicalId;
    built.push({
      id,
      repo: resolvedRepo,
      name: 'Sensor',
      description: '测试先行守卫：在业务开发前先编写红灯自动化验收测试，防止实现跑偏。推荐按任务自动新开窗口（免绑定）。',
      unit: units.sensor?.id || 'Sensor',
      role: 'sensor',
      enabled: true,
      routeMode: prev?.routeMode || 'ephemeral',
      conversationId: prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || 1,
      model: prev?.model || 'pro',
      fallbackModels: prev?.fallbackModels?.length ? prev.fallbackModels : ['flash'],
      playbookPath: prev?.playbookPath || 'factory/playbooks/sensor.md',
      promptTemplate: prev?.promptTemplate || '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:sensor'],
        anyLabels: [],
        excludeLabels: ['stage:blocked', '叫停'],
        wakeAgentIds: ['sensor'],
        watchMentions: [],
        allowSelfWakeMarkers,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(units.sensor, prev),
      },
      poolMembers: [],
      nodeId: units.sensor?.nodeId ?? prev?.nodeId ?? '',
      hostId: units.sensor?.hostId ?? prev?.hostId ?? '',
    });
  }

  // 4. Worker Pool
  {
    const canonicalId = `sub:${repoSlugKey}:worker-pool`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, canonicalId, 'worker');
    const id = prev?.id || canonicalId;
    const prevMembersById = new Map(
      (prev?.poolMembers || []).map((m) => [m.memberId.toLowerCase(), m])
    );
    const workers = Array.isArray(units.workers) && units.workers.length > 0
      ? units.workers
      : [{ id: 'Worker-A', modelFamily: 'gemini', capabilities: ['fullstack'] }];

    const poolMembers = workers.map((w, i) => {
      const unitId = String(w.id || `Worker-${i + 1}`);
      const memberId = unitId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      const prevMem =
        prevMembersById.get(memberId) ||
        prevMembersById.get(unitId.toLowerCase()) ||
        null;
      return {
        memberId,
        unit: unitId,
        windowMode: prevMem?.conversationId ? 'bound' : prevMem?.windowMode || 'ephemeral',
        conversationId: prevMem?.conversationId || '',
        model: prevMem?.model || 'inherit',
        fallbackModels: prevMem?.fallbackModels || ['flash'],
        modelFamily: String(w.modelFamily || ''),
        capabilities: Array.isArray(w.capabilities) ? w.capabilities : [],
        maxConcurrent: prevMem?.maxConcurrent || 1,
        enabled: prevMem ? prevMem.enabled !== false : true,
        nodeId: w.nodeId ?? prevMem?.nodeId ?? '',
        hostId: w.hostId ?? prevMem?.hostId ?? '',
      };
    });

    built.push({
      id,
      repo: resolvedRepo,
      name: 'Worker Pool',
      description: '编码执行池：自动选空闲 Coder 抢锁、开独立 worktree 编码提 PR；Best-of-2 自动派发异构双 Coder 并行出双方案。支持免绑定自动新开或绑定常驻 Coder 窗口。',
      unit: 'Worker',
      role: 'worker',
      enabled: true,
      routeMode: prev?.routeMode || 'pool',
      conversationId: prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || 1,
      model: prev?.model || 'inherit',
      fallbackModels: prev?.fallbackModels?.length ? prev.fallbackModels : ['flash'],
      playbookPath: prev?.playbookPath || 'factory/playbooks/worker.md',
      promptTemplate: prev?.promptTemplate || '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        anyLabels: [],
        excludeLabels: ['stage:blocked', '叫停'],
        wakeAgentIds: ['worker'],
        watchMentions: [],
        allowSelfWakeMarkers,
        respectLeases: true,
        bestOf2Enabled: true,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(units.workerPool, prev),
      },
      poolMembers,
      nodeId: units.workerPool?.nodeId ?? prev?.nodeId ?? '',
      hostId: units.workerPool?.hostId ?? prev?.hostId ?? '',
    });
  }

  // 5. Judge
  if (Array.isArray(units.judges) && units.judges.length > 0) {
    const canonicalId = `sub:${repoSlugKey}:judge`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, canonicalId, 'judge');
    const id = prev?.id || canonicalId;
    const judges = units.judges;
    const isPool = judges.length > 1;
    const prevMembersById = new Map(
      (prev?.poolMembers || []).map((m) => [m.memberId.toLowerCase(), m])
    );

    built.push({
      id,
      repo: resolvedRepo,
      name: isPool ? 'Judge Pool' : judges[0]?.id || 'Judge',
      description: '独立异构裁判：PR 通过 CI 后独立核验代码、测试与截图，通过即推进合并队列，不通过自动打回返工。推荐按任务自动新开窗口（免绑定）。',
      unit: judges[0]?.id || 'Judge',
      role: 'judge',
      enabled: true,
      routeMode: prev?.routeMode || (isPool ? 'pool' : 'ephemeral'),
      conversationId: prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || 1,
      model: prev?.model || 'pro',
      fallbackModels: prev?.fallbackModels?.length ? prev.fallbackModels : ['flash'],
      playbookPath: prev?.playbookPath || 'factory/playbooks/judge.md',
      promptTemplate: prev?.promptTemplate || '',
      cooldownSec: 15,
      rules: {
        itemKinds: ['issue', 'pr'],
        allLabels: ['stage:judge'],
        anyLabels: [],
        excludeLabels: ['stage:blocked', '叫停'],
        wakeAgentIds: ['judge'],
        watchMentions: [],
        allowSelfWakeMarkers,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(judges[0], prev),
      },
      poolMembers: isPool
        ? judges.map((j, i) => {
            const unitId = String(j.id || `Judge-${i + 1}`);
            const memberId = unitId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
            const prevMem = prevMembersById.get(memberId) || null;
            return {
              memberId,
              unit: unitId,
              windowMode: prevMem?.conversationId ? 'bound' : prevMem?.windowMode || 'ephemeral',
              conversationId: prevMem?.conversationId || '',
              model: prevMem?.model || 'pro',
              fallbackModels: prevMem?.fallbackModels || ['flash'],
              modelFamily: String(j.modelFamily || ''),
              capabilities: Array.isArray(j.capabilities) ? j.capabilities : [],
              maxConcurrent: prevMem?.maxConcurrent || 1,
              enabled: prevMem ? prevMem.enabled !== false : true,
              nodeId: j.nodeId ?? prevMem?.nodeId ?? '',
              hostId: j.hostId ?? prevMem?.hostId ?? '',
            };
          })
        : [],
      nodeId: (!isPool ? judges[0]?.nodeId : undefined) ?? prev?.nodeId ?? '',
      hostId: (!isPool ? judges[0]?.hostId : undefined) ?? prev?.hostId ?? '',
    });
  }

  // 6. Custom Roles (optional extension in factory/config.json: customRoles and/or units.customRoles)
  const rawCustomRoles = [
    ...(Array.isArray(units?.customRoles) ? units.customRoles : []),
    ...(Array.isArray(factoryConfig?.customRoles) ? factoryConfig.customRoles : []),
  ];
  const usedSubIds = new Set(built.map((s) => s.id));
  let customRoleCount = 0;

  for (const cr of rawCustomRoles) {
    if (!cr || typeof cr !== 'object') continue;
    const unit = String(cr.unit || cr.id || cr.name || '').trim();
    if (!unit) continue;

    const rawId = String(cr.id || '').trim();
    const slug = (rawId || unit)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || `role-${customRoleCount + 1}`;
    let id = rawId.startsWith('sub:') ? rawId : `sub:${repoSlugKey}:custom-${slug}`;
    if (usedSubIds.has(id)) {
      let suffix = 2;
      while (usedSubIds.has(`${id}-${suffix}`)) {
        suffix += 1;
      }
      id = `${id}-${suffix}`;
    }
    usedSubIds.add(id);
    customRoleCount += 1;

    const roleCandidate = String(cr.role || 'custom').trim().toLowerCase();
    const role = roleCandidate !== 'control' && ROLES.includes(roleCandidate) ? roleCandidate : 'custom';
    const prev =
      existingForRepo.find((s) => s.id === id) ||
      existingForRepo.find(
        (s) => s.role === role && s.unit.toLowerCase() === unit.toLowerCase()
      ) ||
      null;
    const { lifecycle } = assertEphemeralSpecialistTransition(prev, cr);
    if (lifecycle === 'ephemeral') {
      assertEphemeralSpecialistValid({ ...cr, lifecycle });
    }

    const rawRules = cr.rules && typeof cr.rules === 'object' ? cr.rules : {};
    const normalizeList = (arr) =>
      Array.isArray(arr)
        ? Array.from(new Set(arr.map((v) => String(v || '').trim()).filter(Boolean)))
        : [];
    const rawMembers = Array.isArray(cr.poolMembers) ? cr.poolMembers : [];
    const prevMembersById = new Map(
      (prev?.poolMembers || []).map((m) => [m.memberId.toLowerCase(), m])
    );
    const poolMembers = rawMembers.map((m, i) => {
      const mUnit = String(m?.unit || m?.id || `${unit}-${i + 1}`).trim();
      const memberId = String(m?.memberId || mUnit)
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-');
      const prevMem = prevMembersById.get(memberId) || null;
      return {
        memberId: memberId || `member-${i + 1}`,
        unit: mUnit,
        windowMode: prevMem?.conversationId
          ? 'bound'
          : prevMem?.windowMode || (m?.windowMode === 'bound' ? 'bound' : 'ephemeral'),
        conversationId: prevMem?.conversationId || String(m?.conversationId || '').trim(),
        model: prevMem?.model || String(m?.model || cr.model || 'inherit').trim() || 'inherit',
        fallbackModels: prevMem?.fallbackModels?.length
          ? prevMem.fallbackModels
          : normalizeList(m?.fallbackModels || cr.fallbackModels || ['flash']),
        modelFamily: String(m?.modelFamily || ''),
        capabilities: normalizeList(m?.capabilities),
        maxConcurrent: prevMem?.maxConcurrent || Number(m?.maxConcurrent) || 1,
        enabled: prevMem ? prevMem.enabled !== false : m?.enabled !== false,
        nodeId: m?.nodeId ?? prevMem?.nodeId ?? '',
        hostId: m?.hostId ?? prevMem?.hostId ?? '',
      };
    });

    const defaultRouteMode = poolMembers.length > 0 ? 'pool' : 'ephemeral';
    const wakeFallback = [unit.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')].filter(Boolean);
    const allLabels = normalizeList(rawRules.allLabels ?? cr.allLabels);
    const anyLabels = normalizeList(rawRules.anyLabels ?? cr.anyLabels);
    const excludeLabels = normalizeList(
      rawRules.excludeLabels ?? cr.excludeLabels ?? ['stage:blocked', '叫停']
    );
    const itemKinds = normalizeList(rawRules.itemKinds ?? cr.itemKinds).filter(
      (k) => k === 'issue' || k === 'pr'
    );
    const wakeAgentIds = normalizeList(
      rawRules.wakeAgentIds ?? cr.wakeAgentIds ?? wakeFallback
    ).map((x) => x.toLowerCase());
    const watchMentions = normalizeList(rawRules.watchMentions ?? cr.watchMentions).map((x) =>
      x.replace(/^@+/, '').toLowerCase()
    );

    built.push({
      id,
      repo: resolvedRepo,
      name: String(cr.name || unit).trim(),
      description: String(cr.description || '').trim(),
      unit,
      role,
      enabled: cr.enabled !== false,
      routeMode:
        lifecycle === 'ephemeral'
          ? 'ephemeral'
          : prev?.routeMode || String(cr.routeMode || defaultRouteMode),
      conversationId: lifecycle === 'ephemeral' ? '' : prev?.conversationId || '',
      maxConcurrent: prev?.maxConcurrent || Number(cr.maxConcurrent) || 1,
      model: prev?.model || String(cr.model || 'inherit').trim() || 'inherit',
      fallbackModels: prev?.fallbackModels?.length
        ? prev.fallbackModels
        : normalizeList(cr.fallbackModels).length
          ? normalizeList(cr.fallbackModels)
          : ['flash'],
      playbookPath: prev?.playbookPath || String(cr.playbookPath || '').trim(),
      promptTemplate: prev?.promptTemplate || String(cr.promptTemplate || '').trim(),
      cooldownSec: Math.max(0, Math.min(3600, Number(cr.cooldownSec ?? 20))),
      rules: {
        itemKinds: itemKinds.length > 0 ? itemKinds : ['issue'],
        matchAllOpen: Boolean(rawRules.matchAllOpen ?? cr.matchAllOpen),
        allLabels,
        anyLabels,
        excludeLabels,
        wakeAgentIds,
        watchMentions,
        allowSelfWakeMarkers:
          (rawRules.allowSelfWakeMarkers ?? cr.allowSelfWakeMarkers) !== false
            ? allowSelfWakeMarkers
            : false,
        respectLeases: (rawRules.respectLeases ?? cr.respectLeases) !== false,
        bestOf2Enabled: Boolean(rawRules.bestOf2Enabled),
        bestOf2Slots: normalizeList(rawRules.bestOf2Slots).length
          ? normalizeList(rawRules.bestOf2Slots)
          : ['candidate-a', 'candidate-b'],
        ...mergeTerritoryRules(cr, prev),
      },
      poolMembers: lifecycle === 'ephemeral' ? [] : poolMembers,
      nodeId: cr.nodeId ?? prev?.nodeId ?? '',
      hostId: cr.hostId ?? prev?.hostId ?? '',
      ...(lifecycle === 'ephemeral'
        ? {
            lifecycle: 'ephemeral',
            specialist: normalizeSpecialistConfig(cr.specialist ?? prev?.specialist),
          }
        : {}),
    });
  }

  const declaredLabels = collectDesiredLabelsForRepo({
    subscriptions: built,
    factoryConfig,
  });
  const configHash = computeFactoryConfigHash(factoryConfig);

  return {
    repo: {
      id: `repo:${resolvedRepo}`,
      repo: resolvedRepo,
      alias: resolvedRepo.split('/')[1] || resolvedRepo,
      localPath: localPath || '',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers,
      ...(typeof factoryConfig?.strictPriorityBarrier === 'boolean'
        ? { strictPriorityBarrier: factoryConfig.strictPriorityBarrier }
        : {}),
    },
    identityMode: identityInfo.mode,
    githubLogins: identityInfo.logins,
    subscriptions: built,
    customRoleCount,
    declaredLabels,
    configHash,
  };
}
