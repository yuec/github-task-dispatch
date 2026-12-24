import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUSINESS_FLOW_VERSION,
  FLOW_ID_RE,
  FLOW_IMPACT_CHANGES,
  FLOW_NODE_TYPES,
  FLOW_RECEIPT_STATES,
  FLOW_STATUSES,
  businessFlowSchema,
  createInitialBusinessFlow,
  diffBusinessFlow,
  evaluateFlowReceipts,
  flowActorSchema,
  flowEdgeSchema,
  flowNodeSchema,
  flowReceiptSchema,
  flowScenarioSchema,
  getActorId,
  getActorLabel,
  validateBusinessFlow,
  validateFlowReceipt,
} from './business-flow-core.mjs';

export {
  BUSINESS_FLOW_VERSION,
  FLOW_ID_RE,
  FLOW_IMPACT_CHANGES,
  FLOW_NODE_TYPES,
  FLOW_RECEIPT_STATES,
  FLOW_STATUSES,
  businessFlowSchema,
  createInitialBusinessFlow,
  diffBusinessFlow,
  evaluateFlowReceipts,
  flowActorSchema,
  flowEdgeSchema,
  flowNodeSchema,
  flowReceiptSchema,
  flowScenarioSchema,
  validateBusinessFlow,
  validateFlowReceipt,
};

const MIDDLE_DOT = '\u00b7';
const GIT_EXEC_OPTS = (cwd, maxBuffer) => ({
  cwd,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  ...(maxBuffer ? { maxBuffer } : {}),
});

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
 * Tracks fenced code blocks globally so examples inside unrelated code blocks are ignored,
 * and rejects invalid JSON inside explicit `## Flow-Impact` JSON blocks.
 */
export function parseFlowImpacts(markdown, { strict = true, errors = null } = {}) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const results = [];
  let inSection = false;
  let sectionLevel = 0;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let fenceLines = [];
  let pendingObj = null;
  let tableHeaders = null;

  const pushIfValid = (raw) => { const n = normalizeImpactRecord(raw); if (n) results.push(n); };
  const flushPending = () => { if (pendingObj) pushIfValid(pendingObj); pendingObj = null; };
  const resetInline = () => { flushPending(); tableHeaders = null; };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inFence) {
      const openFence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openFence) {
        if (inSection) resetInline();
        inFence = true;
        fenceChar = openFence[1][0];
        fenceLen = openFence[1].length;
        fenceLang = openFence[2].trim().toLowerCase();
        fenceLines = [];
        continue;
      }
    } else {
      const closeFence = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeFence && closeFence[1][0] === fenceChar && closeFence[1].length >= fenceLen) {
        if (inSection) {
          const body = fenceLines.join('\n').trim();
          if (body && (fenceLang === 'json' || fenceLang === 'flow-impact' || body.startsWith('{') || body.startsWith('['))) {
            try {
              const parsed = JSON.parse(body);
              (Array.isArray(parsed) ? parsed : [parsed]).forEach(pushIfValid);
            } catch (err) {
              const message = `Invalid Flow-Impact JSON block: ${err instanceof Error ? err.message : String(err)}`;
              if (Array.isArray(errors)) errors.push({ code: 'invalid_flow_impact_json', message });
              if (strict) throw new Error(message);
            }
          }
        }
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        fenceLang = '';
        fenceLines = [];
        continue;
      }
      if (inSection) fenceLines.push(line);
      continue;
    }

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
  return String(text || '')
    .split(MIDDLE_DOT)
    .join('-')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, "'")
    .replace(/[\r\n]+/g, ' ')
    .trim();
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

function parsePositiveIntLimit(limit) {
  if (limit === null || limit === '' || typeof limit === 'boolean') {
    throw new Error(`Invalid history limit "${limit}": expected a positive integer`);
  }
  const parsed = typeof limit === 'number' ? limit : Number(String(limit).trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid history limit "${limit}": expected a positive integer`);
  }
  return parsed;
}

function parseHistoryCommitTail(fileTail, fallbackPath) {
  const firstTail = String(fileTail || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] || '';
  if (!firstTail.includes('\t')) return { changeStatus: '', filePathAtCommit: firstTail || fallbackPath };
  const cols = firstTail.split('\t');
  const changeStatus = cols[0].trim();
  const idx = changeStatus.startsWith('R') || changeStatus.startsWith('C') ? 2 : 1;
  return { changeStatus, filePathAtCommit: cols[idx] || fallbackPath };
}

function resolveBaselineDiff(commits, idx, curr) {
  if (curr.parseError) return { diff: null };
  let skippedCorruptCommits = 0;
  let foundBaseline = false;
  let prevFlow = null;
  let baselineCommitSha = '';
  for (let j = idx + 1; j < commits.length; j += 1) {
    const prev = commits[j];
    if (prev.parseError) { skippedCorruptCommits += 1; continue; }
    if (prev.deleted) { foundBaseline = true; prevFlow = null; break; }
    if (prev.flowObj) { foundBaseline = true; prevFlow = prev.flowObj; baselineCommitSha = prev.commitSha; break; }
  }
  const extra = skippedCorruptCommits > 0 ? { skippedCorruptCommits, ...(baselineCommitSha ? { baselineCommitSha } : {}) } : {};
  if (curr.deleted) {
    if (foundBaseline && prevFlow) return { ...extra, diff: diffBusinessFlow(prevFlow, null) };
    return { ...extra, ...(skippedCorruptCommits > 0 ? { baselineMissingReason: 'prior_commit_parse_error' } : {}), diff: null };
  }
  if (foundBaseline) return { ...extra, diff: diffBusinessFlow(prevFlow, curr.flowObj) };
  if (skippedCorruptCommits > 0) return { ...extra, baselineMissingReason: 'prior_commit_parse_error', diff: null };
  return { diff: diffBusinessFlow(null, curr.flowObj) };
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
  const safeLimit = parsePositiveIntLimit(limit);

  try {
    if (execFileSyncFn(gitBin, ['rev-parse', '--is-inside-work-tree'], GIT_EXEC_OPTS(absLocalPath)).trim() !== 'true') {
      throw new Error(`Not a git work tree: ${absLocalPath}`);
    }
  } catch (err) {
    throw new Error(`Failed to inspect git repository at ${absLocalPath}: ${err?.message || String(err)}`);
  }

  let isShallow = false;
  let shallowCheckWarning = '';
  try {
    isShallow = execFileSyncFn(gitBin, ['rev-parse', '--is-shallow-repository'], GIT_EXEC_OPTS(absLocalPath)).trim() === 'true';
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (/unrecognized argument|unknown option|usage:\s*git rev-parse/i.test(msg)) {
      isShallow = false;
      shallowCheckWarning = msg.trim();
    } else {
      throw new Error(`Failed to check shallow repository status at ${absLocalPath}: ${msg || String(err)}`);
    }
  }

  const relFlowPath = `docs/flows/${cleanFlowId}.json`;
  let logOutput = '';
  try {
    logOutput = execFileSyncFn(
      gitBin,
      ['log', '--follow', '--name-status', `--max-count=${safeLimit + 1}`, '--format=%x1e%H%x1f%aI%x1f%an%x1f%ae%x1f%s%x1f%b%x1f', '--', relFlowPath],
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
    const { changeStatus, filePathAtCommit } = parseHistoryCommitTail(fileTail, relFlowPath);
    let deleted = changeStatus === 'D';
    let flowObj = null;
    let parseError = '';
    if (!deleted) {
      try {
        const raw = execFileSyncFn(gitBin, ['show', `${commitSha}:${filePathAtCommit}`], GIT_EXEC_OPTS(absLocalPath, 10 * 1024 * 1024));
        const parsed = JSON.parse(raw);
        const check = validateBusinessFlow(parsed);
        if (check.ok) flowObj = check.flow;
        else parseError = `Invalid flow schema at ${commitSha.slice(0, 7)}: ${check.errors.map((e) => e.message).join('; ')}`;
      } catch (err) {
        const msg = String(err?.stderr || err?.message || '');
        if (/does not exist in|exists on disk, but not in|path .* does not exist/i.test(msg)) deleted = true;
        else parseError = msg.trim() || 'Unable to read flow JSON at commit';
      }
    }
    commits.push({ commitSha, committedAt, author, authorEmail, subject, body, filePath: filePathAtCommit, deleted, flowObj, parseError });
  }

  const entries = commits.slice(0, safeLimit).map((curr, idx) => {
    const refs = parseCommitIssueRefs(`${curr.subject}\n${curr.body}`);
    const resolved = resolveBaselineDiff(commits, idx, curr);
    return {
      commitSha: curr.commitSha, committedAt: curr.committedAt, author: curr.author, authorEmail: curr.authorEmail, subject: curr.subject,
      prs: refs.prs, issues: refs.issues, filePath: curr.filePath,
      ...(curr.deleted ? { deleted: true } : {}),
      ...(curr.parseError ? { parseError: curr.parseError } : {}),
      ...resolved,
    };
  });

  return {
    ok: true, flowId: cleanFlowId, filePath: relFlowPath,
    existsOnDisk: fs.existsSync(path.join(absLocalPath, 'docs', 'flows', `${cleanFlowId}.json`)),
    isShallow,
    ...(shallowCheckWarning ? { shallowCheckWarning } : {}),
    ...(isShallow ? { shallowNotice: 'Shallow git clone detected: flow history may be truncated. Run "git fetch --unshallow" to retrieve full history.' } : {}),
    totalEntries: entries.length, truncatedByLimit: commits.length > safeLimit, entries,
  };
}
