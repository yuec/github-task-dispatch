import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeConfig,
  normalizeRepoSlug,
  saveConfig,
  upsertRepo,
  upsertSubscription,
} from './config.mjs';
import { parseFactoryConfigToSubscriptions } from './factory-protocol.mjs';
import { fetchRemoteFactoryConfig, syncRepo } from './github-sync.mjs';
import { resolveGitBin } from './paths.mjs';

const execFileAsync = promisify(execFile);

export function parseGitRemoteUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (!/github\.com/i.test(s)) return '';
  return normalizeRepoSlug(s);
}

function readGitRemoteFromConfigFile(dirPath) {
  let cur = path.resolve(dirPath);
  for (let i = 0; i < 6; i++) {
    const gitConfig = path.join(cur, '.git', 'config');
    if (fs.existsSync(gitConfig) && fs.statSync(gitConfig).isFile()) {
      const text = fs.readFileSync(gitConfig, 'utf8');
      const m = text.match(/\[remote\s+"origin"\][\s\S]*?url\s*=\s*(.+)/);
      if (m) {
        return { rootDir: cur, remoteUrl: m[1].trim() };
      }
      return { rootDir: cur, remoteUrl: '' };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export async function detectWorkspaceRepo(targetPath = process.cwd(), { execFn = execFileAsync } = {}) {
  if (!targetPath) return null;
  const resolved = path.resolve(String(targetPath));
  if (!fs.existsSync(resolved)) return null;

  let rootDir = resolved;
  let remoteUrl = '';

  const fastInfo = readGitRemoteFromConfigFile(resolved);
  if (fastInfo) {
    rootDir = fastInfo.rootDir;
    remoteUrl = fastInfo.remoteUrl;
  } else {
    try {
      const gitBin = resolveGitBin();
      const top = await execFn(gitBin, ['-C', resolved, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 2000,
      });
      rootDir = String(top.stdout || '').trim() || resolved;
      const urlOut = await execFn(gitBin, ['-C', rootDir, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8',
        timeout: 2000,
      });
      remoteUrl = String(urlOut.stdout || '').trim();
    } catch {
      return null;
    }
  }

  const repo = parseGitRemoteUrl(remoteUrl);
  if (!repo) return null;

  const factoryConfigPath = path.join(rootDir, 'factory', 'config.json');
  let hasFactoryConfig = fs.existsSync(factoryConfigPath) && fs.statSync(factoryConfigPath).isFile();
  let resolvedFactoryPath = hasFactoryConfig ? factoryConfigPath : '';

  if (!hasFactoryConfig) {
    const gitBin = resolveGitBin();
    for (const refSpec of ['origin/main:factory/config.json', 'main:factory/config.json']) {
      try {
        await execFn(gitBin, ['-C', rootDir, 'cat-file', '-e', refSpec], {
          encoding: 'utf8',
          timeout: 1500,
        });
        hasFactoryConfig = true;
        resolvedFactoryPath = refSpec;
        break;
      } catch {
        // ref does not contain factory/config.json
      }
    }
  }

  return {
    localPath: rootDir,
    repo,
    hasFactoryConfig,
    factoryConfigPath: resolvedFactoryPath,
    detectedAt: Date.now(),
  };
}

export async function importFactoryConfig(
  cfg,
  { localPath = '', repo = '', dryRun = false, configPath, execFn } = {}
) {
  let factoryJson = null;
  let detectedLocal = '';
  let resolvedRepo = normalizeRepoSlug(repo);

  if (localPath) {
    const abs = path.resolve(String(localPath));
    const candidate = abs.endsWith('.json') ? abs : path.join(abs, 'factory', 'config.json');
    if (fs.existsSync(candidate)) {
      factoryJson = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      detectedLocal = abs.endsWith('.json') ? path.dirname(path.dirname(abs)) : abs;
    } else {
      const probed = await detectWorkspaceRepo(abs.endsWith('.json') ? path.dirname(abs) : abs, { execFn });
      if (probed) {
        detectedLocal = probed.localPath;
        if (!resolvedRepo) resolvedRepo = probed.repo;
      }
    }
  }

  if (!factoryJson && detectedLocal) {
    const gitBin = resolveGitBin();
    const gitExec = execFn || execFileAsync;
    for (const refSpec of ['origin/main:factory/config.json', 'main:factory/config.json']) {
      try {
        const out = await gitExec(gitBin, ['-C', detectedLocal, 'show', refSpec], {
          encoding: 'utf8',
          timeout: 2000,
        });
        if (out?.stdout) {
          factoryJson = JSON.parse(out.stdout);
          break;
        }
      } catch {
        // fallback to GitHub API below
      }
    }
  }

  if (!factoryJson && resolvedRepo) {
    factoryJson = await fetchRemoteFactoryConfig(resolvedRepo, 'factory/config.json', { execFn });
  }

  if (!factoryJson) {
    const err = new Error('Could not locate factory/config.json locally or on GitHub');
    err.code = 'FACTORY_CONFIG_NOT_FOUND';
    throw err;
  }

  if (!resolvedRepo && factoryJson.repo) {
    resolvedRepo = normalizeRepoSlug(factoryJson.repo);
  }

  const parsed = parseFactoryConfigToSubscriptions(factoryJson, {
    repo: resolvedRepo,
    localPath: detectedLocal,
    existingSubscriptions: cfg.subscriptions || [],
  });

  if (dryRun) {
    return {
      dryRun: true,
      applied: false,
      ...parsed,
    };
  }

  let nextCfg = normalizeConfig(cfg);
  nextCfg = upsertRepo(nextCfg, parsed.repo).config;
  for (const sub of parsed.subscriptions) {
    nextCfg = upsertSubscription(nextCfg, sub).config;
  }

  const savedCfg = saveConfig(nextCfg, configPath);
  return {
    dryRun: false,
    applied: true,
    ...parsed,
    config: savedCfg,
  };
}

/**
 * Smart one-click onboarding: tries to auto-import `factory/config.json` (local/git/remote);
 * if absent (404 / not found), quietly connects as a plain repository without throwing, and optionally syncs once.
 */
export async function connectRepoSmart(
  db,
  cfg,
  { repo = '', localPath = '', configPath, execFn, sync = true } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug && !localPath) {
    throw new Error('Repository owner/name is required');
  }

  let mode = 'plain';
  let resultPayload = null;
  let savedCfg = cfg;
  let savedRepo = null;

  try {
    const imported = await importFactoryConfig(cfg, {
      repo: slug,
      localPath,
      dryRun: false,
      configPath,
      execFn,
    });
    mode = 'factory';
    resultPayload = imported;
    savedCfg = imported.config;
    savedRepo = imported.repo;
  } catch (err) {
    if (err?.code !== 'FACTORY_CONFIG_NOT_FOUND' && !/\b404\b|Not Found/i.test(String(err?.message || ''))) {
      throw err;
    }
    const targetSlug = slug || (await detectWorkspaceRepo(localPath, { execFn }))?.repo;
    if (!targetSlug) {
      throw new Error('Invalid repository slug (expected owner/name)');
    }
    const upserted = upsertRepo(cfg, {
      repo: targetSlug,
      localPath,
      enabled: true,
    });
    savedCfg = saveConfig(upserted.config, configPath);
    savedRepo = upserted.repo;
    mode = 'plain';
  }

  let syncResult = null;
  let syncError = '';
  if (sync && db && savedRepo) {
    try {
      syncResult = await syncRepo(db, savedRepo, { forceFull: false, skipDetails: true, execFn });
      if (syncResult?.error) syncError = syncResult.error;
    } catch (err) {
      syncError = String(err?.message || err || '');
    }
  }

  return {
    mode,
    repo: savedRepo,
    identityMode: resultPayload?.identityMode || 'custom',
    importedSubscriptions: resultPayload?.subscriptions || [],
    syncResult,
    syncError,
    config: savedCfg,
  };
}
