import fs from 'node:fs';
import path from 'node:path';
import { pruneOrphans } from '../shared/db/prune-orphans.mjs';
import { getDataDir } from '../shared/paths.mjs';

const ALLOWED_FLAGS = new Set([
  'data-dir',
  'dry-run',
  'apply',
  'allow-pending-inbox',
  'backup-dir',
  'help',
]);

/**
 * Execute `dispatch db prune-orphans` without instantiating `DispatchDb`
 * so Schema v7 databases blocked from auto-migration can be inspected and pruned safely.
 */
export function runDbPruneCommand({
  flags = {},
  extraPos = [],
  env = process.env,
  configPath = '',
} = {}) {
  for (const key of Object.keys(flags)) {
    if (!ALLOWED_FLAGS.has(key)) {
      throw new Error(`Unknown option "--${key}" for db prune-orphans`);
    }
  }
  if (extraPos.length > 0) {
    throw new Error(`Unexpected positional arguments for db prune-orphans: ${extraPos.join(' ')}`);
  }

  const wantsDryRun = flags['dry-run'] === true;
  const wantsApply = flags.apply === true;
  if (wantsDryRun && wantsApply) {
    throw new Error('Cannot specify both --dry-run and --apply');
  }

  let resolvedDataDir = '';
  if (flags['data-dir'] !== undefined) {
    if (typeof flags['data-dir'] !== 'string' || !flags['data-dir'].trim()) {
      throw new Error('Invalid --data-dir: path is required');
    }
    resolvedDataDir = path.resolve(flags['data-dir'].trim());
    if (!fs.existsSync(resolvedDataDir) || !fs.statSync(resolvedDataDir).isDirectory()) {
      throw new Error(`Data directory not found: ${resolvedDataDir}`);
    }
  } else {
    resolvedDataDir = getDataDir({ env });
  }

  let resolvedBackupDir = '';
  if (flags['backup-dir'] !== undefined) {
    if (typeof flags['backup-dir'] !== 'string' || !flags['backup-dir'].trim()) {
      throw new Error('Invalid --backup-dir: path is required');
    }
    resolvedBackupDir = path.resolve(flags['backup-dir'].trim());
  }

  const resolvedConfigPath = configPath
    ? path.resolve(configPath)
    : path.join(resolvedDataDir, 'config.json');

  const data = pruneOrphans({
    dataDir: resolvedDataDir,
    dbPath: path.join(resolvedDataDir, 'dispatch.db'),
    configPath: resolvedConfigPath,
    apply: wantsApply,
    allowPendingInbox: Boolean(flags['allow-pending-inbox']),
    backupDir: resolvedBackupDir,
  });

  return { ok: true, exitCode: 0, data, text: '' };
}
