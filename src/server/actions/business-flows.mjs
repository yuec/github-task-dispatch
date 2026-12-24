import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig, normalizeRepoSlug } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { resolveActiveHostAdapter } from '../../shared/hosts/index.mjs';
import { getConversationRepoBinding } from '../../shared/operations/session.mjs';
import { getGitResolution } from '../../shared/paths.mjs';
import {
  FLOW_ID_RE,
  buildFlowHistory,
  detectFlowImpactConflicts,
  diffBusinessFlow,
  evaluateFlowReceipts,
  parseFlowImpacts,
  renderBusinessFlowMermaid,
  validateBusinessFlow,
  validateFlowReceipt,
} from '../../shared/business-flows.mjs';
import { APP_ONLY_META, findConfiguredRepoSlug, jsonToolResponse } from '../mcp-utils.mjs';

const GIT_EXEC_OPTS = (cwd, maxBuffer = 10 * 1024 * 1024) => ({
  cwd,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  maxBuffer,
});

export function assertSafeFlowId(rawFlowId) {
  const clean = String(rawFlowId || '').trim();
  if (!clean || !FLOW_ID_RE.test(clean)) {
    throw new Error(`Invalid flow id "${rawFlowId}": must match ${FLOW_ID_RE}`);
  }
  return clean;
}

function formatInitCommand(repoSlug, hostAdapter) {
  const adapter = hostAdapter || resolveActiveHostAdapter(process.env);
  const cliCmd = String(adapter.getCliCommand({ env: process.env }) || '').trim();
  return `${cliCmd} flow init core-flow --repo ${repoSlug}`;
}

function isWithinDir(baseRealDir, targetRealPath) {
  return targetRealPath === baseRealDir || targetRealPath.startsWith(`${baseRealDir}${path.sep}`);
}

function resolveSafeFlowsContext(localPath) {
  const trimmed = String(localPath || '').trim();
  if (!trimmed || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    return { available: false, repoRoot: '', flowsDir: '', flowsDirExists: false };
  }
  const repoRoot = fs.realpathSync(path.resolve(trimmed));
  const docsDir = path.join(repoRoot, 'docs');
  if (fs.existsSync(docsDir)) {
    const realDocs = fs.realpathSync(docsDir);
    if (!isWithinDir(repoRoot, realDocs)) {
      throw new Error('Unsafe docs directory: symlink escapes repository root');
    }
  }
  const flowsDir = path.join(docsDir, 'flows');
  if (!fs.existsSync(flowsDir)) {
    return { available: true, repoRoot, flowsDir, flowsDirExists: false };
  }
  const realFlowsDir = fs.realpathSync(flowsDir);
  if (!isWithinDir(repoRoot, realFlowsDir)) {
    throw new Error('Unsafe docs/flows directory: symlink escapes repository root');
  }
  if (!fs.statSync(realFlowsDir).isDirectory()) {
    throw new Error('docs/flows exists but is not a directory');
  }
  return { available: true, repoRoot, flowsDir: realFlowsDir, flowsDirExists: true };
}

function resolveSafeFileInsideFlowsDir(realFlowsDir, ...segments) {
  const target = path.resolve(realFlowsDir, ...segments);
  if (!target.startsWith(`${realFlowsDir}${path.sep}`)) {
    throw new Error('Unsafe flow path: directory traversal rejected');
  }
  if (!fs.existsSync(target)) {
    return { exists: false, realPath: '' };
  }
  const realFile = fs.realpathSync(target);
  if (!realFile.startsWith(`${realFlowsDir}${path.sep}`)) {
    throw new Error('Unsafe flow path: symlink escapes docs/flows');
  }
  if (!fs.statSync(realFile).isFile()) {
    throw new Error('Flow target exists but is not a regular file');
  }
  return { exists: true, realPath: realFile };
}

function readGitHeadSha(repoRoot, gitBin, execFileSyncFn = execFileSync) {
  try {
    return {
      sha: execFileSyncFn(gitBin, ['rev-parse', 'HEAD'], GIT_EXEC_OPTS(repoRoot)).trim(),
      gitError: '',
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '').trim();
    if (
      /not a git repository|does not have any commits yet|ambiguous argument 'HEAD'|unknown revision|bad revision|needed a single revision/i.test(
        msg
      )
    ) {
      return { sha: '', gitError: '' };
    }
    return { sha: '', gitError: msg || 'git rev-parse HEAD failed' };
  }
}

function readFlowAtHead(repoRoot, flowId, gitBin, execFileSyncFn = execFileSync) {
  try {
    const raw = execFileSyncFn(
      gitBin,
      ['show', `HEAD:docs/flows/${flowId}.json`],
      GIT_EXEC_OPTS(repoRoot)
    );
    const parsed = validateBusinessFlow(raw, { expectedFlowId: flowId });
    return { existsAtHead: true, valid: parsed.ok, flow: parsed.ok ? parsed.flow : null, gitError: '' };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '').trim();
    if (
      /does not exist in|exists on disk, but not in|path .* does not exist|invalid object name|not a git repository|unknown revision|bad revision|ambiguous argument 'HEAD'/i.test(
        msg
      )
    ) {
      return { existsAtHead: false, valid: false, flow: null, gitError: '' };
    }
    return {
      existsAtHead: false,
      valid: false,
      flow: null,
      gitError: msg || `git show HEAD:docs/flows/${flowId}.json failed`,
    };
  }
}

function loadReceiptForFlow(realFlowsDir, flowId) {
  const candidates = [
    ['receipts', `${flowId}.json`],
    [`${flowId}.receipt.json`],
  ];
  for (const segs of candidates) {
    let resolved;
    try {
      resolved = resolveSafeFileInsideFlowsDir(realFlowsDir, ...segs);
    } catch (err) {
      return {
        receipt: null,
        receiptPath: '',
        receiptError: err instanceof Error ? err.message : String(err),
      };
    }
    if (!resolved.exists) continue;
    try {
      const raw = fs.readFileSync(resolved.realPath, 'utf8');
      const check = validateFlowReceipt(raw, { expectedFlowId: flowId });
      if (!check.ok) {
        return {
          receipt: null,
          receiptPath: segs.join('/'),
          receiptError: check.errors.map((e) => `${e.path}: ${e.message}`).join('; '),
        };
      }
      return { receipt: check.receipt, receiptPath: segs.join('/'), receiptError: '' };
    } catch (err) {
      return {
        receipt: null,
        receiptPath: segs.join('/'),
        receiptError: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { receipt: null, receiptPath: '', receiptError: '' };
}

function collectRepoOpenFlowImpacts(db, repoSlug) {
  const openItems = db.listRepoItems({ repo: repoSlug, state: 'open', limit: 250 });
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
        `https://github.com/${repoSlug}/${kind === 'pr' ? 'pull' : 'issues'}/${item.number}`,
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

function buildFlowInFlightSummary(flow, conflictReport, itemMetaByKey, workingDiff) {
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

function buildFlowViewPayload({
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

function resolveScopedRepoForFlowAction(db, cfg, rawRepo, extra, stateRuntime) {
  const slug = normalizeRepoSlug(rawRepo);
  if (!slug) {
    throw new Error(`Invalid repository slug: ${rawRepo}`);
  }
  const canonicalSlug = findConfiguredRepoSlug(cfg, slug);
  if (!canonicalSlug) {
    throw new Error(`Repository not configured: ${slug}`);
  }
  const { convId } = stateRuntime.resolveCallConversationIdentity(db, extra);
  if (convId) {
    const boundRepo = getConversationRepoBinding(db, convId);
    if (boundRepo && boundRepo.toLowerCase() !== canonicalSlug.toLowerCase()) {
      throw new Error(
        `Cross-repository access denied: conversation is bound to ${boundRepo}, requested ${canonicalSlug}`
      );
    }
  }
  return canonicalSlug;
}

export async function handleGetBusinessFlows(
  { db, cfg, args, extra, stateRuntime, hostAdapter, execFileSyncFn = execFileSync }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const initCommand = formatInitCommand(repoSlug, hostAdapter);
  const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, repoSlug, { extra });
  const ctx = resolveSafeFlowsContext(localPath);
  const { report: conflictReport, itemMetaByKey, parseErrors } = collectRepoOpenFlowImpacts(
    db,
    repoSlug
  );
  const gitBin = getGitResolution().bin;
  const headInfo = ctx.available
    ? readGitHeadSha(ctx.repoRoot, gitBin, execFileSyncFn)
    : { sha: '', gitError: '' };

  if (!ctx.available || !ctx.flowsDirExists) {
    return {
      ok: true,
      repo: repoSlug,
      localPath: ctx.repoRoot || '',
      localPathMissing: !ctx.available,
      flowsDirExists: false,
      currentCommitSha: headInfo.sha || null,
      ...(headInfo.gitError ? { gitError: headInfo.gitError } : {}),
      flows: [],
      invalidFlows: [],
      impactParseErrors: parseErrors,
      hasConflicts: conflictReport.hasConflicts,
      initCommand,
    };
  }

  const currentCommitSha = headInfo.sha;
  const entries = fs
    .readdirSync(ctx.flowsDir, { withFileTypes: true })
    .filter((e) => e.name.endsWith('.json') && !e.name.endsWith('.receipt.json'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const flows = [];
  const invalidFlows = [];

  for (const entry of entries) {
    const baseName = entry.name.slice(0, -'.json'.length);
    let safeFile;
    try {
      safeFile = resolveSafeFileInsideFlowsDir(ctx.flowsDir, entry.name);
    } catch (err) {
      invalidFlows.push({
        flowId: baseName,
        fileName: entry.name,
        errors: [
          {
            code: 'unsafe_path',
            path: '(file)',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      });
      continue;
    }
    if (!safeFile.exists) continue;
    if (!FLOW_ID_RE.test(baseName)) {
      invalidFlows.push({
        flowId: baseName,
        fileName: entry.name,
        errors: [
          {
            code: 'invalid_flow_id',
            path: '(filename)',
            message: `Invalid flow filename "${entry.name}": must match ${FLOW_ID_RE}`,
          },
        ],
      });
      continue;
    }

    let raw = '';
    try {
      raw = fs.readFileSync(safeFile.realPath, 'utf8');
    } catch (err) {
      invalidFlows.push({
        flowId: baseName,
        fileName: entry.name,
        errors: [
          {
            code: 'read_error',
            path: '(file)',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      });
      continue;
    }

    const check = validateBusinessFlow(raw, {
      filePath: safeFile.realPath,
      expectedFlowId: baseName,
    });
    if (!check.ok) {
      invalidFlows.push({
        flowId: baseName,
        fileName: entry.name,
        errors: check.errors,
      });
      continue;
    }

    flows.push(
      buildFlowViewPayload({
        flow: check.flow,
        realFlowsDir: ctx.flowsDir,
        repoRoot: ctx.repoRoot,
        currentCommitSha,
        headGitError: headInfo.gitError,
        conflictReport,
        itemMetaByKey,
        gitBin,
        execFileSyncFn,
      })
    );
  }

  const topGitError = headInfo.gitError || flows.find((f) => f.gitError)?.gitError || '';

  return {
    ok: true,
    repo: repoSlug,
    localPath: ctx.repoRoot,
    localPathMissing: false,
    flowsDirExists: true,
    currentCommitSha: currentCommitSha || null,
    ...(topGitError ? { gitError: topGitError } : {}),
    flows,
    invalidFlows,
    impactParseErrors: parseErrors,
    hasConflicts: conflictReport.hasConflicts,
    initCommand,
  };
}

export async function handleGetBusinessFlowDetail(
  { db, cfg, args, extra, stateRuntime, execFileSyncFn = execFileSync }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const flowId = assertSafeFlowId(args.flowId);
  const limit = args.limit ?? 50;

  const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, repoSlug, { extra });
  const ctx = resolveSafeFlowsContext(localPath);
  if (!ctx.available) {
    throw new Error(`Local repository directory not available for ${repoSlug}`);
  }

  const gitBin = getGitResolution().bin;
  const headInfo = readGitHeadSha(ctx.repoRoot, gitBin, execFileSyncFn);
  const currentCommitSha = headInfo.sha;
  const { report: conflictReport, itemMetaByKey } = collectRepoOpenFlowImpacts(db, repoSlug);

  let detail = null;
  let validationErrors = [];
  if (ctx.flowsDirExists) {
    const safeFile = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${flowId}.json`);
    if (safeFile.exists) {
      const raw = fs.readFileSync(safeFile.realPath, 'utf8');
      const check = validateBusinessFlow(raw, {
        filePath: safeFile.realPath,
        expectedFlowId: flowId,
      });
      if (check.ok) {
        detail = buildFlowViewPayload({
          flow: check.flow,
          realFlowsDir: ctx.flowsDir,
          repoRoot: ctx.repoRoot,
          currentCommitSha,
          headGitError: headInfo.gitError,
          conflictReport,
          itemMetaByKey,
          gitBin,
          execFileSyncFn,
        });
      } else {
        validationErrors = check.errors;
      }
    }
  }

  const history = buildFlowHistory({
    localPath: ctx.repoRoot,
    flowId,
    limit,
    gitBin,
    execFileSyncFn,
  });

  const enrichedEntries = (history.entries || []).map((entry) => {
    const itemRefs = {};
    for (const prNum of entry.prs || []) {
      const cached = db.getRepoItem(repoSlug, prNum);
      itemRefs[`pr#${prNum}`] = {
        kind: 'pr',
        number: prNum,
        title: cached?.title || `PR #${prNum}`,
        state: cached?.state || '',
        stage: cached?.stage || '',
        htmlUrl: cached?.html_url || `https://github.com/${repoSlug}/pull/${prNum}`,
      };
    }
    for (const issueNum of entry.issues || []) {
      const cached = db.getRepoItem(repoSlug, issueNum);
      itemRefs[`issue#${issueNum}`] = {
        kind: cached?.kind || 'issue',
        number: issueNum,
        title: cached?.title || `#${issueNum}`,
        state: cached?.state || '',
        stage: cached?.stage || '',
        htmlUrl: cached?.html_url || `https://github.com/${repoSlug}/issues/${issueNum}`,
      };
    }
    return {
      ...entry,
      shortSha: String(entry.commitSha || '').slice(0, 7),
      itemRefs,
    };
  });

  const detailGitError = headInfo.gitError || detail?.gitError || '';

  return {
    ok: true,
    repo: repoSlug,
    flowId,
    currentCommitSha: currentCommitSha || null,
    ...(detailGitError ? { gitError: detailGitError } : {}),
    detail,
    validationErrors,
    history: {
      ...history,
      entries: enrichedEntries,
    },
  };
}

export function registerBusinessFlowActions(registerUiAction, { hostAdapter, stateRuntime }) {
  registerUiAction(
    'ui_get_business_flows',
    {
      title: 'UI Get Business Flows',
      description: 'App-only single-repo business flow list, receipt evaluation, and in-flight Flow-Impact reader.',
      inputSchema: {
        repo: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      return jsonToolResponse(
        await handleGetBusinessFlows({ db, cfg, args, extra, stateRuntime, hostAdapter })
      );
    }
  );

  registerUiAction(
    'ui_get_business_flow_detail',
    {
      title: 'UI Get Business Flow Detail',
      description: 'App-only single-repo business flow detail and reverse-chronological git history.',
      inputSchema: {
        repo: z.string(),
        flowId: z.string(),
        limit: z.number().int().positive().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      return jsonToolResponse(
        await handleGetBusinessFlowDetail({ db, cfg, args, extra, stateRuntime })
      );
    }
  );
}
