import { normalizeLabels, PRIORITY_ORDER } from './factory-protocol.mjs';
import { parseScopeKey, resolveScopeComponents } from './scope-key.mjs';

const BARRIER_STAGES = new Set(['stage:work', 'stage:judge', 'stage:merge-queue']);
export const DAG_GATED_STAGES = new Set(['stage:plan', 'stage:sensor', 'stage:work']);
export const DAG_EXEMPT_ROLES = new Set(['control', 'judge']);

export function resolveItemStageValue(item) {
  const explicit = String(item?.stage || '').trim();
  if (explicit) return explicit;
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  return labels.find((l) => l.startsWith('stage:')) || '';
}

/**
 * Single source of truth for whether an item + role pair is subject to
 * native `blocked_by` / `cycle` DAG dependency gating.
 */
export function isDagDependencyGated({
  kind = '',
  stage = '',
  role = '',
  customTargetsStageWork = false,
} = {}) {
  const normalizedKind = String(kind || '').trim().toLowerCase();
  if (normalizedKind !== 'issue') return false;

  const normalizedRole = String(role || '').trim().toLowerCase();
  if (DAG_EXEMPT_ROLES.has(normalizedRole)) return false;

  const normalizedStage = String(stage || '').trim().toLowerCase();
  if (normalizedRole === 'worker') return true;
  if (normalizedRole === 'custom') {
    return normalizedStage === 'stage:work' && Boolean(customTargetsStageWork);
  }
  return DAG_GATED_STAGES.has(normalizedStage);
}

export function isItemClosedOrDone(item) {
  if (!item || typeof item !== 'object') return false;
  if (String(item.state || '').trim().toLowerCase() === 'closed') return true;
  const labels = normalizeLabels(item.labels ?? item.labels_json);
  const stage = resolveItemStageValue(item);
  return stage === 'stage:done' || labels.includes('stage:done');
}

export function resolveItemPriorityRankValue(item) {
  const rank = Number(item?.priority_rank);
  if (Number.isFinite(rank) && rank >= 0 && rank <= 99) return rank;
  const labels = normalizeLabels(item?.labels ?? item?.labels_json);
  for (const [p, r] of Object.entries(PRIORITY_ORDER)) {
    if (labels.includes(p)) return r;
  }
  return 99;
}

function buildItemLookup(repo, items = []) {
  const repoLower = String(repo || '').trim().toLowerCase();
  const byRepoNumber = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const itemRepo = String(item.repo || repo || '').trim().toLowerCase() || repoLower;
    const num = Number(item.number);
    if (!itemRepo || !Number.isInteger(num) || num <= 0) continue;
    byRepoNumber.set(`${itemRepo}#${num}`, item);
  }
  return byRepoNumber;
}

function isBlockerSatisfied(edge, itemByRepoNumber, fallbackRepo) {
  const bRepo = String(edge?.blocked_by_repo || fallbackRepo || '').trim();
  const bNum = Number(edge?.blocked_by_number);
  if (!Number.isInteger(bNum) || bNum <= 0) return true;

  const blockerItem =
    itemByRepoNumber.get(`${bRepo.toLowerCase()}#${bNum}`) ||
    (fallbackRepo ? itemByRepoNumber.get(`${String(fallbackRepo).toLowerCase()}#${bNum}`) : null);

  if (blockerItem) {
    return isItemClosedOrDone(blockerItem);
  }

  const state = String(edge?.blocked_by_state || 'open').trim().toLowerCase();
  const stage = String(edge?.blocked_by_stage || '').trim();
  return state === 'closed' || stage === 'stage:done';
}

function findStronglyConnectedComponents(nodes, adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  const sortedNodes = [...nodes].sort((a, b) => a - b);
  for (const v of sortedNodes) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }
  return sccs;
}

/**
 * Evaluate repository-level DAG readiness and cycle detection from cached repo items
 * and authoritative `issue_dependencies` edges.
 */
export function evaluateRepoDag(repo, items = [], dependencyRows = []) {
  const cleanRepo = String(repo || '').trim();
  const repoLower = cleanRepo.toLowerCase();
  const itemByRepoNumber = buildItemLookup(cleanRepo, items);

  const openBlockersByIssue = new Map();
  const adj = new Map();
  const graphNodes = new Set();

  for (const row of Array.isArray(dependencyRows) ? dependencyRows : []) {
    if (!row || typeof row !== 'object') continue;
    const rowRepoLower = String(row.repo || cleanRepo).trim().toLowerCase();
    if (repoLower && rowRepoLower !== repoLower) continue;

    const issueNum = Number(row.issue_number);
    const blockerNum = Number(row.blocked_by_number);
    if (!Number.isInteger(issueNum) || issueNum <= 0) continue;
    if (!Number.isInteger(blockerNum) || blockerNum <= 0) continue;

    const issueItem = itemByRepoNumber.get(`${rowRepoLower}#${issueNum}`) || null;
    if (issueItem && (issueItem.kind === 'pr' || isItemClosedOrDone(issueItem))) {
      continue;
    }

    if (isBlockerSatisfied(row, itemByRepoNumber, cleanRepo)) {
      continue;
    }

    const blockerRepo = String(row.blocked_by_repo || cleanRepo).trim() || cleanRepo;
    const blockerItem =
      itemByRepoNumber.get(`${blockerRepo.toLowerCase()}#${blockerNum}`) || null;

    const blockerRef = {
      repo: blockerRepo,
      number: blockerNum,
      title: String(blockerItem?.title || row.blocked_by_title || `#${blockerNum}`),
      state: String(blockerItem?.state || row.blocked_by_state || 'open').toLowerCase(),
      stage: String(
        (blockerItem ? resolveItemStageValue(blockerItem) : row.blocked_by_stage) || ''
      ).trim(),
      htmlUrl: String(
        blockerItem?.html_url ||
          row.blocked_by_html_url ||
          `https://github.com/${blockerRepo}/issues/${blockerNum}`
      ),
    };

    const existingList = openBlockersByIssue.get(issueNum) || [];
    if (!existingList.some((x) => x.repo.toLowerCase() === blockerRepo.toLowerCase() && x.number === blockerNum)) {
      existingList.push(blockerRef);
      openBlockersByIssue.set(issueNum, existingList);
    }

    // Same-repo open dependency edges form the local DAG checked for cycles
    if (blockerRepo.toLowerCase() === rowRepoLower) {
      if (!adj.has(issueNum)) adj.set(issueNum, []);
      if (!adj.get(issueNum).includes(blockerNum)) {
        adj.get(issueNum).push(blockerNum);
      }
      graphNodes.add(issueNum);
      graphNodes.add(blockerNum);
    }
  }

  const sccs = findStronglyConnectedComponents(graphNodes, adj);
  const cycleNodes = new Set();
  const cycles = [];

  for (const comp of sccs) {
    const isSelfLoop =
      comp.length === 1 && (adj.get(comp[0]) || []).includes(comp[0]);
    if (comp.length > 1 || isSelfLoop) {
      const sortedNums = [...comp].sort((a, b) => a - b);
      const compSet = new Set(sortedNums);
      const edges = [];
      for (const u of sortedNums) {
        const neighbors = [...(adj.get(u) || [])]
          .filter((v) => compSet.has(v))
          .sort((a, b) => a - b);
        for (const v of neighbors) {
          edges.push({ issue: u, blockedBy: v });
        }
      }
      for (const n of sortedNums) {
        cycleNodes.add(n);
      }
      cycles.push({
        signature: sortedNums.join(','),
        numbers: sortedNums,
        edges,
      });
    }
  }

  cycles.sort((a, b) => a.numbers[0] - b.numbers[0]);

  const metaByNumber = new Map();
  const allKnownNumbers = new Set([
    ...[...itemByRepoNumber.values()]
      .filter((it) => String(it.repo || cleanRepo).trim().toLowerCase() === repoLower)
      .map((it) => Number(it.number)),
    ...openBlockersByIssue.keys(),
  ]);

  let readyCount = 0;
  let blockedCount = 0;
  let cycleCount = 0;
  const blockedTasks = [];
  const cycleTasks = [];

  for (const num of [...allKnownNumbers].sort((a, b) => a - b)) {
    const item = itemByRepoNumber.get(`${repoLower}#${num}`) || null;
    const isNonIssueOrDone = Boolean(item && (item.kind === 'pr' || isItemClosedOrDone(item)));
    if (isNonIssueOrDone) {
      metaByNumber.set(num, {
        dependencyState: 'ready',
        blockedByOpen: [],
        cyclePeers: [],
      });
      continue;
    }

    const blockedByOpen = [...(openBlockersByIssue.get(num) || [])].sort(
      (a, b) => a.number - b.number
    );

    if (cycleNodes.has(num)) {
      const matchingCycle = cycles.find((c) => c.numbers.includes(num));
      const cyclePeers = (matchingCycle?.numbers || []).filter((n) => n !== num);
      const meta = {
        dependencyState: 'cycle',
        blockedByOpen,
        cyclePeers,
      };
      metaByNumber.set(num, meta);
      if (!item || item.state === 'open') {
        cycleCount += 1;
        cycleTasks.push({
          number: num,
          title: String(item?.title || `#${num}`),
          stage: item ? resolveItemStageValue(item) : '',
          dependencyState: 'cycle',
          blockedByOpen,
          cyclePeers,
        });
      }
    } else if (blockedByOpen.length > 0) {
      const meta = {
        dependencyState: 'blocked',
        blockedByOpen,
        cyclePeers: [],
      };
      metaByNumber.set(num, meta);
      if (!item || item.state === 'open') {
        blockedCount += 1;
        blockedTasks.push({
          number: num,
          title: String(item?.title || `#${num}`),
          stage: item ? resolveItemStageValue(item) : '',
          dependencyState: 'blocked',
          blockedByOpen,
        });
      }
    } else {
      metaByNumber.set(num, {
        dependencyState: 'ready',
        blockedByOpen: [],
        cyclePeers: [],
      });
      if (item && item.state === 'open' && item.kind !== 'pr') {
        readyCount += 1;
      }
    }
  }

  return {
    repo: cleanRepo,
    metaByNumber,
    cycles,
    summary: {
      readyCount,
      blockedCount,
      cycleCount,
      cycles,
      blockedTasks,
      cycleTasks,
    },
  };
}

function resolveDagScope(input, itemsHint = null, cfg = null) {
  if (input && typeof input === 'object') {
    const sc = resolveScopeComponents(input);
    if (sc) return sc;
  }
  const str = String(input || '').trim();
  if (str && parseScopeKey(str)) {
    const p = parseScopeKey(str);
    return { scopeKey: p.scopeKey, gitHost: p.gitHost, accountId: p.accountId, repo: p.repo };
  }
  const hintKey = Array.isArray(itemsHint)
    ? itemsHint.find((it) => it?.scope_key || it?.scopeKey)?.scope_key ||
      itemsHint.find((it) => it?.scopeKey)?.scopeKey ||
      ''
    : '';
  if (hintKey && parseScopeKey(hintKey)) {
    const p = parseScopeKey(hintKey);
    return { scopeKey: p.scopeKey, gitHost: p.gitHost, accountId: p.accountId, repo: p.repo };
  }
  if (cfg && str) {
    const matches = (cfg.repos || []).filter((r) => r.repo.toLowerCase() === str.toLowerCase());
    if (matches.length === 1) return resolveScopeComponents(matches[0]);
  }
  return str ? resolveScopeComponents({ repo: str }) : null;
}

/**
 * Load all relevant items + dependency rows for a repo scopeKey from DB and evaluate its DAG.
 */
export function evaluateRepoDagFromDb(db, repoOrScope, itemsHint = null) {
  const scope = resolveDagScope(repoOrScope, itemsHint);
  const cleanRepo = scope?.repo || String(repoOrScope || '').trim();
  const scopeKey = scope?.scopeKey || '';
  if (!db || !cleanRepo || !scopeKey) {
    return evaluateRepoDag(cleanRepo, Array.isArray(itemsHint) ? itemsHint : [], []);
  }

  const dependencyRows =
    typeof db.listIssueDependencies === 'function'
      ? db.listIssueDependencies({ scopeKey })
      : [];
  const baseItems = Array.isArray(itemsHint)
    ? [...itemsHint]
    : typeof db.listRepoItems === 'function'
      ? db.listRepoItems({ scopeKey, limit: 300 })
      : [];

  if (typeof db.getRepoItem === 'function' && dependencyRows.length > 0) {
    const presentKeys = new Set(
      baseItems.map((it) => `${String(it.scope_key || scopeKey)}#${Number(it.number)}`)
    );
    for (const row of dependencyRows) {
      const bScope = String(row.blocked_by_scope_key || scopeKey).trim() || scopeKey;
      const bNum = Number(row.blocked_by_number);
      const key = `${bScope}#${bNum}`;
      if (!presentKeys.has(key) && Number.isInteger(bNum) && bNum > 0) {
        const extra = db.getRepoItem(bScope, bNum);
        if (extra) {
          baseItems.push(extra);
          presentKeys.add(key);
        }
      }
    }
  }

  return evaluateRepoDag(cleanRepo, baseItems, dependencyRows);
}

/**
 * Attach readonly `dependencyState`, `blockedByOpen`, and `cyclePeers` fields to a list of task objects.
 */
export function attachDependencyStateToTasks(db, tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const byScope = new Map();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const sc = resolveDagScope(t)?.scopeKey || '';
    if (!sc) continue;
    const list = byScope.get(sc) || [];
    list.push(t);
    byScope.set(sc, list);
  }

  const dagByScope = new Map();
  for (const [scopeKey, scopeTasks] of byScope.entries()) {
    const fullRepoItems =
      db && typeof db.listRepoItems === 'function'
        ? db.listRepoItems({ scopeKey, limit: 500 })
        : scopeTasks;
    const mergedByNum = new Map();
    for (const item of fullRepoItems) {
      mergedByNum.set(Number(item.number), item);
    }
    for (const item of scopeTasks) {
      mergedByNum.set(Number(item.number), item);
    }
    dagByScope.set(
      scopeKey,
      evaluateRepoDagFromDb(db, scopeKey, Array.from(mergedByNum.values()))
    );
  }

  return tasks.map((t) => {
    const sc = resolveDagScope(t)?.scopeKey || '';
    const dag = sc ? dagByScope.get(sc) : null;
    const meta = dag?.metaByNumber?.get(Number(t?.number)) || {
      dependencyState: 'ready',
      blockedByOpen: [],
      cyclePeers: [],
    };
    return {
      ...t,
      dependencyState: meta.dependencyState,
      blockedByOpen: meta.blockedByOpen,
      ...(meta.cyclePeers?.length ? { cyclePeers: meta.cyclePeers } : {}),
    };
  });
}

export function resolveStrictPriorityBarrier(cfg, repoConfig = null) {
  if (typeof repoConfig?.strictPriorityBarrier === 'boolean') {
    return repoConfig.strictPriorityBarrier;
  }
  return Boolean(cfg?.strictPriorityBarrier);
}

/**
 * Compute the highest-priority (lowest numeric rank) active/in-flight task in
 * `stage:work` / `stage:judge` / `stage:merge-queue` for strictPriorityBarrier.
 */
export function computeStrictPriorityBarrierRank(
  items = [],
  metaByNumber = new Map(),
  activeOccupancyNumbers = new Set()
) {
  let minRank = null;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.state !== 'open') continue;
    const labels = normalizeLabels(item.labels ?? item.labels_json);
    const stage = resolveItemStageValue(item);
    if (!BARRIER_STAGES.has(stage)) continue;
    if (stage === 'stage:blocked' || labels.includes('stage:blocked') || labels.includes('叫停')) {
      continue;
    }

    const num = Number(item.number);
    if (stage === 'stage:work') {
      const depState = metaByNumber.get(num)?.dependencyState || 'ready';
      const isRunning =
        activeOccupancyNumbers.has(num) ||
        Object.keys(item.active_leases || {}).length > 0;
      // Dependency-blocked or cyclic items that are not running cannot progress,
      // so they must not deadlock lower-priority blockers from running.
      if (depState !== 'ready' && !isRunning) {
        continue;
      }
    }

    const rank = resolveItemPriorityRankValue(item);
    if (minRank === null || rank < minRank) {
      minRank = rank;
    }
  }
  return minRank;
}
