import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FLOW_ID_RE,
  createInitialBusinessFlow,
  parseFlowImpacts,
  renderBusinessFlowMarkdown,
  validateBusinessFlow,
  validateFlowReceipt,
} from './business-flows.mjs';

const GIT_EXEC_OPTS = (cwd, maxBuffer = 10 * 1024 * 1024) => ({
  cwd,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  maxBuffer,
});

function statNoFollow(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function isWithinDir(baseRealDir, targetRealPath) {
  return targetRealPath === baseRealDir || targetRealPath.startsWith(`${baseRealDir}${path.sep}`);
}

export function assertSafeFlowId(rawFlowId, { emptyMessage = '' } = {}) {
  const clean = String(rawFlowId || '').trim();
  if (!clean) {
    throw new Error(emptyMessage || `Invalid flow id "${rawFlowId}": must match ${FLOW_ID_RE}`);
  }
  if (!FLOW_ID_RE.test(clean)) {
    throw new Error(`Invalid flow id "${rawFlowId}": must match ${FLOW_ID_RE}`);
  }
  return clean;
}

function assertSafeDir(dirPath, repoRoot, label) {
  const lstat = statNoFollow(dirPath);
  if (!lstat) return { exists: false, realPath: '' };
  if (lstat.isSymbolicLink()) {
    let realTarget = '';
    try {
      realTarget = fs.realpathSync(dirPath);
    } catch {
      throw new Error(`Unsafe ${label} directory: symlink escapes repository root`);
    }
    if (!isWithinDir(repoRoot, realTarget)) {
      throw new Error(`Unsafe ${label} directory: symlink escapes repository root`);
    }
    if (!fs.statSync(realTarget).isDirectory()) {
      throw new Error(`${label} exists but is not a directory`);
    }
    return { exists: true, realPath: realTarget };
  }
  const realTarget = fs.realpathSync(dirPath);
  if (!isWithinDir(repoRoot, realTarget)) {
    throw new Error(`Unsafe ${label} directory: symlink escapes repository root`);
  }
  if (!lstat.isDirectory()) {
    throw new Error(`${label} exists but is not a directory`);
  }
  return { exists: true, realPath: realTarget };
}

/**
 * Resolve `repoRoot` and `docs/flows` safely, rejecting symlink escapes and non-directory targets.
 * When `createIfMissing` is true, creates `docs/flows` only after verifying `repoRoot` and `docs`.
 */
export function resolveSafeFlowsContext(localPath, { createIfMissing = false } = {}) {
  const trimmed = String(localPath || '').trim();
  if (!trimmed || !fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
    if (createIfMissing) {
      throw new Error(`Local directory not found: ${trimmed || '(empty)'}`);
    }
    return { available: false, repoRoot: '', flowsDir: '', flowsDirExists: false };
  }

  const repoRoot = fs.realpathSync(path.resolve(trimmed));
  const docsDir = path.join(repoRoot, 'docs');
  const docsState = assertSafeDir(docsDir, repoRoot, 'docs');
  if (!docsState.exists && createIfMissing) {
    fs.mkdirSync(docsDir, { recursive: true });
    assertSafeDir(docsDir, repoRoot, 'docs');
  }

  const flowsDir = path.join(docsDir, 'flows');
  const flowsState = assertSafeDir(flowsDir, repoRoot, 'docs/flows');
  if (!flowsState.exists) {
    if (!createIfMissing) {
      return { available: true, repoRoot, flowsDir, flowsDirExists: false };
    }
    fs.mkdirSync(flowsDir, { recursive: true });
    const createdState = assertSafeDir(flowsDir, repoRoot, 'docs/flows');
    return { available: true, repoRoot, flowsDir: createdState.realPath, flowsDirExists: true };
  }

  return { available: true, repoRoot, flowsDir: flowsState.realPath, flowsDirExists: true };
}

/**
 * Resolve a target path inside `realFlowsDir`, rejecting directory traversal (`../`) and symlink escapes.
 */
export function resolveSafeFileInsideFlowsDir(realFlowsDir, ...segments) {
  const target = path.resolve(realFlowsDir, ...segments);
  if (!target.startsWith(`${realFlowsDir}${path.sep}`)) {
    throw new Error('Unsafe flow path: directory traversal rejected');
  }
  const lstat = statNoFollow(target);
  if (!lstat) {
    return { exists: false, realPath: '', targetPath: target };
  }
  if (lstat.isSymbolicLink()) {
    let realFile = '';
    try {
      realFile = fs.realpathSync(target);
    } catch {
      throw new Error('Unsafe flow path: symlink escapes docs/flows');
    }
    if (!realFile.startsWith(`${realFlowsDir}${path.sep}`)) {
      throw new Error('Unsafe flow path: symlink escapes docs/flows');
    }
    if (!fs.statSync(realFile).isFile()) {
      throw new Error('Flow target exists but is not a regular file');
    }
    return { exists: true, realPath: realFile, targetPath: target };
  }
  const realFile = fs.realpathSync(target);
  if (!realFile.startsWith(`${realFlowsDir}${path.sep}`)) {
    throw new Error('Unsafe flow path: symlink escapes docs/flows');
  }
  if (!lstat.isFile()) {
    throw new Error('Flow target exists but is not a regular file');
  }
  return { exists: true, realPath: realFile, targetPath: target };
}

/**
 * Atomically write UTF-8 text via a temporary sibling file + `renameSync`.
 */
export function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      if (cleanupErr?.code !== 'ENOENT') {
        console.warn(`Failed to clean temp flow file ${tmpPath}:`, cleanupErr);
      }
    }
    throw err;
  }
}

/**
 * Atomically write `docs/flows/<flowId>.md` derived from a validated flow object.
 */
export function writeBusinessFlowMarkdownFile({
  localPath,
  flow,
  impacts = null,
  receipt = null,
  currentCommitSha = '',
} = {}) {
  const check = validateBusinessFlow(flow);
  if (!check.ok) {
    throw new Error(`Invalid business flow: ${check.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
  }
  const validFlow = check.flow;
  const ctx = resolveSafeFlowsContext(localPath, { createIfMissing: true });
  const mdTarget = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${validFlow.id}.md`);
  const mdPath = mdTarget.exists ? mdTarget.realPath : mdTarget.targetPath;
  const mdContent = renderBusinessFlowMarkdown(validFlow, {
    impacts,
    receipt,
    currentCommitSha,
  });
  atomicWriteFileSync(mdPath, mdContent);
  return {
    repoRoot: ctx.repoRoot,
    mdFilePath: mdPath,
    mdRelPath: `docs/flows/${validFlow.id}.md`,
    mdContent,
  };
}

/**
 * Atomically write `docs/flows/<flowId>.json` and derive `docs/flows/<flowId>.md`.
 */
export function writeBusinessFlowArtifacts({
  localPath,
  flow,
  impacts = null,
  receipt = null,
  currentCommitSha = '',
} = {}) {
  const check = validateBusinessFlow(flow);
  if (!check.ok) {
    throw new Error(`Invalid business flow: ${check.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
  }
  const validFlow = check.flow;
  const ctx = resolveSafeFlowsContext(localPath, { createIfMissing: true });
  const jsonTarget = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${validFlow.id}.json`);
  const mdTarget = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${validFlow.id}.md`);

  const jsonPath = jsonTarget.exists ? jsonTarget.realPath : jsonTarget.targetPath;
  const mdPath = mdTarget.exists ? mdTarget.realPath : mdTarget.targetPath;
  const jsonContent = `${JSON.stringify(validFlow, null, 2)}\n`;
  const mdContent = renderBusinessFlowMarkdown(validFlow, {
    impacts,
    receipt,
    currentCommitSha,
  });

  atomicWriteFileSync(jsonPath, jsonContent);
  atomicWriteFileSync(mdPath, mdContent);

  return {
    repoRoot: ctx.repoRoot,
    filePath: jsonPath,
    mdFilePath: mdPath,
    relPath: `docs/flows/${validFlow.id}.json`,
    mdRelPath: `docs/flows/${validFlow.id}.md`,
    flow: validFlow,
  };
}

/**
 * Initialize a new Business Flow Map v1 skeleton (`draft` by default) atomically,
 * writing both `.json` and `.md` and failing closed when `.json` exists without `force`.
 */
export function initBusinessFlowFiles({
  localPath,
  flowId,
  title = '',
  goal = '',
  status = 'draft',
  force = false,
  currentCommitSha = '',
} = {}) {
  const cleanId = assertSafeFlowId(flowId);
  if (status !== 'draft' && status !== 'confirmed') {
    throw new Error(`Invalid status "${status}": expected draft or confirmed`);
  }

  const ctx = resolveSafeFlowsContext(localPath, { createIfMissing: true });
  const jsonTarget = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${cleanId}.json`);
  if (jsonTarget.exists && !force) {
    throw new Error(`Flow already exists at ${jsonTarget.realPath} (pass --force to overwrite)`);
  }

  const flow = createInitialBusinessFlow({ id: cleanId, title, goal, status });
  const written = writeBusinessFlowArtifacts({
    localPath: ctx.repoRoot,
    flow,
    currentCommitSha,
  });

  return {
    ok: true,
    flowId: cleanId,
    overwritten: jsonTarget.exists,
    ...written,
  };
}

/**
 * Validate an existing `docs/flows/<flowId>.json`, upgrade `status` to `'confirmed'`,
 * and atomically write `.json` + re-export `.md`.
 */
export function confirmBusinessFlowFiles({
  localPath,
  flowId,
  receipt = null,
  currentCommitSha = '',
} = {}) {
  const cleanId = assertSafeFlowId(flowId);
  const ctx = resolveSafeFlowsContext(localPath, { createIfMissing: false });
  if (!ctx.available) {
    throw new Error(`Local directory not found: ${localPath || '(empty)'}`);
  }
  if (!ctx.flowsDirExists) {
    throw new Error(`Business flows directory not found: ${ctx.flowsDir}`);
  }

  const jsonTarget = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${cleanId}.json`);
  if (!jsonTarget.exists) {
    throw new Error(`Flow file not found: docs/flows/${cleanId}.json`);
  }

  const raw = fs.readFileSync(jsonTarget.realPath, 'utf8');
  const check = validateBusinessFlow(raw, {
    filePath: jsonTarget.realPath,
    expectedFlowId: cleanId,
  });
  if (!check.ok) {
    throw new Error(
      `Invalid business flow "${cleanId}": ${check.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`
    );
  }

  const confirmedFlow = { ...check.flow, status: 'confirmed' };
  const written = writeBusinessFlowArtifacts({
    localPath: ctx.repoRoot,
    flow: confirmedFlow,
    receipt,
    currentCommitSha,
  });

  return {
    ok: true,
    flowId: cleanId,
    previousStatus: check.flow.status,
    ...written,
  };
}

/**
 * Ensure a valid local `draft` flow exists for `flowId`: validates existing `.json` (and backfills `.md`
 * if absent) or atomically creates initial `.json` + `.md` without overwriting existing files.
 */
export function ensureLocalDraftFlowFiles({
  ctx,
  flowId,
  title = '',
  goal = '',
  currentCommitSha = '',
} = {}) {
  const cleanId = assertSafeFlowId(flowId);
  if (ctx.flowsDirExists) {
    const existingJson = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${cleanId}.json`);
    if (existingJson.exists) {
      const raw = fs.readFileSync(existingJson.realPath, 'utf8');
      const check = validateBusinessFlow(raw, {
        filePath: existingJson.realPath,
        expectedFlowId: cleanId,
      });
      if (!check.ok) {
        throw new Error(
          `Existing flow "${cleanId}" is invalid: ${check.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`
        );
      }
      if (check.flow.status === 'confirmed') {
        const err = new Error(`该业务线 "${cleanId}" 已确认基线（confirmed），不支持再次发起冷启动起草`);
        err.code = 'flow_already_confirmed';
        throw err;
      }
      const existingMd = resolveSafeFileInsideFlowsDir(ctx.flowsDir, `${cleanId}.md`);
      if (!existingMd.exists) {
        writeBusinessFlowMarkdownFile({ localPath: ctx.repoRoot, flow: check.flow, currentCommitSha });
      }
      return { flow: check.flow, localDraftCreated: false, localDraftExisted: true };
    }
  }
  const created = initBusinessFlowFiles({
    localPath: ctx.repoRoot,
    flowId: cleanId,
    title,
    goal,
    status: 'draft',
    force: false,
    currentCommitSha,
  });
  return { flow: created.flow, localDraftCreated: true, localDraftExisted: false };
}

/** Read `git rev-parse HEAD` safely; returns `{ sha, gitError }` or throws when `throwOnError` is true. */
export function readGitHeadSha(
  localDir,
  gitBin = 'git',
  { execFileSyncFn = execFileSync, throwOnError = false } = {}
) {
  try {
    return {
      sha: execFileSyncFn(gitBin, ['rev-parse', 'HEAD'], GIT_EXEC_OPTS(localDir)).trim(),
      gitError: '',
    };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '').trim();
    if (/not a git repository|does not have any commits yet|ambiguous argument 'HEAD'|unknown revision|bad revision|needed a single revision/i.test(msg)) {
      return { sha: '', gitError: '' };
    }
    if (throwOnError) {
      throw new Error(`Failed to resolve git HEAD at ${localDir}: ${msg || String(err)}`);
    }
    return { sha: '', gitError: msg || 'git rev-parse HEAD failed' };
  }
}

/** Read and validate `docs/flows/<flowId>.json` at `HEAD` without masking real git failures. */
export function readFlowAtHead(repoRoot, flowId, gitBin = 'git', execFileSyncFn = execFileSync) {
  try {
    const raw = execFileSyncFn(gitBin, ['show', `HEAD:docs/flows/${flowId}.json`], GIT_EXEC_OPTS(repoRoot));
    const parsed = validateBusinessFlow(raw, { expectedFlowId: flowId });
    return { existsAtHead: true, valid: parsed.ok, flow: parsed.ok ? parsed.flow : null, gitError: '' };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '').trim();
    if (/does not exist in|exists on disk, but not in|path .* does not exist|invalid object name|not a git repository|unknown revision|bad revision|ambiguous argument 'HEAD'/i.test(msg)) {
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

/** Load and validate a FlowReceipt v1 artifact from `docs/flows/receipts/<id>.json` or `<id>.receipt.json`. */
export function loadReceiptForFlow(realFlowsDir, flowId) {
  for (const segs of [['receipts', `${flowId}.json`], [`${flowId}.receipt.json`]]) {
    let resolved;
    try {
      resolved = resolveSafeFileInsideFlowsDir(realFlowsDir, ...segs);
    } catch (err) {
      return { receipt: null, receiptPath: '', receiptError: err instanceof Error ? err.message : String(err) };
    }
    if (!resolved.exists) continue;
    try {
      const check = validateFlowReceipt(fs.readFileSync(resolved.realPath, 'utf8'), { expectedFlowId: flowId });
      if (!check.ok) {
        return { receipt: null, receiptPath: segs.join('/'), receiptError: check.errors.map((e) => `${e.path}: ${e.message}`).join('; ') };
      }
      return { receipt: check.receipt, receiptPath: segs.join('/'), receiptError: '' };
    } catch (err) {
      return { receipt: null, receiptPath: segs.join('/'), receiptError: err instanceof Error ? err.message : String(err) };
    }
  }
  return { receipt: null, receiptPath: '', receiptError: '' };
}

/** Detect whether an open GitHub Issue is already a Control draft request for `flowId`. */
export function isOpenFlowDraftRequestIssue(item, flowId) {
  if (!item || item.pull_request || item.kind === 'pr') return false;
  if (String(item.state || 'open').toLowerCase() !== 'open') return false;
  const body = String(item.body || '');
  if (body.includes(`<!-- gtd:flow-draft:${flowId} -->`)) return true;
  const labels = Array.isArray(item.labels)
    ? item.labels.map((l) => (typeof l === 'string' ? l : String(l?.name || ''))).filter(Boolean)
    : [];
  const isSpec = item.stage === 'stage:spec' || labels.includes('stage:spec');
  if (!isSpec) return false;
  if (!parseFlowImpacts(body, { strict: false }).some((imp) => imp.flow === flowId)) return false;
  return (
    body.includes(`docs/flows/${flowId}.json`) ||
    String(item.title || '').includes(`(${flowId})`) ||
    String(item.title || '').includes('起草业务地图')
  );
}

/** Build the standard `stage:spec` GitHub Issue spec asking Control to draft a real Business Flow Map. */
export function buildFlowDraftIssueSpec({ repoSlug, flow }) {
  if (!flow || flow.status !== 'draft') {
    throw new Error(`Cannot build cold-start draft issue for non-draft flow "${flow?.id || ''}"`);
  }
  const title = `spec(flows): 起草业务地图 ${flow.title} (${flow.id})`;
  const body = [
    'Spec-Rev: r1',
    `<!-- gtd:flow-draft:${flow.id} -->`,
    '',
    '## Root Cause & Anti-Goals',
    '',
    `- 目标仓库：\`${repoSlug}\``,
    `- 目标业务线：\`${flow.id}\`（${flow.title}）`,
    `- 业务目标：${flow.goal}`,
    `- 当前已生成本地冷启动草案：\`docs/flows/${flow.id}.json\` 与 \`docs/flows/${flow.id}.md\`（\`status: "draft"\`）。`,
    '',
    '### 起草要求',
    `1. 结合 \`${repoSlug}\` 代码仓现状梳理真实端到端业务主流程、核心参与角色（\`actors\`）、关键决策/等待节点与异常分支（\`edges\`）。`,
    '2. 为每个核心节点编写正/反 `假如 / 当 / 那么`（`given / when / then`）业务验收场景（`scenarios`）。',
    '3. 全程使用面向业务方的自然语言描述节点与规则，严禁在业务地图中写入类名、函数名或文件内部实现细节。',
    `4. 将完善后的业务地图写入 \`docs/flows/${flow.id}.json\` 并同步导出 \`docs/flows/${flow.id}.md\`（保持 \`status: "draft"\`），完成后交人工在侧栏审阅并确认基线。`,
    '',
    '## Flow-Impact',
    `- flow: ${flow.id} | node: start | change: modify | note: 请 Control 结合代码仓梳理真实主流程、角色、异常分支与假如-当-那么场景后交人工确认`,
    '',
    '## 验收标准（EARS）',
    `- **AC-1**：WHEN 完善 \`docs/flows/${flow.id}.json\` 后，THE SYSTEM SHALL 通过 \`flow validate --flow ${flow.id}\` 校验且同步导出 \`docs/flows/${flow.id}.md\`（零 \`U+00B7\`、零技术黑话）。`,
    `- **AC-2**：WHEN 侧栏展示 \`${flow.id}\` 草案时，THE SYSTEM SHALL 覆盖真实主干步骤、核心角色、异常分支与可验证场景，待人工审阅后点击「确认基线」。`,
    '',
  ].join('\n');
  return { title, body };
}
