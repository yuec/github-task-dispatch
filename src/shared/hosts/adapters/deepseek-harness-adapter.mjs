import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../cli-runtime.mjs';

const DEFAULT_HOST_DATA_SUBDIR = path.join('.github-task-dispatch', 'hosts', 'deepseek-harness');
const DEFAULT_CLI_COMMAND = 'node ~/.github-task-dispatch/installs/deepseek-harness/bin/dispatch.mjs';
const DSH_PREFERRED_PATHS = Object.freeze([
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
  '/opt/homebrew/bin/dsh',
  '/usr/local/bin/dsh',
]);

export const deepseekHarnessAdapter = Object.freeze({
  id: 'deepseek-harness',
  name: 'DeepSeek Harness',
  capabilities: Object.freeze({
    dispatchTransport: 'pull-only',
    livenessProbe: 'none',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath) {
    const trimmed = String(candidatePath || '').trim();
    if (!trimmed) return false;

    const resolved = path.resolve(trimmed);
    const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    // Never accept Antigravity (.gemini), Codex (.codex), DeepSeek Harness home (.dsh),
    // or other hosts' data directories.
    if (
      normalized.includes('/.gemini/') ||
      normalized.endsWith('/.gemini') ||
      normalized.includes('/.codex/') ||
      normalized.endsWith('/.codex') ||
      normalized.includes('/.dsh/') ||
      normalized.endsWith('/.dsh') ||
      normalized.includes('/hosts/opencode/') ||
      normalized.endsWith('/hosts/opencode') ||
      normalized.includes('/hosts/codex/') ||
      normalized.endsWith('/hosts/codex')
    ) {
      return false;
    }

    return (
      normalized.endsWith('/hosts/deepseek-harness') ||
      path.basename(resolved).toLowerCase() === 'github-task-dispatch-deepseek-harness'
    );
  },

  getRuntimeStatus({ env = process.env } = {}) {
    const resolved = resolveBinary('dsh', {
      envVar: 'GITHUB_TASK_DISPATCH_DSH_BIN',
      preferredPaths: DSH_PREFERRED_PATHS,
      env,
    });
    return {
      id: 'deepseek-harness',
      label: 'dsh',
      ...resolved,
    };
  },

  getCliCommand({ env = process.env } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const installOverride = String(sourceEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR || '').trim();
    if (installOverride) {
      return `node ${path.join(installOverride, 'bin', 'dispatch.mjs')}`;
    }
    return DEFAULT_CLI_COMMAND;
  },

  isActiveInEnv(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const hostId = String(sourceEnv.GTD_HOST_ID || '').trim().toLowerCase();
    // Intentionally do not key on DSH_HOME alone, which may exist globally in a user's shell.
    return Boolean(
      hostId === 'deepseek-harness' ||
        String(sourceEnv.DSH_DESKTOP_NODE_EXECUTABLE || '').trim() ||
        String(sourceEnv.DSH_WEB_URL || '').trim()
    );
  },

  detectSessionId() {
    return '';
  },

  extractMetaConversationId() {
    return '';
  },

  getUiToolMeta() {
    return {};
  },

  getHandshakeFallbackHint() {
    return 'DeepSeek Harness does not inject a session ID automatically; pass an explicit conversationId or use the generated nonce fallback with window_handshake.';
  },
});
