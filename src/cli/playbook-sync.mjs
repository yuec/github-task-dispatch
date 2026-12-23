import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepoSlug } from '../shared/config.mjs';
import { buildFactoryScaffoldFiles } from '../shared/factory-init.mjs';
import { resolveLocalPathForRepo } from '../shared/operations/repos.mjs';

export const PLAYBOOK_REL_PATHS = Object.freeze([
  'factory/playbooks/control.md',
  'factory/playbooks/planner.md',
  'factory/playbooks/worker.md',
  'factory/playbooks/judge.md',
  'factory/playbooks/sensor.md',
]);

function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function extractHeadings(lines) {
  return lines.map((l) => l.trim()).filter((l) => /^#{1,3}\s+\S/.test(l));
}

function computeLcsOps(aLines, bLines) {
  const m = aLines.length;
  const n = bLines.length;
  // Standard DP table (playbooks are small ~30-120 lines)
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aLines[i] === bLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      ops.push({ type: 'eq', line: aLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', line: aLines[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', line: bLines[j] });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', line: aLines[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', line: bLines[j] });
    j += 1;
  }
  return ops;
}

/**
 * Compute a concise diff summary and detect local-only / custom content
 * between a local playbook file and the rendered canonical template.
 */
export function computePlaybookLineDiff(localText, renderedText) {
  const localNorm = normalizeLineEndings(localText);
  const renderedNorm = normalizeLineEndings(renderedText);
  const localLines = localNorm.split('\n');
  const renderedLines = renderedNorm.split('\n');

  if (localNorm === renderedNorm) {
    return {
      identical: true,
      localLineCount: localLines.length,
      templateLineCount: renderedLines.length,
      addedCount: 0,
      removedCount: 0,
      missingHeadings: [],
      localOnlyHeadings: [],
      localOnlySample: [],
      previewHunks: [],
      hasCustomContent: false,
      summary: 'in sync (0 lines changed)',
    };
  }

  const ops = computeLcsOps(localLines, renderedLines);
  const added = ops.filter((op) => op.type === 'add' && op.line.trim() !== '');
  const removed = ops.filter((op) => op.type === 'del' && op.line.trim() !== '');

  const localHeadingSet = new Set(extractHeadings(localLines));
  const templateHeadingSet = new Set(extractHeadings(renderedLines));
  const missingHeadings = [...templateHeadingSet].filter((h) => !localHeadingSet.has(h));
  const localOnlyHeadings = [...localHeadingSet].filter((h) => !templateHeadingSet.has(h));

  const previewHunks = ops
    .filter((op) => op.type !== 'eq' && op.line.trim() !== '')
    .slice(0, 12)
    .map((op) => `${op.type === 'add' ? '+' : '-'} ${op.line.slice(0, 140)}`);

  const localOnlySample = removed.slice(0, 5).map((op) => op.line.trim().slice(0, 140));
  const hasCustomContent = removed.length > 0 || localOnlyHeadings.length > 0;

  const summaryParts = [`+${added.length}/-${removed.length} non-empty lines`];
  if (missingHeadings.length > 0) {
    summaryParts.push(`missing sections: ${missingHeadings.slice(0, 3).join(', ')}`);
  }
  if (localOnlyHeadings.length > 0) {
    summaryParts.push(`local-only sections: ${localOnlyHeadings.slice(0, 3).join(', ')}`);
  }

  return {
    identical: false,
    localLineCount: localLines.length,
    templateLineCount: renderedLines.length,
    addedCount: added.length,
    removedCount: removed.length,
    missingHeadings,
    localOnlyHeadings,
    localOnlySample,
    previewHunks,
    hasCustomContent,
    summary: summaryParts.join('; '),
  };
}

function buildBackupPath(absLocalPath, relPath, stamp) {
  const baseName = path.basename(relPath);
  return path.join(absLocalPath, 'factory', 'playbooks', '.backups', `${baseName}.${stamp}.bak`);
}

/**
 * Preview (default) or apply (`--apply`) synchronization of local
 * `factory/playbooks/{control,planner,worker,judge,sensor}.md` against current plugin templates.
 */
export async function runFactorySyncPlaybooks(
  db,
  cfg,
  {
    repo = '',
    localPath = '',
    apply = false,
    dryRun = false,
    hostPaths = [],
    cliCommand = '',
    nowMs = Date.now(),
  } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('--repo <owner/repo> is required');
  }

  const { localPath: resolvedPath, autoDetected } = await resolveLocalPathForRepo(db, cfg, slug, {
    explicitLocalPath: localPath,
    hostPaths,
  });
  const trimmedPath = String(resolvedPath || '').trim();
  if (!trimmedPath) {
    throw new Error(`Valid --local-path <dir> is required (could not resolve local directory for ${slug})`);
  }
  const absLocalPath = path.resolve(trimmedPath);
  if (!fs.existsSync(absLocalPath) || !fs.statSync(absLocalPath).isDirectory()) {
    throw new Error(`Local repository directory not found: ${absLocalPath}`);
  }

  const scaffoldFiles = buildFactoryScaffoldFiles(slug, { cliCommand });
  const playbookByRel = new Map(
    scaffoldFiles
      .filter((f) => PLAYBOOK_REL_PATHS.includes(f.relPath))
      .map((f) => [f.relPath, f.content])
  );

  // Explicit --dry-run overrides --apply; default without --apply is preview-only.
  const shouldApply = Boolean(apply) && !Boolean(dryRun);
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');

  const files = [];
  const warnings = [];
  const backupsCreated = [];

  for (const relPath of PLAYBOOK_REL_PATHS) {
    const renderedContent = playbookByRel.get(relPath);
    if (renderedContent === undefined) continue;

    const absTarget = path.resolve(absLocalPath, relPath);
    if (!absTarget.startsWith(`${absLocalPath}${path.sep}`)) {
      throw new Error(`Unsafe playbook path: ${relPath}`);
    }

    const exists = fs.existsSync(absTarget);
    const localContent = exists ? fs.readFileSync(absTarget, 'utf8') : '';

    if (!exists) {
      const templateLineCount = normalizeLineEndings(renderedContent).split('\n').length;
      const diff = {
        identical: false,
        localLineCount: 0,
        templateLineCount,
        addedCount: templateLineCount,
        removedCount: 0,
        missingHeadings: extractHeadings(normalizeLineEndings(renderedContent).split('\n')),
        localOnlyHeadings: [],
        localOnlySample: [],
        previewHunks: [`+ <new file: ${templateLineCount} lines>`],
        hasCustomContent: false,
        summary: `missing locally; template has ${templateLineCount} lines`,
      };

      let action = 'would_create';
      if (shouldApply) {
        fs.mkdirSync(path.dirname(absTarget), { recursive: true });
        fs.writeFileSync(absTarget, renderedContent, 'utf8');
        action = 'created';
      }

      files.push({
        relPath,
        exists: false,
        status: 'missing',
        hasDiff: true,
        action,
        backupPath: null,
        diff,
      });
      continue;
    }

    const diff = computePlaybookLineDiff(localContent, renderedContent);
    if (diff.identical) {
      files.push({
        relPath,
        exists: true,
        status: 'in_sync',
        hasDiff: false,
        action: 'unchanged',
        backupPath: null,
        diff,
      });
      continue;
    }

    const status = diff.hasCustomContent ? 'modified_or_outdated' : 'outdated';
    let customNotice = '';
    if (diff.hasCustomContent) {
      customNotice =
        `${relPath}: 检测到本地存在与当前模板不同的定制/旧版片段（-${diff.removedCount} 行` +
        `${diff.localOnlyHeadings.length ? `，含标题 ${diff.localOnlyHeadings.join(', ')}` : ''}），` +
        (shouldApply ? '已在覆盖前自动备份原文件。' : '默认预览不改磁盘；确认同步请加 --apply（将先备份原文件）。');
      warnings.push(customNotice);
    }

    let action = 'would_update';
    let backupPath = null;
    if (shouldApply) {
      backupPath = buildBackupPath(absLocalPath, relPath, stamp);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, localContent, 'utf8');
      backupsCreated.push(backupPath);
      fs.writeFileSync(absTarget, renderedContent, 'utf8');
      action = 'updated';
    }

    files.push({
      relPath,
      exists: true,
      status,
      hasDiff: true,
      action,
      backupPath,
      ...(customNotice ? { customNotice } : {}),
      diff,
    });
  }

  const diffCount = files.filter((f) => f.hasDiff).length;
  const inSyncCount = files.length - diffCount;
  const customDiffCount = files.filter((f) => f.hasDiff && f.diff?.hasCustomContent).length;

  return {
    ok: true,
    dryRun: !shouldApply,
    applied: shouldApply,
    repo: slug,
    localPath: absLocalPath,
    autoDetected,
    totalFiles: files.length,
    diffCount,
    inSyncCount,
    customDiffCount,
    backupsCreated,
    warnings,
    files,
  };
}
