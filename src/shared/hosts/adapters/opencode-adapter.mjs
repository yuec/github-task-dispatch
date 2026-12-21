import os from 'node:os';
import path from 'node:path';
import {
  execHostCli,
  resolveBinary,
  validateExternalHttpUrl,
} from '../cli-runtime.mjs';

const SESSION_ID_RE = /^ses[a-zA-Z0-9_-]+$/;
const DEFAULT_HOST_DATA_SUBDIR = path.join('.github-task-dispatch', 'hosts', 'opencode');
const DEFAULT_CLI_COMMAND = 'node ~/.github-task-dispatch/installs/opencode/bin/dispatch.mjs';
const OPENCODE_PREFERRED_PATHS = Object.freeze([
  '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
  '/opt/homebrew/bin/opencode',
  '/usr/local/bin/opencode',
]);

/**
 * Parse an OpenCode model specifier (`provider/model[#variant]`) into a Model.Ref object.
 * Bare aliases without `/` (such as `inherit`, `pro`, `flash`) return `null`.
 */
export function parseOpenCodeModelRef(model) {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) return null;

  const providerID = trimmed.slice(0, slashIdx).trim();
  const rest = trimmed.slice(slashIdx + 1).trim();
  if (!providerID || !rest) return null;

  const hashIdx = rest.indexOf('#');
  const id = (hashIdx >= 0 ? rest.slice(0, hashIdx) : rest).trim();
  const variant = hashIdx >= 0 ? rest.slice(hashIdx + 1).trim() : '';
  if (!id) return null;

  return variant ? { providerID, id, variant } : { providerID, id };
}

function parseJsonObject(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  try {
    const parsed = JSON.parse(clean);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function stripTrailingSlashes(url) {
  return String(url || '').replace(/\/+$/, '');
}

async function resolveServerConnection({
  bin,
  env = process.env,
  execFn = null,
  timeoutMs = 5000,
} = {}) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const rawEnvUrl = String(
    sourceEnv.OPENCODE_SERVER_URL || sourceEnv.GTD_OPENCODE_SERVER_URL || ''
  ).trim();

  if (rawEnvUrl) {
    const validated = validateExternalHttpUrl(rawEnvUrl);
    return validated
      ? { mode: 'explicit', serverUrl: stripTrailingSlashes(validated) }
      : { mode: 'none', serverUrl: '' };
  }

  try {
    const statusTimeout = Math.min(Number(timeoutMs) || 5000, 5000);
    const res = await execHostCli(bin, ['service', 'status'], {
      timeoutMs: statusTimeout,
      env: sourceEnv,
      execFn,
    });
    const firstLine = String(res?.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (!firstLine || /^stopped$/i.test(firstLine)) {
      return { mode: 'none', serverUrl: '' };
    }
    const validated = validateExternalHttpUrl(firstLine);
    return validated
      ? { mode: 'service', serverUrl: stripTrailingSlashes(validated) }
      : { mode: 'none', serverUrl: '' };
  } catch {
    return { mode: 'none', serverUrl: '' };
  }
}

function buildApiArgs(connection, apiArgs) {
  if (connection?.mode === 'explicit' && connection.serverUrl) {
    return ['--server', connection.serverUrl, ...apiArgs];
  }
  return apiArgs;
}

function mapRunState(item, activeMap) {
  const id = String(item?.id || '').trim();
  if (id && activeMap?.[id]?.type === 'running') return 'RUNNING';
  if (item?.outcome === 'failed') return 'FAILED';
  if (item?.outcome === 'interrupted') return 'STOPPED';
  return 'IDLE';
}

export const opencodeAdapter = Object.freeze({
  id: 'opencode',
  name: 'OpenCode',
  capabilities: Object.freeze({
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'external-or-none',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'external-managed',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath) {
    const trimmed = String(candidatePath || '').trim();
    if (!trimmed) return false;

    const resolved = path.resolve(trimmed);
    const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    // Never accept paths inside ~/.gemini to avoid cross-reading Antigravity PLUGIN_DATA.
    if (normalized.includes('/.gemini/') || normalized.endsWith('/.gemini')) {
      return false;
    }

    return (
      normalized.endsWith('/hosts/opencode') ||
      path.basename(resolved).toLowerCase() === 'github-task-dispatch-opencode'
    );
  },

  getRuntimeStatus({ env = process.env } = {}) {
    const resolved = resolveBinary('opencode', {
      envVar: 'GITHUB_TASK_DISPATCH_OPENCODE_BIN',
      preferredPaths: OPENCODE_PREFERRED_PATHS,
      env,
    });
    return {
      id: 'opencode',
      label: 'opencode-cli',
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
    return Boolean(
      hostId === 'opencode' ||
        String(sourceEnv.OPENCODE_SERVER_URL || '').trim() ||
        String(sourceEnv.GTD_OPENCODE_SERVER_URL || '').trim()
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
    return 'OpenCode Desktop does not inject a session ID automatically; pass your OpenCode session ID (ses_...) or use the generated nonce fallback with window_handshake.';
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
    return 'OPENCODE_SESSION_ID';
  },

  async createSession({
    prompt,
    model = 'inherit',
    title = '',
    cwd = '',
    env = process.env,
    execFn = null,
    timeoutMs = 30_000,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const connection = await resolveServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    if (connection.mode === 'none') {
      throw new Error('OpenCode server is not running (stopped or invalid server URL)');
    }

    const sessionPayload = {};
    const cleanTitle = String(title || '').trim();
    if (cleanTitle) sessionPayload.title = cleanTitle;

    const modelRef = parseOpenCodeModelRef(model);
    if (modelRef) sessionPayload.model = modelRef;

    const cleanCwd = String(cwd || '').trim();
    if (cleanCwd) sessionPayload.location = { directory: cleanCwd };

    const createRes = await execHostCli(
      bin,
      buildApiArgs(connection, ['api', 'POST', '/api/session', '--data', JSON.stringify(sessionPayload)]),
      { timeoutMs, env: sourceEnv, execFn }
    );
    const createParsed = parseJsonObject(createRes.stdout);
    const sessionId = String(createParsed?.data?.id || createParsed?.id || '').trim();
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error(`Invalid OpenCode session ID returned from /api/session: "${sessionId}"`);
    }

    const promptRes = await execHostCli(
      bin,
      buildApiArgs(connection, [
        'api',
        'POST',
        `/api/session/${sessionId}/prompt`,
        '--data',
        JSON.stringify({ text: String(prompt ?? ''), delivery: 'queue' }),
      ]),
      { timeoutMs, env: sourceEnv, execFn }
    );

    return {
      stdout: promptRes.stdout || createRes.stdout,
      stderr: promptRes.stderr || createRes.stderr,
      sessionId,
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
    const sessionId = String(conversationId || '').trim();
    if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
      throw new Error(`Invalid OpenCode session conversationId: "${sessionId}"`);
    }

    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const connection = await resolveServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    if (connection.mode === 'none') {
      throw new Error('OpenCode server is not running (stopped or invalid server URL)');
    }

    const modelRef = parseOpenCodeModelRef(model);
    if (modelRef) {
      await execHostCli(
        bin,
        buildApiArgs(connection, [
          'api',
          'POST',
          `/api/session/${sessionId}/model`,
          '--data',
          JSON.stringify({ model: modelRef }),
        ]),
        { timeoutMs, env: sourceEnv, execFn }
      );
    }

    const promptRes = await execHostCli(
      bin,
      buildApiArgs(connection, [
        'api',
        'POST',
        `/api/session/${sessionId}/prompt`,
        '--data',
        JSON.stringify({ text: String(prompt ?? ''), delivery: 'queue' }),
      ]),
      { timeoutMs, env: sourceEnv, execFn }
    );

    return {
      stdout: promptRes.stdout,
      stderr: promptRes.stderr,
    };
  },

  async listSessions({
    pageSize = 30,
    timeoutMs = 2000,
    env = process.env,
    execFn = null,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const connection = await resolveServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    if (connection.mode === 'none') {
      return { available: false, sessions: [] };
    }

    const limit = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 30)));
    try {
      const listRes = await execHostCli(
        bin,
        buildApiArgs(connection, ['api', 'GET', `/api/session?limit=${limit}`]),
        { timeoutMs, env: sourceEnv, execFn }
      );
      const listParsed = parseJsonObject(listRes.stdout);
      const rawList = Array.isArray(listParsed?.data) ? listParsed.data : null;
      if (!rawList) {
        return { available: false, sessions: [] };
      }

      let activeMap = {};
      try {
        const activeRes = await execHostCli(
          bin,
          buildApiArgs(connection, ['api', 'GET', '/api/session/active']),
          { timeoutMs, env: sourceEnv, execFn }
        );
        const activeParsed = parseJsonObject(activeRes.stdout);
        if (
          activeParsed?.data &&
          typeof activeParsed.data === 'object' &&
          !Array.isArray(activeParsed.data)
        ) {
          activeMap = activeParsed.data;
        }
      } catch {
        activeMap = {};
      }

      const sessions = rawList
        .map((item) => {
          const id = String(item?.id || '').trim();
          if (!id || Number(item?.time?.archived) > 0) return null;
          const rawTitle = item?.title || `Session ${id.slice(0, 12)}`;
          const rawUpdated = item?.time?.updated ?? item?.time?.created ?? '';
          return {
            id,
            title: String(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 100),
            runState: mapRunState(item, activeMap),
            updateTime: rawUpdated ? String(rawUpdated) : '',
            projectId: String(item?.projectID || item?.projectId || ''),
          };
        })
        .filter(Boolean);

      return { available: true, sessions };
    } catch {
      return { available: false, sessions: [] };
    }
  },
});
