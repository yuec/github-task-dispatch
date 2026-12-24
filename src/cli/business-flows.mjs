import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepoSlug } from '../shared/config.mjs';
import { resolveLocalPathForRepo } from '../shared/operations/repos.mjs';
import { getGitResolution } from '../shared/paths.mjs';
import {
  FLOW_ID_RE,
  buildFlowHistory,
  createInitialBusinessFlow,
  diffBusinessFlow,
  evaluateFlowReceipts,
  parseFlowImpacts,
  renderBusinessFlowMarkdown,
  renderBusinessFlowMermaid,
  validateBusinessFlow,
  validateFlowReceipt,
} from '../shared/business-flows.mjs';

function getStr(flags, ...keys) {
  for (const key of keys) {
    if (flags?.[key] !== undefined) {
      return String(flags[key]);
    }
  }
  return undefined;
}

function getNum(flags, ...keys) {
  for (const key of keys) {
    if (flags?.[key] !== undefined) {
      if (typeof flags[key] === 'boolean' || String(flags[key]).trim() === '') {
        throw new Error(`Invalid number for --${key}: ${flags[key]}`);
      }
      const n = Number(flags[key]);
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid number for --${key}: ${flags[key]}`);
      }
      return n;
    }
  }
  return undefined;
}

function assertSafeFlowId(rawFlowId) {
  const clean = String(rawFlowId || '').trim();
  if (!clean) {
    throw new Error('--flow <flow-id> (or positional <flow-id>) is required');
  }
  if (!FLOW_ID_RE.test(clean)) {
    throw new Error(`Invalid flow id "${rawFlowId}": must match ${FLOW_ID_RE}`);
  }
  return clean;
}

function resolveFlowFilePath(localDir, flowId, ext = '.json') {
  const flowsDir = path.resolve(localDir, 'docs', 'flows');
  const absPath = path.resolve(flowsDir, `${flowId}${ext}`);
  if (!absPath.startsWith(`${flowsDir}${path.sep}`)) {
    throw new Error(`Unsafe flow path for "${flowId}"`);
  }
  return absPath;
}

async function resolveWorkspaceDir(db, cfg, flags, cwd) {
  const explicitLocal = getStr(flags, 'local-path', 'path');
  if (explicitLocal !== undefined) {
    const trimmed = explicitLocal.trim();
    if (!trimmed) throw new Error('--local-path cannot be empty');
    const abs = path.resolve(cwd, trimmed);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Local directory not found: ${abs}`);
    }
    return abs;
  }

  const rawRepo = getStr(flags, 'repo');
  if (rawRepo !== undefined) {
    const slug = normalizeRepoSlug(rawRepo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${rawRepo}`);
    }
    const { localPath } = await resolveLocalPathForRepo(db, cfg, slug, { hostPaths: [cwd] });
    const trimmed = String(localPath || '').trim();
    if (!trimmed || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
      throw new Error(`Could not resolve local directory for ${slug}; pass --local-path <dir>`);
    }
    return path.resolve(trimmed);
  }

  return path.resolve(cwd);
}

function resolveExistingInputFile(rawPath, cwd, localDir, label) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) {
    throw new Error(`--${label} path cannot be empty`);
  }
  const fromCwd = path.resolve(cwd, trimmed);
  if (fs.existsSync(fromCwd) && fs.statSync(fromCwd).isFile()) {
    return fromCwd;
  }
  const fromLocal = path.resolve(localDir, trimmed);
  if (fs.existsSync(fromLocal) && fs.statSync(fromLocal).isFile()) {
    return fromLocal;
  }
  throw new Error(`${label} file not found: ${fromCwd}`);
}

function readGitHeadSha(localDir, gitBin, execFileSyncFn = execFileSync) {
  try {
    return execFileSyncFn(gitBin, ['rev-parse', 'HEAD'], {
      cwd: localDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (
      /not a git repository|does not have any commits yet|ambiguous argument 'HEAD'|unknown revision|bad revision|needed a single revision/i.test(
        msg
      )
    ) {
      return '';
    }
    throw new Error(`Failed to resolve git HEAD at ${localDir}: ${msg || String(err)}`);
  }
}

function discoverFlowFiles(localDir, explicitFlowId = '') {
  if (explicitFlowId) {
    const cleanId = assertSafeFlowId(explicitFlowId);
    const filePath = resolveFlowFilePath(localDir, cleanId, '.json');
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`Flow file not found: ${filePath}`);
    }
    return [{ flowId: cleanId, filePath }];
  }

  const flowsDir = path.resolve(localDir, 'docs', 'flows');
  if (!fs.existsSync(flowsDir) || !fs.statSync(flowsDir).isDirectory()) {
    throw new Error(`Business flows directory not found: ${flowsDir}`);
  }
  const entries = fs
    .readdirSync(flowsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => ({
      flowId: e.name.slice(0, -'.json'.length),
      filePath: path.join(flowsDir, e.name),
    }))
    .sort((a, b) => a.filePath.localeCompare(b.filePath));

  if (entries.length === 0) {
    throw new Error(`No business flow JSON files found in: ${flowsDir}`);
  }
  return entries;
}

function readJsonAtGitRef(localDir, gitBin, ref, relPath, { requireRef = false, execFileSyncFn = execFileSync } = {}) {
  if (requireRef) {
    try {
      execFileSyncFn(gitBin, ['rev-parse', '--verify', `${ref}^{commit}`], {
        cwd: localDir,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw new Error(`Invalid git ref "${ref}": ${err?.stderr || err?.message || String(err)}`);
    }
  }

  try {
    const raw = execFileSyncFn(gitBin, ['show', `${ref}:${relPath}`], {
      cwd: localDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
    return { exists: true, raw };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (/does not exist in|exists on disk, but not in|path .* does not exist|invalid object name/i.test(msg)) {
      return { exists: false, raw: '' };
    }
    if (!requireRef && /not a git repository|unknown revision|bad revision/i.test(msg)) {
      return { exists: false, raw: '' };
    }
    throw err;
  }
}

function handleFlowInit({ localDir, flags, extraPos }) {
  const flowId = assertSafeFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
  const title = getStr(flags, 'title') || '';
  const goal = getStr(flags, 'goal') || '';
  const status = getStr(flags, 'status') || 'draft';
  if (status !== 'draft' && status !== 'confirmed') {
    throw new Error(`Invalid --status "${status}": expected draft or confirmed`);
  }

  const filePath = resolveFlowFilePath(localDir, flowId, '.json');
  const existed = fs.existsSync(filePath);
  if (existed && !flags.force) {
    throw new Error(`Flow already exists at ${filePath} (pass --force to overwrite)`);
  }

  const flow = createInitialBusinessFlow({ id: flowId, title, goal, status });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(flow, null, 2)}\n`, 'utf8');

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      flowId,
      filePath,
      relPath: path.relative(localDir, filePath).replace(/\\/g, '/'),
      overwritten: existed,
      flow,
    },
    text: '',
  };
}

function handleFlowValidate({ localDir, flags, extraPos, cwd, gitBin }) {
  const explicitFlowId = getStr(flags, 'flow', 'id') || extraPos[0] || '';
  const targets = discoverFlowFiles(localDir, explicitFlowId);

  let receiptObj = null;
  const receiptFlag = getStr(flags, 'receipt');
  if (receiptFlag !== undefined) {
    const receiptFilePath = resolveExistingInputFile(receiptFlag, cwd, localDir, 'receipt');
    const rawReceipt = fs.readFileSync(receiptFilePath, 'utf8');
    const receiptCheck = validateFlowReceipt(rawReceipt, {
      expectedFlowId: explicitFlowId ? assertSafeFlowId(explicitFlowId) : '',
    });
    if (!receiptCheck.ok) {
      return {
        ok: false,
        exitCode: 1,
        data: {
          ok: false,
          localPath: localDir,
          receiptPath: receiptFilePath,
          errors: receiptCheck.errors,
        },
        text: '',
      };
    }
    receiptObj = receiptCheck.receipt;
  }

  const currentCommitSha =
    getStr(flags, 'commit', 'current-commit', 'commit-sha') ||
    readGitHeadSha(localDir, gitBin);

  const results = [];
  let allValid = true;
  let matchedReceiptTarget = !receiptObj || !receiptObj.flowId;

  for (const target of targets) {
    const raw = fs.readFileSync(target.filePath, 'utf8');
    const check = validateBusinessFlow(raw, {
      filePath: target.filePath,
      expectedFlowId: explicitFlowId ? target.flowId : '',
    });
    if (!check.ok) {
      allValid = false;
      results.push({
        flowId: target.flowId,
        filePath: target.filePath,
        ok: false,
        errors: check.errors,
      });
      continue;
    }

    let receiptEvaluation = null;
    if (receiptObj) {
      if (!receiptObj.flowId || receiptObj.flowId === check.flow.id) {
        matchedReceiptTarget = true;
        receiptEvaluation = evaluateFlowReceipts(check.flow, receiptObj, { currentCommitSha });
      }
    } else {
      receiptEvaluation = evaluateFlowReceipts(check.flow, null, { currentCommitSha });
    }

    results.push({
      flowId: check.flow.id,
      filePath: target.filePath,
      ok: true,
      status: check.flow.status,
      nodeCount: check.flow.nodes.length,
      edgeCount: check.flow.edges.length,
      receiptEvaluation,
    });
  }

  if (receiptObj?.flowId && !matchedReceiptTarget) {
    allValid = false;
    results.push({
      flowId: receiptObj.flowId,
      ok: false,
      errors: [
        {
          code: 'receipt_flow_not_found',
          path: 'flowId',
          message: `Receipt flowId "${receiptObj.flowId}" did not match any validated flow`,
        },
      ],
    });
  }

  return {
    ok: allValid,
    exitCode: allValid ? 0 : 1,
    data: {
      ok: allValid,
      localPath: localDir,
      currentCommitSha: currentCommitSha || null,
      validatedCount: targets.length,
      results,
    },
    text: '',
  };
}

function handleFlowDiff({ localDir, flags, extraPos, gitBin }) {
  const flowId = assertSafeFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
  const baseFlag = getStr(flags, 'base');
  const headFlag = getStr(flags, 'head');
  const relPath = `docs/flows/${flowId}.json`;

  const baseRef = baseFlag || 'HEAD';
  const baseGit = readJsonAtGitRef(localDir, gitBin, baseRef, relPath, {
    requireRef: Boolean(baseFlag),
  });

  let baseFlow = null;
  if (baseGit.exists) {
    const check = validateBusinessFlow(baseGit.raw, {
      filePath: relPath,
      expectedFlowId: flowId,
    });
    if (!check.ok) {
      throw new Error(
        `Invalid base flow at ${baseRef}:${relPath}: ${check.errors.map((e) => e.message).join('; ')}`
      );
    }
    baseFlow = check.flow;
  }

  let targetFlow = null;
  const headLabel = headFlag || 'WORKTREE';
  if (headFlag) {
    const headGit = readJsonAtGitRef(localDir, gitBin, headFlag, relPath, { requireRef: true });
    if (headGit.exists) {
      const check = validateBusinessFlow(headGit.raw, {
        filePath: relPath,
        expectedFlowId: flowId,
      });
      if (!check.ok) {
        throw new Error(
          `Invalid head flow at ${headFlag}:${relPath}: ${check.errors.map((e) => e.message).join('; ')}`
        );
      }
      targetFlow = check.flow;
    }
  } else {
    const diskPath = resolveFlowFilePath(localDir, flowId, '.json');
    if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) {
      const check = validateBusinessFlow(fs.readFileSync(diskPath, 'utf8'), {
        filePath: diskPath,
        expectedFlowId: flowId,
      });
      if (!check.ok) {
        throw new Error(
          `Invalid working-tree flow ${diskPath}: ${check.errors.map((e) => e.message).join('; ')}`
        );
      }
      targetFlow = check.flow;
    }
  }

  if (!baseFlow && !targetFlow) {
    throw new Error(`Flow "${flowId}" not found in ${baseRef} or ${headLabel}`);
  }

  const diff = diffBusinessFlow(baseFlow, targetFlow);
  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      flowId,
      localPath: localDir,
      baseRef,
      headRef: headLabel,
      diff,
    },
    text: '',
  };
}

function handleFlowRender({ localDir, flags, extraPos, cwd, gitBin }) {
  const explicitFlowId = getStr(flags, 'flow', 'id') || extraPos[0] || '';
  const targets = discoverFlowFiles(localDir, explicitFlowId);
  const writeMd = Boolean(flags['write-md']);

  let impacts = null;
  const impactsFlag = getStr(flags, 'impacts-json');
  const impactsMdFlag = getStr(flags, 'impacts-md');
  if (impactsFlag !== undefined && impactsMdFlag !== undefined) {
    throw new Error('Pass either --impacts-json or --impacts-md, not both');
  }
  if (impactsFlag !== undefined) {
    const impactsPath = resolveExistingInputFile(impactsFlag, cwd, localDir, 'impacts-json');
    impacts = JSON.parse(fs.readFileSync(impactsPath, 'utf8'));
  } else if (impactsMdFlag !== undefined) {
    const impactsMdPath = resolveExistingInputFile(impactsMdFlag, cwd, localDir, 'impacts-md');
    impacts = parseFlowImpacts(fs.readFileSync(impactsMdPath, 'utf8'));
  }

  let receipt = null;
  const receiptFlag = getStr(flags, 'receipt');
  if (receiptFlag !== undefined) {
    const receiptPath = resolveExistingInputFile(receiptFlag, cwd, localDir, 'receipt');
    const receiptCheck = validateFlowReceipt(fs.readFileSync(receiptPath, 'utf8'), {
      expectedFlowId: explicitFlowId ? assertSafeFlowId(explicitFlowId) : '',
    });
    if (!receiptCheck.ok) {
      throw new Error(
        `Invalid receipt ${receiptPath}: ${receiptCheck.errors.map((e) => e.message).join('; ')}`
      );
    }
    receipt = receiptCheck.receipt;
  }

  const currentCommitSha =
    getStr(flags, 'commit', 'current-commit', 'commit-sha') ||
    readGitHeadSha(localDir, gitBin);

  const flows = [];
  for (const target of targets) {
    const check = validateBusinessFlow(fs.readFileSync(target.filePath, 'utf8'), {
      filePath: target.filePath,
      expectedFlowId: explicitFlowId ? target.flowId : '',
    });
    if (!check.ok) {
      throw new Error(
        `Invalid flow ${target.filePath}: ${check.errors.map((e) => e.message).join('; ')}`
      );
    }
    const flow = check.flow;
    const applicableReceipt =
      receipt && (!receipt.flowId || receipt.flowId === flow.id) ? receipt : null;
    const receiptEvaluation = evaluateFlowReceipts(flow, applicableReceipt, { currentCommitSha });
    const mermaid = renderBusinessFlowMermaid(flow, {
      impacts,
      receipt: applicableReceipt,
      currentCommitSha,
    });

    let mdFilePath = null;
    if (writeMd) {
      const mdContent = renderBusinessFlowMarkdown(flow, {
        impacts,
        receipt: applicableReceipt,
        currentCommitSha,
      });
      mdFilePath = resolveFlowFilePath(localDir, flow.id, '.md');
      fs.writeFileSync(mdFilePath, mdContent, 'utf8');
    }

    flows.push({
      flowId: flow.id,
      title: flow.title,
      status: flow.status,
      receiptStatus: receiptEvaluation.status,
      mermaid,
      ...(mdFilePath ? { mdFilePath } : {}),
    });
  }

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      localPath: localDir,
      currentCommitSha: currentCommitSha || null,
      wroteMarkdown: writeMd,
      flows,
      ...(flows.length === 1 ? { flowId: flows[0].flowId, mermaid: flows[0].mermaid } : {}),
    },
    text: '',
  };
}

function handleFlowHistory({ localDir, flags, extraPos, gitBin }) {
  const flowId = assertSafeFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
  const limit = getNum(flags, 'limit') ?? 50;
  const history = buildFlowHistory({
    localPath: localDir,
    flowId,
    limit,
    gitBin,
  });
  return {
    ok: true,
    exitCode: 0,
    data: history,
    text: '',
  };
}

/**
 * Execute `dispatch.mjs flow <init|validate|diff|render|history>` subcommands.
 */
export async function runFlowCliCommand(
  commandKey,
  { db, cfg, flags = {}, extraPos = [], cwd = process.cwd(), env = process.env } = {}
) {
  const localDir = await resolveWorkspaceDir(db, cfg, flags, cwd);
  const gitBin = getGitResolution({ env }).bin;

  switch (commandKey) {
    case 'flow init':
      return handleFlowInit({ localDir, flags, extraPos });
    case 'flow validate':
      return handleFlowValidate({ localDir, flags, extraPos, cwd, gitBin });
    case 'flow diff':
      return handleFlowDiff({ localDir, flags, extraPos, gitBin });
    case 'flow render':
      return handleFlowRender({ localDir, flags, extraPos, cwd, gitBin });
    case 'flow history':
      return handleFlowHistory({ localDir, flags, extraPos, gitBin });
    default:
      throw new Error(`Unsupported flow subcommand: ${commandKey}`);
  }
}
