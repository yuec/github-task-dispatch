import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../cli-runtime.mjs';
import { DEFAULT_PLUGIN_DIR_NAME, isManagedHostPluginDataDir } from '../data-dir-guard.mjs';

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
    uiSurface: 'native-sidebar',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'panel-managed',
    receiptProbe: 'none',
    replyRelay: 'bridge-event',
    sessionCleanup: 'none',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath, pluginDirName = DEFAULT_PLUGIN_DIR_NAME) {
    return isManagedHostPluginDataDir('deepseek-harness', candidatePath, { pluginDirName });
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

  getUiSurface() {
    return {
      kind: 'native-sidebar',
      panelId: 'github-task-dispatch',
      label: 'GitHub Task Dispatch',
      bundle: 'github-task-dispatch',
    };
  },

  getHandshakeFallbackHint() {
    return 'DeepSeek Harness injects the active session and workspace into the native sidebar. Use the generated nonce fallback with window_handshake only when the host session is unavailable.';
  },

  getDefaultView() {
    return '';
  },

  getToolchainExtras() {
    return {
      agentapi: { bin: '', found: false, source: 'unsupported' },
    };
  },

  getConversationEnvVar() {
    return 'DSH_SESSION_ID';
  },

  async getSessionStatus() {
    return {
      ok: false,
      status: 'unsupported',
      error: 'DeepSeek Harness does not provide a local session cleanup API',
    };
  },

  async archiveSession() {
    return {
      ok: false,
      status: 'unsupported',
      error: 'DeepSeek Harness does not provide a local session cleanup API',
    };
  },

  async deleteSession() {
    return {
      ok: false,
      status: 'unsupported',
      error: 'DeepSeek Harness does not provide a local session cleanup API',
    };
  },
});
