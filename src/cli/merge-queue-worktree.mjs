import { redactGithubSecrets } from '../shared/github-accounts.mjs';
import { runWorktreePruneCommand } from './worktree-prune.mjs';

export const MERGE_QUEUE_WORKTREE_FLAGS = Object.freeze(['prune-worktree', 'delete-branches']);

/**
 * Parse and validate worktree-prune flags for `merge-queue run`.
 */
export function parseMergeQueueWorktreeFlags(flags = {}) {
  const pruneWorktree = flags['prune-worktree'] !== false;
  const deleteBranches = flags['delete-branches'] === true;
  if (!pruneWorktree && deleteBranches) {
    throw new Error('Cannot specify --delete-branches with --no-prune-worktree');
  }
  return { pruneWorktree, deleteBranches };
}

function buildPruneInvocationOptions({
  rawRepoFlag = '',
  slug,
  issueNumber,
  dryRun = false,
  deleteBranches = false,
  localMain,
  scopeKey = '',
  explicitSubId = '',
  cfg,
  db,
  auth,
  cwd,
  env,
  runner,
  configPath = '',
  secretsPath = '',
}) {
  return {
    flags: {
      repo: rawRepoFlag || slug,
      issue: String(issueNumber),
      ...(dryRun ? { 'dry-run': true } : { apply: true }),
      'delete-branches': Boolean(deleteBranches),
      'local-path': localMain.localPath,
      ...(scopeKey ? { 'scope-key': scopeKey } : {}),
      ...(explicitSubId ? { sub: explicitSubId } : {}),
    },
    cwd,
    env,
    execFn: runner,
    configPath,
    secretsPath,
    cfg,
    dbPath: db?.dbPath || '',
    accountId: auth?.account?.id || '',
  };
}

/**
 * Plan single-issue worktree prune during `merge-queue run --dry-run` with zero side effects.
 */
export async function planMergeQueueWorktreePrune({
  noSync = false,
  pruneWorktree = true,
  deleteBranches = false,
  rawRepoFlag = '',
  slug,
  issueNumber,
  localMain = null,
  scopeKey = '',
  explicitSubId = '',
  cfg,
  db,
  auth,
  cwd,
  env,
  runner,
  configPath = '',
  secretsPath = '',
  knownSecrets = [],
}) {
  if (noSync) return { ok: true, skipped: true, reason: 'no_sync_flag' };
  if (!pruneWorktree) return { ok: true, skipped: true, reason: 'no_prune_worktree_flag' };
  if (!localMain?.localPath) return { ok: true, skipped: true, reason: 'no_local_path' };

  try {
    const res = await runWorktreePruneCommand(
      buildPruneInvocationOptions({
        rawRepoFlag,
        slug,
        issueNumber,
        dryRun: true,
        deleteBranches,
        localMain,
        scopeKey,
        explicitSubId,
        cfg,
        db,
        auth,
        cwd,
        env,
        runner,
        configPath,
        secretsPath,
      })
    );
    return res?.data ? { ...res.data } : { ok: res?.ok !== false, dryRun: true };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: 'prune_plan_failed',
      error: redactGithubSecrets(err?.message || String(err), { knownSecrets }),
    };
  }
}

/**
 * Execute non-fatal post-sync single-issue worktree prune for `merge-queue run`.
 */
export async function runPostMergeWorktreePrune({
  noSync = false,
  pruneWorktree = true,
  deleteBranches = false,
  rawRepoFlag = '',
  slug,
  issueNumber,
  localMain = null,
  scopeKey = '',
  explicitSubId = '',
  cfg,
  db,
  auth,
  cwd,
  env,
  runner,
  configPath = '',
  secretsPath = '',
  knownSecrets = [],
}) {
  if (noSync) return { ok: true, skipped: true, reason: 'no_sync_flag' };
  if (!pruneWorktree) return { ok: true, skipped: true, reason: 'no_prune_worktree_flag' };
  if (!localMain?.localPath) return { ok: true, skipped: true, reason: 'no_local_path' };

  try {
    const res = await runWorktreePruneCommand(
      buildPruneInvocationOptions({
        rawRepoFlag,
        slug,
        issueNumber,
        dryRun: false,
        deleteBranches,
        localMain,
        scopeKey,
        explicitSubId,
        cfg,
        db,
        auth,
        cwd,
        env,
        runner,
        configPath,
        secretsPath,
      })
    );
    return res?.data ? { ...res.data } : { ok: res?.ok !== false, removed: [], skipped: [], failed: [] };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: 'prune_failed',
      error: redactGithubSecrets(err?.message || String(err), { knownSecrets }),
    };
  }
}

/**
 * Format a single-line Slack receipt summary for post-merge worktree prune.
 */
export function formatWorktreePruneSummaryLine(worktreePrune, knownSecrets = []) {
  if (!worktreePrune || typeof worktreePrune !== 'object') return '';
  const redact = (text) => redactGithubSecrets(text, { knownSecrets });

  if (worktreePrune.skipped === true) {
    return `- worktree 清理: 已跳过 (${worktreePrune.reason || 'skipped'})`;
  }
  if (worktreePrune.ok === false && worktreePrune.error) {
    return `- worktree 清理: 失败 (non-fatal: ${redact(worktreePrune.error)})`;
  }

  const removed = Array.isArray(worktreePrune.removed) ? worktreePrune.removed : [];
  const deletedBranches = Array.isArray(worktreePrune.deletedBranches) ? worktreePrune.deletedBranches : [];
  const skippedItems = Array.isArray(worktreePrune.skipped) ? worktreePrune.skipped : [];
  const failedItems = Array.isArray(worktreePrune.failed) ? worktreePrune.failed : [];
  const removedCount = worktreePrune.summary?.removed ?? removed.length;
  const deletedCount = worktreePrune.summary?.deletedBranches ?? deletedBranches.length;

  if (removedCount > 0) {
    const branchNote = deletedCount > 0
      ? `，已 CAS 删除 ${deletedCount} 个分支 (${deletedBranches.map((b) => b.branch).filter(Boolean).join(', ')})`
      : '（保留本地分支）';
    return `- worktree 清理: 已移除 ${removedCount} 个${branchNote}`;
  }
  if (failedItems.length > 0) {
    const errText = failedItems.map((f) => redact(f?.error || 'failed')).join('; ');
    return `- worktree 清理: 失败 (non-fatal: ${errText})`;
  }
  if (skippedItems.length > 0) {
    const reasons = skippedItems.map((s) => `${s.branch || `#${s.issueNumber || '?'}`}: ${s.reason || 'skipped'}`).join(', ');
    return `- worktree 清理: 已跳过 (${reasons})`;
  }
  return '- worktree 清理: 无匹配的已合入 worktree';
}

/**
 * Build the Slack Control thread receipt message after merge-queue completes.
 */
export function buildSlackReceiptText({
  slug,
  issueNumber,
  prNumber,
  mergedSha,
  specRev,
  parentState,
  noSync,
  syncReport,
  worktreePrune = null,
  knownSecrets = [],
}) {
  const lines = [
    `[Merge Queue] ${slug} #${issueNumber} (PR #${prNumber}) 已合入 main`,
    `- mergedSha: \`${mergedSha}\``,
    `- Spec-Rev: \`${specRev}\` | Issue #${issueNumber}: \`stage:done\``,
  ];
  if (parentState?.parentClosed) {
    lines.push(
      parentState.parentLabelUpdateError
        ? `- 父跟踪单 #${parentState.parentNumber}: 已汇总关闭，但标记 \`stage:done\` 失败 (${parentState.parentLabelUpdateError})`
        : `- 父跟踪单 #${parentState.parentNumber}: 已汇总关闭并标记 \`stage:done\``
    );
  } else if (parentState?.parentCloseSkipped && parentState.parentCloseReason !== 'no_parent_specified') {
    lines.push(`- 父跟踪单收口跳过: ${parentState.parentCloseReason}`);
  }
  if (noSync) {
    lines.push('- 本机插件同步: 已跳过 (--no-sync)');
  } else if (syncReport) {
    const syncedSummary = syncReport.synced
      .map((e) => `${e.hostId} (app.html ${e.appHtmlSize} B, MCP ${e.toolCount} tools, maxLen=${e.maxToolNameLength})`)
      .join('; ');
    const skippedSummary = syncReport.skipped.length > 0 ? syncReport.skipped.map((s) => s.hostId).join(', ') : 'none';
    lines.push(`- 本机插件同步完成: ${syncedSummary}`);
    lines.push(`- 未安装跳过: ${skippedSummary}`);
    lines.push('- 请重启/重载一次对应已同步桌面宿主（Antigravity / Codex / DeepSeek Harness），使 Sidecar、MCP Server 与侧栏面板加载新包。');
  }
  const pruneLine = formatWorktreePruneSummaryLine(worktreePrune, knownSecrets);
  if (pruneLine) lines.push(pruneLine);
  return lines.join('\n');
}
