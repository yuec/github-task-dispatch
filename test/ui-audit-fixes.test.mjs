import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import {
  createDefaultConfig,
  saveConfig,
  upsertChannelAccount,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getGhAuthCacheEntry } from '../src/shared/github-sync.mjs';
import { getRememberedRepoLocalPath } from '../src/shared/workspace.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-ui-audit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const secretsPath = path.join(dir, 'channel-secrets.json');
  return {
    dir,
    dbPath,
    cfgPath,
    secretsPath,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSub(repo, unit, role, overrides = {}) {
  const slug = repo.replace('/', '__');
  return {
    id: overrides.id || `sub:${slug}:${unit.toLowerCase()}`,
    repo,
    name: overrides.name || unit,
    description: overrides.description || `${unit} role`,
    unit,
    role,
    enabled: overrides.enabled !== false,
    routeMode: overrides.routeMode || 'per-role',
    conversationId: overrides.conversationId ?? '',
    maxConcurrent: overrides.maxConcurrent ?? 1,
    model: 'inherit',
    fallbackModels: [],
    playbookPath: '',
    promptTemplate: '',
    cooldownSec: 0,
    rules: {
      itemKinds: ['issue'],
      matchAllOpen: Boolean(overrides.matchAllOpen),
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: false,
      bestOf2Enabled: false,
      bestOf2Slots: [],
      ...(overrides.rules || {}),
    },
    poolMembers: overrides.poolMembers || [],
    ...(overrides.humanChannel ? { humanChannel: overrides.humanChannel } : {}),
  };
}

function writeExecutableScript(filePath, body) {
  fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function startMcpStdioClient({ dataDir, env = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GTD_NO_SIDECAR_AUTOSTART: '1',
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 10_000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    child,
    rpc,
    async init() {
      const initRes = await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ui-audit-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return initRes;
    },
    async close() {
      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    },
  };
}

// =====================================================================
// M1: Backend Scoping, Validation, Cleanup & Health Re-check
// =====================================================================

test('M1: ui_channel_retry_inbox scopes reset and drain by repo, subscriptionIds, intersection, and short-circuits empty/unknown', async () => {
  const env = makeTempEnv('gtd-m1-retry-');
  let client = null;
  try {
    const mockAgentScript = path.join(env.dir, 'mock-agentapi.mjs');
    const agentLogPath = path.join(env.dir, 'agent-calls.jsonl');
    writeExecutableScript(
      mockAgentScript,
      `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(agentLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`
    );

    setChannelSecret('acct-alpha', { botToken: 'xoxb-mock-alpha' }, env.secretsPath);
    setChannelSecret('acct-beta', { botToken: 'xoxb-mock-beta' }, env.secretsPath);

    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos.push(
      {
        id: 'repo:acme/alpha',
        repo: 'acme/alpha',
        alias: 'alpha',
        localPath: '',
        enabled: true,
        factoryConfigPath: '',
        allowSelfWakeMarkers: true,
      },
      {
        id: 'repo:acme/beta',
        repo: 'acme/beta',
        alias: 'beta',
        localPath: '',
        enabled: true,
        factoryConfigPath: '',
        allowSelfWakeMarkers: true,
      }
    );
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-alpha',
      provider: 'slack',
      label: 'Alpha Slack',
      accountId: 'U_BOT_A',
      botId: 'B_BOT_A',
      accountName: 'AlphaBot',
      tokenMask: 'xoxb-***lpha',
      scopes: ['channels:read', 'channels:history', 'chat:write'],
    }).config;
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-beta',
      provider: 'slack',
      label: 'Beta Slack',
      accountId: 'U_BOT_B',
      botId: 'B_BOT_B',
      accountName: 'BetaBot',
      tokenMask: 'xoxb-***beta',
      scopes: ['channels:read', 'channels:history', 'chat:write'],
    }).config;

    const subAlpha = makeSub('acme/alpha', 'Control', 'control', {
      conversationId: 'conv-alpha',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-alpha',
        channelId: 'C_ALPHA',
        channelName: 'ctrl-alpha',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });
    const subBeta = makeSub('acme/beta', 'Control', 'control', {
      conversationId: 'conv-beta',
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-beta',
        channelId: 'C_BETA',
        channelName: 'ctrl-beta',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });
    cfg.subscriptions.push(subAlpha, subBeta);
    saveConfig(cfg, env.cfgPath);

    const db = new DispatchDb(env.dbPath);
    const alphaFail = db.enqueueChannelInbox({
      eventKey: 'evt-alpha-fail',
      subscriptionId: subAlpha.id,
      provider: 'slack',
      channelId: 'C_ALPHA',
      messageId: '1700000001.000100',
      threadId: '1700000001.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      textPreview: 'Alpha failed message',
      matchedReason: 'mention',
      prompt: 'Alpha prompt 1',
      status: 'failed',
      retryCount: 2,
      lastError: 'timeout',
    }).row;
    const alphaWait = db.enqueueChannelInbox({
      eventKey: 'evt-alpha-wait',
      subscriptionId: subAlpha.id,
      provider: 'slack',
      channelId: 'C_ALPHA',
      messageId: '1700000002.000100',
      threadId: '1700000002.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      textPreview: 'Alpha waiting message',
      matchedReason: 'mention',
      prompt: 'Alpha prompt 2',
      status: 'waiting_target',
      lastError: 'Waiting for Control window',
    }).row;
    const betaFail = db.enqueueChannelInbox({
      eventKey: 'evt-beta-fail',
      subscriptionId: subBeta.id,
      provider: 'slack',
      channelId: 'C_BETA',
      messageId: '1700000003.000100',
      threadId: '1700000003.000100',
      senderId: 'U_BOB',
      senderName: 'Bob',
      textPreview: 'Beta failed message',
      matchedReason: 'mention',
      prompt: 'Beta prompt 1',
      status: 'failed',
      retryCount: 1,
      lastError: 'beta error',
    }).row;
    const betaWait = db.enqueueChannelInbox({
      eventKey: 'evt-beta-wait',
      subscriptionId: subBeta.id,
      provider: 'slack',
      channelId: 'C_BETA',
      messageId: '1700000004.000100',
      threadId: '1700000004.000100',
      senderId: 'U_BOB',
      senderName: 'Bob',
      textPreview: 'Beta waiting message',
      matchedReason: 'mention',
      prompt: 'Beta prompt 2',
      status: 'waiting_target',
      lastError: 'Waiting for Beta window',
    }).row;
    db.close();

    client = startMcpStdioClient({
      dataDir: env.dir,
      env: { GITHUB_TASK_DISPATCH_AGENTAPI_BIN: mockAgentScript },
    });
    await client.init();

    // 1. Unknown repo short-circuits to 0 without touching alpha or beta
    const unknownRes = await client.rpc(2, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { repo: 'acme/nonexistent' },
      },
    });
    assert.equal(unknownRes.result?.structuredContent?.resetCount, 0);

    // 2. Explicit empty subscriptionIds short-circuits to 0
    const emptyIdsRes = await client.rpc(3, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { subscriptionIds: [] },
      },
    });
    assert.equal(emptyIdsRes.result?.structuredContent?.resetCount, 0);

    // 3. Disjoint repo + subscriptionIds uses intersection (empty) -> short-circuits to 0
    const disjointRes = await client.rpc(4, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { repo: 'acme/alpha', subscriptionIds: [subBeta.id] },
      },
    });
    assert.equal(disjointRes.result?.structuredContent?.resetCount, 0);

    const dbMid = new DispatchDb(env.dbPath);
    assert.equal(dbMid.getChannelInboxById(alphaFail.id).status, 'failed');
    assert.equal(dbMid.getChannelInboxById(betaFail.id).status, 'failed');
    assert.equal(dbMid.getChannelInboxById(betaWait.id).status, 'waiting_target');
    dbMid.close();

    // 4. Scoped by repo: 'acme/alpha' resets & drains ONLY alpha items
    const alphaRes = await client.rpc(5, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { repo: 'acme/alpha' },
      },
    });
    assert.equal(alphaRes.result?.structuredContent?.resetCount, 2);
    assert.equal(alphaRes.result?.structuredContent?.drainResult?.dispatchedCount, 2);

    const dbAfterAlpha = new DispatchDb(env.dbPath);
    assert.equal(dbAfterAlpha.getChannelInboxById(alphaFail.id).status, 'sent');
    assert.equal(dbAfterAlpha.getChannelInboxById(alphaWait.id).status, 'sent');
    // Beta items must be completely untouched
    assert.equal(dbAfterAlpha.getChannelInboxById(betaFail.id).status, 'failed');
    assert.equal(dbAfterAlpha.getChannelInboxById(betaFail.id).retry_count, 1);
    assert.equal(dbAfterAlpha.getChannelInboxById(betaWait.id).status, 'waiting_target');

    // 5. Re-seed an alpha item and retry via subscriptionIds: [subAlpha.id]
    const alphaFail2 = dbAfterAlpha.enqueueChannelInbox({
      eventKey: 'evt-alpha-fail-2',
      subscriptionId: subAlpha.id,
      provider: 'slack',
      channelId: 'C_ALPHA',
      messageId: '1700000005.000100',
      threadId: '1700000005.000100',
      senderId: 'U_ALICE',
      senderName: 'Alice',
      textPreview: 'Alpha second fail',
      matchedReason: 'mention',
      prompt: 'Alpha prompt 3',
      status: 'failed',
      retryCount: 1,
      lastError: 'err',
    }).row;
    dbAfterAlpha.close();

    const subIdsRes = await client.rpc(6, 'tools/call', {
      name: 'ui_channel_action',
      arguments: {
        action: 'ui_channel_retry_inbox',
        params: { subscriptionIds: [subAlpha.id] },
      },
    });
    assert.equal(subIdsRes.result?.structuredContent?.resetCount, 1);

    const dbFinal = new DispatchDb(env.dbPath);
    assert.equal(dbFinal.getChannelInboxById(alphaFail2.id).status, 'sent');
    assert.equal(dbFinal.getChannelInboxById(betaFail.id).status, 'failed');
    assert.equal(dbFinal.getChannelInboxById(betaWait.id).status, 'waiting_target');
    dbFinal.close();
  } finally {
    if (client) await client.close();
    env.cleanup();
  }
});

test('M1: ui_save_repo validates localPath, clears on empty string, preserves fields & currentConversationId; ui_apply_preset replaceExisting cleans stale worker_occupancy', async () => {
  const env = makeTempEnv('gtd-m1-repo-');
  let client = null;
  try {
    const validRepoDir = path.join(env.dir, 'alpha-checkout');
    fs.mkdirSync(validRepoDir, { recursive: true });
    const notADirFile = path.join(env.dir, 'regular-file.txt');
    fs.writeFileSync(notADirFile, 'hello', 'utf8');

    const cfg = createDefaultConfig();
    cfg.repos.push({
      id: 'repo:acme/alpha',
      repo: 'acme/alpha',
      alias: 'AlphaAlias',
      localPath: '',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    });
    const oldPlanner = makeSub('acme/alpha', 'Planner', 'planner');
    const oldWorker = makeSub('acme/alpha', 'Worker', 'worker', {
      routeMode: 'pool',
      poolMembers: [
        {
          memberId: 'worker-a',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: 'conv-w1',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: 'default',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });
    cfg.subscriptions.push(oldPlanner, oldWorker);
    saveConfig(cfg, env.cfgPath);

    const db = new DispatchDb(env.dbPath);
    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: oldWorker.id,
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 101,
      slot: 'default',
      conversationId: 'conv-w1',
      unit: 'Worker-A',
    });
    assert.equal(db.listActiveOccupancy({ scopeKey: 'github.com|default|acme/alpha' }).length, 1);
    db.close();

    client = startMcpStdioClient({
      dataDir: env.dir,
      env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-window-99' },
    });
    await client.init();

    // Invalid non-existent directory rejected
    const missingRes = await client.rpc(2, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_repo',
        params: { repo: 'acme/alpha', localPath: path.join(env.dir, 'missing-dir') },
      },
    });
    assert.equal(Boolean(missingRes.result?.isError), true);

    // Regular file path (non-directory) rejected
    const fileRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_repo',
        params: { repo: 'acme/alpha', localPath: notADirFile },
      },
    });
    assert.equal(Boolean(fileRes.result?.isError), true);

    // Valid directory accepted, preserves alias/enabled/allowSelfWakeMarkers & currentConversationId
    const saveValidRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_repo',
        params: {
          repo: 'acme/alpha',
          alias: 'AlphaAlias',
          localPath: `  ${validRepoDir}  `,
          enabled: true,
          allowSelfWakeMarkers: true,
        },
      },
    });
    assert.equal(Boolean(saveValidRes.result?.isError), false);
    const savedState = saveValidRes.result?.structuredContent?.state;
    assert.equal(savedState.currentConversationId, 'conv-window-99');
    const savedRepo = savedState.config.repos.find((r) => r.repo === 'acme/alpha');
    assert.equal(savedRepo.localPath, validRepoDir);
    assert.equal(savedRepo.alias, 'AlphaAlias');
    assert.equal(savedRepo.enabled, true);
    assert.equal(savedRepo.allowSelfWakeMarkers, true);

    const dbCheckPath = new DispatchDb(env.dbPath);
    assert.equal(getRememberedRepoLocalPath(dbCheckPath, 'acme/alpha'), validRepoDir);
    dbCheckPath.close();

    // Empty string clears localPath and preserves currentConversationId
    const clearRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_repo',
        params: { repo: 'acme/alpha', localPath: '' },
      },
    });
    assert.equal(Boolean(clearRes.result?.isError), false);
    const clearedState = clearRes.result?.structuredContent?.state;
    assert.equal(clearedState.currentConversationId, 'conv-window-99');
    assert.equal(clearedState.config.repos.find((r) => r.repo === 'acme/alpha').localPath, '');

    // ui_apply_preset with replaceExisting: true deletes orphaned subscriptions and their worker_occupancy
    const presetRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_apply_preset',
        params: { repo: 'acme/alpha', preset: 'simple', replaceExisting: true },
      },
    });
    assert.equal(Boolean(presetRes.result?.isError), false);
    const presetState = presetRes.result?.structuredContent?.state;
    assert.equal(presetState.occupancies.length, 0);
    assert.equal(
      presetState.config.subscriptions.some((s) => s.id === oldWorker.id),
      false
    );

    const dbAfterPreset = new DispatchDb(env.dbPath);
    assert.equal(dbAfterPreset.listActiveOccupancy({ scopeKey: 'github.com|default|acme/alpha' }).length, 0);
    dbAfterPreset.close();
  } finally {
    if (client) await client.close();
    env.cleanup();
  }
});

test('M1: ui_check_health executes gh auth check, refreshes gh_auth_cache_by_account, returns sidecar/auth/state, and preserves 5 MCP tools & 3 prod deps', async () => {
  const env = makeTempEnv('gtd-m1-health-');
  let client = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
      '@modelcontextprotocol/ext-apps',
      '@modelcontextprotocol/sdk',
      'zod',
    ]);

    const ghFlagFile = path.join(env.dir, 'gh-ok.flag');
    fs.writeFileSync(ghFlagFile, '1', 'utf8');
    const mockGh = path.join(env.dir, 'mock-gh.mjs');
    writeExecutableScript(
      mockGh,
      `#!/usr/bin/env node
import fs from 'node:fs';
if (!fs.existsSync(${JSON.stringify(ghFlagFile)})) {
  process.stderr.write('not logged in\\n');
  process.exit(1);
}
if (process.argv.slice(2).join(' ') === 'api user') {
  process.stdout.write(JSON.stringify({ login: 'octocat', name: 'Octo Cat' }) + '\\n');
  process.exit(0);
}
process.stdout.write('{}');
`
    );

    const cfg = createDefaultConfig();
    saveConfig(cfg, env.cfgPath);

    client = startMcpStdioClient({
      dataDir: env.dir,
      env: { GITHUB_TASK_DISPATCH_GH_BIN: mockGh },
    });
    await client.init();

    const toolsRes = await client.rpc(2, 'tools/list', {});
    const toolNames = (toolsRes.result?.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'open_task_dispatch',
      'ui_action',
      'ui_channel_action',
      'ui_get_state',
      'window_handshake',
    ]);

    // 1. Healthy gh check
    const okRes = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_check_health', params: {} },
    });
    assert.equal(Boolean(okRes.result?.isError), false);
    const okPayload = okRes.result?.structuredContent;
    assert.equal(okPayload.auth.ok, true);
    assert.equal(okPayload.auth.login, 'octocat');
    assert.equal(typeof okPayload.sidecar.running, 'boolean');
    assert.ok(okPayload.state && okPayload.state.config);
    assert.equal(okPayload.state.auth.ok, true);
    assert.equal(okPayload.state.auth.login, 'octocat');

    const db1 = new DispatchDb(env.dbPath);
    const cached1 = getGhAuthCacheEntry(db1);
    assert.equal(cached1?.ok, true);
    assert.equal(cached1?.login, 'octocat');
    assert.ok(Number(cached1?.checkedAt) > 0);
    db1.close();

    // 2. Failed gh check updates cache to ok=false
    fs.unlinkSync(ghFlagFile);
    const failRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: { action: 'ui_check_health', params: {} },
    });
    assert.equal(Boolean(failRes.result?.isError), false);
    const failPayload = failRes.result?.structuredContent;
    assert.equal(failPayload.auth.ok, false);
    assert.equal(failPayload.state.auth.ok, false);
  } finally {
    if (client) await client.close();
    env.cleanup();
  }
});

// =====================================================================
// M2 & M3 UI Test Harnesses (esbuild + react-dom/server + Hook Runner)
// =====================================================================

function createRadixInlineStubPlugin() {
  const inlineStubModule = `
import * as React from 'react';

function renderSlotOrTag(Tag, { asChild, children, ...props }, ref) {
  if (asChild && React.isValidElement(children)) {
    return React.cloneElement(children, { ...props, ref });
  }
  return React.createElement(Tag, { ...props, ref }, children);
}

const makeEl = (Tag, extraProps = {}) =>
  React.forwardRef((props, ref) => renderSlotOrTag(Tag, { ...extraProps, ...props }, ref));

const DialogValueCtx = React.createContext({ onOpenChange: () => {}, open: true });

const BaseRoot = ({ open, onOpenChange, value, defaultValue, onValueChange, decorative: _dec, children, ...rest }) => {
  if (open === false) return null;
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange } },
    React.createElement('div', { 'data-stub-root': '1', ...(value !== undefined ? { 'data-value': value } : {}), ...rest }, content)
  );
};
const CollapsibleRoot = ({ open, onOpenChange, children, ...rest }) => {
  const content = typeof children === 'function' ? children() : children;
  return React.createElement(
    DialogValueCtx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: Boolean(open) } },
    React.createElement('div', { 'data-stub-collapsible': '1', ...rest }, content)
  );
};
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div', { 'data-stub-overlay': '1' });
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, sideOffset, align, side, position, ...props }, ref) =>
  React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children)
);
export const Trigger = makeEl('button', { type: 'button', 'data-stub-trigger': '1' });
export const Close = makeEl('button', { type: 'button', 'data-stub-close': '1' });
export const CollapsibleTrigger = Trigger;
export const CollapsibleContent = React.forwardRef(({ children, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  if (ctx.open === false) return null;
  return React.createElement('div', { 'data-stub-collapsible-content': '1', ...props, ref }, children);
});
export const Title = makeEl('h2');
export const Description = makeEl('p');
export const Header = makeEl('div');
export const Footer = makeEl('div');
export const Action = makeEl('button', { type: 'button' });
export const Cancel = makeEl('button', { type: 'button' });
export const Anchor = makeEl('div');
export const List = makeEl('div', { role: 'tablist' });
export const Group = makeEl('div');
export const Label = makeEl('div');
export const Separator = React.forwardRef(({ decorative, ...props }, ref) =>
  React.createElement('hr', { ...props, ref })
);
export const Icon = makeEl('span');
export const Viewport = makeEl('div');
export const Value = ({ placeholder, children }) => React.createElement('span', null, children ?? placeholder ?? '');
export const ItemText = makeEl('span');
export const ItemIndicator = makeEl('span');
export const Indicator = makeEl('span');
export const Thumb = makeEl('span');
export const Slot = makeEl('span');

export const Item = React.forwardRef(({ value, disabled, onSelect, onClick, children, ...props }, ref) => {
  const ctx = React.useContext(DialogValueCtx);
  const handleClick = (e) => {
    onClick?.(e);
    onSelect?.(e);
    if (value !== undefined) ctx.onValueChange?.(value);
  };
  return React.createElement(
    'button',
    { type: 'button', disabled, 'data-value': value, onClick: handleClick, ...props, ref },
    children
  );
});
`;

  const radixPackages = new Set([
    '@radix-ui/react-alert-dialog',
    '@radix-ui/react-collapsible',
    '@radix-ui/react-dialog',
    '@radix-ui/react-dropdown-menu',
    '@radix-ui/react-popover',
    '@radix-ui/react-radio-group',
    '@radix-ui/react-select',
    '@radix-ui/react-separator',
    '@radix-ui/react-slot',
    '@radix-ui/react-switch',
    '@radix-ui/react-tabs',
    '@radix-ui/react-tooltip',
  ]);

  return {
    name: 'radix-inline-stub',
    setup(build) {
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) => {
        if (radixPackages.has(args.path)) {
          return { path: args.path, namespace: 'radix-inline-stub' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'radix-inline-stub' }, (args) => {
        if (args.path === '@radix-ui/react-collapsible') {
          return {
            contents: `${inlineStubModule}\nexport { CollapsibleRoot as Root };`,
            loader: 'js',
          };
        }
        return {
          contents: `${inlineStubModule}\nexport { BaseRoot as Root };`,
          loader: 'js',
        };
      });
    },
  };
}

async function loadSsrUiModule(tempDir) {
  const entryPath = path.join(tempDir, 'ssr-entry.ts');
  const outPath = path.join(tempDir, 'ssr-bundle.mjs');
  fs.writeFileSync(
    entryPath,
    `
export { ToastProvider } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { BotConnectStep } from '@/components/slack/BotConnectStep';
export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
export { BossDesk } from '@/components/BossDesk';
export { TeamOffice } from '@/components/TeamOffice';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
export { TeamSheet } from '@/components/TeamSheet';
export { NextStepCard } from '@/components/NextStepCard';
export { ChannelMessagesView } from '@/components/ChannelMessagesView';
export { ChannelMessageRow, ChannelThreadSheet } from '@/components/ChannelMessageShared';
export { ActivityView } from '@/components/ActivityView';
export { ActivitySheet } from '@/components/ActivitySheet';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { WindowBindDialog } from '@/components/WindowBindDialog';
export { buildRoleBindTarget, buildMemberBindTarget } from '@/lib/status';
`,
    'utf8'
  );

  const externalReactPlugin = {
    name: 'external-react-abs',
    setup(build) {
      build.onResolve({ filter: /^react(\/.*)?$|^react-dom(\/.*)?$/ }, (args) => ({
        path: import.meta.resolve(args.path),
        external: true,
      }));
    },
  };

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    mainFields: ['module', 'main'],
    target: ['node22'],
    jsx: 'automatic',
    tsconfig: path.join(PROJECT_ROOT, 'tsconfig.json'),
    alias: { '@': path.join(PROJECT_ROOT, 'src', 'ui') },
    plugins: [externalReactPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

/**
 * Builds a deterministic hook-supporting interactive React harness in tempDir so we can
 * execute real useState/useEffect/onClick/stopPropagation behavior of M2/M3 components
 * without adding external DOM libraries.
 */
async function loadInteractiveUiHarness(tempDir) {
  const reactShimPath = path.join(tempDir, 'react-shim.mjs');
  const jsxRuntimePath = path.join(tempDir, 'jsx-runtime-shim.mjs');
  const extAppsShimPath = path.join(tempDir, 'ext-apps-shim.mjs');
  const entryPath = path.join(tempDir, 'interactive-entry.ts');
  const outPath = path.join(tempDir, 'interactive-bundle.mjs');

  fs.writeFileSync(
    reactShimPath,
    `
export const Fragment = Symbol.for('react.fragment');
const ELEMENT_TYPE = Symbol.for('react.transitional.element');

let currentCtx = null;
let rootState = null;

function areDepsEqual(prev, next) {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

export function createElement(type, props, ...children) {
  const finalProps = { ...(props || {}) };
  if (children.length === 1) {
    finalProps.children = children[0];
  } else if (children.length > 1) {
    finalProps.children = children;
  }
  return { $$typeof: ELEMENT_TYPE, type, props: finalProps, key: finalProps.key ?? null };
}

export function isValidElement(node) {
  return Boolean(node && typeof node === 'object' && node.$$typeof === ELEMENT_TYPE);
}

export function cloneElement(el, extraProps = {}, ...children) {
  if (!isValidElement(el)) return el;
  const merged = { ...el.props, ...extraProps };
  if (children.length === 1) merged.children = children[0];
  else if (children.length > 1) merged.children = children;
  return { ...el, props: merged };
}

export function forwardRef(renderFn) {
  const comp = (props) => renderFn(props, props?.ref ?? null);
  comp.__isForwardRef = true;
  return comp;
}

export function memo(Comp) {
  return Comp;
}

export function createContext(defaultValue) {
  const ctx = { _currentValue: defaultValue };
  ctx.Provider = ({ value, children }) => ({
    $$typeof: ELEMENT_TYPE,
    type: '__CONTEXT_PROVIDER__',
    props: { ctx, value, children },
    key: null,
  });
  return ctx;
}

export function useContext(ctx) {
  return ctx?._currentValue;
}

export function useState(initial) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = typeof initial === 'function' ? initial() : initial;
  }
  const setState = (updater) => {
    const prev = c.hooks[idx];
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!Object.is(prev, next)) {
      c.hooks[idx] = next;
      if (rootState) rootState.dirty = true;
    }
  };
  return [c.hooks[idx], setState];
}

export function useRef(initial) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  if (idx >= c.hooks.length) {
    c.hooks[idx] = { current: initial };
  }
  return c.hooks[idx];
}

export function useMemo(factory, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (prev && areDepsEqual(prev.deps, deps)) {
    return prev.value;
  }
  const value = factory();
  c.hooks[idx] = { deps, value };
  return value;
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}

export function useEffect(effect, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (!prev || !deps || !areDepsEqual(prev.deps, deps)) {
    const rec = { deps, cleanup: prev?.cleanup || null, effect };
    c.hooks[idx] = rec;
    if (rootState) {
      rootState.pendingEffects.push(rec);
    }
  }
}

export function useId() {
  const ref = useRef(null);
  if (!ref.current) ref.current = 'id-' + Math.random().toString(36).slice(2, 8);
  return ref.current;
}

export const Children = {
  toArray(children) {
    if (children === null || children === undefined || typeof children === 'boolean') return [];
    return Array.isArray(children) ? children.flat(Infinity) : [children];
  },
};

export function __mount(Component, initialProps = {}) {
  const instances = new Map();
  let currentProps = initialProps;
  const state = { dirty: false, pendingEffects: [] };

  function renderNode(node, pathKey, parentDom = null) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map((child, i) => renderNode(child, pathKey + '.' + i, parentDom));
    }
    if (!isValidElement(node)) return null;

    if (node.type === Fragment) {
      return renderNode(node.props?.children, pathKey + '.frag', parentDom);
    }

    if (node.type === '__CONTEXT_PROVIDER__') {
      const { ctx, value, children } = node.props;
      const prevVal = ctx._currentValue;
      ctx._currentValue = value;
      try {
        return renderNode(children, pathKey + '.ctx', parentDom);
      } finally {
        ctx._currentValue = prevVal;
      }
    }

    if (typeof node.type === 'function') {
      const key = node.key !== null ? pathKey + ':' + String(node.key) : pathKey;
      let inst = instances.get(key);
      if (!inst || inst.type !== node.type) {
        inst = { type: node.type, hooks: [], hookIdx: 0 };
        instances.set(key, inst);
      }
      inst.hookIdx = 0;
      const prevCtx = currentCtx;
      currentCtx = inst;
      let rendered;
      try {
        rendered = node.type(node.props);
      } finally {
        currentCtx = prevCtx;
      }
      return renderNode(rendered, key + '>', parentDom);
    }

    const domEl = {
      tag: String(node.type),
      props: { ...(node.props || {}) },
      parent: parentDom,
      children: [],
    };
    domEl.children = toFlatChildren(renderNode(node.props?.children, pathKey + '/' + domEl.tag, domEl));
    return domEl;
  }

  function toFlatChildren(val) {
    if (val === null || val === undefined) return [];
    if (Array.isArray(val)) return val.flatMap(toFlatChildren);
    return [val];
  }

  function flushEffects() {
    let rounds = 0;
    while (state.pendingEffects.length > 0 && rounds < 10) {
      rounds++;
      const queue = state.pendingEffects.splice(0, state.pendingEffects.length);
      for (const rec of queue) {
        if (typeof rec.cleanup === 'function') {
          try { rec.cleanup(); } catch {}
        }
        rec.cleanup = rec.effect();
      }
      if (state.dirty) {
        renderNow();
      }
    }
  }

  let tree = null;
  function renderNow() {
    rootState = state;
    state.dirty = false;
    tree = renderNode(createElement(Component, currentProps), 'root', null);
  }

  function update(nextProps) {
    currentProps = nextProps;
    renderNow();
    flushEffects();
    return api;
  }

  function findAll(predicate, node = tree, out = []) {
    if (!node || typeof node === 'string') return out;
    if (Array.isArray(node)) {
      for (const c of node) findAll(predicate, c, out);
      return out;
    }
    if (predicate(node)) out.push(node);
    for (const c of node.children || []) findAll(predicate, c, out);
    return out;
  }

  function textOf(node = tree) {
    if (node === null || node === undefined) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(textOf).join('');
    return (node.children || []).map(textOf).join('');
  }

  function clickElement(el, extraEvent = {}) {
    let stopped = false;
    let cur = el;
    const event = {
      ...extraEvent,
      target: extraEvent.target || { closest: () => null },
      currentTarget: el,
      preventDefault() {},
      stopPropagation() { stopped = true; },
    };
    while (cur) {
      if (typeof cur.props?.onClick === 'function') {
        cur.props.onClick(event);
      }
      if (stopped) break;
      cur = cur.parent;
    }
    flushEffects();
    if (state.dirty) {
      renderNow();
      flushEffects();
    }
    return { stopped };
  }

  renderNow();
  flushEffects();

  const api = {
    get tree() { return tree; },
    renderNow,
    flushEffects,
    update,
    findAll,
    textOf,
    clickElement,
    unmount() {
      for (const inst of instances.values()) {
        for (const h of inst.hooks) {
          if (h && typeof h.cleanup === 'function') {
            try { h.cleanup(); } catch {}
          }
        }
      }
    },
  };
  return api;
}

export default {
  Fragment,
  createElement,
  isValidElement,
  cloneElement,
  forwardRef,
  memo,
  createContext,
  useContext,
  useState,
  useRef,
  useMemo,
  useCallback,
  useEffect,
  useId,
  Children,
};
`,
    'utf8'
  );

  const jsxRuntimeSrc = `
import { Fragment, createElement } from 'react';
export { Fragment };
export function jsx(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
export function jsxs(type, props, key) {
  return createElement(type, key !== undefined ? { ...props, key } : props);
}
export const jsxDEV = jsx;
`;

  const extAppsSrc = `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
};
export class App {
  constructor() {
    this.ontoolresult = null;
    this.onhostcontextchanged = null;
    this.onerror = null;
  }
  async connect() {}
  getHostContext() { return undefined; }
  async callServerTool(req) {
    return __mockAppControl.toolHandler(req);
  }
  async openLink() { return { isError: false }; }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`;

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { ToastProvider } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { BotConnectStep } from '@/components/slack/BotConnectStep';
export { SlackChannelPanel } from '@/components/slack/SlackChannelPanel';
export { useSlackChannelController } from '@/components/slack/useSlackChannelController';
export { BossDesk } from '@/components/BossDesk';
export { TeamOffice } from '@/components/TeamOffice';
export { RoleDetailSheet } from '@/components/RoleDetailSheet';
export { TeamSheet } from '@/components/TeamSheet';
export { NextStepCard } from '@/components/NextStepCard';
export { ChannelMessagesView } from '@/components/ChannelMessagesView';
export { ChannelMessageRow, ChannelThreadSheet } from '@/components/ChannelMessageShared';
export { ActivityView } from '@/components/ActivityView';
export { ActivitySheet } from '@/components/ActivitySheet';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { WindowBindDialog } from '@/components/WindowBindDialog';
export { App } from '@/App';
export { buildRoleBindTarget, buildMemberBindTarget } from '@/lib/status';
`,
    'utf8'
  );

  const reactShimSrc = fs.readFileSync(reactShimPath, 'utf8');
  const shimAliasPlugin = {
    name: 'react-and-ext-apps-shim',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({
        path: 'react-shim',
        namespace: 'test-react-shim',
      }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({
        path: 'jsx-runtime-shim',
        namespace: 'test-jsx-runtime',
      }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'ext-apps-shim',
        namespace: 'test-ext-apps',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-react-shim' }, () => ({
        contents: reactShimSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-jsx-runtime' }, () => ({
        contents: jsxRuntimeSrc,
        loader: 'js',
      }));
      build.onLoad({ filter: /.*/, namespace: 'test-ext-apps' }, () => ({
        contents: extAppsSrc,
        loader: 'js',
      }));
    },
  };

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    jsx: 'automatic',
    tsconfig: path.join(PROJECT_ROOT, 'tsconfig.json'),
    alias: { '@': path.join(PROJECT_ROOT, 'src', 'ui') },
    plugins: [shimAliasPlugin, createRadixInlineStubPlugin()],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

function makeUiTestFixtures() {
  const account1 = {
    id: 'acct-1',
    provider: 'slack',
    label: 'Workspace / Control',
    appId: 'A_CTRL_1',
    workspaceId: 'T_1',
    workspaceName: 'Acme',
    accountId: 'U_BOT_1',
    botId: 'B_BOT_1',
    accountName: 'Control',
    scopes: ['channels:read', 'channels:history', 'chat:write', 'files:read', 'files:write'],
    tokenMask: 'xoxb-***1111',
    transportMode: 'polling',
    createdAt: 1000,
    updatedAt: 1000,
  };
  const account2 = {
    ...account1,
    id: 'acct-2',
    label: 'Workspace / OldBot',
    appId: 'A_OLD_2',
    accountId: 'U_BOT_2',
    botId: 'B_BOT_2',
    accountName: 'OldBot',
    tokenMask: 'xoxb-***2222',
  };

  const controlSub = makeSub('acme/alpha', 'Control', 'control', {
    conversationId: 'conv-ctrl',
    humanChannel: {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-1',
      channelId: 'C_CTRL',
      channelName: 'ctrl-alpha',
      triggerMode: 'mention',
      triggerKeywords: [],
      notifyOnEscalation: true,
      maxAutomatedHops: 4,
    },
  });

  const unboundRole = makeSub('acme/alpha', 'Planner', 'planner', {
    conversationId: '',
  });
  const boundRole = makeSub('acme/alpha', 'Reviewer', 'judge', {
    conversationId: 'conv-rev',
  });
  const poolSub = makeSub('acme/alpha', 'Worker', 'worker', {
    routeMode: 'pool',
    poolMembers: [
      {
        memberId: 'worker-a',
        unit: 'Worker-A',
        windowMode: 'bound',
        conversationId: '',
        model: 'inherit',
        fallbackModels: [],
        modelFamily: 'default',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });

  return {
    account1,
    account2,
    controlSub,
    unboundRole,
    boundRole,
    poolSub,
    thisWindow: {
      convId: 'conv-ctrl',
      title: 'Control Window',
      source: 'env',
    },
  };
}

// =====================================================================
// M2 Tests
// =====================================================================

test('M2 R1-1 & R3-10: BotConnectStep delete stops propagation and SlackChannelDialog manage view collapses bot row on re-click', async () => {
  const env = makeTempEnv('gtd-m2-bot-');
  try {
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const connectedCalls = [];
    const deletedCalls = [];
    const mockCtl = {
      providerAccounts: [fx.account1, fx.account2],
      accountId: 'acct-1',
      accountAvatars: {},
      appFactory: { configured: true },
      editingFactoryToken: false,
      providerMeta: { credentialFields: [] },
      botMode: 'auto',
      botNameInput: 'Control',
      accountLabel: '',
      credValues: {},
      connecting: false,
      creatingApp: false,
      oauthStatus: null,
      createdManualApp: null,
      errors: { bot: '', channel: '', issue: '', advanced: '', general: '' },
      notice: null,
      handleDeleteAccount: async (id) => deletedCalls.push(id),
      setBotMode: () => {},
      setBotNameInput: () => {},
      setAccountLabel: () => {},
      setCredValues: () => {},
      setEditingFactoryToken: () => {},
    };

    const mounted = ui.__mount(
      (props) => ui.createElement(ui.BotConnectStep, props),
      { ctl: mockCtl, onConnected: (id) => connectedCalls.push(id) }
    );

    // Click trash button (AlertDialogTrigger) inside acct-2 row
    const trashBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.title === '移除该凭证'
    )[0];
    assert.ok(trashBtn, 'Trash trigger button should render for unselected account');
    const trashClick = mounted.clickElement(trashBtn);
    assert.equal(trashClick.stopped, true, 'Trash button must stopPropagation');
    assert.deepEqual(connectedCalls, [], 'Clicking trash must NOT invoke onConnected');

    // Click AlertDialogContent / Cancel / Action inside portal
    const cancelBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '取消'
    )[0];
    assert.ok(cancelBtn, 'AlertDialogCancel button should render');
    const cancelClick = mounted.clickElement(cancelBtn);
    assert.equal(cancelClick.stopped, true, 'AlertDialogContent must stopPropagation from bubbling to Item');
    assert.deepEqual(connectedCalls, []);

    const confirmDeleteBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认移除'
    )[0];
    assert.ok(confirmDeleteBtn);
    const confirmClick = mounted.clickElement(confirmDeleteBtn);
    assert.equal(confirmClick.stopped, true);
    assert.deepEqual(connectedCalls, []);
    assert.deepEqual(deletedCalls, ['acct-2']);

    // Verify BotConnectStep.tsx still contains no Socket Mode (preserving R4 & R5.1)
    const botConnectSrc = fs.readFileSync(
      path.join(PROJECT_ROOT, 'src', 'ui', 'components', 'slack', 'BotConnectStep.tsx'),
      'utf8'
    );
    assert.equal(botConnectSrc.includes('Socket Mode'), false);

    // R3-10: SlackChannelPanel manage view collapses 'bot' when re-clicking selected account
    let appliedConfigs = [];
    const dialogMounted = ui.__mount(
      (props) =>
        ui.createElement(ui.SlackChannelPanel, props),
      {
        subscription: fx.controlSub,
        providers: [
          {
            id: 'slack',
            name: 'Slack',
            status: 'ready',
            description: 'Slack',
            capabilities: {
              inbound: true,
              outbound: true,
              threads: true,
              mentions: true,
              channelDiscovery: true,
            },
            credentialFields: [],
          },
        ],
        accounts: [fx.account1, fx.account2],
        callUiTool: async (name, args) => {
          if (name === 'ui_save_subscription') {
            appliedConfigs.push(args);
          }
          return { targets: [], users: [], state: null };
        },
        onStateUpdated: () => {},
        onOpenExternalUrl: async () => true,
        onClose: () => {},
      }
    );

    // Expand 'bot' row in manage view
    const botRowTrigger = dialogMounted.findAll(
      (el) =>
        typeof el.props?.onClick === 'function' &&
        dialogMounted.textOf(el).includes('机器人') &&
        dialogMounted.textOf(el).includes('@Control')
    )[0];
    assert.ok(botRowTrigger, 'Manage view should render 机器人 row');
    dialogMounted.clickElement(botRowTrigger);
    assert.ok(
      dialogMounted.textOf().includes('已连接的机器人'),
      'Clicking 机器人 row should expand BotConnectStep'
    );

    // Click already-selected account (acct-1) -> should collapse 'bot' row without saving or opening 'channel'
    const selectedAccountItem = dialogMounted.findAll(
      (el) =>
        typeof el.props?.onClick === 'function' &&
        dialogMounted.textOf(el).includes('Workspace / Control') &&
        dialogMounted.textOf(el).includes('B_BOT_1')
    )[0];
    assert.ok(selectedAccountItem, 'Selected bot row should exist inside BotConnectStep');
    dialogMounted.clickElement(selectedAccountItem);

    assert.equal(
      dialogMounted.textOf().includes('已连接的机器人'),
      false,
      'Re-clicking selected bot must immediately collapse the bot row'
    );
    assert.equal(appliedConfigs.length, 0, 'Re-clicking selected bot must not call applyConfig');
    assert.equal(
      dialogMounted.textOf().includes('创建或选择一个 Slack 频道'),
      false,
      'Re-clicking selected bot must not switch editing to channel'
    );
    mounted.unmount();
    dialogMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('M2 R1-2: BossDesk splits Slack status button from todo/messages triggers and invokes onOpenChannelSettings vs onOpenChannel independently', async () => {
  const env = makeTempEnv('gtd-m2-bossdesk-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const todoItem = {
      id: 'todo:approval:101',
      repo: 'acme/alpha',
      category: 'approval',
      number: 101,
      kind: 'issue',
      title: 'Approve deployment',
      waitingSinceMs: Date.now() - 60_000,
      sourceKinds: ['human-gate'],
      inboxStatus: '',
      thread: null,
    };

    const baseProps = {
      subscription: fx.controlSub,
      preview: null,
      inbox: [],
      todos: [todoItem],
      channelCursors: [
        {
          subscription_id: fx.controlSub.id,
          provider: 'slack',
          channel_id: 'C_CTRL',
          cursor: '1',
          last_poll_at: Date.now(),
          last_error: 'invalid_auth',
          updated_at: Date.now(),
        },
      ],
      channelRuntimeStatus: {
        'acct-1': {
          accountId: 'acct-1',
          provider: 'slack',
          transportMode: 'polling',
          status: 'error',
          lastError: 'invalid_auth',
          connectedAt: 0,
          lastEventAt: 0,
          nextRetryAt: 0,
          retryCount: 1,
          subscriptionIds: [fx.controlSub.id],
          updatedAt: Date.now(),
        },
      },
      channelAccounts: [fx.account1],
      onOpenChannel: () => {},
      onOpenChannelSettings: () => {},
      onOpenInbox: () => {},
      onOpenTodo: () => {},
    };

    // 1. SSR HTML verification: Slack status button is an independent <button>, NOT nested inside another <button>, left urgency bar is red, and order/negative invariants hold
    const html = renderToStaticMarkup(
      React.createElement(
        ssr.TooltipProvider,
        null,
        React.createElement(ssr.BossDesk, baseProps)
      )
    );
    assert.ok(html.includes('Slack 异常'), 'Should render Slack 异常 pill');
    assert.ok(html.includes('border-l-destructive'), 'Urgent approval todo should show red left stripe');
    assert.ok(html.includes('aria-label="打开全部对话"'), 'Compact MessageSquare button should render');
    assert.equal(html.includes('频道 ›'), false, 'Should not render legacy 频道 › text');
    assert.equal(html.includes('项待我处理'), false, 'Todo state must NOT render duplicate N 项待我处理 badge');
    assert.ok(html.includes('待办 1'), 'Should render 待办 1 capsule button');
    assert.ok(html.includes('bg-destructive/15 text-destructive'), 'Urgent todo pill should use destructive red styling');
    const bossIdx = html.indexOf('老板席');
    const pillIdx = html.indexOf('Slack 异常');
    const todoBtnIdx = html.indexOf('待办 1');
    const msgBtnIdx = html.indexOf('aria-label="打开全部对话"');
    assert.ok(bossIdx >= 0 && bossIdx < pillIdx && pillIdx < todoBtnIdx && todoBtnIdx < msgBtnIdx, 'Order in todo state must be 老板席 -> channelStatusButton -> 待办 N -> MessageSquare');

    // Blocked todo uses amber styling
    const blockedTodo = {
      ...todoItem,
      id: 'todo:blocked:102',
      category: 'blocked',
      number: 102,
      title: 'Wait upstream',
      sourceKinds: ['blocked'],
    };
    const blockedHtml = renderToStaticMarkup(
      React.createElement(
        ssr.TooltipProvider,
        null,
        React.createElement(ssr.BossDesk, {
          ...baseProps,
          todos: [blockedTodo],
          channelCursors: [],
          channelRuntimeStatus: {},
        })
      )
    );
    assert.ok(blockedHtml.includes('bg-emerald-500/10 text-emerald-700 border-emerald-500/25') || blockedHtml.includes('border-emerald-500/25 bg-emerald-500/10 text-emerald-700'), 'Healthy channel pill must use light green capsule');
    assert.ok(blockedHtml.includes('bg-amber-500/15 text-amber-800'), 'Blocked todo pill should use amber styling');
    assert.equal(blockedHtml.includes('项待我处理'), false, 'Blocked todo state must NOT render N 项待我处理');

    // No-todo state order, preview sanitization, and negative assertions
    const noTodoHtml = renderToStaticMarkup(
      React.createElement(
        ssr.TooltipProvider,
        null,
        React.createElement(ssr.BossDesk, {
          ...baseProps,
          todos: [],
          inbox: [
            {
              id: 1,
              event_key: 'e1',
              subscription_id: fx.controlSub.id,
              provider: 'slack',
              channel_id: 'C_CTRL',
              message_id: '1.1',
              thread_id: '1.1',
              sender_id: 'U1',
              sender_name: 'Alice',
              text_preview: 'msg',
              matched_reason: 'mention',
              status: 'pending',
              retry_count: 0,
              max_retries: 3,
              next_retry_at: 0,
              last_error: '',
              ack_reacted: false,
              created_at: Date.now(),
              updated_at: Date.now(),
            },
          ],
          preview: {
            repo: fx.controlSub.repo,
            subscriptionId: fx.controlSub.id,
            provider: 'slack',
            accountId: fx.controlSub.humanChannel.accountId,
            channelId: fx.controlSub.humanChannel.channelId,
            channelName: fx.controlSub.humanChannel.channelName,
            sender: 'Alice',
            isReply: false,
            text: '*Urgent* check `build` and _stage_ _one_ with snake_case\n  for <@U1|Bob> in <#C1|ctrl-alpha>',
            createdAtMs: Date.now() - 120_000,
          },
          channelCursors: [],
          channelRuntimeStatus: {},
        })
      )
    );
    assert.equal(noTodoHtml.includes('无待办'), false, 'No-todo state must NOT display 无待办');
    assert.equal(noTodoHtml.includes('>全部对话<'), false, 'No-todo state must NOT display 全部对话 text link');
    assert.equal(noTodoHtml.includes('lucide-chevron-right'), false, 'No-todo state must NOT display legacy ChevronRight link');
    assert.ok(noTodoHtml.includes('1 队列中'), 'No-todo state with inbox items must show 1 队列中');
    assert.ok(noTodoHtml.includes('Urgent check build and stage one with snake_case for @Bob in #ctrl-alpha'), 'Preview must strip Slack mrkdwn and newlines while keeping snake_case');
    assert.equal(noTodoHtml.includes('*'), false, 'Preview must NOT expose raw *');
    assert.equal(noTodoHtml.includes('`'), false, 'Preview must NOT expose raw backticks');
    assert.ok(noTodoHtml.includes('2m'), 'No-todo state must render compact timestamp in second row');
    const ntBossIdx = noTodoHtml.indexOf('老板席');
    const ntPillIdx = noTodoHtml.indexOf('#ctrl-alpha');
    const ntQueueIdx = noTodoHtml.indexOf('1 队列中');
    const ntMsgIdx = noTodoHtml.indexOf('aria-label="打开全部对话"');
    assert.ok(ntBossIdx >= 0 && ntBossIdx < ntPillIdx && ntPillIdx < ntQueueIdx && ntQueueIdx < ntMsgIdx, 'Order in no-todo state must be 老板席 -> channelStatusButton -> N 队列中 -> MessageSquare');

    // 2. Interactive test: clicking Slack 异常 invokes onOpenChannelSettings; clicking healthy #ctrl-alpha invokes onOpenChannel
    const openedSettings = [];
    const openedChannels = [];
    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BossDesk, props)
        ),
      {
        ...baseProps,
        onOpenChannel: () => openedChannels.push('channel'),
        onOpenChannelSettings: (sub) => openedSettings.push(sub.id),
      }
    );

    const errPillBtn = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        String(el.props?.['aria-label'] || '').includes('Slack 异常')
    )[0];
    assert.ok(errPillBtn, 'Error Slack pill should be an independent button');
    mounted.clickElement(errPillBtn);
    assert.deepEqual(openedSettings, [fx.controlSub.id]);

    mounted.update({
      ...baseProps,
      channelCursors: [],
      channelRuntimeStatus: {},
      onOpenChannel: () => openedChannels.push('channel'),
      onOpenChannelSettings: (sub) => openedSettings.push(sub.id),
    });

    const healthyStatusBtn = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        mounted.textOf(el).includes('#ctrl-alpha')
    )[0];
    assert.ok(healthyStatusBtn, 'Healthy Slack channel pill should be an independent button');
    mounted.clickElement(healthyStatusBtn);
    assert.deepEqual(openedChannels, ['channel']);

    const msgIconBtn = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.value === 'messages'
    )[0];
    assert.ok(msgIconBtn, 'Compact MessageSquare button should exist');
    mounted.clickElement(msgIconBtn);
    assert.deepEqual(openedChannels, ['channel', 'channel']);
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('M2 R2-5: RepoSettingsDialog renders editable localPath input, 保存路径, 切回极简模式 (with confirmation), and 初始化 / 升级 Factory v3', async () => {
  const env = makeTempEnv('gtd-m2-repo-dlg-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const factorySub = makeSub('acme/alpha', 'Planner', 'planner');
    const simpleSub = makeSub('acme/alpha', 'Coder', 'worker', { matchAllOpen: true });
    const repoConfig = {
      id: 'repo:acme/alpha',
      repo: 'acme/alpha',
      alias: 'alpha',
      localPath: '',
      enabled: true,
      factoryConfigPath: '',
      allowSelfWakeMarkers: true,
    };

    // 1. SSR checks for Factory mode -> shows 切回极简模式 & editable input
    const factoryHtml = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(ssr.SettingsDialog, {
          open: true,
          defaultTab: 'repo',
          repoConfig,
          subscriptions: [factorySub],
          workspaceLocalPath: '/tmp/ws-alpha',
          callUiTool: async () => ({}),
          onStateUpdated: () => {},
          onClose: () => {},
          onOpenFactoryInit: () => {},
          onDeleteRepo: async () => {},
        })
      )
    );
    assert.ok(factoryHtml.includes('保存路径'));
    assert.ok(factoryHtml.includes('切回极简模式'));
    assert.ok(factoryHtml.includes('初始化 / 升级 Factory v3'));
    assert.ok(factoryHtml.includes('未记录本地路径，可输入或选择目录'));

    // 2. SSR check for already-simple mode -> shows 当前已启用 badge
    const simpleHtml = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(ssr.SettingsDialog, {
          open: true,
          defaultTab: 'repo',
          repoConfig: { ...repoConfig, localPath: '/tmp/ws-alpha' },
          subscriptions: [simpleSub],
          workspaceLocalPath: '',
          callUiTool: async () => ({}),
          onStateUpdated: () => {},
          onClose: () => {},
          onOpenFactoryInit: () => {},
          onDeleteRepo: async () => {},
        })
      )
    );
    assert.ok(simpleHtml.includes('当前已启用'));

    // 3. Interactive hook test: pre-fills workspaceLocalPath, enables 保存路径, calls ui_save_repo & ui_apply_preset
    const toolCalls = [];
    const stateUpdates = [];
    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.SettingsDialog, props)
        ),
      {
        open: true,
        defaultTab: 'repo',
        repoConfig,
        subscriptions: [factorySub],
        workspaceLocalPath: '/tmp/ws-alpha',
        callUiTool: async (name, args) => {
          toolCalls.push({ name, args });
          return { state: { config: { repos: [{ ...repoConfig, localPath: '/tmp/ws-alpha' }] } } };
        },
        onStateUpdated: (st) => stateUpdates.push(st),
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );

    const savePathBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '保存路径'
    )[0];
    assert.ok(savePathBtn);
    assert.equal(Boolean(savePathBtn.props?.disabled), false, '保存路径 should be enabled when workspaceLocalPath pre-fills empty localPath');
    mounted.clickElement(savePathBtn);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(toolCalls[0]?.name, 'ui_save_repo');
    assert.equal(toolCalls[0]?.args?.localPath, '/tmp/ws-alpha');
    assert.equal(stateUpdates.length, 1);

    // Confirm switching back to simple mode
    const confirmSwitchBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '确认切换'
    )[0];
    assert.ok(confirmSwitchBtn, 'AlertDialog confirm button 确认切换 should exist when subscriptions.length > 0');
    mounted.clickElement(confirmSwitchBtn);
    await new Promise((r) => setTimeout(r, 10));

    const presetCall = toolCalls.find((c) => c.name === 'ui_apply_preset');
    assert.deepEqual(presetCall?.args, {
      repo: 'acme/alpha',
      preset: 'simple',
      replaceExisting: true,
    });
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('M2 R2-6: WindowBindDialog warns when currentWindowOccupiedBy is set, removes 推荐 badge, and defaults choice to existing', async () => {
  const env = makeTempEnv('gtd-m2-wbind-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();
    const target = ssr.buildRoleBindTarget(fx.unboundRole);

    // 1. SSR occupied vs unoccupied
    const occupiedHtml = renderToStaticMarkup(
      React.createElement(ssr.WindowBindDialog, {
        target,
        currentWindowOccupiedBy: 'Control',
        callUiTool: async () => ({ available: false, conversations: [] }),
        onClose: () => {},
        onBindCurrent: () => {},
        onBindFixedId: async () => {},
        onSwitchEphemeral: async () => {},
      })
    );
    assert.ok(occupiedHtml.includes('已占用'));
    assert.equal(occupiedHtml.includes('推荐'), false);
    assert.ok(occupiedHtml.includes('当前对话正由 Control 占用，选择后将替换为 Planner'));

    const freeHtml = renderToStaticMarkup(
      React.createElement(ssr.WindowBindDialog, {
        target,
        currentWindowOccupiedBy: '',
        callUiTool: async () => ({ available: false, conversations: [] }),
        onClose: () => {},
        onBindCurrent: () => {},
        onBindFixedId: async () => {},
        onSwitchEphemeral: async () => {},
      })
    );
    assert.ok(freeHtml.includes('推荐'));
    assert.equal(freeHtml.includes('已占用'), false);

    // 2. Interactive useEffect check: choice defaults to 'existing' when occupied
    const mounted = ui.__mount(
      (props) => ui.createElement(ui.WindowBindDialog, props),
      {
        target,
        currentWindowOccupiedBy: 'Control',
        callUiTool: async () => ({ available: false, conversations: [] }),
        onClose: () => {},
        onBindCurrent: () => {},
        onBindFixedId: async () => {},
        onSwitchEphemeral: async () => {},
      }
    );
    const radioRoot = mounted.findAll(
      (el) => el.props?.['data-stub-root'] && el.props?.['data-value'] !== undefined
    )[0];
    assert.equal(radioRoot?.props?.['data-value'], 'existing', 'Default choice should be existing when current window is occupied');
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test("M2 R2-8: useSlackChannelController opens setup Step 1 directly when focus='channel' and accountId exists", async () => {
  const env = makeTempEnv('gtd-m2-slackctl-');
  try {
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();
    const botConnectedNoChannel = makeSub('acme/alpha', 'Control', 'control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: '',
        channelName: '',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });

    let capturedCtl = null;
    function Probe(props) {
      capturedCtl = ui.useSlackChannelController(props);
      return null;
    }

    const mounted = ui.__mount(Probe, {
      subscription: botConnectedNoChannel,
      providers: [],
      accounts: [fx.account1],
      focus: 'channel',
      callUiTool: async () => ({ targets: [], users: [] }),
      onStateUpdated: () => {},
      onOpenExternalUrl: async () => true,
      onClose: () => {},
    });

    assert.equal(capturedCtl.view, 'setup');
    assert.equal(capturedCtl.setupStep, 1);
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

// =====================================================================
// M3 Tests
// =====================================================================

test('M3 R1-3: RoleDetailSheet renders 绑定 vs 更换 for per-role; TeamSheet and NextStepCard invoke onOpenBindDialog directly', async () => {
  const env = makeTempEnv('gtd-m3-bind-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    // 1. RoleDetailSheet SSR copy check
    const unboundHtml = renderToStaticMarkup(
      React.createElement(ssr.RoleDetailSheet, {
        sub: fx.unboundRole,
        repos: ['acme/alpha'],
        occupancies: [],
        conversationTitles: {},
        thisWindowConvId: 'conv-ctrl',
        bindingWait: null,
        activeTab: 'overview',
        onTabChange: () => {},
        onClose: () => {},
        onOpenBindDialog: () => {},
        onUnbind: async () => {},
        onOpenHumanChannel: () => {},
        onSaveSub: async () => {},
        onDeleteSub: async () => {},
      })
    );
    assert.ok(unboundHtml.includes('>绑定<'), 'Unbound per-role RoleDetailSheet must display 绑定');

    const boundHtml = renderToStaticMarkup(
      React.createElement(ssr.RoleDetailSheet, {
        sub: fx.boundRole,
        repos: ['acme/alpha'],
        occupancies: [],
        conversationTitles: { 'conv-rev': 'Reviewer Window' },
        thisWindowConvId: 'conv-ctrl',
        bindingWait: null,
        activeTab: 'overview',
        onTabChange: () => {},
        onClose: () => {},
        onOpenBindDialog: () => {},
        onUnbind: async () => {},
        onOpenHumanChannel: () => {},
        onSaveSub: async () => {},
        onDeleteSub: async () => {},
      })
    );
    assert.ok(boundHtml.includes('>更换<'), 'Bound per-role RoleDetailSheet must display 更换');

    // 2. TeamSheet interactive check
    const bindDialogCalls = [];
    const roleDetailCalls = [];
    const bindThisCalls = [];
    const sheetOpenCalls = [];
    const teamMounted = ui.__mount(
      (props) => ui.createElement(ui.TeamSheet, props),
      {
        open: true,
        onOpenChange: (v) => sheetOpenCalls.push(v),
        subscriptions: [fx.unboundRole, fx.poolSub],
        bindingWait: null,
        thisWindow: fx.thisWindow,
        thisWindowHasRole: true,
        conversationTitles: {},
        onBindThisWindow: (t) => bindThisCalls.push(t),
        onOpenBindDialog: (t) => bindDialogCalls.push(t),
        onOpenRoleDetail: (s) => roleDetailCalls.push(s.id),
        onOpenCreateCustom: () => {},
      }
    );

    const bindButtons = teamMounted.findAll(
      (el) => el.tag === 'button' && teamMounted.textOf(el).trim() === '绑定'
    );
    assert.equal(bindButtons.length, 2, 'Should render 绑定 button for unbound per-role and pending pool');

    teamMounted.clickElement(bindButtons[0]);
    teamMounted.clickElement(bindButtons[1]);

    assert.equal(roleDetailCalls.length, 0, 'Clicking 绑定 in TeamSheet must NOT open RoleDetailSheet');
    assert.equal(bindThisCalls.length, 0);
    assert.deepEqual(
      bindDialogCalls.map((t) => ({ subscriptionId: t.subscriptionId, memberId: t.memberId })),
      [
        { subscriptionId: fx.unboundRole.id, memberId: '' },
        { subscriptionId: fx.poolSub.id, memberId: 'worker-a' },
      ]
    );
    assert.deepEqual(sheetOpenCalls, [false, false]);

    // When thisWindowHasRole is false, per-role 绑本窗口 calls onBindThisWindow directly
    bindDialogCalls.length = 0;
    teamMounted.update({
      open: true,
      onOpenChange: (v) => sheetOpenCalls.push(v),
      subscriptions: [fx.unboundRole],
      bindingWait: null,
      thisWindow: fx.thisWindow,
      thisWindowHasRole: false,
      conversationTitles: {},
      onBindThisWindow: (t) => bindThisCalls.push(t),
      onOpenBindDialog: (t) => bindDialogCalls.push(t),
      onOpenRoleDetail: (s) => roleDetailCalls.push(s.id),
      onOpenCreateCustom: () => {},
    });
    const perRoleBindBtn = teamMounted.findAll(
      (el) => el.tag === 'button' && teamMounted.textOf(el).trim() === '绑本窗口'
    )[0];
    assert.ok(perRoleBindBtn, 'Unbound per-role TeamSheet must display 绑本窗口 when thisWindowHasRole=false');
    teamMounted.clickElement(perRoleBindBtn);
    assert.equal(bindThisCalls.length, 1);
    assert.equal(bindThisCalls[0].subscriptionId, fx.unboundRole.id);
    assert.equal(bindDialogCalls.length, 0);
    teamMounted.unmount();

    // 3. NextStepCard interactive check
    const nextBindCalls = [];
    const nextMounted = ui.__mount(
      (props) => ui.createElement(ui.NextStepCard, props),
      {
        subscriptions: [fx.unboundRole],
        dispatchEnabled: false,
        bindingWait: null,
        thisWindowHasRole: true,
        onBindRole: () => {},
        onBindMember: () => {},
        onOpenBindDialog: (t) => nextBindCalls.push(t),
      }
    );
    const goSettingsBtn = nextMounted.findAll(
      (el) => el.tag === 'button' && nextMounted.textOf(el).includes('去设置')
    )[0];
    assert.ok(goSettingsBtn, 'NextStepCard should render 去设置 button when thisWindowHasRole=true');
    nextMounted.clickElement(goSettingsBtn);
    assert.equal(nextBindCalls.length, 1);
    assert.equal(nextBindCalls[0].subscriptionId, fx.unboundRole.id);
    nextMounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('M3 R1-4 & R2-7: ChannelMessagesView, ChannelMessageRow, ChannelThreadSheet, and ActivityView wire failure/waiting_target actions and scoped 全部重试', async () => {
  const env = makeTempEnv('gtd-m3-msg-activity-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const inboxItems = [
      {
        id: 11,
        event_key: 'e11',
        subscription_id: fx.controlSub.id,
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700000011.000100',
        thread_id: '1700000011.000100',
        sender_id: 'U_ALICE',
        sender_name: 'Alice',
        text_preview: 'Failed command',
        matched_reason: 'mention',
        status: 'failed',
        retry_count: 2,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'agentapi crashed',
        ack_reacted: false,
        created_at: Date.now() - 10_000,
        updated_at: Date.now() - 5_000,
      },
      {
        id: 12,
        event_key: 'e12',
        subscription_id: fx.controlSub.id,
        provider: 'slack',
        channel_id: 'C_CTRL',
        message_id: '1700000012.000100',
        thread_id: '1700000012.000100',
        sender_id: 'U_BOB',
        sender_name: 'Bob',
        text_preview: 'Waiting command',
        matched_reason: 'mention',
        status: 'waiting_target',
        retry_count: 0,
        max_retries: 3,
        next_retry_at: 0,
        last_error: 'Waiting for Control window',
        ack_reacted: false,
        created_at: Date.now() - 10_000,
        updated_at: Date.now() - 5_000,
      },
    ];

    const sampleWaitMsg = {
      id: 1,
      provider: 'slack',
      channel_id: 'C_CTRL',
      message_id: '1700000012.000100',
      thread_id: '1700000012.000100',
      sender_id: 'U_BOB',
      sender_name: 'Bob',
      is_bot: false,
      direction: 'inbound',
      text: 'Hello waiting',
      attachments: [],
      created_at_ms: Date.now(),
      inboxStatus: 'waiting_target',
      inboxError: 'Waiting for Control window',
    };
    const sampleFailMsg = {
      ...sampleWaitMsg,
      id: 2,
      message_id: '1700000011.000100',
      thread_id: '1700000011.000100',
      text: 'Hello failed',
      inboxStatus: 'failed',
      inboxError: 'agentapi crashed',
    };

    // 1. SSR checks for ChannelMessagesView banners & ChannelMessageRow badges + inline actions
    const msgViewHtml = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(
          ssr.TooltipProvider,
          null,
          React.createElement(ssr.ChannelMessagesView, {
            repo: 'acme/alpha',
            subscriptions: [fx.controlSub],
            controlSubscriptionId: fx.controlSub.id,
            channelAccounts: [fx.account1],
            channelAccountAvatars: {},
            channelScopeGaps: {},
            inboxItems,
            tasks: [],
            active: false,
            callUiTool: async () => ({ messages: [] }),
            onOpenTask: () => {},
            onOpenChannelSettings: () => {},
            onStateUpdated: () => {},
            onOpenActivity: () => {},
            onBindSubscription: () => {},
          })
        )
      )
    );
    assert.ok(msgViewHtml.includes('前往活动与运行'));
    assert.ok(msgViewHtml.includes('去绑定窗口'));

    const rowWaitHtml = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(
          ssr.TooltipProvider,
          null,
          React.createElement(ssr.ChannelMessageRow, {
            message: sampleWaitMsg,
            previews: {},
            onLoadAttachment: () => {},
            onPreviewImage: () => {},
            onBindSubscription: () => {},
            onOpenActivity: () => {},
          })
        )
      )
    );
    assert.ok(rowWaitHtml.includes('待绑定窗口'));
    assert.ok(rowWaitHtml.includes('去绑定窗口'));

    const rowFailHtml = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(
          ssr.TooltipProvider,
          null,
          React.createElement(ssr.ChannelMessageRow, {
            message: sampleFailMsg,
            previews: {},
            onLoadAttachment: () => {},
            onPreviewImage: () => {},
            onBindSubscription: () => {},
            onOpenActivity: () => {},
          })
        )
      )
    );
    assert.ok(rowFailHtml.includes('派发失败'));
    assert.ok(rowFailHtml.includes('去处理'));

    // 2. Interactive ChannelThreadSheet closes sheet before invoking onBindSubscription / onOpenActivity
    const callOrder = [];
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    const threadMounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.ChannelThreadSheet, props)
        ),
      {
        open: true,
        onOpenChange: (open) => callOrder.push(`sheet:${open}`),
        subscriptionId: fx.controlSub.id,
        channelId: 'C_CTRL',
        channelName: 'ctrl-alpha',
        threadId: sampleWaitMsg.thread_id,
        repo: 'acme/alpha',
        knownUsers: [],
        previews: {},
        onLoadAttachment: () => {},
        onPreviewImage: () => {},
        onEnsurePreviews: () => {},
        callUiTool: async () => ({
          messages: [{ ...sampleWaitMsg, subscription_id: fx.controlSub.id }],
        }),
        onOpenActivity: () => callOrder.push('openActivity'),
        onBindSubscription: (sid) => callOrder.push(`bind:${sid}`),
      }
    );
    try {
      await new Promise((r) => setTimeout(r, 20));
      threadMounted.renderNow();
      threadMounted.flushEffects();
      const threadBindBtn = threadMounted.findAll(
        (el) => el.tag === 'button' && threadMounted.textOf(el).trim() === '去绑定窗口'
      )[0];
      assert.ok(threadBindBtn, 'ChannelThreadSheet should render 去绑定窗口 for waiting_target message');
      threadMounted.clickElement(threadBindBtn);
      assert.deepEqual(callOrder, ['sheet:false', `bind:${fx.controlSub.id}`]);
    } finally {
      threadMounted.unmount();
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    }

    // 3. ActivityView: waiting_target item renders 去绑定窗口, and 全部重试 passes scoped repo & subscriptionIds
    const retryCalls = [];
    const bindCalls = [];
    const multiSubInbox = [
      inboxItems[1],
      { ...inboxItems[0], id: 13, subscription_id: 'sub:acme__alpha:control2' },
    ];
    const actMounted = ui.__mount(
      (props) => ui.createElement(ui.ActivityView, props),
      {
        repo: 'acme/alpha',
        channelInboxItems: multiSubInbox,
        occupancies: [],
        dispatchLogs: [],
        onReleaseSlot: () => {},
        onRetryChannelInbox: (args) => retryCalls.push(args),
        onDismissChannelInbox: () => {},
        onBindSubscription: (sid) => bindCalls.push(sid),
      }
    );

    const actBindBtn = actMounted.findAll(
      (el) => el.tag === 'button' && actMounted.textOf(el).trim() === '去绑定窗口'
    )[0];
    assert.ok(actBindBtn, 'ActivityView waiting_target item should render 去绑定窗口');
    actMounted.clickElement(actBindBtn);
    assert.deepEqual(bindCalls, [fx.controlSub.id]);

    const retryAllBtn = actMounted.findAll(
      (el) => el.tag === 'button' && actMounted.textOf(el).includes('全部重试')
    )[0];
    assert.ok(retryAllBtn);
    actMounted.clickElement(retryAllBtn);
    assert.deepEqual(retryCalls, [
      {
        repo: 'acme/alpha',
        subscriptionIds: [fx.controlSub.id, 'sub:acme__alpha:control2'],
      },
    ]);
    actMounted.unmount();

    // A mixed list must scope retries to actionable subscriptions.
    const tracked = ['queued', 'started', 'unconfirmed'].map((status, i) => ({
      ...inboxItems[0], id: i + 21, subscription_id: 'sub:tracked', status, last_error: '',
    }));
    const mixed = ui.__mount((props) => ui.createElement(ui.ActivityView, props), {
      repo: 'acme/alpha',
      channelInboxItems: [...tracked, inboxItems[0]],
      occupancies: [], dispatchLogs: [],
      onRetryChannelInbox: args => retryCalls.push(args),
      onDismissChannelInbox: () => {},
    });
    const buttons = mixed.findAll(el => el.tag === 'button');
    const bulk = buttons.find(btn => mixed.textOf(btn).includes('重试 1 条'));
    assert.ok(bulk);
    mixed.clickElement(bulk);
    assert.deepEqual(retryCalls.at(-1), { repo: 'acme/alpha', subscriptionId: fx.controlSub.id });
    assert.equal(buttons.filter(el => mixed.textOf(el).trim() === '重试').length, 1);
    assert.equal(buttons.filter(el => mixed.textOf(el).trim() === '忽略').length, 2);
    for (const label of ['已排队', '处理中', '待确认']) {
      assert.ok(mixed.findAll(el => mixed.textOf(el).trim() === label).length > 0, label);
    }
    mixed.unmount();
  } finally {
    env.cleanup();
  }
});

test("M3 R2-8: ChannelMessagesView renders 尚未选择目标频道 + 选择目标频道 when Bot connected without channelId, omitting #未选频道 and 立即从 Slack 同步", async () => {
  const env = makeTempEnv('gtd-m3-empty-ch-');
  try {
    const ssr = await loadSsrUiModule(env.dir);
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const noChannelSub = makeSub('acme/alpha', 'Control', 'control', {
      humanChannel: {
        enabled: true,
        provider: 'slack',
        accountId: 'acct-1',
        channelId: '',
        channelName: '',
        triggerMode: 'mention',
        triggerKeywords: [],
        notifyOnEscalation: true,
        maxAutomatedHops: 4,
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(
        ssr.ToastProvider,
        null,
        React.createElement(
          ssr.TooltipProvider,
          null,
          React.createElement(ssr.ChannelMessagesView, {
            repo: 'acme/alpha',
            subscriptions: [noChannelSub],
            controlSubscriptionId: noChannelSub.id,
            channelAccounts: [fx.account1],
            channelAccountAvatars: {},
            channelScopeGaps: {},
            inboxItems: [],
            tasks: [],
            active: true,
            callUiTool: async () => ({ messages: [] }),
            onOpenTask: () => {},
            onOpenChannelSettings: () => {},
            onStateUpdated: () => {},
          })
        )
      )
    );

    assert.ok(html.includes('尚未选择目标频道'));
    assert.ok(html.includes('选择目标频道'));
    assert.ok(html.includes('Slack 已连接'));
    assert.equal(html.includes('#未选频道'), false);
    assert.equal(html.includes('立即从 Slack 同步'), false);
    assert.equal(html.includes('没有匹配的消息'), false);

    // Interactive check: clicking 选择目标频道 calls onOpenChannelSettings(sub.id, 'channel') and polling does NOT fire
    const settingsCalls = [];
    const rpcCalls = [];
    const mounted = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.ChannelMessagesView, props)
        ),
      {
        repo: 'acme/alpha',
        subscriptions: [noChannelSub],
        controlSubscriptionId: noChannelSub.id,
        channelAccounts: [fx.account1],
        channelAccountAvatars: {},
        channelScopeGaps: {},
        inboxItems: [],
        tasks: [],
        active: true,
        callUiTool: async (name) => {
          rpcCalls.push(name);
          return { messages: [] };
        },
        onOpenTask: () => {},
        onOpenChannelSettings: (sid, focus) => settingsCalls.push({ sid, focus }),
        onStateUpdated: () => {},
      }
    );

    assert.deepEqual(rpcCalls, [], 'ChannelMessagesView must NOT poll messages when channelId is empty');
    const pickBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).trim() === '选择目标频道'
    )[0];
    assert.ok(pickBtn);
    mounted.clickElement(pickBtn);
    assert.deepEqual(settingsCalls, [{ sid: noChannelSub.id, focus: 'channel' }]);
    mounted.unmount();
  } finally {
    env.cleanup();
  }
});

test('M3 R3-9, R3-11 & R2-7: App renders descriptive inbox badge, health banner 重新检查 button calling ui_check_health, and filters dispatchLogs by activeRepo', async () => {
  const env = makeTempEnv('gtd-m3-app-');
  const prevWindow = globalThis.window;
  try {
    const ui = await loadInteractiveUiHarness(env.dir);
    const fx = makeUiTestFixtures();

    const store = new Map([['gtd.activeRepo', 'acme/alpha']]);
    globalThis.window = {
      localStorage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
      },
      open: () => null,
    };

    const makeAppState = ({ inboxStatus = 'waiting_target', sidecarRunning = false } = {}) => ({
      config: {
        version: 1,
        dispatchEnabled: false,
        pollIntervalSec: 30,
        channelPollIntervalSec: 3,
        defaultModel: 'inherit',
        defaultFallbackModels: [],
        notifyDesktop: false,
        defaultOccupancyTtlMin: 45,
        repos: [
          {
            id: 'repo:acme/alpha',
            repo: 'acme/alpha',
            alias: 'alpha',
            localPath: '',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
          {
            id: 'repo:acme/beta',
            repo: 'acme/beta',
            alias: 'beta',
            localPath: '',
            enabled: true,
            factoryConfigPath: '',
            allowSelfWakeMarkers: true,
          },
        ],
        subscriptions: [fx.controlSub],
        channelAccounts: [fx.account1],
      },
      currentConversationId: 'conv-ctrl',
      conversationTitles: { 'conv-ctrl': 'Control' },
      workspaceContext: { localPath: '', repo: 'acme/alpha', hasFactoryConfig: false, factoryConfigPath: '' },
      tasks: [],
      occupancies: [],
      dispatchLogs: [
        {
          id: 1,
          event_key: 'd1',
          subscription_id: fx.controlSub.id,
          repo: 'acme/alpha',
          number: 10,
          unit: 'Control',
          slot: 'default',
          route_mode: 'per-role',
          target_conversation_id: 'conv-ctrl',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'matched',
          status: 'sent',
          detail: 'ALPHA_LOG_ITEM',
          prompt_preview: '',
          retry_count: 0,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: 2,
          event_key: 'd2',
          subscription_id: 'sub:acme__beta:control',
          repo: 'acme/beta',
          number: 20,
          unit: 'Beta',
          slot: 'default',
          route_mode: 'per-role',
          target_conversation_id: 'conv-beta',
          model_requested: 'inherit',
          model_used: 'inherit',
          fallback_attempts: [],
          rule_reason: 'matched',
          status: 'sent',
          detail: 'BETA_LOG_SHOULD_FILTER_OUT',
          prompt_preview: '',
          retry_count: 0,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ],
      auth: { ok: true, login: 'octocat', error: '' },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      syncStates: {},
      sidecar: { running: sidecarRunning, status: sidecarRunning ? 'running' : 'stopped', lastTickAt: Date.now(), lastError: '', updatedAt: Date.now(), stale: !sidecarRunning },
      initialFocus: undefined,
      channelProviders: [],
      channelCursors: [],
      channelRuntimeStatus: {},
      channelAppFactory: {},
      channelScopeGaps: {},
      channelAccountAvatars: {},
      channelOAuthStatus: null,
      channelInboxSummary: {
        pendingCount: inboxStatus === 'pending' ? 1 : 0,
        waitingTargetCount: inboxStatus === 'waiting_target' ? 1 : 0,
        failedCount: 0,
        items: [
          {
            id: 501,
            event_key: 'evt-501',
            subscription_id: fx.controlSub.id,
            provider: 'slack',
            channel_id: 'C_CTRL',
            message_id: '1700000501.000100',
            thread_id: '1700000501.000100',
            sender_id: 'U_ALICE',
            sender_name: 'Alice',
            text_preview: 'Need attention',
            matched_reason: 'mention',
            status: inboxStatus,
            retry_count: 0,
            max_retries: 3,
            next_retry_at: 0,
            last_error: '',
            ack_reacted: false,
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        ],
      },
    });

    const serverCalls = [];
    let currentMockState = makeAppState({ inboxStatus: 'waiting_target', sidecarRunning: false });
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      serverCalls.push({ name, args });
      if (name === 'ui_action' && args?.action === 'ui_check_health') {
        currentMockState = makeAppState({ inboxStatus: 'pending', sidecarRunning: true });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                sidecar: currentMockState.sidecar,
                auth: currentMockState.auth,
                state: currentMockState,
              }),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(currentMockState) }] };
    };

    const mounted = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 20));
    mounted.renderNow();
    mounted.flushEffects();

    // 1. Boss desk renders 待办 1 (not duplicate 1 项待我处理)
    const bossDesk = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'boss-desk'
    )[0];
    assert.ok(bossDesk, 'Boss desk container should render');
    assert.equal(
      mounted.textOf(bossDesk).includes('1 项待我处理'),
      false,
      `Must NOT show duplicate '1 项待我处理' in BossDesk, got: ${mounted.textOf(bossDesk)}`
    );
    assert.ok(
      mounted.textOf(bossDesk).includes('待办 1'),
      `Expected '待办 1' in the desk preview, got: ${mounted.textOf(bossDesk)}`
    );

    // 2. Top health banner renders 重新检查 button and calls ui_check_health
    const recheckBtn = mounted.findAll(
      (el) => el.tag === 'button' && mounted.textOf(el).includes('重新检查')
    )[0];
    assert.ok(recheckBtn, 'Top health banner must render 重新检查 button');
    mounted.clickElement(recheckBtn);
    await new Promise((r) => setTimeout(r, 20));
    mounted.renderNow();
    mounted.flushEffects();

    assert.ok(
      serverCalls.some((c) => c.name === 'ui_action' && c.args?.action === 'ui_check_health'),
      'Clicking 重新检查 must invoke ui_check_health'
    );

    // After ui_check_health returns sidecar.running=true and inboxStatus='pending', badge becomes '1 队列中' in BossDesk
    const bossDeskAfter = mounted.findAll(
      (el) => el.props?.['data-slot'] === 'boss-desk'
    )[0];
    assert.ok(
      mounted.textOf(bossDeskAfter).includes('1 队列中'),
      `Expected '1 队列中' when inbox only has pending items, got: ${mounted.textOf(bossDeskAfter)}`
    );
    const messagesTriggerAfter = mounted.findAll(
      (el) => el.tag === 'button' && el.props?.value === 'messages'
    )[0];
    assert.ok(messagesTriggerAfter, 'Compact MessageSquare button should exist');

    // 3. ActivitySheet receives activeDispatchLogs filtered strictly to activeRepo ('acme/alpha')
    const activityBtn = mounted.findAll(
      (el) =>
        el.tag === 'button' &&
        (el.props?.title?.includes('活动') || el.props?.['aria-label']?.includes('活动'))
    )[0];
    assert.ok(activityBtn, 'Header activity button should exist');
    mounted.clickElement(activityBtn);
    const fullText = mounted.textOf();
    assert.ok(fullText.includes('#10'), 'ActivitySheet should show activeRepo (#10) dispatch log');
    assert.equal(fullText.includes('#20'), false, 'ActivitySheet must filter out other repo (#20) dispatch logs');

    mounted.unmount();
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
    env.cleanup();
  }
});

test('Workspace selection reuses the only team, respects bindings and drops typed credentials on a switch', async () => {
  const env = makeTempEnv('gtd-ui-workspaces-');
  let mounted;
  try {
    const ui = await loadInteractiveUiHarness(env.dir);
    const { account1, account2 } = makeUiTestFixtures();
    const alpha = { teamId: 'T_1', configured: true, hasRefreshToken: true, authError: null };
    const beta = { teamId: 'T_2', configured: false, hasRefreshToken: false, authError: null };
    const calls = [];
    const props = {
      subscription: makeSub('example/first', 'Control', 'control'),
      accounts: [account1], providers: [], appFactory: { ...alpha, workspaces: [alpha] },
      callUiTool: async (name, args) => { calls.push({ name, args }); return { mode: 'create_error' }; },
      onStateUpdated: () => {}, onClose: () => {},
    };
    let ctl;
    function Probe(input) {
      ctl = ui.useSlackChannelController(input);
      return null;
    }
    mounted = ui.__mount(Probe, props);
    assert.equal(ctl.workspaceValue, 'T_1');
    assert.equal(ctl.appFactory.configured, true);
    await ctl.handleCreateSlackBotApp();
    const first = calls.find(call => call.name === 'ui_channel_create_slack_app');
    assert.equal(first.args.teamId, 'T_1');
    assert.equal('configRefreshToken' in first.args, false);
    const other = {
      ...props, subscription: makeSub('example/second', 'Control', 'control'),
      accounts: [account1, { ...account2, workspaceId: 'T_2' }],
      appFactory: { configured: false, workspaces: [alpha, beta] },
    };
    mounted.update(other);
    assert.equal(ctl.workspaceRequired, true);
    assert.equal(ctl.appFactory, null);
    await ctl.handleCreateSlackBotApp();
    assert.equal(calls.filter(call => call.name === 'ui_channel_create_slack_app').length, 1);
    ctl.chooseWorkspace('new');
    mounted.update(other);
    assert.equal(ctl.appFactory, null);
    ctl.setFactoryTokenInput('fake-input');
    mounted.update(other);
    assert.equal(ctl.factoryTokenInput, 'fake-input');
    ctl.chooseWorkspace('T_1');
    mounted.update(other);
    assert.equal(ctl.factoryTokenInput, '');
    assert.equal(ctl.appFactory.configured, true);
    mounted.update({
      ...other,
      subscription: makeSub('example/third', 'Control', 'control', {
        humanChannel: { accountId: 'acct-2', provider: 'slack', enabled: true, channelId: 'C_TEST' },
      }),
    });
    assert.equal(ctl.workspaceValue, 'T_2');
    assert.equal(ctl.appFactory.configured, false);
    assert.equal(ctl.workspaceRequired, false);
  } finally {
    mounted?.unmount();
    env.cleanup();
  }
});
