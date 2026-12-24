import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepoSlug } from '../shared/config.mjs';
import { resolveLocalPathForRepo } from '../shared/operations/repos.mjs';
import { getGitResolution } from '../shared/paths.mjs';
import {
  buildFlowHistory,
  diffBusinessFlow,
  evaluateFlowReceipts,
  parseFlowImpacts,
  renderBusinessFlowMermaid,
  validateBusinessFlow,
  validateFlowReceipt,
} from '../shared/business-flows.mjs';
import {
  assertSafeFlowId,
  initBusinessFlowFiles,
  readGitHeadSha,
  resolveSafeFileInsideFlowsDir,
  resolveSafeFlowsContext,
  writeBusinessFlowMarkdownFile,
} from '../shared/business-flow-files.mjs';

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

function getCliFlowId(rawFlowId) {
  return assertSafeFlowId(rawFlowId, {
    emptyMessage: '--flow <flow-id> (or positional <flow-id>) is required',
  });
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

function getCliGitHeadSha(localDir, gitBin) {
  return readGitHeadSha(localDir, gitBin, { throwOnError: true }).sha;
}

function discoverFlowFiles(localDir, explicitFlowId = '') {
  const ctx = resolveSafeFlowsContext(localDir, { createIfMissing: false });
  if (explicitFlowId) {
    const cleanId = getCliFlowId(explicitFlowId);
    if (!ctx.available || !ctx.flowsDirExists) {
      throw new Error(`Flow file not found: ${path.join(localDir, 'docs', 'flows', `${cleanId}.json`)}`);
    }
    const target = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${cleanId}.json`);
    if (!target.exists) {
      throw new Error(`Flow file not found: ${target.targetPath}`);
    }
    return [{ flowId: cleanId, filePath: target.realPath }];
  }

  if (!ctx.available || !ctx.flowsDirExists) {
    throw new Error(`Business flows directory not found: ${path.resolve(localDir, 'docs', 'flows')}`);
  }
  const entries = fs
    .readdirSync(ctx.flowsDir, { withFileTypes: true })
    .filter((e) => e.name.endsWith('.json') && !e.name.endsWith('.receipt.json'))
    .map((e) => {
      const safe = resolveSafeFileInsideFlowsDir(ctx.flowsDir, e.name);
      return safe.exists
        ? {
            flowId: e.name.slice(0, -'.json'.length),
            filePath: safe.realPath,
          }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.filePath.localeCompare(b.filePath));

  if (entries.length === 0) {
    throw new Error(`No business flow JSON files found in: ${ctx.flowsDir}`);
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

function handleFlowInit({ localDir, flags, extraPos, gitBin }) {
  const flowId = getCliFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
  const title = getStr(flags, 'title') || '';
  const goal = getStr(flags, 'goal') || '';
  const status = getStr(flags, 'status') || 'draft';
  const currentCommitSha = getCliGitHeadSha(localDir, gitBin);

  const created = initBusinessFlowFiles({
    localPath: localDir,
    flowId,
    title,
    goal,
    status,
    force: Boolean(flags.force),
    currentCommitSha,
  });

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      flowId,
      filePath: created.filePath,
      mdFilePath: created.mdFilePath,
      relPath: created.relPath,
      mdRelPath: created.mdRelPath,
      overwritten: created.overwritten,
      flow: created.flow,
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
      expectedFlowId: explicitFlowId ? getCliFlowId(explicitFlowId) : '',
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
    getCliGitHeadSha(localDir, gitBin);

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
  const flowId = getCliFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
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
    const ctx = resolveSafeFlowsContext(localDir, { createIfMissing: false });
    if (ctx.available && ctx.flowsDirExists) {
      const safeFile = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${flowId}.json`);
      if (safeFile.exists) {
        const check = validateBusinessFlow(fs.readFileSync(safeFile.realPath, 'utf8'), {
          filePath: safeFile.realPath,
          expectedFlowId: flowId,
        });
        if (!check.ok) {
          throw new Error(
            `Invalid working-tree flow ${safeFile.realPath}: ${check.errors.map((e) => e.message).join('; ')}`
          );
        }
        targetFlow = check.flow;
      }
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
      expectedFlowId: explicitFlowId ? getCliFlowId(explicitFlowId) : '',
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
    getCliGitHeadSha(localDir, gitBin);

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
      const written = writeBusinessFlowMarkdownFile({
        localPath: localDir,
        flow,
        impacts,
        receipt: applicableReceipt,
        currentCommitSha,
      });
      mdFilePath = written.mdFilePath;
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
  const flowId = getCliFlowId(getStr(flags, 'flow', 'id') || extraPos[0] || '');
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
      return handleFlowInit({ localDir, flags, extraPos, gitBin });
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
