import path from 'node:path';
import { z } from 'zod';

export const BUSINESS_FLOW_VERSION = 1;
export const FLOW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const FLOW_STATUSES = Object.freeze(['draft', 'confirmed']);
export const FLOW_NODE_TYPES = Object.freeze(['action', 'decision', 'wait', 'outcome']);
export const FLOW_IMPACT_CHANGES = Object.freeze(['add', 'modify', 'remove', 'conflict']);
export const FLOW_RECEIPT_STATES = Object.freeze(['verified', 'failed', 'stale', 'unverified']);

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

export const getActorId = (actor) => (typeof actor === 'string' ? actor : actor.id);
export const getActorLabel = (actor) => (typeof actor === 'string' ? actor : actor.label || actor.name || actor.id);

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
