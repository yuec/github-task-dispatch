import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

export function getPluginRoot() {
  return PLUGIN_ROOT;
}

function hasExistingData(dir) {
  return (
    fs.existsSync(path.join(dir, 'dispatch.db')) ||
    fs.existsSync(path.join(dir, 'config.json')) ||
    fs.existsSync(path.join(dir, 'channel-secrets.json'))
  );
}

const PLUGIN_DIR_NAME = 'github-task-dispatch';

function isOwnPluginDataDir(candidatePath) {
  const trimmed = String(candidatePath || '').trim();
  if (!trimmed) return false;
  return path.basename(path.resolve(trimmed)).toLowerCase() === PLUGIN_DIR_NAME;
}

export function getDataDir({ homeDir = os.homedir(), env = process.env } = {}) {
  const explicitOverride = env.GITHUB_TASK_DISPATCH_DATA_DIR?.trim() || '';
  const pluginDataEnv = env.PLUGIN_DATA?.trim() || '';
  const override = explicitOverride || (isOwnPluginDataDir(pluginDataEnv) ? pluginDataEnv : '');
  const testContext = Boolean(env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT);
  if (!override && testContext) {
    let realHome = '';
    try {
      realHome = os.userInfo().homedir || '';
    } catch {
      realHome = '';
    }
    if (!realHome || path.resolve(homeDir) === path.resolve(realHome)) {
      throw new Error(
        'Refusing to resolve live user plugin_data directory during node --test without GITHUB_TASK_DISPATCH_DATA_DIR or an isolated homeDir'
      );
    }
  }
  const agyPluginDataParent = path.join(homeDir, '.gemini', 'antigravity', 'plugin_data');
  const agyDir = path.join(agyPluginDataParent, PLUGIN_DIR_NAME);
  const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugin-data', PLUGIN_DIR_NAME);

  const dir = override
    ? path.resolve(override)
    : hasExistingData(agyDir)
      ? agyDir
      : hasExistingData(legacyDir)
        ? legacyDir
        : fs.existsSync(agyPluginDataParent)
          ? agyDir
          : legacyDir;

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

export function getDbPath() {
  return path.join(getDataDir(), 'dispatch.db');
}

export function getConfigPath() {
  return path.join(getDataDir(), 'config.json');
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveBinary(name, { envVar = '', preferredPaths = [] } = {}) {
  const envVal = envVar ? process.env[envVar]?.trim() : '';
  if (envVal) {
    const isPath = envVal.includes(path.sep) || envVal.startsWith('.');
    return {
      bin: envVal,
      found: isPath ? isExecutableFile(path.resolve(envVal)) : true,
      source: 'env',
    };
  }

  for (const candidate of preferredPaths) {
    if (isExecutableFile(candidate)) {
      return {
        bin: candidate,
        found: true,
        source: 'preferred_path',
      };
    }
  }

  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) {
      return {
        bin: candidate,
        found: true,
        source: 'path',
      };
    }
  }

  return {
    bin: name,
    found: false,
    source: 'fallback',
  };
}

export function getGhResolution() {
  return resolveBinary('gh', {
    envVar: 'GITHUB_TASK_DISPATCH_GH_BIN',
    preferredPaths: [
      '/opt/homebrew/bin/gh',
      '/usr/local/bin/gh',
      '/usr/bin/gh',
    ],
  });
}

export function resolveGhBin() {
  return getGhResolution().bin;
}

export function getGitResolution() {
  return resolveBinary('git', {
    envVar: 'GITHUB_TASK_DISPATCH_GIT_BIN',
    preferredPaths: [
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
      '/usr/bin/git',
    ],
  });
}

export function resolveGitBin() {
  return getGitResolution().bin;
}

export function getAgentApiResolution() {
  return resolveBinary('agentapi', {
    envVar: 'GITHUB_TASK_DISPATCH_AGENTAPI_BIN',
    preferredPaths: [
      path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi'),
      '/opt/homebrew/bin/agentapi',
      '/usr/local/bin/agentapi',
    ],
  });
}

export function resolveAgentApiBin() {
  return getAgentApiResolution().bin;
}

export function getToolchainStatus() {
  return {
    gh: getGhResolution(),
    git: getGitResolution(),
    agentapi: getAgentApiResolution(),
  };
}
