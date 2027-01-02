import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_TURN_TIMEOUT_MS, withCodexStdio } from './codex-stdio.mjs';
import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from '../cli-runtime.mjs';
import { DEFAULT_PLUGIN_DIR_NAME, isManagedHostPluginDataDir } from '../data-dir-guard.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_HOST_DATA_SUBDIR = path.join('.github-task-dispatch', 'hosts', 'codex');
const DEFAULT_CLI_COMMAND = 'GTD_HOST_ID=codex node "$HOME/.github-task-dispatch/installs/codex/bin/dispatch.mjs"';
const CODEX_PREFERRED_PATHS = Object.freeze([
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
]);
const IGNORED_MODEL_ALIASES = new Set(['inherit', 'pro', 'flash', 'flash_lite', 'codex']);

/**
 * Normalize a Codex model slug, omitting empty values, Antigravity aliases, and placeholder names.
 */
export function normalizeCodexModel(model) {
  if (typeof model !== 'string') return '';
  const trimmed = model.trim();
  if (!trimmed) return '';
  if (IGNORED_MODEL_ALIASES.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

function mapThreadRunState(item) {
  const statusType = String(item?.status?.type || '').trim();
  if (statusType === 'active') return 'RUNNING';
  if (statusType === 'systemError') return 'FAILED';
  return 'IDLE';
}

function unixSecondsToIso(rawSec) {
  const sec = Number(rawSec);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const ms = sec * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export const codexAdapter = Object.freeze({
  id: 'codex',
  name: 'ChatGPT / Codex',
  capabilities: Object.freeze({
    dispatchTransport: 'cli-session',
    livenessProbe: 'api',
    uiSurface: 'mcp-apps-sidebar',
    lifecycleHooks: 'none',
    sidecarHost: 'managed-child',
    sidecarControl: 'panel-managed',
    receiptProbe: 'api',
    replyRelay: 'none',
    sessionCleanup: 'archive-and-delete',
  }),

  resolveDataDir({ homeDir = os.homedir() } = {}) {
    return path.join(homeDir, DEFAULT_HOST_DATA_SUBDIR);
  },

  isOwnPluginDataDir(candidatePath, pluginDirName = DEFAULT_PLUGIN_DIR_NAME) {
    return isManagedHostPluginDataDir('codex', candidatePath, { pluginDirName });
  },

  getRuntimeStatus({ env = process.env } = {}) {
    const resolved = resolveBinary('codex', {
      envVar: 'GITHUB_TASK_DISPATCH_CODEX_BIN',
      preferredPaths: CODEX_PREFERRED_PATHS,
      env,
    });
    return {
      id: 'codex',
      label: 'codex-cli',
      ...resolved,
    };
  },

  getCliCommand({ env = process.env } = {}) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const installOverride = String(sourceEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR || '').trim();
    if (installOverride) {
      const script = path.join(installOverride, 'bin', 'dispatch.mjs').replaceAll("'", "'\\''");
      return `GTD_HOST_ID=codex node '${script}'`;
    }
    return DEFAULT_CLI_COMMAND;
  },

  isActiveInEnv(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    const hostId = String(sourceEnv.GTD_HOST_ID || '').trim().toLowerCase();
    return Boolean(
      hostId === 'codex' ||
        String(sourceEnv.CODEX_THREAD_ID || '').trim()
    );
  },

  detectSessionId(env = process.env) {
    const sourceEnv = env && typeof env === 'object' ? env : {};
    return String(sourceEnv.CODEX_THREAD_ID || '').trim();
  },

  extractMetaConversationId() {
    return '';
  },

  getUiToolMeta() {
    return {
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    };
  },

  getHandshakeFallbackHint() {
    return 'ChatGPT / Codex does not expose MCP _meta session metadata; pass $CODEX_THREAD_ID as conversationId or use the generated nonce fallback with window_handshake.';
  },

  getDefaultView() {
    return 'board';
  },

  getToolchainExtras() {
    return {
      agentapi: { bin: '', found: false, source: 'unsupported' },
    };
  },

  getConversationEnvVar() {
    return 'CODEX_THREAD_ID';
  },

  async createSession(options = {}) {
    return deliver({ cwd: options.repoPath, ...options, conversationId: '' });
  },

  async sendMessage(options = {}) {
    const conversationId = String(options.conversationId || '').trim();
    if (!UUID_RE.test(conversationId)) throw new Error('Invalid Codex thread ID (expected UUID)');
    return deliver({ ...options, conversationId });
  },

  async listSessions({ pageSize = 30, timeoutMs = 2000, env = process.env, background = false } = {}) {
    // A short-lived reader cannot attest to another writer's liveness.
    // Only an explicit request for the conversation picker warrants a process.
    const offline = { available: false, sessions: [] };
    if (background) return offline;
    const limit = Math.max(1, Math.min(200, Math.floor(Number(pageSize) || 30)));
    try {
      return await withCodexStdio(runtime(env, timeoutMs), async ({ request }) => {
        const result = await request('thread/list', { archived: false, limit });
        if (!Array.isArray(result?.data)) return offline;
        const sessions = result.data.filter((item) => item?.id && !item.archived).map((item) => ({
          id: item.id,
          title: String(item.name || item.preview || `Thread ${item.id.slice(0, 12)}`)
            .replace(/\s+/g, ' ').trim().slice(0, 100),
          runState: mapThreadRunState(item),
          updateTime: unixSecondsToIso(item.updatedAt ?? item.createdAt),
          projectId: String(item.projectId || ''),
        }));
        return { available: true, sessions };
      });
    } catch {
      return offline;
    }
  },

  async checkDeliveries(pending, { env = process.env, timeoutMs = 8000 } = {}) {
    const results = new Map();
    if (!pending.length) return results;
    return withCodexStdio(runtime(env, timeoutMs), async ({ request }) => {
      for (const [threadId, items] of Map.groupBy(pending, (item) => item.conversationId)) {
        if (!UUID_RE.test(threadId)) continue;
        const targetIds = new Set(items.map((item) => item.deliveryId).filter(Boolean));
        if (targetIds.size === 0) continue;
        const receipts = new Map();
        try {
          await readTurns(request, threadId, targetIds, receipts);
        } catch {
          // A missing thread or a transient read failure is not a reason to resubmit.
        }
        for (const item of items) {
          const status = receipts.get(item.deliveryId);
          if (status) results.set(item.deliveryId, status);
        }
      }
      return results;
    });
  },

  async getSessionStatus({ sessionId, env = process.env, timeoutMs = 8000 } = {}) {
    const threadId = String(sessionId || '').trim();
    if (!UUID_RE.test(threadId)) {
      return { ok: false, status: 'error', error: 'Invalid Codex thread ID (expected UUID)' };
    }
    try {
      return await withCodexStdio(runtime(env, timeoutMs), async ({ request }) => {
        const result = await request('thread/read', { threadId, includeTurns: false });
        const thread = result?.thread;
        if (!thread || !thread.id) {
          return { ok: true, status: 'not_found' };
        }
        const runState = mapThreadRunState(thread);
        if (thread.status?.type === 'active') {
          return { ok: true, status: 'busy', runState, archived: Boolean(thread.archived) };
        }
        if (thread.archived) {
          return { ok: true, status: 'archived', runState, archived: true };
        }
        return { ok: true, status: 'idle', runState, archived: false };
      });
    } catch (err) {
      return classifyCodexCleanupError(err);
    }
  },

  async archiveSession({ sessionId, env = process.env, timeoutMs = 8000 } = {}) {
    const threadId = String(sessionId || '').trim();
    if (!UUID_RE.test(threadId)) {
      return { ok: false, status: 'error', error: 'Invalid Codex thread ID (expected UUID)' };
    }
    try {
      return await withCodexStdio(runtime(env, timeoutMs), async ({ request }) => {
        await request('thread/archive', { threadId });
        return { ok: true, status: 'archived' };
      });
    } catch (err) {
      return classifyCodexCleanupError(err);
    }
  },

  async deleteSession({ sessionId, env = process.env, timeoutMs = 8000 } = {}) {
    const threadId = String(sessionId || '').trim();
    if (!UUID_RE.test(threadId)) {
      return { ok: false, status: 'error', error: 'Invalid Codex thread ID (expected UUID)' };
    }
    try {
      return await withCodexStdio(runtime(env, timeoutMs), async ({ request }) => {
        await request('thread/delete', { threadId });
        return { ok: true, status: 'deleted' };
      });
    } catch (err) {
      return classifyCodexCleanupError(err);
    }
  },
});

function classifyCodexCleanupError(err) {
  if (err?.notFound) {
    return { ok: true, status: 'not_found' };
  }
  if (err?.unsupported || err?.rpcCode === -32601) {
    return { ok: false, status: 'unsupported', error: String(err?.message || 'Codex unsupported method') };
  }
  if (err?.busy || err?.rpcCode === -32600) {
    return { ok: false, status: 'busy', error: String(err?.message || 'Codex thread is busy') };
  }
  return { ok: false, status: 'error', error: String(err?.message || err || 'Codex cleanup failed') };
}

const CODEX_SECRET_KV_RE =
  /((?:token|password|secret|api_?key|private_?key|csrf|credential|auth_?key|botToken|appToken|clientSecret|userToken|refreshToken)["']?\s*[:=]\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;}\]]+)/gi;
const CODEX_POSIX_PATH_RE =
  /(^|[\s"'=(:`\[{<,|)\]}])(\/(?:Users|home|private|var|tmp|opt|Volumes|etc|root)\/[^\s"':;,)>`\]}|]+)/g;
const CODEX_WIN_PATH_RE =
  /(^|[\s"'=(:`\[{<,|)\]}])([A-Za-z]:[\\/][^\s"',;)>`\]}|]+)/g;
const CODEX_UNC_PATH_RE =
  /(^|[\s"'=(:`\[{<,|)\]}])(\\\\[A-Za-z0-9._-]+\\[^\s"',;)>`\]}|]+)/g;

function sanitizeCodexFailureDetail(err) {
  const raw = String(err?.message || err || '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Codex delivery outcome unconfirmed';
  let out = raw
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*/gi, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[a-zA-Z]-[A-Za-z0-9-]{6,}|xapp-[A-Za-z0-9-]{6,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(https?:\/\/)([^\s/@?#"'<>]+)@/gi, '$1[REDACTED_TOKEN]@')
    .replace(/\bBearer\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;}\]]+)/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(CODEX_SECRET_KV_RE, '$1[REDACTED_TOKEN]')
    .replace(/file:\/\/[^\s"',;)>`\]}|]+/gi, '[REDACTED_PATH]');
  for (const prefix of [os.homedir(), os.tmpdir(), process.cwd()].filter((p) => p && p.length >= 3)) {
    out = out.split(prefix).join('[REDACTED_PATH]');
  }
  out = out
    .replace(CODEX_UNC_PATH_RE, '$1[REDACTED_PATH]')
    .replace(CODEX_WIN_PATH_RE, '$1[REDACTED_PATH]')
    .replace(CODEX_POSIX_PATH_RE, '$1[REDACTED_PATH]')
    .trim()
    .slice(0, 240);
  return out || 'Codex delivery outcome unconfirmed';
}

function runtime(env, timeoutMs, turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS) {
  const { bin, found } = codexAdapter.getRuntimeStatus({ env });
  if (!found) throw new Error('找不到 Codex CLI，请检查 GITHUB_TASK_DISPATCH_CODEX_BIN');
  return { bin, env, timeoutMs, turnTimeoutMs };
}

const MAX_TURN_PAGES = 5;

async function readTurns(request, threadId, targetIds = null, receipts = new Map()) {
  const remaining = targetIds instanceof Set ? new Set(targetIds) : null;
  if (remaining && remaining.size === 0) return receipts;
  const seenCursors = new Set();
  let cursor;
  for (let pageIndex = 0; pageIndex < MAX_TURN_PAGES; pageIndex += 1) {
    const page = await request('thread/turns/list', {
      threadId,
      itemsView: 'summary',
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page?.data)) throw new Error('Codex 未返回有效回合列表');
    for (const turn of page.data) {
      // Another process may see an in-progress turn as interrupted on disk.
      const status = turn.status === 'completed' ? 'sent' : turn.status === 'failed' ? 'failed' : 'started';
      for (const item of turn?.items || []) {
        if (
          item.type === 'userMessage' &&
          item.clientId &&
          (!remaining || remaining.has(item.clientId)) &&
          !receipts.has(item.clientId)
        ) {
          receipts.set(item.clientId, status);
          remaining?.delete(item.clientId);
        }
      }
    }
    if (remaining && remaining.size === 0) break;
    const nextCursor = typeof page.nextCursor === 'string' ? page.nextCursor : '';
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return receipts;
}

async function lookupDelivery(request, threadId, deliveryId) {
  // queue/add itself permits duplicate IDs. Check both sides of a queue drain.
  let cursor;
  do {
    const page = await request('thread/queue/list', { threadId, limit: 50, cursor });
    if (!Array.isArray(page?.data)) throw new Error('Codex 未返回有效队列');
    if (page.data.some((entry) => entry.clientUserMessageId === deliveryId)) return 'queued';
    cursor = page.nextCursor;
  } while (cursor);
  return (await readTurns(request, threadId, new Set([deliveryId]))).get(deliveryId);
}

async function deliver({
  conversationId, prompt, eventKey, model, title, cwd, env = process.env, timeoutMs = 30_000,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS, recovering = false,
}) {
  const slug = normalizeCodexModel(model);
  const override = slug ? { model: slug } : {};
  const deliveryId = 'gtd-' + createHash('sha256')
    .update(JSON.stringify([conversationId, eventKey || randomUUID()])).digest('hex').slice(0, 32);
  return withCodexStdio(runtime(env, timeoutMs, turnTimeoutMs), async ({ request, waitForTurn }) => {
    let threadId = conversationId;
    let busy = false;
    if (threadId) {
      try {
        const resume = await request('thread/resume', { threadId, excludeTurns: true, ...override });
        if (resume?.thread?.id !== threadId) throw new Error('Codex 返回的对话与绑定不符');
      } catch (err) {
        if (!err.busy) throw err;
        busy = true;
      }
    } else {
      const start = await request('thread/start', { ...(cwd ? { cwd } : {}), ...override });
      threadId = start?.thread?.id;
      if (!UUID_RE.test(threadId)) throw new Error('Invalid Codex thread ID from thread/start');
      if (title?.trim()) {
        await request('thread/name/set', { threadId, name: title.trim() }).catch(() => {});
      }
    }

    const result = (status, extra = {}) => ({
      sessionId: threadId,
      deliveryId,
      ...((status === 'queued' || status === 'started') ? { adapterDeliveryId: deliveryId } : {}),
      status,
      stderr: '',
      stdout: JSON.stringify({ threadId, status }),
      ...extra,
    });
    if (busy || recovering) {
      const previous = await lookupDelivery(request, threadId, deliveryId);
      if (previous) return result(previous);
    }
    const input = [{ type: 'text', text: String(prompt ?? '') }];
    const params = { threadId, clientUserMessageId: deliveryId, input };
    try {
      if (busy) {
        const { queuedSubmission } = await request('thread/queue/add', params);
        return result(queuedSubmission?.id && queuedSubmission.clientUserMessageId === deliveryId
          ? 'queued' : 'unconfirmed');
      }
      const { turn } = await request('turn/start', { ...params, ...override });
      if (!turn?.id) return result('unconfirmed');
      if (turn.status === 'completed') return result('sent');
      if (turn.status === 'failed' || turn.status === 'interrupted') return result('failed');
      return result('started', { completion: waitForTurn(threadId, turn.id) });
    } catch (err) {
      // Only explicit rejections can safely enter the model fallback/retry chain.
      if (err.rejected) throw err;
      return result('unconfirmed', { detail: sanitizeCodexFailureDetail(err) });
    }
  });
}
