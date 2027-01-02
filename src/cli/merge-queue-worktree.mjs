import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../shared/config.mjs';
import { DispatchDb } from '../shared/db.mjs';
import { getRepoItem } from '../shared/db/layer1-repos.mjs';
import { getTaskChannelThread } from '../shared/db/task-threads.mjs';
import { buildIsolatedGitEnv, redactGithubSecrets } from '../shared/github-accounts.mjs';
import { getDataDir } from '../shared/paths.mjs';
import { openReadOnlyDispatchDb, resolveDbFilePath } from './worktree-prune-core.mjs';
import { runWorktreePruneCommand } from './worktree-prune.mjs';

export const MERGE_QUEUE_WORKTREE_FLAGS = Object.freeze(['prune-worktree', 'delete-branches']);

/**
 * Build git subprocess environment for `merge-queue run`, disabling optional locks during `--dry-run`.
 */
export function buildMergeQueueGitEnv({ creds = null, ghBin = '', env = process.env, dryRun = false } = {}) {
  const baseEnv = creds
    ? buildIsolatedGitEnv({ token: creds.token, host: creds.host, ghBin, baseEnv: env })
    : { ...env };
  return dryRun ? { ...baseEnv, GIT_OPTIONAL_LOCKS: '0' } : baseEnv;
}

function makeNullReadOnlyDb(dbPath = '') {
  return {
    dbPath,
    getKv: () => null,
    getRepoItem: () => null,
    getTaskChannelThread: () => null,
  };
}

/**
 * Resolve config and DB handle for `merge-queue run` without creating or mutating DBs during `--dry-run`.
 */
export function openMergeQueueRuntime({
  db = null,
  cfg = null,
  configPath = '',
  env = process.env,
  dryRun = false,
} = {}) {
  const targetConfigPath = configPath
    ? path.resolve(String(configPath).trim())
    : path.join(getDataDir({ env, create: !dryRun }), 'config.json');
  const effectiveCfg = cfg || loadConfig(targetConfigPath);

  if (db) {
    const rawDbPath = String(db?.dbPath || '').trim();
    const inMemoryDb = !rawDbPath || rawDbPath === ':memory:';
    const targetDbPath = inMemoryDb ? '' : path.resolve(rawDbPath);
    const dbExistedBefore = !inMemoryDb && fs.existsSync(targetDbPath);
    return {
      cfg: effectiveCfg,
      configPath: targetConfigPath,
      db,
      dbPath: targetDbPath,
      dbExistedBefore,
      inMemoryDb,
      roInitError: '',
      close: () => {},
    };
  }

  const targetDbPath = resolveDbFilePath({ env, configPath });
  const dbExistedBefore = fs.existsSync(targetDbPath);

  if (dryRun) {
    if (!dbExistedBefore) {
      return {
        cfg: effectiveCfg,
        configPath: targetConfigPath,
        db: makeNullReadOnlyDb(targetDbPath),
        dbPath: targetDbPath,
        dbExistedBefore: false,
        inMemoryDb: false,
        roInitError: '',
        close: () => {},
      };
    }
    try {
      const ro = openReadOnlyDispatchDb(targetDbPath);
      const tables = new Set(
        ro.conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
          .map((row) => String(row?.name || ''))
          .filter(Boolean)
      );
      return {
        cfg: effectiveCfg,
        configPath: targetConfigPath,
        db: {
          dbPath: targetDbPath,
          getKv: ro.roDb.getKv,
          getRepoItem: (sk, n) => (tables.has('repo_items') ? getRepoItem(ro.conn, sk, n) : null),
          getTaskChannelThread: (opts) => (tables.has('task_channel_threads') ? getTaskChannelThread(ro.conn, opts) : null),
        },
        dbPath: targetDbPath,
        dbExistedBefore: true,
        inMemoryDb: false,
        roInitError: '',
        close: () => ro.close(),
      };
    } catch (err) {
      return {
        cfg: effectiveCfg,
        configPath: targetConfigPath,
        db: makeNullReadOnlyDb(targetDbPath),
        dbPath: targetDbPath,
        dbExistedBefore: true,
        inMemoryDb: false,
        roInitError: err?.message || String(err),
        close: () => {},
      };
    }
  }

  const ownedDb = new DispatchDb(targetDbPath, { configPath: targetConfigPath });
  return {
    cfg: effectiveCfg,
    configPath: targetConfigPath,
    db: ownedDb,
    dbPath: targetDbPath,
    dbExistedBefore,
    inMemoryDb: false,
    roInitError: '',
    close: () => ownedDb.close(),
  };
}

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
  dbPath = '',
  auth,
  cwd,
  env,
  runner,
  configPath = '',
  secretsPath = '',
}) {
  const resolvedDbPath = dbPath || (db?.dbPath && db.dbPath !== ':memory:' ? db.dbPath : '');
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
    dbPath: resolvedDbPath,
    accountId: auth?.account?.id || '',
  };
}

async function executeMergeQueueWorktreePrune({
  dryRun = false,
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
  dbPath = '',
  dbExistedBefore = true,
  inMemoryDb = false,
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
  if (inMemoryDb) {
    return {
      ok: true,
      skipped: true,
      reason: 'in_memory_db_unsupported',
      detail: 'Cannot verify worker_occupancy from in-memory dispatch db',
    };
  }
  const effectiveDbPath = dbPath || (db?.dbPath && db.dbPath !== ':memory:' ? db.dbPath : '');
  if (!dbExistedBefore || (effectiveDbPath && !fs.existsSync(effectiveDbPath))) {
    return {
      ok: true,
      skipped: true,
      reason: 'dispatch_db_not_found',
      detail: `Dispatch database not found: ${effectiveDbPath || '(unknown)'}`,
    };
  }

  try {
    const res = await runWorktreePruneCommand(
      buildPruneInvocationOptions({
        rawRepoFlag,
        slug,
        issueNumber,
        dryRun,
        deleteBranches,
        localMain,
        scopeKey,
        explicitSubId,
        cfg,
        db,
        dbPath: effectiveDbPath,
        auth,
        cwd,
        env,
        runner,
        configPath,
        secretsPath,
      })
    );
    if (res?.data) return { ...res.data };
    return dryRun
      ? { ok: res?.ok !== false, dryRun: true }
      : { ok: res?.ok !== false, removed: [], skipped: [], failed: [] };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: dryRun ? 'prune_plan_failed' : 'prune_failed',
      error: redactGithubSecrets(err?.message || String(err), { knownSecrets }),
    };
  }
}

/**
 * Plan single-issue worktree prune during `merge-queue run --dry-run` with zero side effects.
 */
export function planMergeQueueWorktreePrune(opts = {}) {
  return executeMergeQueueWorktreePrune({ ...opts, dryRun: true });
}

/**
 * Execute non-fatal post-sync single-issue worktree prune for `merge-queue run`.
 */
export function runPostMergeWorktreePrune(opts = {}) {
  return executeMergeQueueWorktreePrune({ ...opts, dryRun: false });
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

  const parts = [];
  if (removedCount > 0) {
    const branchNote = deletedCount > 0
      ? `，已 CAS 删除 ${deletedCount} 个分支 (${deletedBranches.map((b) => b.branch).filter(Boolean).join(', ')})`
      : '（保留本地分支）';
    parts.push(`已移除 ${removedCount} 个${branchNote}`);
  }
  if (skippedItems.length > 0) {
    const reasons = skippedItems.map((s) => `${s.branch || `#${s.issueNumber || '?'}`}: ${s.reason || 'skipped'}`).join(', ');
    parts.push(`已跳过 ${skippedItems.length} 个 (${reasons})`);
  }
  if (failedItems.length > 0) {
    const errText = failedItems
      .map((f) => `${f?.branch || `#${f?.issueNumber || '?'}`}: ${redact(f?.error || 'failed')}`)
      .join('; ');
    parts.push(`失败 ${failedItems.length} 个 (non-fatal: ${errText})`);
  }
  if (parts.length === 0) {
    return '- worktree 清理: 无匹配的已合入 worktree';
  }
  return `- worktree 清理: ${parts.join(' | ')}`;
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
