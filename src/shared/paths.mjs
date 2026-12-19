import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  antigravityAdapter,
  resolveActiveHostAdapter,
  resolveBinary,
} from './hosts/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

export function getPluginRoot() {
  return PLUGIN_ROOT;
}

const PLUGIN_DIR_NAME = 'github-task-dispatch';

export function getDataDir({ homeDir = os.homedir(), env = process.env } = {}) {
  const hostAdapter = resolveActiveHostAdapter(env);
  const explicitOverride = env.GITHUB_TASK_DISPATCH_DATA_DIR?.trim() || '';
  const pluginDataEnv = env.PLUGIN_DATA?.trim() || '';
  const override =
    explicitOverride ||
    (hostAdapter.isOwnPluginDataDir(pluginDataEnv, PLUGIN_DIR_NAME) ? pluginDataEnv : '');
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

  const dir = override
    ? path.resolve(override)
    : hostAdapter.resolveDataDir({ homeDir, env, pluginDirName: PLUGIN_DIR_NAME });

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

export function getGhResolution({ env = process.env } = {}) {
  return resolveBinary('gh', {
    envVar: 'GITHUB_TASK_DISPATCH_GH_BIN',
    preferredPaths: [
      '/opt/homebrew/bin/gh',
      '/usr/local/bin/gh',
      '/usr/bin/gh',
    ],
    env,
  });
}

export function resolveGhBin() {
  return getGhResolution().bin;
}

export function getGitResolution({ env = process.env } = {}) {
  return resolveBinary('git', {
    envVar: 'GITHUB_TASK_DISPATCH_GIT_BIN',
    preferredPaths: [
      '/opt/homebrew/bin/git',
      '/usr/local/bin/git',
      '/usr/bin/git',
    ],
    env,
  });
}

export function resolveGitBin() {
  return getGitResolution().bin;
}

export function getAgentApiResolution({ homeDir = os.homedir(), env = process.env } = {}) {
  const res = antigravityAdapter.getRuntimeStatus({ homeDir, env });
  return {
    bin: res.bin,
    found: Boolean(res.found),
    source: res.source || 'fallback',
  };
}

export function resolveAgentApiBin() {
  return getAgentApiResolution().bin;
}

export function getToolchainStatus({ homeDir = os.homedir(), env = process.env } = {}) {
  const hostAdapter = resolveActiveHostAdapter(env);
  const hostRuntime = hostAdapter.getRuntimeStatus({ homeDir, env });
  const agentapi =
    hostAdapter.id === 'antigravity'
      ? {
          bin: hostRuntime.bin,
          found: Boolean(hostRuntime.found),
          source: hostRuntime.source || 'fallback',
        }
      : {
          bin: '',
          found: false,
          source: 'unsupported',
        };
  return {
    gh: getGhResolution({ env }),
    git: getGitResolution({ env }),
    agentapi,
    hostRuntime,
  };
}
