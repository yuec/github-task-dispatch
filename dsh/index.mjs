import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { readAgentRules } from '../src/shared/channels/control-contract.mjs';
import {
  setSidecarLifecyclePaused,
  stopManagedSidecar,
  waitForManagedSidecarStopped,
} from '../src/shared/hosts/sidecar-launcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = String(process.env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim() ||
  path.join(os.homedir(), '.github-task-dispatch', 'hosts', 'deepseek-harness');
const MCP_SERVER = path.join(ROOT, 'src', 'server', 'mcp-server.mjs');
const APP_HTML = path.join(ROOT, 'dist', 'app.html');
const ROUTE_PREFIX = '/github-task-dispatch/api';

function writeJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > 512 * 1024) throw new Error('request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function responseFor(id, result, error) {
  return error
    ? { jsonrpc: '2.0', id, error: { code: -32000, message: error?.message || String(error) } }
    : { jsonrpc: '2.0', id, result };
}

function stopSidecarForPluginLifecycle(signal = 'SIGTERM') {
  try {
    setSidecarLifecyclePaused(DATA_DIR, true);
    stopManagedSidecar({ dataDir: DATA_DIR, signal });
  } catch {
    // Plugin teardown must remain best effort and never block host shutdown.
  }
}

async function prepareSidecarForPluginStart() {
  stopSidecarForPluginLifecycle();
  const stopped = await waitForManagedSidecarStopped({ dataDir: DATA_DIR }).catch(() => false);
  if (stopped) return true;
  stopSidecarForPluginLifecycle('SIGKILL');
  return waitForManagedSidecarStopped({ dataDir: DATA_DIR }).catch(() => false);
}

function createMcpBridge(sidecarResetPromise) {
  let client = null;
  let connecting = null;
  let disposed = false;

  const connect = async () => {
    if (client) return client;
    if (connecting) return connecting;
    connecting = (async () => {
      const sidecarStopped = await sidecarResetPromise;
      if (!sidecarStopped) throw new Error('旧 Sidecar 未能退出，已保留生命周期暂停状态');
      if (disposed) throw new Error('GitHub Task Dispatch 插件正在退出');
      const next = new Client({ name: 'github-task-dispatch-dsh-sidebar', version: '1.0.0' }, { capabilities: {} });
      const env = Object.fromEntries(Object.entries({
        ...process.env,
        ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        GTD_HOST_ID: 'deepseek-harness',
        GITHUB_TASK_DISPATCH_DATA_DIR: DATA_DIR,
      }).filter(([, value]) => value !== undefined));
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MCP_SERVER],
        env,
        stderr: 'ignore',
      });
      await next.connect(transport);
      if (disposed) {
        try { await next.close(); } catch { /* best effort */ }
        throw new Error('GitHub Task Dispatch 插件正在退出');
      }
      setSidecarLifecyclePaused(DATA_DIR, false);
      client = next;
      return next;
    })();
    try {
      return await connecting;
    } finally {
      connecting = null;
    }
  };

  const call = async (message) => {
    const method = String(message?.method || '');
    const id = message?.id;
    const sessionId = String(message?._gtdSessionId || '').trim();
    const workspacePath = String(message?._gtdWorkspacePath || '').trim();
    if (method === 'ui/initialize') {
      return responseFor(id, {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'DeepSeek Harness', version: '0.2' },
        // The native sidebar handles ui/message in dsh/client.js by routing
        // the content to the current retained Session. Advertising text
        // support prevents the app from skipping the injection path.
        hostCapabilities: { message: { text: {} } },
        hostContext: {
          displayMode: 'fullscreen',
          platform: 'desktop',
          userAgent: 'DeepSeek Harness',
          ...(sessionId ? { conversationId: sessionId } : {}),
          ...(workspacePath ? { workspacePath } : {}),
        },
      });
    }
    if (method === 'ui/notifications/initialized' || method === 'ui/notifications/size-changed') return null;
    if (method === 'ui/open-link') return responseFor(id, {});
    if (method !== 'tools/call' && method !== 'resources/read' && method !== 'resources/list') {
      return responseFor(id, {});
    }

    const current = await connect();
    if (method === 'tools/call') {
      const params = { ...(message.params || {}) };
      const args = params.arguments && typeof params.arguments === 'object'
        ? { ...params.arguments }
        : {};
      if (sessionId && !args.conversationId) args.conversationId = sessionId;
      if (workspacePath && !args.workspacePath && String(params.name || '') === 'ui_get_state') {
        args.workspacePath = workspacePath;
      }
      if (Object.keys(args).length > 0) params.arguments = args;
      if (workspacePath) {
        params._meta = {
          ...(params._meta && typeof params._meta === 'object' ? params._meta : {}),
          workspacePath,
          workspacePaths: [workspacePath],
        };
      }
      const result = await current.callTool(params);
      return responseFor(id, result);
    }
    if (method === 'resources/read') {
      const result = await current.readResource(message.params || {});
      return responseFor(id, result);
    }
    const result = await current.listResources(message.params || {});
    return responseFor(id, result);
  };

  const close = async () => {
    disposed = true;
    stopSidecarForPluginLifecycle();
    try { await client?.close(); } catch { /* best effort */ }
    client = null;
  };
  return { call, close };
}

export const inject = ['webServer', 'connection', 'systemPrompt'];

export function apply(ctx) {
  const sidecarResetPromise = prepareSidecarForPluginStart();
  const bridge = createMcpBridge(sidecarResetPromise);
  let disposeAgentRules = null;

  // DeepSeek does not discover plugin-local rules as workspace AGENTS.md. Add
  // the same canonical rules section that MCP instructions provide to Codex
  // and other hosts, once per session instead of on every channel message.
  if (ctx.systemPrompt?.section) {
    const sectionOrder = typeof ctx.systemPrompt.getSectionOrder === 'function'
      ? ctx.systemPrompt.getSectionOrder('WORKSPACE_INSTRUCTIONS')
      : 2000;
    disposeAgentRules = ctx.systemPrompt.section({
      name: 'plugin:github-task-dispatch-agent-rules',
      order: Number.isFinite(sectionOrder) ? sectionOrder : 2000,
      text: readAgentRules(ROOT),
    });
  }

  const handler = async (req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const suffix = requestUrl.pathname.slice(ROUTE_PREFIX.length);
    if (suffix === '/app' && req.method === 'GET') {
      if (!fs.existsSync(APP_HTML)) {
        writeJson(res, 503, { ok: false, error: 'dist/app.html is missing' });
        return;
      }
      const body = fs.readFileSync(APP_HTML);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': body.byteLength,
      });
      res.end(body);
      return;
    }
    if (suffix === '/call' && req.method === 'POST') {
      const message = await readBody(req);
      try {
        writeJson(res, 200, await bridge.call(message));
      } catch (error) {
        writeJson(res, 200, responseFor(message?.id, undefined, error));
      }
      return;
    }
    writeJson(res, 404, { ok: false, error: 'not found' });
  };

  ctx.effect(
    // DeepSeek Harness v0.2.2+ removed the legacy connection rejection helper.
    // WebServer now owns source checks and requires the route auth policy
    // explicitly. The native sidebar is a same-host surface, so its bridge
    // assets and JSON-RPC endpoint use anonymous route admission.
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, auth: 'anonymous', handler }),
    'github-task-dispatch: native sidebar bridge',
  );
  return () => {
    try { disposeAgentRules?.(); } catch { /* best effort */ }
    void bridge.close();
  };
}
