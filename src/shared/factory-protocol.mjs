import { normalizeRepoSlug } from './config.mjs';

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

export function normalizeLabels(rawLabels = []) {
  return (Array.isArray(rawLabels) ? rawLabels : [])
    .map((l) => (typeof l === 'string' ? l : l?.name || ''))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseLeaseRecords(events = []) {
  const records = [];
  for (const ev of events) {
    const body = typeof ev === 'string' ? ev : ev?.body || '';
    if (!body) continue;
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
 * - Explicit release/expired record clears the slot if nonce or unit matches (or active is empty).
 */
export function getActiveLeasesBySlot(events = [], nowMs = Date.now()) {
  const bySlot = {};
  const records = parseLeaseRecords(events);

  for (const r of records) {
    const slot = r.slot || 'default';
    const current = bySlot[slot] || null;

    if (r.status === 'released' || r.status === 'expired') {
      if (!current || !current.nonce || r.nonce === current.nonce || r.unit === current.unit) {
        delete bySlot[slot];
      }
      continue;
    }

    if (r.status === 'active') {
      const expMs = Date.parse(r.expiresAt || '');
      const expired = !Number.isFinite(expMs) || expMs <= nowMs;
      if (expired) {
        if (current && current.nonce === r.nonce) {
          delete bySlot[slot];
        }
        continue;
      }
      if (!current) {
        bySlot[slot] = r;
      } else if (current.nonce === r.nonce && current.unit === r.unit) {
        bySlot[slot] = r;
      }
    }
  }

  return bySlot;
}

export function getExpiredLeases(events = [], nowMs = Date.now()) {
  const lastBySlot = new Map();
  for (const r of parseLeaseRecords(events)) {
    lastBySlot.set(r.slot || 'default', r);
  }
  const expired = [];
  for (const [slot, r] of lastBySlot.entries()) {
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
  const raw = String(text || '');
  if (!raw) return markers;
  for (const m of raw.matchAll(WAKE_RE)) {
    markers.push({
      agentId: String(m[1] || '').toLowerCase(),
      delivery: String(m[2] || '').trim(),
      fromUnit: String(m[3] || '').trim(),
      raw: m[0],
    });
  }
  return markers;
}

export function hasHumanOverride(text = '') {
  return HUMAN_OVERRIDE_RE.test(String(text || ''));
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

export function extractItemSignals(item, events = [], nowMs = Date.now()) {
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
  const activeLeases = getActiveLeasesBySlot(events, nowMs);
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

/**
 * Convert a Factory v3 `factory/config.json` document into clean Role & Worker Pool subscriptions,
 * preserving already-bound conversationIds and model overrides on re-import.
 */
export function parseFactoryConfigToSubscriptions(
  factoryConfig,
  { repo = '', localPath = '', existingSubscriptions = [] } = {}
) {
  const resolvedRepo = normalizeRepoSlug(repo || factoryConfig?.repo);
  if (!resolvedRepo) {
    throw new Error('Cannot determine owner/repo from factory/config.json or argument');
  }
  const units = factoryConfig?.units || {};
  const identityInfo = detectIdentityMode(units);
  const allowSelfWakeMarkers = identityInfo.mode === 'single-account';
  const repoSlugKey = resolvedRepo.replace('/', '__');
  const existingForRepo = existingSubscriptions.filter((s) => s.repo === resolvedRepo);

  const built = [];

  // 1. Control
  {
    const id = `sub:${repoSlugKey}:control`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, id, 'control');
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
      },
      poolMembers: [],
      ...(prev?.humanChannel ? { humanChannel: prev.humanChannel } : {}),
    });
  }

  // 2. Planner
  if (units.planner) {
    const id = `sub:${repoSlugKey}:planner`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, id, 'planner');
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
      },
      poolMembers: [],
      ...(prev?.humanChannel ? { humanChannel: prev.humanChannel } : {}),
    });
  }

  // 3. Sensor
  if (units.sensor) {
    const id = `sub:${repoSlugKey}:sensor`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, id, 'sensor');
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
      },
      poolMembers: [],
      ...(prev?.humanChannel ? { humanChannel: prev.humanChannel } : {}),
    });
  }

  // 4. Worker Pool
  {
    const id = `sub:${repoSlugKey}:worker-pool`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, id, 'worker');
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
      },
      poolMembers,
    });
  }

  // 5. Judge
  if (Array.isArray(units.judges) && units.judges.length > 0) {
    const id = `sub:${repoSlugKey}:judge`;
    const prev = findExistingSub(existingForRepo, resolvedRepo, id, 'judge');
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
            };
          })
        : [],
    });
  }

  return {
    repo: {
      id: `repo:${resolvedRepo}`,
      repo: resolvedRepo,
      alias: resolvedRepo.split('/')[1] || resolvedRepo,
      localPath: localPath || '',
      enabled: true,
      factoryConfigPath: 'factory/config.json',
      allowSelfWakeMarkers,
    },
    identityMode: identityInfo.mode,
    githubLogins: identityInfo.logins,
    subscriptions: built,
  };
}
