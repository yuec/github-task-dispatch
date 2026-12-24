import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { z } from 'zod';
import { loadConfig, normalizeRepoSlug } from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { resolveScopedGithubAccountStrict } from '../../shared/github-accounts.mjs';
import { runGh } from '../../shared/github-sync.mjs';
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
} from '../../shared/business-flows.mjs';
import {
  assertSafeFlowId,
  buildFlowDraftIssueSpec,
  confirmBusinessFlowFiles,
  ensureLocalDraftFlowFiles,
  initBusinessFlowFiles,
  isOpenFlowDraftRequestIssue,
  loadReceiptForFlow,
  readFlowAtHead,
  readGitHeadSha,
  resolveSafeFileInsideFlowsDir,
  resolveSafeFlowsContext,
} from '../../shared/business-flow-files.mjs';
import { assertValidScopeKey, resolveScopeComponents } from '../../shared/scope-key.mjs';
import { APP_ONLY_META, findConfiguredRepoSlug, jsonToolResponse } from '../mcp-utils.mjs';

export { assertSafeFlowId };

function resolveFlowScope(cfg, repoSlug) {
  const matched = (cfg?.repos || []).find((r) => r.repo.toLowerCase() === String(repoSlug || '').toLowerCase());
  return resolveScopeComponents(matched || { repo: repoSlug });
}

function collectRepoOpenFlowImpacts(db, scopeKey) {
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
  { db, cfg, args, extra, stateRuntime, execFileSyncFn = execFileSync }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const flowScope = resolveFlowScope(cfg, repoSlug);
  const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, repoSlug, { extra });
  const ctx = resolveSafeFlowsContext(localPath);
  const { report: conflictReport, itemMetaByKey, parseErrors } = collectRepoOpenFlowImpacts(
    db,
    flowScope.scopeKey
  );
  const gitBin = getGitResolution().bin;
  const headInfo = ctx.available
    ? readGitHeadSha(ctx.repoRoot, gitBin, { execFileSyncFn })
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
  const headInfo = readGitHeadSha(ctx.repoRoot, gitBin, { execFileSyncFn });
  const currentCommitSha = headInfo.sha;
  const flowScope = resolveFlowScope(cfg, repoSlug);
  const { report: conflictReport, itemMetaByKey } = collectRepoOpenFlowImpacts(db, flowScope.scopeKey);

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
      const cached = db.getRepoItem(flowScope.scopeKey, prNum);
      itemRefs[`pr#${prNum}`] = {
        kind: 'pr',
        number: prNum,
        title: cached?.title || `PR #${prNum}`,
        state: cached?.state || '',
        stage: cached?.stage || '',
        htmlUrl: cached?.html_url || `https://${flowScope.gitHost}/${repoSlug}/pull/${prNum}`,
      };
    }
    for (const issueNum of entry.issues || []) {
      const cached = db.getRepoItem(flowScope.scopeKey, issueNum);
      itemRefs[`issue#${issueNum}`] = {
        kind: cached?.kind || 'issue',
        number: issueNum,
        title: cached?.title || `#${issueNum}`,
        state: cached?.state || '',
        stage: cached?.stage || '',
        htmlUrl: cached?.html_url || `https://${flowScope.gitHost}/${repoSlug}/issues/${issueNum}`,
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

async function resolveRequiredLocalRepoContext(db, cfg, repoSlug, extra, stateRuntime) {
  const { localPath } = await stateRuntime.resolveLocalPathForRepo(db, cfg, repoSlug, { extra });
  const ctx = resolveSafeFlowsContext(localPath, { createIfMissing: false });
  if (!ctx.available) {
    throw new Error(`Local repository directory not available for ${repoSlug}`);
  }
  return ctx;
}

export async function handleInitBusinessFlow(
  { db, cfg, args, extra, stateRuntime, execFileSyncFn = execFileSync }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const flowId = assertSafeFlowId(args.flowId);
  const ctx = await resolveRequiredLocalRepoContext(db, cfg, repoSlug, extra, stateRuntime);
  const gitBin = getGitResolution().bin;
  const headInfo = readGitHeadSha(ctx.repoRoot, gitBin, { execFileSyncFn });

  const created = initBusinessFlowFiles({
    localPath: ctx.repoRoot,
    flowId,
    title: args.title || '',
    goal: args.goal || '',
    status: 'draft',
    force: Boolean(args.force),
    currentCommitSha: headInfo.sha,
  });

  const list = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: repoSlug },
    extra,
    stateRuntime,
    execFileSyncFn,
  });

  return {
    ...list,
    ok: true,
    createdFlowId: flowId,
    filePath: created.relPath,
    mdFilePath: created.mdRelPath,
    flow: created.flow,
  };
}

export async function handleConfirmBusinessFlow(
  { db, cfg, args, extra, stateRuntime, execFileSyncFn = execFileSync }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const flowId = assertSafeFlowId(args.flowId);
  const ctx = await resolveRequiredLocalRepoContext(db, cfg, repoSlug, extra, stateRuntime);
  if (!ctx.flowsDirExists) {
    throw new Error(`Business flows directory not found: ${ctx.flowsDir}`);
  }
  const gitBin = getGitResolution().bin;
  const headInfo = readGitHeadSha(ctx.repoRoot, gitBin, { execFileSyncFn });
  const { receipt } = loadReceiptForFlow(ctx.flowsDir, flowId);

  const confirmed = confirmBusinessFlowFiles({
    localPath: ctx.repoRoot,
    flowId,
    receipt,
    currentCommitSha: headInfo.sha,
  });

  const list = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: repoSlug },
    extra,
    stateRuntime,
    execFileSyncFn,
  });

  return {
    ...list,
    ok: true,
    confirmedFlowId: flowId,
    previousStatus: confirmed.previousStatus,
    filePath: confirmed.relPath,
    mdFilePath: confirmed.mdRelPath,
    flow: confirmed.flow,
  };
}


const MAX_DRAFT_DEDUP_PAGES = 10;

async function findRemoteOpenFlowDraftIssue(repoSlug, flowId, ghOpts) {
  for (let page = 1; page <= MAX_DRAFT_DEDUP_PAGES; page += 1) {
    const query =
      page === 1
        ? `/repos/${repoSlug}/issues?state=open&per_page=100&sort=updated&direction=desc`
        : `/repos/${repoSlug}/issues?state=open&per_page=100&sort=updated&direction=desc&page=${page}`;
    const { stdout } = await runGh(['api', query], ghOpts);
    const batch = JSON.parse(stdout || '[]');
    if (!Array.isArray(batch) || batch.length === 0) return null;
    const hit = batch.find((item) => isOpenFlowDraftRequestIssue(item, flowId));
    if (hit) return hit;
    if (batch.length < 100) return null;
  }
  return null;
}

export async function handleRequestBusinessFlowDraft(
  { db, cfg, args, extra, stateRuntime, execFileSyncFn = execFileSync, execFn }
) {
  const repoSlug = resolveScopedRepoForFlowAction(db, cfg, args.repo, extra, stateRuntime);
  const flowId = assertSafeFlowId(args.flowId);
  const ctx = await resolveRequiredLocalRepoContext(db, cfg, repoSlug, extra, stateRuntime);
  const headInfo = readGitHeadSha(ctx.repoRoot, getGitResolution().bin, { execFileSyncFn });

  const refreshList = () =>
    handleGetBusinessFlows({ db, cfg, args: { repo: repoSlug }, extra, stateRuntime, execFileSyncFn });

  let draftState;
  try {
    draftState = ensureLocalDraftFlowFiles({
      ctx,
      flowId,
      title: args.title || '',
      goal: args.goal || '',
      currentCommitSha: headInfo.sha,
    });
  } catch (err) {
    if (err?.code === 'flow_already_confirmed') {
      return {
        ...(await refreshList()),
        ok: false,
        errorCode: 'flow_already_confirmed',
        error: err.message,
        flowId,
        localDraftCreated: false,
        localDraftExisted: false,
        issueCreated: false,
      };
    }
    throw err;
  }
  const { flow: flowObj, localDraftCreated, localDraftExisted } = draftState;

  const buildFailurePayload = async (err, extraFields = {}) => ({
    ...(await refreshList()),
    ok: false,
    errorCode: err?.code || extraFields.errorCode || 'draft_issue_request_failed',
    error: err instanceof Error ? err.message : String(err || '创建 GitHub 起草单失败'),
    flowId,
    localDraftCreated,
    localDraftExisted,
    issueCreated: false,
    ...extraFields,
  });

  const duplicatePayload = (dup) =>
    buildFailurePayload(
      new Error(`已存在针对业务线 "${flowId}" 的开放起草单 (#${dup.number}: ${dup.title})`),
      {
        errorCode: 'duplicate_draft_issue',
        existingIssue: {
          number: Number(dup.number),
          title: String(dup.title || `#${dup.number}`),
          htmlUrl: String(dup.html_url || '').trim() || `https://github.com/${repoSlug}/issues/${dup.number}`,
        },
      }
    );

  const draftScope = resolveFlowScope(cfg, repoSlug);
  try {
    const cachedDup = db
      .listRepoItems({ scopeKey: draftScope.scopeKey, state: 'open', kind: 'issue', limit: 500 })
      .find((item) => isOpenFlowDraftRequestIssue(item, flowId));
    if (cachedDup) return duplicatePayload(cachedDup);

    const scoped = resolveScopedGithubAccountStrict(cfg, { repo: repoSlug });
    const ghOpts = { cfg, ...(scoped?.id ? { accountId: scoped.id } : {}), ...(execFn ? { execFn } : {}) };

    const remoteDup = await findRemoteOpenFlowDraftIssue(repoSlug, flowId, ghOpts);
    if (remoteDup) return duplicatePayload(remoteDup);

    const spec = buildFlowDraftIssueSpec({ repoSlug, flow: flowObj });
    const { stdout: createStdout } = await runGh(
      ['api', '-X', 'POST', `/repos/${repoSlug}/issues`, '-f', `title=${spec.title}`, '-f', `body=${spec.body}`, '-f', 'labels[]=stage:spec'],
      ghOpts
    );
    const createdIssue = JSON.parse(createStdout || '{}');
    const issueNumber = Number(createdIssue?.number || 0);
    if (!Number.isFinite(issueNumber) || issueNumber <= 0) {
      throw new Error('GitHub API 未返回有效的 Issue 编号');
    }

    const issueHtmlUrl = String(createdIssue?.html_url || '').trim() || `https://github.com/${repoSlug}/issues/${issueNumber}`;
    const issueTitle = String(createdIssue?.title || spec.title);
    const nowMs = Date.now();
    const updatedIso = String(createdIssue?.updated_at || new Date(nowMs).toISOString());
    const updatedMs = Date.parse(updatedIso) || nowMs;
    db.upsertRepoItem(
      {
        scopeKey: draftScope.scopeKey,
        gitHost: draftScope.gitHost,
        accountId: draftScope.accountId,
        repo: repoSlug,
        number: issueNumber,
        kind: 'issue',
        title: issueTitle,
        body: String(createdIssue?.body || spec.body),
        state: String(createdIssue?.state || 'open'),
        stage: 'stage:spec',
        html_url: issueHtmlUrl,
        updated_at_iso: updatedIso,
        updated_at_ms: updatedMs,
        labels_json: JSON.stringify(
          Array.isArray(createdIssue?.labels) && createdIssue.labels.length > 0
            ? createdIssue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
            : ['stage:spec']
        ),
      },
      nowMs
    );

    return {
      ...(await refreshList()),
      ok: true,
      flowId,
      localDraftCreated,
      localDraftExisted,
      issueCreated: true,
      issue: { number: issueNumber, title: issueTitle, htmlUrl: issueHtmlUrl, stage: 'stage:spec' },
    };
  } catch (err) {
    return buildFailurePayload(err);
  }
}

export function registerBusinessFlowActions(registerUiAction, { stateRuntime }) {
  const actions = [
    [
      'ui_get_business_flows',
      'UI Get Business Flows',
      'App-only single-repo business flow list, receipt evaluation, and in-flight Flow-Impact reader.',
      { repo: z.string() },
      handleGetBusinessFlows,
    ],
    [
      'ui_get_business_flow_detail',
      'UI Get Business Flow Detail',
      'App-only single-repo business flow detail and reverse-chronological git history.',
      { repo: z.string(), flowId: z.string(), limit: z.number().int().positive().max(200).optional() },
      handleGetBusinessFlowDetail,
    ],
    [
      'ui_init_business_flow',
      'UI Init Business Flow',
      'App-only atomic creation of a draft Business Flow Map v1 (.json + .md).',
      { repo: z.string(), flowId: z.string(), title: z.string().optional(), goal: z.string().optional(), force: z.boolean().optional() },
      handleInitBusinessFlow,
    ],
    [
      'ui_confirm_business_flow',
      'UI Confirm Business Flow',
      'App-only validation and promotion of a draft Business Flow Map v1 to confirmed.',
      { repo: z.string(), flowId: z.string() },
      handleConfirmBusinessFlow,
    ],
    [
      'ui_request_business_flow_draft',
      'UI Request Business Flow Draft',
      'App-only local draft initialization plus stage:spec GitHub draft issue creation.',
      { repo: z.string(), flowId: z.string(), title: z.string().optional(), goal: z.string().optional() },
      handleRequestBusinessFlowDraft,
    ],
  ];

  for (const [name, title, description, inputSchema, handler] of actions) {
    registerUiAction(
      name,
      { title, description, inputSchema, _meta: APP_ONLY_META },
      async (args, extra) => {
        const db = getSharedDb();
        const cfg = loadConfig();
        return jsonToolResponse(await handler({ db, cfg, args, extra, stateRuntime }));
      }
    );
  }
}
