import os from 'node:os';
import path from 'node:path';
import {
  QUOTA_ERROR_RE,
  execHostCli,
  resolveBinary,
  validateExternalHttpUrl,
} from '../cli-runtime.mjs';
import { DEFAULT_PLUGIN_DIR_NAME, isManagedHostPluginDataDir } from '../data-dir-guard.mjs';

const SESSION_ID_RE = /^ses[a-zA-Z0-9_-]+$/;
const DEFAULT_HOST_DATA_SUBDIR = path.join('.github-task-dispatch', 'hosts', 'opencode');
const DEFAULT_CLI_COMMAND = 'node ~/.github-task-dispatch/installs/opencode/bin/dispatch.mjs';
const OPENCODE_PREFERRED_PATHS = Object.freeze([
  '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
  '/opt/homebrew/bin/opencode',
  '/usr/local/bin/opencode',
]);

const OFFLINE_ERROR_RE =
  /\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ENOENT)\b|connection refused|connect failed|failed to connect|could not connect|unable to connect|dial tcp|no such host|host unreachable|network unreachable|command not found|no such file|(?:server|service|daemon|opencode)\s+(?:is\s+)?(?:not running|stopped|offline|unreachable|unavailable|closed)|\bservice unavailable\b/i;

const STREAM_DROP_OR_TIMEOUT_RE =
  /\b(ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EPIPE|ECONNABORTED|EOF)\b|timed out|timeout|socket hang up|broken pipe|unexpected eof|stream closed|aborted|bad gateway|gateway timeout/i;

const MODEL_OR_QUOTA_RE =
  /(unknown model|invalid model|unsupported model|model.?not.?found|provider not found|unknown provider|model.*unavailable|model.*disabled)/i;

const PROMPT_SEND_QUOTA_RE =
  /(quota|rate.?limit|429|capacity|exhausted|overloaded|resource_exhausted|too many requests|model.*not.*found)/i;

const EXPLICIT_4XX_RE =
  /\b(bad request|unauthorized|forbidden|unprocessable|validation error|invalid (?:argument|param|parameter|payload|session|request|directory)|session not found)\b/i;

function sanitizeCliErrorMessage(message = '') {
  const text = String(message || '').trim();
  if (!text) return '';
  return text
    .replace(/\bCommand failed:[^\r\n]*/gi, '')
    .replace(/[:\s]+$/, '')
    .trim();
}

function extractHttpStatus(err, text = '') {
  const direct = Number(err?.status ?? err?.statusCode);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }
  const explicitMatch = String(text).match(
    /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s*code)?[:=]?)\s*([45]\d{2})\b/i
  );
  if (explicitMatch) return Number(explicitMatch[1]);
  const leadingMatch = String(text).match(/^\s*([45]\d{2})\b/);
  if (leadingMatch) return Number(leadingMatch[1]);
  const namedMatch = String(text).match(
    /\b(400|401|403|404|408|409|422|429|500|502|503|504)\s+(?:bad request|unauthorized|forbidden|not found|request timeout|conflict|unprocessable|too many requests|rate limit|resource_exhausted|internal server error|bad gateway|service unavailable|gateway timeout)\b/i
  );
  return namedMatch ? Number(namedMatch[1]) : 0;
}

/**
 * Classify an `opencode-cli api` failure across three distinct buckets:
 * 1) `offline`: service not running / exited in the TOCTOU window (no model fallback)
 * 2) `model_rejected` / `rejected`: explicit 4xx / model / quota rejection (safe to fallback/retry)
 * 3) `unconfirmed`: `POST /prompt` already issued before timeout/disconnect (never retry/fallback)
 */
function classifyOpenCodeApiError(err, { phase, endpoint }) {
  const stderr = String(err?.stderr || '').trim();
  const stdout = String(err?.stdout || '').trim();
  const message = String(err?.message || '').trim();
  const sanitizedMessage = sanitizeCliErrorMessage(message);
  const outputText = [stderr, stdout].filter(Boolean).join(' ');
  const scanText = outputText || sanitizedMessage;
  const rawDetail =
    stderr ||
    stdout ||
    sanitizedMessage ||
    (err?.code ? `OpenCode CLI exited with code ${err.code}` : 'OpenCode CLI API call failed');
  const code = String(err?.code || '').trim().toUpperCase();
  const signal = String(err?.signal || '').trim().toUpperCase();
  const isPromptSend = phase === 'prompt_send';
  const httpStatus = extractHttpStatus(err, scanText);
  const isTimedOut =
    Boolean(err?.killed || signal) ||
    ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code) ||
    httpStatus === 408 ||
    /\b(ETIMEDOUT|ESOCKETTIMEDOUT)\b|timed out|timeout/i.test(scanText);

  if (isPromptSend && isTimedOut) {
    return {
      kind: 'unconfirmed',
      detail: `OpenCode ${endpoint} timed out or interrupted (${rawDetail})`,
      stdout,
      stderr,
    };
  }

  if (isPromptSend && [500, 502, 504].includes(httpStatus)) {
    return {
      kind: 'unconfirmed',
      detail: `OpenCode ${endpoint} failed ambiguously with HTTP ${httpStatus} (${rawDetail})`,
      stdout,
      stderr,
    };
  }

  const isDefinitelyOffline =
    ['ENOENT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(code) ||
    httpStatus === 503 ||
    OFFLINE_ERROR_RE.test(scanText) ||
    (!isPromptSend &&
      !isTimedOut &&
      (['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(code) ||
        STREAM_DROP_OR_TIMEOUT_RE.test(scanText)));

  if (isDefinitelyOffline) {
    return {
      kind: 'offline',
      error: Object.assign(
        new Error(`OpenCode server offline or exited (TOCTOU) during ${endpoint}: ${rawDetail}`),
        {
          rejected: true,
          offline: true,
          allowModelFallback: false,
          classification: 'offline',
          stderr,
          stdout,
          code: err?.code,
          cause: err,
        }
      ),
    };
  }

  const quotaMatch = isPromptSend
    ? PROMPT_SEND_QUOTA_RE.test(scanText)
    : ![500, 502, 504].includes(httpStatus) && QUOTA_ERROR_RE.test(scanText);

  if (httpStatus === 429 || MODEL_OR_QUOTA_RE.test(scanText) || quotaMatch) {
    return {
      kind: 'model_rejected',
      error: Object.assign(
        new Error(`OpenCode rejected model/quota during ${endpoint}: ${rawDetail}`),
        {
          rejected: true,
          allowModelFallback: true,
          classification: 'model_rejected',
          stderr,
          stdout,
          code: err?.code,
          cause: err,
        }
      ),
    };
  }

  const is4xx =
    (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) || EXPLICIT_4XX_RE.test(scanText);
  if (is4xx) {
    return {
      kind: 'rejected',
      error: Object.assign(
        new Error(`OpenCode rejected request during ${endpoint}: ${rawDetail}`),
        {
          rejected: true,
          allowModelFallback: false,
          classification: 'rejected',
          stderr,
          stdout,
          code: err?.code,
          cause: err,
        }
      ),
    };
  }

  if (isPromptSend) {
    return {
      kind: 'unconfirmed',
      detail: `OpenCode ${endpoint} timed out or interrupted (${rawDetail})`,
      stdout,
      stderr,
    };
  }

  return {
    kind: 'rejected',
    error: Object.assign(
      new Error(`OpenCode ${endpoint} failed before prompt delivery: ${rawDetail}`),
      {
        rejected: true,
        allowModelFallback: false,
        classification: 'rejected',
        stderr,
        stdout,
        code: err?.code,
        cause: err,
      }
    ),
  };
}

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

async function requireServerConnection(opts) {
  const connection = await resolveServerConnection(opts);
  if (connection.mode === 'none') {
    throw Object.assign(new Error('OpenCode server is not running (stopped or invalid server URL)'), {
      rejected: true,
      offline: true,
      allowModelFallback: false,
      classification: 'offline',
    });
  }
  return connection;
}

async function sendSessionPrompt({ bin, connection, sessionId, prompt, timeoutMs, env, execFn }) {
  const promptPath = `/api/session/${sessionId}/prompt`;
  try {
    const promptRes = await execHostCli(
      bin,
      buildApiArgs(connection, [
        'api',
        'POST',
        promptPath,
        '--data',
        JSON.stringify({ text: String(prompt ?? ''), delivery: 'queue' }),
      ]),
      { timeoutMs, env, execFn }
    );
    return { unconfirmed: false, promptRes };
  } catch (err) {
    const classified = classifyOpenCodeApiError(err, {
      phase: 'prompt_send',
      endpoint: `POST ${promptPath}`,
    });
    if (classified.kind === 'unconfirmed') {
      return {
        unconfirmed: true,
        result: {
          sessionId,
          status: 'unconfirmed',
          ambiguous: true,
          stdout: classified.stdout,
          stderr: classified.stderr,
          detail: classified.detail,
        },
      };
    }
    throw classified.error;
  }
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
    receiptProbe: 'none',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath, pluginDirName = DEFAULT_PLUGIN_DIR_NAME) {
    return isManagedHostPluginDataDir('opencode', candidatePath, { pluginDirName });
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
    repoPath = '',
    env = process.env,
    execFn = null,
    timeoutMs = 30_000,
  } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const connection = await requireServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });

    const sessionPayload = {};
    const cleanTitle = String(title || '').trim();
    if (cleanTitle) sessionPayload.title = cleanTitle;

    const modelRef = parseOpenCodeModelRef(model);
    if (modelRef) sessionPayload.model = modelRef;

    const cleanRepoPath = String(repoPath || '').trim();
    if (cleanRepoPath) sessionPayload.location = { directory: cleanRepoPath };

    let createRes;
    try {
      createRes = await execHostCli(
        bin,
        buildApiArgs(connection, ['api', 'POST', '/api/session', '--data', JSON.stringify(sessionPayload)]),
        { timeoutMs, env: sourceEnv, execFn }
      );
    } catch (err) {
      throw classifyOpenCodeApiError(err, { phase: 'session_create', endpoint: 'POST /api/session' }).error;
    }
    const createParsed = parseJsonObject(createRes.stdout);
    const sessionId = String(createParsed?.data?.id || createParsed?.id || '').trim();
    if (!SESSION_ID_RE.test(sessionId)) {
      throw Object.assign(
        new Error(`Invalid OpenCode session ID returned from /api/session: "${sessionId}"`),
        { rejected: true, allowModelFallback: false, classification: 'rejected' }
      );
    }

    const promptOutcome = await sendSessionPrompt({
      bin,
      connection,
      sessionId,
      prompt,
      timeoutMs,
      env: sourceEnv,
      execFn,
    });
    if (promptOutcome.unconfirmed) return promptOutcome.result;

    return {
      stdout: promptOutcome.promptRes.stdout || createRes.stdout,
      stderr: promptOutcome.promptRes.stderr || createRes.stderr,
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
      throw Object.assign(new Error(`Invalid OpenCode session conversationId: "${sessionId}"`), {
        rejected: true,
        allowModelFallback: false,
        classification: 'rejected',
      });
    }

    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    const connection = await requireServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });

    const modelRef = parseOpenCodeModelRef(model);
    if (modelRef) {
      const modelEndpoint = `POST /api/session/${sessionId}/model`;
      try {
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
      } catch (err) {
        throw classifyOpenCodeApiError(err, { phase: 'model_set', endpoint: modelEndpoint }).error;
      }
    }

    const promptOutcome = await sendSessionPrompt({
      bin,
      connection,
      sessionId,
      prompt,
      timeoutMs,
      env: sourceEnv,
      execFn,
    });
    if (promptOutcome.unconfirmed) return promptOutcome.result;

    return {
      stdout: promptOutcome.promptRes.stdout,
      stderr: promptOutcome.promptRes.stderr,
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

  async getSessionStatus({
    sessionId,
    env = process.env,
    execFn = null,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId || !SESSION_ID_RE.test(cleanId)) {
      return { ok: false, status: 'error', error: `Invalid OpenCode session ID: "${cleanId}"` };
    }
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    let connection;
    try {
      connection = await requireServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    } catch (err) {
      return { ok: false, status: 'error', error: String(err?.message || 'OpenCode server unavailable') };
    }
    try {
      const res = await execHostCli(
        bin,
        buildApiArgs(connection, ['api', 'GET', `/api/session/${cleanId}`]),
        { timeoutMs, env: sourceEnv, execFn }
      );
      const parsed = parseJsonObject(res.stdout);
      const item = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      if (!item || !String(item?.id || '').trim()) {
        return { ok: true, status: 'not_found' };
      }
      const activeProbe = await fetchOpenCodeActiveMap({ bin, connection, timeoutMs, env: sourceEnv, execFn });
      if (!activeProbe.ok) {
        return { ok: false, status: activeProbe.status || 'error', error: activeProbe.error };
      }
      const activeMap = activeProbe.activeMap;
      const runState = mapRunState(item, activeMap);
      if (activeMap?.[cleanId]?.type === 'running') {
        return { ok: true, status: 'busy', runState: 'RUNNING', archived: false };
      }
      const archived = Number(item?.time?.archived) > 0 || item?.archived === true;
      if (archived) {
        return { ok: true, status: 'archived', runState, archived: true };
      }
      return { ok: true, status: 'idle', runState, archived: false };
    } catch (err) {
      return classifyOpenCodeCleanupError(err);
    }
  },

  async archiveSession({
    sessionId,
    env = process.env,
    execFn = null,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId || !SESSION_ID_RE.test(cleanId)) {
      return { ok: false, status: 'error', error: `Invalid OpenCode session ID: "${cleanId}"` };
    }
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    let connection;
    try {
      connection = await requireServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    } catch (err) {
      return { ok: false, status: 'error', error: String(err?.message || 'OpenCode server unavailable') };
    }
    const activeProbe = await fetchOpenCodeActiveMap({ bin, connection, timeoutMs, env: sourceEnv, execFn });
    if (!activeProbe.ok) {
      return { ok: false, status: activeProbe.status || 'error', error: activeProbe.error };
    }
    if (activeProbe.activeMap?.[cleanId]?.type === 'running') {
      return { ok: false, status: 'busy', error: 'OpenCode session is currently running' };
    }
    try {
      await execHostCli(
        bin,
        buildApiArgs(connection, [
          'api',
          'PATCH',
          `/api/session/${cleanId}`,
          '--data',
          JSON.stringify({ archived: true }),
        ]),
        { timeoutMs, env: sourceEnv, execFn }
      );
      return { ok: true, status: 'archived' };
    } catch (err) {
      return classifyOpenCodeCleanupError(err);
    }
  },

  async deleteSession({
    sessionId,
    env = process.env,
    execFn = null,
    timeoutMs = 5000,
  } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId || !SESSION_ID_RE.test(cleanId)) {
      return { ok: false, status: 'error', error: `Invalid OpenCode session ID: "${cleanId}"` };
    }
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const bin = this.getRuntimeStatus({ env: sourceEnv }).bin;
    let connection;
    try {
      connection = await requireServerConnection({ bin, env: sourceEnv, execFn, timeoutMs });
    } catch (err) {
      return { ok: false, status: 'error', error: String(err?.message || 'OpenCode server unavailable') };
    }
    const activeProbe = await fetchOpenCodeActiveMap({ bin, connection, timeoutMs, env: sourceEnv, execFn });
    if (!activeProbe.ok) {
      return { ok: false, status: activeProbe.status || 'error', error: activeProbe.error };
    }
    if (activeProbe.activeMap?.[cleanId]?.type === 'running') {
      return { ok: false, status: 'busy', error: 'OpenCode session is currently running' };
    }
    try {
      await execHostCli(
        bin,
        buildApiArgs(connection, ['api', 'DELETE', `/api/session/${cleanId}`]),
        { timeoutMs, env: sourceEnv, execFn }
      );
      return { ok: true, status: 'deleted' };
    } catch (err) {
      return classifyOpenCodeCleanupError(err);
    }
  },
});

async function fetchOpenCodeActiveMap({ bin, connection, timeoutMs, env, execFn }) {
  try {
    const activeRes = await execHostCli(
      bin,
      buildApiArgs(connection, ['api', 'GET', '/api/session/active']),
      { timeoutMs, env, execFn }
    );
    const activeParsed = parseJsonObject(activeRes.stdout);
    if (
      activeParsed?.data &&
      typeof activeParsed.data === 'object' &&
      !Array.isArray(activeParsed.data)
    ) {
      return { ok: true, activeMap: activeParsed.data };
    }
    return { ok: false, status: 'error', error: 'Invalid response from /api/session/active' };
  } catch (err) {
    const stderr = String(err?.stderr || '').trim();
    const stdout = String(err?.stdout || '').trim();
    const message = sanitizeCliErrorMessage(String(err?.message || '').trim());
    const scanText = [stderr, stdout, message].filter(Boolean).join(' ');
    const httpStatus = extractHttpStatus(err, scanText);
    if (
      httpStatus === 404 ||
      httpStatus === 501 ||
      /\b(not found|not implemented|unsupported)\b/i.test(scanText)
    ) {
      return { ok: true, activeMap: {}, endpointMissing: true };
    }
    return {
      ok: false,
      status: 'error',
      error: stderr || stdout || message || 'OpenCode active session probe failed',
    };
  }
}

function classifyOpenCodeCleanupError(err) {
  const stderr = String(err?.stderr || '').trim();
  const stdout = String(err?.stdout || '').trim();
  const message = sanitizeCliErrorMessage(String(err?.message || '').trim());
  const scanText = [stderr, stdout, message].filter(Boolean).join(' ');
  const httpStatus = extractHttpStatus(err, scanText);
  const rawDetail = stderr || stdout || message || 'OpenCode session cleanup failed';
  if (httpStatus === 404 || /\b(session not found|not found|does not exist)\b|SessionNotFoundError/i.test(scanText)) {
    return { ok: true, status: 'not_found' };
  }
  if (httpStatus === 501 || /\b(not implemented|unsupported)\b/i.test(scanText)) {
    return { ok: false, status: 'unsupported', error: rawDetail };
  }
  if ([409, 423].includes(httpStatus) || /\b(busy|running|active|in.?progress|conflict)\b|SessionBusyError/i.test(scanText)) {
    return { ok: false, status: 'busy', error: rawDetail };
  }
  return { ok: false, status: 'error', error: rawDetail };
}
