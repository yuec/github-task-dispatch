import {
  detectFlowImpactConflicts,
  diffBusinessFlow,
  evaluateFlowReceipts,
  parseFlowImpacts,
  renderBusinessFlowMermaid,
} from '../../shared/business-flows.mjs';
import { loadReceiptForFlow, readFlowAtHead } from '../../shared/business-flow-files.mjs';
import { assertValidScopeKey } from '../../shared/scope-key.mjs';

export function collectRepoOpenFlowImpacts(db, scopeKey) {
  const parsed = assertValidScopeKey(scopeKey);
  const openItems = db.listRepoItems({ scopeKey: parsed.scopeKey, state: 'open', limit: 250 });
  const impactInputs = [];
  const itemMetaByKey = new Map();
  const parseErrors = [];

  for (const item of openItems) {
    const kind = item.kind === 'pr' ? 'pr' : 'issue';
    const key = `${kind}#${item.number}`;
    itemMetaByKey.set(key, {
      kind,
      number: Number(item.number),
      title: String(item.title || `#${item.number}`),
      stage: String(item.stage || ''),
      priority: String(item.priority || ''),
      htmlUrl:
        String(item.html_url || '').trim() ||
        `https://${parsed.gitHost}/${parsed.repo}/${kind === 'pr' ? 'pull' : 'issues'}/${item.number}`,
      state: String(item.state || 'open'),
    });
    const itemErrors = [];
    const impacts = parseFlowImpacts(item.body || '', { strict: false, errors: itemErrors });
    for (const err of itemErrors) {
      parseErrors.push({ key, number: item.number, kind, message: err.message });
    }
    if (impacts.length > 0) {
      impactInputs.push({
        kind,
        number: item.number,
        title: item.title,
        state: item.state || 'open',
        impacts,
      });
    }
  }

  const report = detectFlowImpactConflicts(impactInputs);
  return { report, itemMetaByKey, parseErrors };
}

export function buildFlowInFlightSummary(flow, conflictReport, itemMetaByKey, workingDiff) {
  const bucket = conflictReport?.byFlow?.[flow.id] || { nodes: {}, edges: {} };
  const existingNodeIds = new Set(flow.nodes.map((n) => n.id));
  const nodes = {};
  const edges = {};
  const virtualAddedNodes = [];
  const relatedMap = new Map();
  const counts = { add: 0, modify: 0, remove: 0, conflict: 0 };

  const formatHighlightEntry = (info) => {
    const items = [];
    const seenSource = new Set();
    for (const imp of info.impacts || []) {
      const meta = itemMetaByKey.get(imp.sourceKey);
      if (!seenSource.has(imp.sourceKey)) {
        seenSource.add(imp.sourceKey);
        if (meta && !relatedMap.has(imp.sourceKey)) {
          relatedMap.set(imp.sourceKey, { ...meta, changes: [] });
        }
      }
      if (meta && relatedMap.has(imp.sourceKey)) {
        relatedMap.get(imp.sourceKey).changes.push({
          targetType: imp.targetType,
          targetId: imp.targetId,
          change: imp.change,
          note: imp.note || '',
        });
      }
      items.push({
        sourceKey: imp.sourceKey,
        kind: meta?.kind || imp.kind || 'issue',
        number: meta?.number ?? imp.number ?? 0,
        title: meta?.title || imp.title || imp.sourceKey,
        stage: meta?.stage || '',
        priority: meta?.priority || '',
        htmlUrl: meta?.htmlUrl || '',
        change: imp.change,
        note: imp.note || '',
      });
    }
    return {
      change: info.change,
      conflict: Boolean(info.conflict),
      sources: info.sources || [],
      items,
    };
  };

  for (const [nodeId, info] of Object.entries(bucket.nodes || {})) {
    const formatted = formatHighlightEntry(info);
    nodes[nodeId] = formatted;
    if (Object.prototype.hasOwnProperty.call(counts, formatted.change)) {
      counts[formatted.change] += 1;
    }
    if (!existingNodeIds.has(nodeId)) {
      virtualAddedNodes.push({
        id: nodeId,
        change: formatted.change,
        conflict: formatted.conflict,
        items: formatted.items,
        note: formatted.items.map((i) => i.note).filter(Boolean).join('; '),
      });
    }
  }

  for (const [edgeId, info] of Object.entries(bucket.edges || {})) {
    const formatted = formatHighlightEntry(info);
    edges[edgeId] = formatted;
    if (Object.prototype.hasOwnProperty.call(counts, formatted.change)) {
      counts[formatted.change] += 1;
    }
  }

  const diffNodeChanges = Boolean(workingDiff?.hasChanges);
  const totalHighlighted =
    Object.keys(nodes).length + Object.keys(edges).length + (diffNodeChanges ? 1 : 0);

  return {
    hasInFlight: totalHighlighted > 0,
    hasConflicts: counts.conflict > 0,
    counts,
    nodes,
    edges,
    virtualAddedNodes,
    relatedItems: Array.from(relatedMap.values()).sort((a, b) => a.number - b.number),
  };
}

export function buildFlowViewPayload({
  flow,
  realFlowsDir,
  repoRoot,
  currentCommitSha,
  headGitError = '',
  conflictReport,
  itemMetaByKey,
  gitBin,
  execFileSyncFn,
}) {
  const { receipt, receiptPath, receiptError } = loadReceiptForFlow(realFlowsDir, flow.id);
  const receiptEvaluation = evaluateFlowReceipts(flow, receipt, { currentCommitSha });
  const headState = currentCommitSha
    ? readFlowAtHead(repoRoot, flow.id, gitBin, execFileSyncFn)
    : { existsAtHead: false, valid: false, flow: null, gitError: '' };
  const flowGitError = headGitError || headState.gitError || '';
  const workingDiff = flowGitError
    ? null
    : headState.existsAtHead
      ? headState.valid
        ? diffBusinessFlow(headState.flow, flow)
        : null
      : currentCommitSha
        ? { ...diffBusinessFlow(null, flow), untrackedInHead: true }
        : null;

  const inFlight = buildFlowInFlightSummary(flow, conflictReport, itemMetaByKey, workingDiff);
  const mermaid = renderBusinessFlowMermaid(flow, {
    impacts: conflictReport,
    receipt,
    currentCommitSha,
  });

  return {
    flow,
    receiptPath,
    receiptError,
    ...(flowGitError ? { gitError: flowGitError } : {}),
    receiptEvaluation,
    workingDiff,
    inFlight,
    mermaid,
  };
}
