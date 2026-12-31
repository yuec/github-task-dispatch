import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeConfig,
  normalizeRepoSlug,
  saveConfig,
  upsertRepo,
  upsertSubscription,
} from './config.mjs';
import {
  normalizeScopeGitHost,
  parseGitRemoteUrl,
  parseScopeKey,
  resolveScopeComponents,
  resolveSubscriptionScopeKey,
} from './scope-key.mjs';
import { parseFactoryConfigToSubscriptions } from './factory-protocol.mjs';
import { fetchRemoteFactoryConfig, syncRepo } from './github-sync.mjs';
import { resolveGitBin } from './paths.mjs';

const execFileAsync = promisify(execFile);

export { parseGitRemoteUrl };

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  'Pods',
  'Library',
  'Applications',
  'venv',
  '.venv',
  '__pycache__',
  'tmp',
]);

function readOriginUrlInDir(repoRootDir) {
  try {
    const gitConfig = path.join(repoRootDir, '.git', 'config');
    if (fs.existsSync(gitConfig) && fs.statSync(gitConfig).isFile()) {
      const text = fs.readFileSync(gitConfig, 'utf8');
      const m = text.match(/\[remote\s+"origin"\][\s\S]*?url\s*=\s*(.+)/);
      return m ? m[1].trim() : '';
    }
  } catch {
    // ignore permission/read errors
  }
  return '';
}

function isDirSafe(p) {
  try {
    return Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory());
  } catch {
    return false;
  }
}

function resolveWorkspaceScopeKey(repoOrScope, opts = {}) {
  const explicitKey = String(opts?.scopeKey || repoOrScope?.scopeKey || repoOrScope?.scope_key || '').trim();
  if (explicitKey) {
    return parseScopeKey(explicitKey)?.scopeKey || '';
  }
  if (typeof repoOrScope === 'string' && parseScopeKey(repoOrScope.trim())) {
    return repoOrScope.trim();
  }
  if (repoOrScope && typeof repoOrScope === 'object') {
    return resolveScopeComponents(repoOrScope)?.scopeKey || '';
  }
  return resolveScopeComponents({
    repo: repoOrScope,
    ...(opts?.gitHost ? { gitHost: opts.gitHost } : {}),
    ...(opts?.githubAccountId ? { githubAccountId: opts.githubAccountId } : {}),
  })?.scopeKey || '';
}

export function rememberRepoLocalPath(db, repo, localPath, opts = {}) {
  const scopeKey = resolveWorkspaceScopeKey(repo, opts);
  const abs = localPath ? path.resolve(String(localPath)) : '';
  if (!db || !scopeKey || !isDirSafe(abs)) return '';
  try {
    const cur = db.getKv('repo_local_paths', {}) || {};
    if (cur[scopeKey] === abs) return abs;
    db.setKv('repo_local_paths', { ...cur, [scopeKey]: abs }, Date.now());
  } catch {
    // non-fatal
  }
  return abs;
}

export function getRememberedRepoLocalPath(db, repo, opts = {}) {
  const scopeKey = resolveWorkspaceScopeKey(repo, opts);
  if (!db || !scopeKey) return '';
  try {
    const cur = db.getKv('repo_local_paths', {}) || {};
    const candidate = String(cur[scopeKey] || '').trim();
    if (candidate && isDirSafe(candidate)) {
      return candidate;
    }
  } catch {
    // non-fatal
  }
  return '';
}

function buildDefaultSearchRoots(knownPaths = [], db = null) {
  const roots = [];
  const seen = new Set();
  const home = os.homedir();
  const fsRoot = path.parse(home).root;

  const addRoot = (dir) => {
    if (!isDirSafe(dir)) return;
    const resolved = path.resolve(dir);
    if (resolved === fsRoot || resolved === home) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    roots.push(resolved);
  };

  // 1. Ancestors of already known repo paths (great when another repo sits beside it)
  const extraHints = [...(Array.isArray(knownPaths) ? knownPaths : [])];
  try {
    const rememberedMap = db?.getKv?.('repo_local_paths', {}) || {};
    extraHints.push(...Object.values(rememberedMap));
  } catch {
    // ignore
  }
  for (const hint of extraHints) {
    if (!hint) continue;
    const resolved = path.resolve(String(hint));
    addRoot(path.dirname(resolved));
    addRoot(path.dirname(path.dirname(resolved)));
  }

  // 2. Standard developer workspace folders under ~
  const defaultSubdirs = [
    'project',
    'projects',
    'Projects',
    'code',
    'Code',
    'workspace',
    'Workspace',
    'Developer',
    'dev',
    'src',
    'repos',
    'github',
    path.join('Documents', 'GitHub'),
    'Desktop',
  ];
  for (const sub of defaultSubdirs) {
    addRoot(path.join(home, sub));
  }

  return roots;
}

/**
 * Locate the local checkout directory for `owner/repo` using remembered paths, known workspace hints,
 * and a fast bounded BFS scan of standard local project directories (zero subprocess spawns).
 */
export function findLocalRepoPath(
  repo,
  { db = null, knownPaths = [], searchRoots = null, maxDepth = 4, maxDirsVisited = 800, gitHost = '', readOnly = false } = {}
) {
  const rawRepo = String(repo ?? '').trim();
  const remoteParsed = rawRepo ? parseGitRemoteUrl(rawRepo) : null;
  const slug = remoteParsed ? remoteParsed.repo : normalizeRepoSlug(repo);
  if (!slug) return '';
  const targetLower = slug.toLowerCase();
  const hasExplicitHost = gitHost !== undefined && gitHost !== null && String(gitHost) !== '';
  const explicitHost = hasExplicitHost ? normalizeScopeGitHost(gitHost, { allowEmpty: false }) : '';
  if (hasExplicitHost && !explicitHost) return '';
  if (remoteParsed && explicitHost && remoteParsed.gitHost !== explicitHost) return '';
  const targetHost = explicitHost || remoteParsed?.gitHost || '';
  const [ownerLower, nameLower] = targetLower.split('/');
  const matchesRemote = (parsed) =>
    Boolean(
      parsed &&
        parsed.repo.toLowerCase() === targetLower &&
        (!targetHost || parsed.gitHost === targetHost)
    );

  const scopeTarget = targetHost ? { repo: slug, gitHost: targetHost } : slug;

  // Fast check 1: remembered repo path in SQLite KV
  const remembered = getRememberedRepoLocalPath(db, scopeTarget);
  if (remembered) {
    const rememberedParsed = parseGitRemoteUrl(readOriginUrlInDir(remembered));
    const rememberedSlug = rememberedParsed?.repo?.toLowerCase() || '';
    const hostOk = !targetHost || (rememberedParsed && rememberedParsed.gitHost === targetHost);
    if ((!rememberedSlug || rememberedSlug === targetLower) && hostOk) {
      return remembered;
    }
  }

  // Fast check 2: provided knownPaths / workspace roots
  for (const p of Array.isArray(knownPaths) ? knownPaths : []) {
    if (!p) continue;
    try {
      const fast = readGitRemoteFromConfigFile(String(p));
      const fastParsed = fast ? parseGitRemoteUrl(fast.remoteUrl) : null;
      if (fast && matchesRemote(fastParsed)) {
        const fastScope =
          targetHost || fastParsed?.gitHost
            ? { repo: slug, gitHost: targetHost || fastParsed.gitHost }
            : slug;
        if (!readOnly) rememberRepoLocalPath(db, fastScope, fast.rootDir);
        return fast.rootDir;
      }
    } catch {
      // ignore invalid paths
    }
  }

  // Fast check 3: bounded BFS across developer directories
  const roots = Array.isArray(searchRoots)
    ? searchRoots.map((r) => path.resolve(String(r))).filter((r) => isDirSafe(r))
    : buildDefaultSearchRoots(knownPaths, db);

  const visited = new Set();
  const queue = roots.map((dir) => ({ dir, depth: 0 }));
  let dirsVisited = 0;

  while (queue.length > 0 && dirsVisited < maxDirsVisited) {
    const { dir, depth } = queue.shift();
    let real = dir;
    try {
      real = fs.realpathSync(dir);
    } catch {
      real = path.resolve(dir);
    }
    if (visited.has(real)) continue;
    visited.add(real);
    dirsVisited++;

    // Check if `dir` itself is a git repository
    let hasDotGit = false;
    try {
      hasDotGit = fs.existsSync(path.join(dir, '.git'));
    } catch {
      hasDotGit = false;
    }

    if (hasDotGit) {
      const originUrl = readOriginUrlInDir(dir);
      const originParsed = originUrl ? parseGitRemoteUrl(originUrl) : null;
      if (originUrl && matchesRemote(originParsed)) {
        const originScope =
          targetHost || originParsed?.gitHost
            ? { repo: slug, gitHost: targetHost || originParsed.gitHost }
            : slug;
        if (!readOnly) rememberRepoLocalPath(db, originScope, dir);
        return dir;
      }
      // Do not descend into subdirectories of another git repository
      continue;
    }

    if (depth >= maxDepth) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const prioritized = [];
    const others = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (!name || name.startsWith('.') || SKIP_SCAN_DIRS.has(name)) continue;
      const childPath = path.join(dir, name);
      const lower = name.toLowerCase();
      if (lower === nameLower || lower === ownerLower || lower.includes(nameLower)) {
        prioritized.push({ dir: childPath, depth: depth + 1 });
      } else {
        others.push({ dir: childPath, depth: depth + 1 });
      }
    }

    // Check high-signal matching directory names immediately before siblings
    for (let i = prioritized.length - 1; i >= 0; i--) {
      queue.unshift(prioritized[i]);
    }
    for (const o of others) {
      queue.push(o);
    }
  }

  return '';
}

function escapeAppleScriptString(str = '') {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Open a native folder selection dialog on macOS via osascript.
 */
export async function pickLocalDirectory({
  prompt = '选择 Git 仓库本地目录',
  defaultPath = '',
  execFn = execFileAsync,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') {
    return {
      ok: false,
      canceled: false,
      unsupported: true,
      path: '',
      error: '当前系统不支持弹窗选目录，请直接粘贴本地绝对路径',
    };
  }

  const promptEsc = escapeAppleScriptString(prompt);
  const absDefault = defaultPath ? path.resolve(String(defaultPath)) : '';
  const defaultClause = isDirSafe(absDefault)
    ? ` default location POSIX file "${escapeAppleScriptString(absDefault)}"`
    : '';
  const script = `POSIX path of (choose folder with prompt "${promptEsc}"${defaultClause})`;

  try {
    const { stdout } = await execFn('osascript', ['-e', script], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    const raw = String(stdout || '').trim();
    const cleaned = raw === '/' ? '/' : raw.replace(/\/+$/, '');
    if (!cleaned) {
      return { ok: false, canceled: true, path: '' };
    }
    return { ok: true, canceled: false, path: cleaned };
  } catch (err) {
    const msg = `${err?.stderr || ''}\n${err?.message || err || ''}`;
    if (/User canceled|(-128)/i.test(msg)) {
      return { ok: false, canceled: true, path: '' };
    }
    return {
      ok: false,
      canceled: false,
      path: '',
      error: String(err?.stderr || err?.message || '选择文件夹失败').trim(),
    };
  }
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

  const parsedRemote = parseGitRemoteUrl(remoteUrl);
  if (!parsedRemote) return null;
  const { gitHost, repo } = parsedRemote;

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
    gitHost,
    repo,
    hasFactoryConfig,
    factoryConfigPath: resolvedFactoryPath,
    detectedAt: Date.now(),
  };
}

export function recordFactoryConfigSyncBaseline(
  db,
  repo,
  { scopeKey = '', gitHost = '', githubAccountId = '', configHash = '', source = 'local', nowMs = Date.now() } = {}
) {
  const resolvedScopeKey = resolveWorkspaceScopeKey(repo, { scopeKey, gitHost, githubAccountId });
  const parsed = resolvedScopeKey ? parseScopeKey(resolvedScopeKey) : null;
  const slug = normalizeRepoSlug(repo?.repo || repo) || parsed?.repo || '';
  if (!db || !resolvedScopeKey || !slug || !configHash) return null;
  const prevStore = db.getKv('factory_config_sync', {});
  const nextEntry = {
    ...(prevStore && typeof prevStore === 'object' ? prevStore[resolvedScopeKey] : {}),
    scopeKey: resolvedScopeKey,
    gitHost: parsed?.gitHost || 'github.com',
    accountId: parsed?.accountId || 'default',
    repo: slug,
    lastImportedHash: configHash,
    latestHash: configHash,
    latestSource: source,
    hasUpdate: false,
    dismissedHash: '',
    lastImportedAt: nowMs,
    lastCheckedAt: nowMs,
  };
  db.setKv(
    'factory_config_sync',
    {
      ...(prevStore && typeof prevStore === 'object' ? prevStore : {}),
      [resolvedScopeKey]: nextEntry,
    },
    nowMs
  );
  return nextEntry;
}

export async function importFactoryConfig(
  cfg,
  { localPath = '', repo = '', scopeKey = '', dryRun = false, configPath, execFn } = {}
) {
  const parsedScopeArg = scopeKey ? parseScopeKey(scopeKey) : null;
  if (scopeKey && !parsedScopeArg) {
    throw new Error(`Invalid scopeKey: ${scopeKey}`);
  }
  const parsedRepoAsScope = repo ? parseScopeKey(repo) : null;
  if (parsedScopeArg && parsedRepoAsScope && parsedRepoAsScope.scopeKey !== parsedScopeArg.scopeKey) {
    throw new Error(
      `Repo scopeKey "${parsedRepoAsScope.scopeKey}" conflicts with scopeKey "${parsedScopeArg.scopeKey}"`
    );
  }
  const explicitScope = parsedScopeArg || parsedRepoAsScope;
  const explicitScopeKey = explicitScope?.scopeKey || '';
  let factoryJson = null;
  let detectedLocal = '';
  let configSource = '';
  let resolvedRepo = parsedRepoAsScope?.repo || normalizeRepoSlug(repo);
  if (parsedScopeArg && resolvedRepo && resolvedRepo.toLowerCase() !== parsedScopeArg.repo) {
    throw new Error(`Repo "${resolvedRepo}" conflicts with scopeKey "${explicitScopeKey}"`);
  }
  if (!resolvedRepo && parsedScopeArg) {
    resolvedRepo = parsedScopeArg.repo;
  }

  if (localPath) {
    const abs = path.resolve(String(localPath));
    const candidate = abs.endsWith('.json') ? abs : path.join(abs, 'factory', 'config.json');
    if (fs.existsSync(candidate)) {
      factoryJson = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      detectedLocal = abs.endsWith('.json') ? path.dirname(path.dirname(abs)) : abs;
      configSource = 'local';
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
          configSource = 'git';
          break;
        }
      } catch {
        // fallback to GitHub API below
      }
    }
  }

  const baseCfg = normalizeConfig(cfg);
  if (!factoryJson && resolvedRepo) {
    factoryJson = await fetchRemoteFactoryConfig(resolvedRepo, 'factory/config.json', {
      execFn,
      cfg: baseCfg,
      ...(explicitScopeKey ? { scopeKey: explicitScopeKey } : {}),
    });
    configSource = 'remote';
  }

  if (!factoryJson) {
    const err = new Error('Could not locate factory/config.json locally or on GitHub');
    err.code = 'FACTORY_CONFIG_NOT_FOUND';
    throw err;
  }

  if (!resolvedRepo && factoryJson.repo) {
    resolvedRepo = normalizeRepoSlug(factoryJson.repo);
  }

  const repoLower = String(resolvedRepo || normalizeRepoSlug(factoryJson.repo) || '').toLowerCase();
  const repoMatches = repoLower ? baseCfg.repos.filter((r) => r.repo.toLowerCase() === repoLower) : [];
  let existingRepo = null;
  if (explicitScopeKey) {
    existingRepo = baseCfg.repos.find((r) => r.scopeKey === explicitScopeKey) || null;
  } else if (repoMatches.length >= 2) {
    throw new Error(
      `Ambiguous repository "${resolvedRepo || factoryJson.repo}" matches ${repoMatches.length} configured scopes (${repoMatches.map((m) => m.scopeKey).join(', ')}); pass scopeKey`
    );
  } else {
    existingRepo = repoMatches[0] || null;
  }
  const targetScopeKey = explicitScopeKey || existingRepo?.scopeKey || '';
  const targetScope = targetScopeKey ? parseScopeKey(targetScopeKey) : null;
  const scopedExistingSubs = targetScopeKey
    ? (cfg.subscriptions || []).filter((s) => resolveSubscriptionScopeKey(s) === targetScopeKey)
    : cfg.subscriptions || [];

  const parsed = parseFactoryConfigToSubscriptions(factoryJson, {
    repo: resolvedRepo,
    scopeKey: targetScopeKey,
    localPath: detectedLocal,
    existingSubscriptions: scopedExistingSubs,
  });

  const scopedFields = targetScope
    ? {
        scopeKey: targetScope.scopeKey,
        gitHost: targetScope.gitHost,
        ...(existingRepo?.githubAccountId
          ? { githubAccountId: existingRepo.githubAccountId }
          : !targetScope.isDefaultAccount
            ? { githubAccountId: targetScope.accountId }
            : {}),
      }
    : {};
  const defaultAlias = parsed.repo.repo.split('/')[1] || parsed.repo.repo;
  const mergedRepo = {
    ...parsed.repo,
    ...scopedFields,
    localPath: parsed.repo.localPath || existingRepo?.localPath || '',
    hostProjectId: parsed.repo.hostProjectId || existingRepo?.hostProjectId || '',
    alias:
      existingRepo?.alias && existingRepo.alias !== defaultAlias
        ? existingRepo.alias
        : parsed.repo.alias,
    enabled: existingRepo ? existingRepo.enabled : parsed.repo.enabled,
  };
  const scopedSubscriptions = targetScope
    ? parsed.subscriptions.map((s) => ({ ...s, ...scopedFields }))
    : parsed.subscriptions;

  if (dryRun) {
    return {
      dryRun: true,
      applied: false,
      ...parsed,
      repo: mergedRepo,
      subscriptions: scopedSubscriptions,
      factoryConfig: factoryJson,
      configSource,
    };
  }

  let nextCfg = baseCfg;
  const upsertedRepoRes = upsertRepo(nextCfg, mergedRepo);
  nextCfg = upsertedRepoRes.config;
  for (const sub of scopedSubscriptions) {
    nextCfg = upsertSubscription(nextCfg, sub).config;
  }

  const savedCfg = saveConfig(nextCfg, configPath);
  return {
    dryRun: false,
    applied: true,
    ...parsed,
    repo: upsertedRepoRes.repo,
    subscriptions: scopedSubscriptions,
    factoryConfig: factoryJson,
    configSource,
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

  let effectiveLocalPath = String(localPath || '').trim();
  if (!effectiveLocalPath && slug) {
    effectiveLocalPath = findLocalRepoPath(slug, { db });
  }

  let mode = 'plain';
  let resultPayload = null;
  let savedCfg = cfg;
  let savedRepo = null;
  let factoryProbeError = '';

  try {
    const imported = await importFactoryConfig(cfg, {
      repo: slug,
      localPath: effectiveLocalPath,
      dryRun: false,
      configPath,
      execFn,
    });
    mode = 'factory';
    resultPayload = imported;
    savedCfg = imported.config;
    savedRepo = imported.repo;
    if (db && savedRepo?.repo && imported?.configHash) {
      recordFactoryConfigSyncBaseline(db, savedRepo, {
        configHash: imported.configHash,
        source: imported.configSource || 'local',
      });
    }
  } catch (err) {
    const isNotFound =
      err?.code === 'FACTORY_CONFIG_NOT_FOUND' ||
      /\b404\b|Not Found/i.test(String(err?.message || ''));
    const targetSlug = slug || (await detectWorkspaceRepo(effectiveLocalPath, { execFn }))?.repo;
    if (!targetSlug) {
      if (!isNotFound) throw err;
      throw new Error('Invalid repository slug (expected owner/name)');
    }
    if (!isNotFound) {
      factoryProbeError = String(err?.stderr || err?.message || err || '').trim();
    }
    const upserted = upsertRepo(cfg, {
      repo: targetSlug,
      localPath: effectiveLocalPath,
      enabled: true,
    });
    savedCfg = saveConfig(upserted.config, configPath);
    savedRepo = upserted.repo;
    mode = 'plain';
  }

  if (savedRepo?.localPath && db) {
    rememberRepoLocalPath(db, savedRepo, savedRepo.localPath);
  }

  let syncResult = null;
  let syncError = '';
  if (sync && db && savedRepo) {
    try {
      syncResult = await syncRepo(db, savedRepo, {
        forceFull: false,
        skipDetails: true,
        execFn,
        cfg: savedCfg,
        ...(savedRepo.githubAccountId ? { accountId: savedRepo.githubAccountId } : {}),
      });
      if (syncResult?.error) syncError = syncResult.error;
    } catch (err) {
      syncError = String(err?.message || err || '');
    }
  }
  if (!syncError && factoryProbeError) {
    syncError = factoryProbeError;
  }

  return {
    mode,
    repo: savedRepo,
    identityMode: resultPayload?.identityMode || 'custom',
    importedSubscriptions: resultPayload?.subscriptions || [],
    syncResult,
    syncError,
    factoryProbeError,
    config: savedCfg,
  };
}
