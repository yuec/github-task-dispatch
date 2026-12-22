import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  execHostCli,
  extractSessionIdFromOutput,
  resolveBinary,
} from '../cli-runtime.mjs';
import {
  DEFAULT_PLUGIN_DIR_NAME,
  isSafeHostDataDir,
  normalizeHostDataPath,
} from '../data-dir-guard.mjs';

export const antigravityAdapter = Object.freeze({
  id: 'antigravity',
  name: 'Antigravity',
  capabilities: Object.freeze({
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'mcp-apps-sidebar',
    lifecycleHooks: 'native-hook',
    sidecarHost: 'native-sidecar',
    sidecarControl: 'native',
    receiptProbe: 'none',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  }),

  resolveDataDir({
    homeDir = os.homedir(),
    pluginDirName = DEFAULT_PLUGIN_DIR_NAME,
  } = {}) {
    return path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', pluginDirName);
  },

  isOwnPluginDataDir(candidatePath, pluginDirName = DEFAULT_PLUGIN_DIR_NAME) {
    if (!isSafeHostDataDir('antigravity', candidatePath, { pluginDirName })) {
      return false;
    }
    const cleanPluginDir =
      typeof pluginDirName === 'string' && pluginDirName.trim()
        ? pluginDirName.trim().toLowerCase()
        : DEFAULT_PLUGIN_DIR_NAME;
    const parsed = normalizeHostDataPath(candidatePath);
    return Boolean(parsed && parsed.basename === cleanPluginDir);
  },

  getRuntimeStatus({ homeDir = os.homedir(), env = process.env } = {}) {
    const resolved = resolveBinary('agentapi', {
      envVar: 'GITHUB_TASK_DISPATCH_AGENTAPI_BIN',
      preferredPaths: [
        path.join(homeDir, '.gemini', 'antigravity', 'bin', 'agentapi'),
        '/opt/homebrew/bin/agentapi',
        '/usr/local/bin/agentapi',
      ],
      env,
    });
    return {
      id: 'antigravity',
      label: 'agentapi',
      ...resolved,
    };
  },

  getCliCommand({ env = process.env } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const installOverride = String(sourceEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR || '').trim();
    if (installOverride) {
      return `node ${path.join(installOverride, 'bin', 'dispatch.mjs')}`;
    }
    return 'node ~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs';
  },

  isActiveInEnv(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    return Boolean(
      String(sourceEnv.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
        String(sourceEnv.ANTIGRAVITY_CSRF_TOKEN || '').trim()
    );
  },

  detectSessionId(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    return String(sourceEnv.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  },

  detectProjectId(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    return String(sourceEnv.ANTIGRAVITY_PROJECT_ID || '').trim();
  },

  extractMetaConversationId(meta) {
    if (!meta || typeof meta !== 'object') return '';
    const direct = meta['com.google.antigravity/conversationId'];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const nested = meta['com.google.antigravity/message']?.conversationId;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    return '';
  },

  getUiToolMeta() {
    return {
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'GitHub Task Dispatch', hideFloatingComposer: true },
          { type: 'global', title: 'GitHub Task Dispatch' },
        ],
      },
    };
  },

  getHandshakeFallbackHint() {
    return 'Antigravity conversationId was not injected by PreToolUse hook; fall back to local dispatch-roles CLI (`window identify` / `window bind`) to read $ANTIGRAVITY_CONVERSATION_ID.';
  },

  getDefaultView() {
    return '';
  },

  getToolchainExtras({ hostRuntime = {} } = {}) {
    return {
      agentapi: {
        bin: hostRuntime.bin || '',
        found: Boolean(hostRuntime.found),
        source: hostRuntime.source || 'fallback',
      },
    };
  },

  getConversationEnvVar() {
    return 'ANTIGRAVITY_CONVERSATION_ID';
  },

  async createSession({
    prompt,
    model = 'inherit',
    title = '',
    repoPath = '',
    projectId = '',
    env = process.env,
    execFn = null,
    timeoutMs = 30_000,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const modelFlags = model && model !== 'inherit' ? [`--model=${model}`] : [];
    const args = [
      'new-conversation',
      ...modelFlags,
      ...(title ? [`--title=${title}`] : []),
      '--',
      prompt,
    ];
    const childEnv = { ...sourceEnv };
    for (const key of [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_ROOT_CONVERSATION_ID',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_PROJECT_ID',
    ]) {
      delete childEnv[key];
    }
    const cleanProjectId = String(projectId || '').trim();
    if (cleanProjectId) {
      childEnv.ANTIGRAVITY_PROJECT_ID = cleanProjectId;
    }
    const cleanRepoPath = String(repoPath || '').trim();
    let effectiveCwd = '';
    if (cleanRepoPath) {
      try {
        if (fs.existsSync(cleanRepoPath) && fs.statSync(cleanRepoPath).isDirectory()) {
          effectiveCwd = cleanRepoPath;
        }
      } catch {
        effectiveCwd = '';
      }
    }
    const res = await execHostCli(bin, args, {
      timeoutMs,
      env: childEnv,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      execFn,
    });
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      sessionId: extractSessionIdFromOutput(res.stdout),
    };
  },

  async sendMessage({
    conversationId,
    prompt,
    model = 'inherit',
    env = process.env,
    execFn = null,
    timeoutMs = 30_000,
  } = {}) {
    if (!conversationId) {
      throw new Error('Missing conversationId for Antigravity sendMessage');
    }
    const bin = this.getRuntimeStatus({ env }).bin;
    const modelFlags = model && model !== 'inherit' ? [`--model=${model}`] : [];
    const args = ['send-message', '--as-user', ...modelFlags, '--', conversationId, prompt];
    const res = await execHostCli(bin, args, { timeoutMs, execFn });
    return {
      stdout: res.stdout,
      stderr: res.stderr,
    };
  },

  async listSessions({
    fetchFn = globalThis.fetch,
    pageSize = 30,
    timeoutMs = 2000,
    env = process.env,
  } = {}) {
    try {
      const res = await callConversationService(
        'ListConversations',
        { pageSize, includeArchived: false },
        { fetchFn, timeoutMs, env }
      );
      if (!res.available || !res.ok) {
        return { available: false, sessions: [] };
      }
      const list = Array.isArray(res.data?.conversations) ? res.data.conversations : [];
      const mapped = list
        .map((c) => {
          const id = String(c?.id || c?.conversationId || '').trim();
          if (!id) return null;
          const rawTitle =
            c?.annotations?.title ||
            c?.metadata?.title ||
            c?.state?.summary ||
            `会话 ${id.slice(0, 8)}`;
          return {
            id,
            title: String(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 100),
            runState: String(c?.state?.runState || ''),
            updateTime: String(c?.state?.updateTime || ''),
            projectId: String(c?.metadata?.projectId || ''),
          };
        })
        .filter(Boolean);

      return { available: true, sessions: mapped };
    } catch {
      return { available: false, sessions: [] };
    }
  },

  async getSessionStatus({
    sessionId,
    env = process.env,
    fetchFn = globalThis.fetch,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) {
      return { ok: false, status: 'error', error: 'Missing sessionId' };
    }
    try {
      const res = await callConversationService(
        'GetConversation',
        { conversationId: cleanId },
        { fetchFn, timeoutMs, env }
      );
      if (!res.available) {
        return { ok: false, status: 'error', error: res.error };
      }
      if (!res.ok) {
        return classifyConversationServiceError(res);
      }
      const conv = res.data?.conversation || res.data || {};
      const runState = String(conv?.state?.runState || '').trim();
      const archived = Boolean(conv?.annotations?.archived);
      if (archived) {
        return { ok: true, status: 'archived', runState, archived: true };
      }
      if (runState === 'RUN_STATE_RUNNING' || runState === 'RUNNING') {
        return { ok: true, status: 'busy', runState, archived: false };
      }
      return { ok: true, status: 'idle', runState, archived: false };
    } catch (err) {
      return classifyConversationServiceException(err);
    }
  },

  async archiveSession({
    sessionId,
    env = process.env,
    fetchFn = globalThis.fetch,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) {
      return { ok: false, status: 'error', error: 'Missing sessionId' };
    }
    try {
      const res = await callConversationService(
        'UpdateConversation',
        { conversationId: cleanId, annotations: { archived: true } },
        { fetchFn, timeoutMs, env }
      );
      if (!res.available) {
        return { ok: false, status: 'error', error: res.error };
      }
      if (!res.ok) {
        return classifyConversationServiceError(res);
      }
      return { ok: true, status: 'archived' };
    } catch (err) {
      return classifyConversationServiceException(err);
    }
  },

  async deleteSession({
    sessionId,
    env = process.env,
    fetchFn = globalThis.fetch,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) {
      return { ok: false, status: 'error', error: 'Missing sessionId' };
    }
    try {
      const res = await callConversationService(
        'DeleteConversation',
        { conversationId: cleanId },
        { fetchFn, timeoutMs, env }
      );
      if (!res.available) {
        return { ok: false, status: 'error', error: res.error };
      }
      if (!res.ok) {
        return classifyConversationServiceError(res);
      }
      return { ok: true, status: 'deleted' };
    } catch (err) {
      return classifyConversationServiceException(err);
    }
  },
});

async function callConversationService(
  method,
  payload,
  { fetchFn = globalThis.fetch, timeoutMs = 5000, env = process.env } = {}
) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const lsAddr = String(sourceEnv.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(sourceEnv.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf || typeof fetchFn !== 'function') {
    return {
      available: false,
      ok: false,
      httpStatus: 0,
      data: null,
      rawText: '',
      error: 'Antigravity Language Server is unavailable',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(
      `http://${lsAddr}/product.v1.ConversationService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify(payload ?? {}),
        signal: controller.signal,
      }
    );
    let rawText = '';
    let data = null;
    if (typeof res.text === 'function') {
      rawText = await res.text();
      if (rawText.trim()) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = null;
        }
      }
    } else if (typeof res.json === 'function') {
      data = await res.json().catch(() => null);
    }
    return {
      available: true,
      ok: Boolean(res.ok),
      httpStatus: Number(res.status || 0),
      data,
      rawText,
      error: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

function classifyConversationServiceError(res) {
  const rpcCode = String(res?.data?.code || '').trim().toLowerCase();
  const msg = String(res?.data?.message || res?.rawText || `HTTP ${res?.httpStatus || 0}`).trim();
  if (
    res?.httpStatus === 404 ||
    rpcCode === 'not_found' ||
    /\b(not found|does not exist|no such conversation)\b/i.test(msg)
  ) {
    return { ok: true, status: 'not_found' };
  }
  if (
    res?.httpStatus === 501 ||
    rpcCode === 'unimplemented' ||
    /\b(unimplemented|not implemented|unsupported)\b/i.test(msg)
  ) {
    return { ok: false, status: 'unsupported', error: msg };
  }
  if (
    res?.httpStatus === 409 ||
    res?.httpStatus === 423 ||
    rpcCode === 'failed_precondition' ||
    rpcCode === 'aborted' ||
    /\b(busy|running|active|subagent|in.?progress|occupied)\b/i.test(msg)
  ) {
    return { ok: false, status: 'busy', error: msg };
  }
  return { ok: false, status: 'error', error: msg };
}

function classifyConversationServiceException(err) {
  const msg =
    err?.name === 'AbortError'
      ? 'Antigravity request timed out'
      : String(err?.message || err || 'Antigravity request failed').trim();
  return { ok: false, status: 'error', error: msg };
}
