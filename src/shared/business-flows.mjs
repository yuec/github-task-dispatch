import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const BUSINESS_FLOW_VERSION = 1;
export const FLOW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const FLOW_STATUSES = Object.freeze(['draft', 'confirmed']);
export const FLOW_NODE_TYPES = Object.freeze(['action', 'decision', 'wait', 'outcome']);
export const FLOW_IMPACT_CHANGES = Object.freeze(['add', 'modify', 'remove', 'conflict']);
export const FLOW_RECEIPT_STATES = Object.freeze(['verified', 'failed', 'stale', 'unverified']);

const MIDDLE_DOT = '\u00b7';
const GIT_EXEC_OPTS = (cwd, maxBuffer) => ({
  cwd,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  ...(maxBuffer ? { maxBuffer } : {}),
});
const nonEmptyStr = z.string().trim().min(1);
const receiptStatusEnum = z.enum(['passed', 'failed', 'skipped', 'unverified']);

export const flowScenarioSchema = z
  .object({ id: nonEmptyStr, title: nonEmptyStr, given: nonEmptyStr, when: nonEmptyStr, then: nonEmptyStr })
  .strict();

export const flowActorSchema = z.union([
  nonEmptyStr,
  z.object({ id: nonEmptyStr, label: nonEmptyStr.optional(), name: nonEmptyStr.optional(), description: nonEmptyStr.optional() }).strict(),
]);

export const flowNodeSchema = z
  .object({
    id: nonEmptyStr,
    type: z.enum(FLOW_NODE_TYPES),
    label: nonEmptyStr,
    actor: nonEmptyStr,
    description: nonEmptyStr.optional(),
    rules: z.array(nonEmptyStr).optional(),
    scenarios: z.array(flowScenarioSchema).optional(),
  })
  .strict();

export const flowEdgeSchema = z
  .object({ id: nonEmptyStr, from: nonEmptyStr, to: nonEmptyStr, condition: nonEmptyStr.optional() })
  .strict();

export const businessFlowSchema = z
  .object({
    version: z.literal(BUSINESS_FLOW_VERSION),
    id: z.string().trim().regex(FLOW_ID_RE, 'Flow id must match ^[a-z0-9][a-z0-9_-]{0,79}$'),
    title: nonEmptyStr,
    goal: nonEmptyStr,
    status: z.enum(FLOW_STATUSES),
    actors: z.array(flowActorSchema).min(1),
    nodes: z.array(flowNodeSchema).min(1),
    edges: z.array(flowEdgeSchema),
  })
  .strict();

const receiptEntryObjSchema = z
  .object({ status: receiptStatusEnum, durationMs: z.number().nonnegative().optional(), message: z.string().optional(), evidence: z.string().optional() })
  .strict();

const receiptArrayItemSchema = z
  .object({ id: nonEmptyStr.optional(), scenarioId: nonEmptyStr.optional(), status: receiptStatusEnum, durationMs: z.number().nonnegative().optional(), message: z.string().optional(), evidence: z.string().optional() })
  .strict()
  .refine((entry) => Boolean(entry.id || entry.scenarioId), { message: 'Receipt scenario array entry requires id or scenarioId' });

export const flowReceiptSchema = z
  .object({
    version: z.literal(BUSINESS_FLOW_VERSION),
    flowId: z.string().trim().regex(FLOW_ID_RE).optional(),
    commitSha: nonEmptyStr,
    generatedAt: nonEmptyStr.optional(),
    runner: nonEmptyStr.optional(),
    scenarios: z.union([z.record(nonEmptyStr, z.union([receiptStatusEnum, receiptEntryObjSchema])), z.array(receiptArrayItemSchema)]),
  })
  .strict();

const getActorId = (actor) => (typeof actor === 'string' ? actor : actor.id);
const getActorLabel = (actor) => (typeof actor === 'string' ? actor : actor.label || actor.name || actor.id);

function parseJsonInput(input, label) {
  if (typeof input !== 'string') return { ok: true, value: input };
  try {
    return { ok: true, value: JSON.parse(input) };
  } catch (err) {
    return { ok: false, errors: [{ code: 'invalid_json', path: '(root)', message: `Invalid ${label} JSON: ${err?.message || String(err)}` }] };
  }
}

function formatZodIssues(zodError) {
  return zodError.issues.map((issue) => ({ code: 'schema_error', path: issue.path.join('.') || '(root)', message: issue.message }));
}

function collectUniqueIds(items, getId, getPath, dupCode, label, errors) {
  const seen = new Set();
  for (let i = 0; i < items.length; i += 1) {
    const id = getId(items[i]);
    if (seen.has(id)) errors.push({ code: dupCode, path: getPath(i), message: `Duplicate ${label} id "${id}"` });
    else seen.add(id);
  }
  return seen;
}

/**
 * Validate a Business Flow Map v1 object or JSON string against Zod schema,
 * duplicate IDs, dangling actor/from/to references, and optional filePath/expectedFlowId.
 */
export function validateBusinessFlow(input, { filePath = '', expectedFlowId = '' } = {}) {
  const parsedJson = parseJsonInput(input, 'business flow');
  if (!parsedJson.ok) return { ok: false, flow: null, errors: parsedJson.errors };
  const schemaRes = businessFlowSchema.safeParse(parsedJson.value);
  if (!schemaRes.success) return { ok: false, flow: null, errors: formatZodIssues(schemaRes.error) };

  const flow = schemaRes.data;
  const errors = [];
  if (expectedFlowId && flow.id !== expectedFlowId) {
    errors.push({ code: 'flow_id_mismatch', path: 'id', message: `Flow id "${flow.id}" does not match expected flow "${expectedFlowId}"` });
  }
  if (filePath) {
    const baseName = path.basename(String(filePath));
    if (!baseName.endsWith('.json') || baseName.slice(0, -5) !== flow.id) {
      errors.push({ code: 'filename_mismatch', path: 'id', message: `Flow filename "${baseName}" does not match "${flow.id}.json"` });
    }
  }

  const actorIds = collectUniqueIds(flow.actors, getActorId, (i) => `actors[${i}]`, 'duplicate_actor_id', 'actor', errors);
  const nodeIds = collectUniqueIds(flow.nodes, (n) => n.id, (i) => `nodes[${i}].id`, 'duplicate_node_id', 'node', errors);
  collectUniqueIds(flow.edges, (e) => e.id, (i) => `edges[${i}].id`, 'duplicate_edge_id', 'edge', errors);

  const scenarioIds = new Set();
  flow.nodes.forEach((node, i) => {
    if (!actorIds.has(node.actor)) {
      errors.push({ code: 'dangling_actor', path: `nodes[${i}].actor`, message: `Node "${node.id}" references unknown actor "${node.actor}"` });
    }
    (node.scenarios || []).forEach((sc, j) => {
      if (scenarioIds.has(sc.id)) {
        errors.push({ code: 'duplicate_scenario_id', path: `nodes[${i}].scenarios[${j}].id`, message: `Duplicate scenario id "${sc.id}"` });
      } else scenarioIds.add(sc.id);
    });
  });

  flow.edges.forEach((edge, i) => {
    if (!nodeIds.has(edge.from)) errors.push({ code: 'dangling_from', path: `edges[${i}].from`, message: `Edge "${edge.id}" references unknown source node "${edge.from}"` });
    if (!nodeIds.has(edge.to)) errors.push({ code: 'dangling_to', path: `edges[${i}].to`, message: `Edge "${edge.id}" references unknown target node "${edge.to}"` });
  });

  return errors.length > 0 ? { ok: false, flow: null, errors } : { ok: true, flow, errors: [] };
}

/**
 * Validate a FlowReceipt v1 object or JSON string and build a normalized scenario lookup map.
 */
export function validateFlowReceipt(input, { expectedFlowId = '' } = {}) {
  const parsedJson = parseJsonInput(input, 'flow receipt');
  if (!parsedJson.ok) return { ok: false, receipt: null, scenarioMap: null, errors: parsedJson.errors };
  const schemaRes = flowReceiptSchema.safeParse(parsedJson.value);
  if (!schemaRes.success) return { ok: false, receipt: null, scenarioMap: null, errors: formatZodIssues(schemaRes.error) };

  const receipt = schemaRes.data;
  const errors = [];
  if (expectedFlowId && receipt.flowId && receipt.flowId !== expectedFlowId) {
    errors.push({ code: 'receipt_flow_mismatch', path: 'flowId', message: `Receipt flowId "${receipt.flowId}" does not match "${expectedFlowId}"` });
  }

  const scenarioMap = new Map();
  const entries = Array.isArray(receipt.scenarios)
    ? receipt.scenarios.map((item) => [item.id || item.scenarioId, item])
    : Object.entries(receipt.scenarios).map(([id, val]) => [id, typeof val === 'string' ? { status: val } : val]);

  entries.forEach(([id, item], i) => {
    if (scenarioMap.has(id)) {
      errors.push({ code: 'duplicate_receipt_scenario', path: `scenarios[${i}]`, message: `Duplicate scenario entry "${id}" in receipt` });
    } else {
      scenarioMap.set(id, {
        status: item.status,
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        ...(item.message !== undefined ? { message: item.message } : {}),
        ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
      });
    }
  });

  return errors.length > 0 ? { ok: false, receipt: null, scenarioMap: null, errors } : { ok: true, receipt, scenarioMap, errors: [] };
}

/**
 * Evaluate honest 4-state verification status (`verified` | `failed` | `stale` | `unverified`)
 * for every node and the overall flow from a FlowReceipt v1 artifact.
 */
export function evaluateFlowReceipts(flowInput, receiptInput = null, { currentCommitSha = '' } = {}) {
  const flowCheck = validateBusinessFlow(flowInput);
  if (!flowCheck.ok) throw new Error(flowCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; '));
  const flow = flowCheck.flow;
  const cleanCurrentSha = String(currentCommitSha || '').trim();

  let receipt = null;
  let scenarioMap = null;
  if (receiptInput !== null && receiptInput !== undefined) {
    const rc = validateFlowReceipt(receiptInput, { expectedFlowId: flow.id });
    if (!rc.ok) throw new Error(rc.errors.map((e) => `${e.path}: ${e.message}`).join('; '));
    receipt = rc.receipt;
    scenarioMap = rc.scenarioMap;
  }

  const isCommitMatch = Boolean(receipt && cleanCurrentSha && receipt.commitSha === cleanCurrentSha);
  const isStale = Boolean(receipt && !isCommitMatch);
  const counts = { verified: 0, failed: 0, stale: 0, unverified: 0, totalNodes: flow.nodes.length };
  const nodes = {};
  const nodeList = [];

  for (const node of flow.nodes) {
    const scenarios = node.scenarios || [];
    let passedCount = 0;
    let failedCount = 0;
    let unverifiedCount = 0;
    const scenarioResults = scenarios.map((sc) => {
      const hit = scenarioMap ? scenarioMap.get(sc.id) : null;
      const st = !hit || hit.status === 'unverified' || hit.status === 'skipped' ? 'unverified' : hit.status;
      if (st === 'unverified') unverifiedCount += 1;
      else if (st === 'failed') failedCount += 1;
      else passedCount += 1;
      return { id: sc.id, title: sc.title, status: st, ...(hit?.message ? { message: hit.message } : {}), ...(hit?.evidence ? { evidence: hit.evidence } : {}) };
    });

    let status = 'unverified';
    let reason = 'missing_receipt';
    if (!receipt) reason = 'missing_receipt';
    else if (scenarios.length === 0) reason = 'no_scenarios_bound';
    else if (failedCount > 0) { status = 'failed'; reason = isStale ? 'scenario_failed_stale_commit' : 'scenario_failed'; }
    else if (unverifiedCount > 0) reason = 'missing_scenario_receipt';
    else if (isStale) { status = 'stale'; reason = cleanCurrentSha ? 'commit_mismatch' : 'missing_current_commit_sha'; }
    else { status = 'verified'; reason = 'all_scenarios_passed'; }

    counts[status] += 1;
    const nodeEval = { nodeId: node.id, status, reason, isStale, hasFailed: failedCount > 0, scenarioCount: scenarios.length, passedCount, failedCount, unverifiedCount, scenarios: scenarioResults };
    nodes[node.id] = nodeEval;
    nodeList.push(nodeEval);
  }

  let overallStatus = 'verified';
  if (counts.failed > 0) overallStatus = 'failed';
  else if (counts.unverified > 0 || flow.nodes.length === 0) overallStatus = 'unverified';
  else if (counts.stale > 0) overallStatus = 'stale';

  return { flowId: flow.id, status: overallStatus, isStale, hasFailed: counts.failed > 0, currentCommitSha: cleanCurrentSha || null, receiptCommitSha: receipt?.commitSha || null, counts, nodes, nodeList };
}

const normalizeNode = (n) => ({
  id: n.id,
  type: n.type,
  label: n.label,
  actor: n.actor,
  description: n.description || '',
  rules: Array.isArray(n.rules) ? [...n.rules] : [],
  scenarios: Array.isArray(n.scenarios) ? n.scenarios.map((s) => ({ id: s.id, title: s.title, given: s.given, when: s.when, then: s.then })) : [],
});

const normalizeEdge = (e) => ({ id: e.id, from: e.from, to: e.to, condition: e.condition || '' });

function diffCollectionById(beforeList, afterList, onModify) {
  const beforeMap = new Map(beforeList.map((item) => [item.id, item]));
  const afterMap = new Map(afterList.map((item) => [item.id, item]));
  const added = [];
  const modified = [];
  const removed = [];
  for (const after of afterList) {
    const before = beforeMap.get(after.id);
    if (!before) added.push({ id: after.id, after });
    else {
      const mod = onModify(before, after);
      if (mod) modified.push(mod);
    }
  }
  for (const before of beforeList) {
    if (!afterMap.has(before.id)) removed.push({ id: before.id, before });
  }
  return { added, modified, removed };
}

/**
 * Compute node-level and edge-level Before/After diff between two Business Flow Map v1 objects.
 * Supports `baseFlow == null` (creation) or `targetFlow == null` (deletion).
 */
export function diffBusinessFlow(baseFlow, targetFlow) {
  const baseNodes = Array.isArray(baseFlow?.nodes) ? baseFlow.nodes.map(normalizeNode) : [];
  const targetNodes = Array.isArray(targetFlow?.nodes) ? targetFlow.nodes.map(normalizeNode) : [];
  const baseEdges = Array.isArray(baseFlow?.edges) ? baseFlow.edges.map(normalizeEdge) : [];
  const targetEdges = Array.isArray(targetFlow?.edges) ? targetFlow.edges.map(normalizeEdge) : [];

  const metaChanges = [];
  if (baseFlow && targetFlow) {
    for (const field of ['title', 'goal', 'status']) {
      if ((baseFlow[field] || '') !== (targetFlow[field] || '')) {
        metaChanges.push({ field, before: baseFlow[field], after: targetFlow[field] });
      }
    }
    const normActors = (arr) => JSON.stringify((arr || []).map((a) => ({ id: getActorId(a), label: getActorLabel(a) })));
    if (normActors(baseFlow.actors) !== normActors(targetFlow.actors)) {
      metaChanges.push({ field: 'actors', before: baseFlow.actors, after: targetFlow.actors });
    }
  }

  const nodes = diffCollectionById(baseNodes, targetNodes, (before, after) => {
    const changedFields = ['actor', 'type', 'label', 'description'].filter((f) => before[f] !== after[f]);
    if (JSON.stringify(before.rules) !== JSON.stringify(after.rules)) changedFields.push('rules');
    if (JSON.stringify(before.scenarios) !== JSON.stringify(after.scenarios)) changedFields.push('scenarios');
    if (changedFields.length === 0) return null;
    const prevRules = new Set(before.rules);
    const nextRules = new Set(after.rules);
    const scDiff = diffCollectionById(before.scenarios, after.scenarios, (sb, sa) =>
      JSON.stringify(sb) !== JSON.stringify(sa) ? { id: sb.id, before: sb, after: sa } : null
    );
    return {
      id: after.id,
      changedFields,
      before,
      after,
      ruleChanges: { added: after.rules.filter((r) => !prevRules.has(r)), removed: before.rules.filter((r) => !nextRules.has(r)) },
      scenarioChanges: { added: scDiff.added.map((x) => x.after), modified: scDiff.modified, removed: scDiff.removed.map((x) => x.before) },
    };
  });

  const edges = diffCollectionById(baseEdges, targetEdges, (before, after) => {
    const changedFields = ['from', 'to', 'condition'].filter((f) => before[f] !== after[f]);
    return changedFields.length > 0 ? { id: after.id, changedFields, before, after } : null;
  });

  const counts = {
    nodesAdded: nodes.added.length, nodesModified: nodes.modified.length, nodesRemoved: nodes.removed.length,
    edgesAdded: edges.added.length, edgesModified: edges.modified.length, edgesRemoved: edges.removed.length,
  };
  const hasChanges = metaChanges.length > 0 || Object.values(counts).some((n) => n > 0);
  const summary = `+${counts.nodesAdded} ~${counts.nodesModified} -${counts.nodesRemoved} nodes | +${counts.edgesAdded} ~${counts.edgesModified} -${counts.edgesRemoved} edges`;
  return { flowId: targetFlow?.id || baseFlow?.id || '', hasChanges, metaChanges, nodes, edges, counts, summary };
}

function stripQuotes(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function normalizeImpactRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const flow = stripQuotes(raw.flow || '');
  if (!FLOW_ID_RE.test(flow)) return null;
  let node = stripQuotes(raw.node || '');
  let edge = stripQuotes(raw.edge || '');
  if (!node && !edge && raw.target) {
    const t = stripQuotes(raw.target);
    if (t.startsWith('node:')) node = t.slice(5).trim();
    else if (t.startsWith('edge:')) edge = t.slice(5).trim();
  }
  if (Boolean(node) === Boolean(edge)) return null;
  const change = stripQuotes(raw.change || '').toLowerCase();
  if (!FLOW_IMPACT_CHANGES.includes(change)) return null;
  return { flow, targetType: node ? 'node' : 'edge', targetId: node || edge, ...(node ? { node } : { edge }), change, note: stripQuotes(raw.note || '') };
}

function parseKeyValueFields(text) {
  const fields = {};
  const segments = String(text || '')
    .split(/\s*[|;]\s*|\s*,\s*(?=(?:flow|node|edge|target|change|note)\s*[:=])/i)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const m = /^([a-zA-Z_]+)\s*[:=]\s*(.+)$/.exec(seg);
    if (m) fields[m[1].toLowerCase()] = m[2].trim();
  }
  if (segments.length > 1 && Object.keys(fields).length > 1) return fields;

  const tokenRe = /\b(flow|node|edge|target|change|note)\s*[:=]\s*("[^"]*"|'[^']*'|`[^`]*`|\S+)/gi;
  const spaceFields = {};
  let count = 0;
  for (const m of String(text || '').matchAll(tokenRe)) {
    spaceFields[m[1].toLowerCase()] = m[2];
    count += 1;
  }
  return count >= 2 ? spaceFields : fields;
}

/**
 * Parse ONLY explicit structured `Flow-Impact` sections or directives from Markdown.
 * Never guesses impacts from Issue/PR titles or free-form prose.
 */
export function parseFlowImpacts(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const results = [];
  let inSection = false;
  let sectionLevel = 0;
  let inFence = false;
  let fenceLang = '';
  let fenceLines = [];
  let pendingObj = null;
  let tableHeaders = null;

  const pushIfValid = (raw) => { const n = normalizeImpactRecord(raw); if (n) results.push(n); };
  const flushPending = () => { if (pendingObj) pushIfValid(pendingObj); pendingObj = null; };
  const resetInline = () => { flushPending(); tableHeaders = null; };

  for (const line of lines) {
    const trimmed = line.trim();
    if (inSection && /^```/.test(trimmed)) {
      if (!inFence) {
        resetInline();
        inFence = true;
        fenceLang = trimmed.slice(3).trim().toLowerCase();
        fenceLines = [];
      } else {
        const body = fenceLines.join('\n').trim();
        if (fenceLang === 'json' || fenceLang === 'flow-impact' || body.startsWith('{') || body.startsWith('[')) {
          try {
            const parsed = JSON.parse(body);
            (Array.isArray(parsed) ? parsed : [parsed]).forEach(pushIfValid);
          } catch (err) { void err; }
        }
        inFence = false;
      }
      continue;
    }
    if (inFence) { fenceLines.push(line); continue; }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].replace(/\*/g, '').trim();
      if (/^flow-impact(?:\s*[:(]|$)/i.test(title)) { resetInline(); inSection = true; sectionLevel = level; }
      else if (inSection && level <= sectionLevel) { resetInline(); inSection = false; sectionLevel = 0; }
      continue;
    }

    const directiveMatch = /^(?:\*\*)?flow-impact(?:\*\*)?\s*:\s*(.*)$/i.exec(trimmed);
    if (directiveMatch) {
      resetInline();
      const rest = directiveMatch[1].trim();
      if (rest) pushIfValid(parseKeyValueFields(rest));
      else { inSection = true; sectionLevel = 7; }
      continue;
    }

    if (!inSection) continue;
    if (!trimmed) { resetInline(); continue; }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flushPending();
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      const lowerCells = cells.map((c) => c.toLowerCase());
      if (!tableHeaders && lowerCells.includes('flow') && lowerCells.includes('change')) tableHeaders = lowerCells;
      else if (tableHeaders) {
        const row = {};
        tableHeaders.forEach((h, idx) => { if (cells[idx]) row[h] = cells[idx]; });
        pushIfValid(row);
      }
      continue;
    }

    tableHeaders = null;
    const bulletMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      flushPending();
      const kv = parseKeyValueFields(bulletMatch[1]);
      const norm = normalizeImpactRecord(kv);
      if (norm) results.push(norm);
      else if (Object.keys(kv).length > 0) pendingObj = kv;
    } else if (pendingObj) {
      Object.assign(pendingObj, parseKeyValueFields(trimmed));
    }
  }
  flushPending();
  return results;
}

/**
 * Detect concurrent Flow-Impact conflicts across open Issues/PRs.
 * Marks `(flow, node|edge)` as `conflict` when multiple distinct open items touch it
 * or an item explicitly declares `change: conflict`.
 */
export function detectFlowImpactConflicts(items = []) {
  const groups = new Map();
  (Array.isArray(items) ? items : []).forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const state = String(item.state || 'open').trim().toLowerCase();
    if (state === 'closed' || state === 'merged') return;

    const kind = String(item.kind || (item.prNumber ? 'pr' : 'issue')).toLowerCase();
    const num = item.number ?? item.prNumber ?? item.issueNumber ?? null;
    const sourceKey = String(item.source || item.id || (num !== null && num !== undefined ? `${kind}#${num}` : `item:${idx}`));

    for (const rawImpact of Array.isArray(item.impacts) ? item.impacts : [item]) {
      const norm = normalizeImpactRecord(rawImpact);
      if (!norm) continue;
      const key = `${norm.flow}::${norm.targetType}::${norm.targetId}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...norm, sourceKey, ...(num != null ? { number: Number(num), kind } : {}), ...(item.title ? { title: String(item.title) } : {}) });
    }
  });

  const conflicts = [];
  const byFlow = {};
  const resolvedImpacts = [];
  for (const [, group] of groups) {
    const first = group[0];
    const sources = [...new Set(group.map((g) => g.sourceKey))];
    const conflict = sources.length > 1 || group.some((g) => g.change === 'conflict');
    const change = conflict ? 'conflict' : group[group.length - 1].change;

    if (!byFlow[first.flow]) byFlow[first.flow] = { nodes: {}, edges: {} };
    byFlow[first.flow][first.targetType === 'node' ? 'nodes' : 'edges'][first.targetId] = { change, conflict, sources, impacts: group };

    if (conflict) {
      conflicts.push({ flow: first.flow, targetType: first.targetType, targetId: first.targetId, ...(first.node ? { node: first.node } : { edge: first.edge }), change: 'conflict', sources, impacts: group });
    }
    group.forEach((item) => resolvedImpacts.push({ ...item, effectiveChange: change, conflict }));
  }
  return { hasConflicts: conflicts.length > 0, conflicts, byFlow, resolvedImpacts };
}

function escapeMermaidText(text) {
  return String(text || '').split(MIDDLE_DOT).join('-').replace(/"/g, "'").replace(/[\r\n]+/g, ' ').replace(/[<>]/g, '').trim();
}

function resolveHighlightMaps(flowId, impacts) {
  const nodeStates = new Map();
  const edgeStates = new Map();
  const virtualAddedNodes = [];
  if (!impacts) return { nodeStates, edgeStates, virtualAddedNodes };

  if (impacts.nodes && impacts.edges && !Array.isArray(impacts)) {
    for (const item of impacts.nodes.added || []) nodeStates.set(item.id, 'add');
    for (const item of impacts.nodes.modified || []) nodeStates.set(item.id, 'modify');
    for (const item of impacts.nodes.removed || []) nodeStates.set(item.id, 'remove');
    for (const item of impacts.edges.added || []) edgeStates.set(item.id, 'add');
    for (const item of impacts.edges.modified || []) edgeStates.set(item.id, 'modify');
    for (const item of impacts.edges.removed || []) edgeStates.set(item.id, 'remove');
    return { nodeStates, edgeStates, virtualAddedNodes };
  }

  const report = impacts.byFlow ? impacts : detectFlowImpactConflicts(Array.isArray(impacts) ? impacts : [impacts]);
  const bucket = report.byFlow?.[flowId];
  if (!bucket) return { nodeStates, edgeStates, virtualAddedNodes };
  for (const [id, info] of Object.entries(bucket.nodes || {})) {
    nodeStates.set(id, info.change);
    if (info.change === 'add') virtualAddedNodes.push({ id, note: info.impacts?.[0]?.note || '' });
  }
  for (const [id, info] of Object.entries(bucket.edges || {})) edgeStates.set(id, info.change);
  return { nodeStates, edgeStates, virtualAddedNodes };
}

function formatNodeShape(mId, type, label) {
  if (type === 'decision') return `  ${mId}{"${label}"}`;
  if (type === 'wait') return `  ${mId}(["${label}"])`;
  if (type === 'outcome') return `  ${mId}[["${label}"]]`;
  return `  ${mId}["${label}"]`;
}

const MERMAID_CLASS_MAP = { baseline: 'bfBaseline', add: 'bfAdd', modify: 'bfModify', remove: 'bfRemove', conflict: 'bfConflict' };

/**
 * Render a Business Flow Map v1 as a standard Mermaid flowchart with 4 highlight states
 * (baseline, add green-dashed, modify orange, remove/conflict red) and 4-state receipt badges.
 * Guaranteed free of U+00B7 middle-dot characters.
 */
export function renderBusinessFlowMermaid(flowInput, { impacts = null, receipt = null, currentCommitSha = '' } = {}) {
  const receiptEval = evaluateFlowReceipts(flowInput, receipt, { currentCommitSha });
  const flow = validateBusinessFlow(flowInput).flow;
  const { nodeStates, edgeStates, virtualAddedNodes } = resolveHighlightMaps(flow.id, impacts);

  const actorLabels = new Map(flow.actors.map((a) => [getActorId(a), getActorLabel(a)]));
  const idMap = new Map();
  const usedIds = new Set();
  const assignId = (raw) => {
    if (idMap.has(raw)) return idMap.get(raw);
    const clean = String(raw || '').replace(/[^A-Za-z0-9_]/g, '_');
    let cand = !clean || /^[0-9]/.test(clean) ? `n_${clean}` : clean;
    while (usedIds.has(cand)) cand = `${cand}_n`;
    usedIds.add(cand);
    idMap.set(raw, cand);
    return cand;
  };

  const lines = ['flowchart TD'];
  const classBuckets = { bfBaseline: [], bfAdd: [], bfModify: [], bfRemove: [], bfConflict: [] };
  for (const node of flow.nodes) {
    const mId = assignId(node.id);
    const receiptStatus = receiptEval.nodes[node.id]?.status || 'unverified';
    const changeState = nodeStates.get(node.id) || 'baseline';
    const parts = [escapeMermaidText(node.label), `actor: ${escapeMermaidText(actorLabels.get(node.actor) || node.actor)}`];
    if (node.rules?.length) parts.push(`rules: ${node.rules.length}`);
    parts.push(`[${receiptStatus}]`);
    if (changeState !== 'baseline') parts.push(`(${changeState})`);
    lines.push(formatNodeShape(mId, node.type, parts.join('<br/>')));
    classBuckets[MERMAID_CLASS_MAP[changeState] || 'bfBaseline'].push(mId);
  }
  for (const vNode of virtualAddedNodes) {
    if (idMap.has(vNode.id)) continue;
    const mId = assignId(vNode.id);
    const parts = [escapeMermaidText(vNode.id), '[unverified]', '(add)', ...(vNode.note ? [escapeMermaidText(vNode.note)] : [])];
    lines.push(formatNodeShape(mId, 'action', parts.join('<br/>')));
    classBuckets.bfAdd.push(mId);
  }

  const linkStyles = [];
  flow.edges.forEach((edge, idx) => {
    const changeState = edgeStates.get(edge.id) || 'baseline';
    const arrow = changeState === 'add' ? '-.->' : '-->';
    const cond = edge.condition ? `|"${escapeMermaidText(edge.condition)}"|` : '';
    lines.push(`  ${idMap.get(edge.from)} ${arrow}${cond} ${idMap.get(edge.to)}`);
    if (changeState === 'add') linkStyles.push(`  linkStyle ${idx} stroke:#16a34a,stroke-width:2px,stroke-dasharray: 5 5`);
    else if (changeState === 'modify') linkStyles.push(`  linkStyle ${idx} stroke:#ea580c,stroke-width:2px`);
    else if (changeState === 'remove' || changeState === 'conflict') linkStyles.push(`  linkStyle ${idx} stroke:#dc2626,stroke-width:2px`);
  });

  lines.push(
    '  classDef bfBaseline fill:#f8fafc,stroke:#64748b,stroke-width:1.5px,color:#0f172a',
    '  classDef bfAdd fill:#ecfdf5,stroke:#16a34a,stroke-width:2px,stroke-dasharray: 5 5,color:#14532d',
    '  classDef bfModify fill:#fff7ed,stroke:#ea580c,stroke-width:2px,color:#7c2d12',
    '  classDef bfRemove fill:#fef2f2,stroke:#dc2626,stroke-width:2px,stroke-dasharray: 4 4,color:#7f1d1d',
    '  classDef bfConflict fill:#fee2e2,stroke:#b91c1c,stroke-width:3px,color:#7f1d1d'
  );
  for (const [cls, ids] of Object.entries(classBuckets)) {
    if (ids.length > 0) lines.push(`  class ${ids.join(',')} ${cls}`);
  }
  lines.push(...linkStyles);
  return lines.join('\n').split(MIDDLE_DOT).join('-');
}

/**
 * Render a Markdown document embedding the Mermaid diagram and node summary for `--write-md`.
 */
export function renderBusinessFlowMarkdown(flowInput, { impacts = null, receipt = null, currentCommitSha = '' } = {}) {
  const receiptEval = evaluateFlowReceipts(flowInput, receipt, { currentCommitSha });
  const flow = validateBusinessFlow(flowInput).flow;
  const mermaid = renderBusinessFlowMermaid(flow, { impacts, receipt, currentCommitSha });
  const lines = [
    `# ${escapeMermaidText(flow.title)} (${flow.id})`, '',
    `- Status: \`${flow.status}\``, `- Goal: ${escapeMermaidText(flow.goal)}`,
    `- Verification: \`${receiptEval.status}\`${receiptEval.receiptCommitSha ? ` | receipt commit: \`${receiptEval.receiptCommitSha}\`` : ''}`,
    '', '```mermaid', mermaid, '```', '', '## Nodes', '',
    '| ID | Type | Actor | Label | Receipt |', '| --- | --- | --- | --- | --- |',
    ...flow.nodes.map((n) => `| \`${n.id}\` | \`${n.type}\` | \`${n.actor}\` | ${escapeMermaidText(n.label)} | \`${receiptEval.nodes[n.id]?.status || 'unverified'}\` |`),
  ];
  return `${lines.join('\n').split(MIDDLE_DOT).join('-')}\n`;
}

/**
 * Extract PR numbers `(#PR)` / `Merge pull request #PR` and Issue numbers
 * (`Closes|Fixes|Resolves #Issue`) from a git commit message.
 */
export function parseCommitIssueRefs(commitMessage) {
  const text = String(commitMessage || '');
  const prs = [];
  const prSeen = new Set();
  const pushUnique = (list, seen, raw) => {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      list.push(n);
    }
  };
  for (const m of text.matchAll(/\(#(\d+)\)/g)) pushUnique(prs, prSeen, m[1]);
  for (const m of text.matchAll(/\bMerge pull request #(\d+)\b/gi)) pushUnique(prs, prSeen, m[1]);

  const issues = [];
  const issueSeen = new Set();
  const clauseRe = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+)(?:\s*(?:,|&|\band\b)\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d+))*/gi;
  for (const clause of text.matchAll(clauseRe)) {
    for (const numMatch of clause[0].matchAll(/#(\d+)/g)) pushUnique(issues, issueSeen, numMatch[1]);
  }
  return { prs, issues };
}

/**
 * Automatically derive reverse-chronological Business Flow history from `git log --follow`,
 * computing adjacent-commit `diffBusinessFlow(prevFlow, nextFlow)` and PR/Issue references.
 */
export function buildFlowHistory({ localPath, flowId, limit = 50, gitBin = 'git', execFileSyncFn = execFileSync } = {}) {
  const cleanFlowId = String(flowId || '').trim();
  if (!FLOW_ID_RE.test(cleanFlowId)) throw new Error(`Invalid flow id: ${flowId}`);
  const absLocalPath = path.resolve(String(localPath || ''));
  if (!fs.existsSync(absLocalPath) || !fs.statSync(absLocalPath).isDirectory()) {
    throw new Error(`Local repository directory not found: ${absLocalPath}`);
  }
  const parsedLimit = Number(limit);
  const safeLimit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;

  try {
    if (execFileSyncFn(gitBin, ['rev-parse', '--is-inside-work-tree'], GIT_EXEC_OPTS(absLocalPath)).trim() !== 'true') {
      throw new Error(`Not a git work tree: ${absLocalPath}`);
    }
  } catch (err) {
    throw new Error(`Failed to inspect git repository at ${absLocalPath}: ${err?.message || String(err)}`);
  }

  let isShallow = false;
  try { isShallow = execFileSyncFn(gitBin, ['rev-parse', '--is-shallow-repository'], GIT_EXEC_OPTS(absLocalPath)).trim() === 'true'; }
  catch (err) { void err; isShallow = false; }

  const relFlowPath = `docs/flows/${cleanFlowId}.json`;
  let logOutput = '';
  try {
    logOutput = execFileSyncFn(
      gitBin,
      ['log', '--follow', '--name-only', `--max-count=${safeLimit + 1}`, '--format=%x1e%H%x1f%aI%x1f%an%x1f%ae%x1f%s%x1f%b%x1f', '--', relFlowPath],
      GIT_EXEC_OPTS(absLocalPath, 25 * 1024 * 1024)
    );
  } catch (err) {
    if (/does not have any commits yet|unknown revision/i.test(String(err?.stderr || err?.message || ''))) logOutput = '';
    else throw err;
  }

  const commits = [];
  for (const record of String(logOutput || '').split('\x1e').map((c) => c.trim()).filter(Boolean)) {
    const parts = record.split('\x1f');
    if (parts.length < 7) continue;
    const [commitSha, committedAt, author, authorEmail, subject, body, fileTail] = parts;
    const filePathAtCommit = String(fileTail || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || relFlowPath;
    let flowObj = null;
    let parseError = '';
    try {
      flowObj = JSON.parse(execFileSyncFn(gitBin, ['show', `${commitSha}:${filePathAtCommit}`], GIT_EXEC_OPTS(absLocalPath, 10 * 1024 * 1024)));
    } catch (err) { parseError = String(err?.message || 'Unable to read flow JSON at commit'); }
    commits.push({ commitSha, committedAt, author, authorEmail, subject, body, filePath: filePathAtCommit, flowObj, parseError });
  }

  const entries = commits.slice(0, safeLimit).map((curr, idx) => {
    const prevFlow = commits[idx + 1]?.flowObj || null;
    const refs = parseCommitIssueRefs(`${curr.subject}\n${curr.body}`);
    return {
      commitSha: curr.commitSha, committedAt: curr.committedAt, author: curr.author, authorEmail: curr.authorEmail, subject: curr.subject,
      prs: refs.prs, issues: refs.issues, filePath: curr.filePath,
      ...(curr.parseError ? { parseError: curr.parseError } : {}),
      diff: curr.flowObj || prevFlow ? diffBusinessFlow(prevFlow, curr.flowObj) : null,
    };
  });

  return {
    ok: true, flowId: cleanFlowId, filePath: relFlowPath,
    existsOnDisk: fs.existsSync(path.join(absLocalPath, 'docs', 'flows', `${cleanFlowId}.json`)),
    isShallow,
    ...(isShallow ? { shallowNotice: 'Shallow git clone detected: flow history may be truncated. Run "git fetch --unshallow" to retrieve full history.' } : {}),
    totalEntries: entries.length, truncatedByLimit: commits.length > safeLimit, entries,
  };
}

/**
 * Create a minimal valid Business Flow Map v1 draft skeleton for `flow init`.
 */
export function createInitialBusinessFlow({ id, title = '', goal = '', status = 'draft' } = {}) {
  const cleanId = String(id || '').trim();
  if (!FLOW_ID_RE.test(cleanId)) throw new Error(`Invalid flow id "${id}": must match ${FLOW_ID_RE}`);
  const cleanTitle = String(title || '').trim() || cleanId.split(/[-_]+/).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1)).join(' ');
  const flow = {
    version: BUSINESS_FLOW_VERSION,
    id: cleanId,
    title: cleanTitle,
    goal: String(goal || '').trim() || `Define end-to-end business behavior for ${cleanTitle}`,
    status: status === 'confirmed' ? 'confirmed' : 'draft',
    actors: ['user', 'system'],
    nodes: [
      {
        id: 'start',
        type: 'action',
        label: 'Initiate flow',
        actor: 'user',
        rules: ['Replace with concrete business step and invariants'],
        scenarios: [{ id: `${cleanId}_happy_path`, title: 'Happy path', given: 'Preconditions are satisfied', when: 'User initiates the business flow', then: 'System completes the expected outcome' }],
      },
      { id: 'done', type: 'outcome', label: 'Flow completed', actor: 'system' },
    ],
    edges: [{ id: 'e_start_done', from: 'start', to: 'done' }],
  };
  const check = validateBusinessFlow(flow);
  if (!check.ok) throw new Error(check.errors.map((e) => `${e.path}: ${e.message}`).join('; '));
  return check.flow;
}
