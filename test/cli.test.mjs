import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CLI_COMMANDS, runCli } from '../src/cli/run-cli.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, loadConfig, normalizeConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb, LATEST_SCHEMA_VERSION, closeSharedDb } from '../src/shared/db.mjs';
import { getDataDir } from '../src/shared/paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

const execFileAsync = promisify(execFile);

function buildCleanBinEnv(dataDir, env = {}) {
  const cleanEnv = { ...process.env };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_PROJECT_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
    'GTD_HOST',
    'GTD_HOST_ID',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  return {
    ...cleanEnv,
    ...(dataDir ? { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir } : {}),
    GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
    GITHUB_TASK_DISPATCH_CODEX_BIN: '/nonexistent/codex',
    ...env,
  };
}

function runBin(args, { dataDir, env = {}, cwd = PROJECT_ROOT } = {}) {
  const stdout = execFileSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: buildCleanBinEnv(dataDir, env),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return stdout;
}

async function runBinAsync(args, { dataDir, env = {}, cwd = PROJECT_ROOT } = {}) {
  const { stdout } = await execFileAsync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: buildCleanBinEnv(dataDir, env),
    encoding: 'utf8',
  });
  return stdout;
}

test('getDataDir prefers explicit env, then own PLUGIN_DATA, and defaults to Antigravity plugin_data', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-home-'));
  try {
    const agyParent = path.join(home, '.gemini', 'antigravity', 'plugin_data');
    const agyDir = path.join(agyParent, 'github-task-dispatch');
    const legacyDir = path.join(home, '.gemini', 'config', 'plugin-data', 'github-task-dispatch');

    // Explicit env override wins
    const customDir = path.join(home, 'custom-data');
    assert.equal(
      getDataDir({ homeDir: home, env: { GITHUB_TASK_DISPATCH_DATA_DIR: customDir } }),
      customDir
    );

    // Always resolves to Antigravity plugin_data even if legacy plugin-data has files
    assert.equal(getDataDir({ homeDir: home, env: {} }), agyDir);

    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{}');
    assert.equal(getDataDir({ homeDir: home, env: {} }), agyDir);

    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'dispatch.db'), '');
    assert.equal(getDataDir({ homeDir: home, env: {} }), agyDir);

    // Own PLUGIN_DATA matching github-task-dispatch is honored
    const ownPluginData = path.join(home, 'custom', 'github-task-dispatch');
    assert.equal(
      getDataDir({ homeDir: home, env: { PLUGIN_DATA: ownPluginData } }),
      ownPluginData
    );

    // PLUGIN_DATA with trailing/leading/embedded control characters must be rejected BEFORE .trim()
    for (const badPluginData of [
      `${ownPluginData}\n`,
      `${ownPluginData}\r`,
      `${ownPluginData}\t`,
      `${ownPluginData}\x0b`,
      `\x00${ownPluginData}`,
      `${ownPluginData}\x1b`,
    ]) {
      assert.equal(
        getDataDir({ homeDir: home, env: { PLUGIN_DATA: badPluginData } }),
        agyDir,
        `PLUGIN_DATA containing control chars must be rejected before trim: ${JSON.stringify(badPluginData)}`
      );
    }

    // Foreign PLUGIN_DATA (e.g., another plugin injected in agent shell) MUST be ignored
    const foreignPluginData = path.join(agyParent, 'other-plugin');
    assert.equal(
      getDataDir({ homeDir: home, env: { PLUGIN_DATA: foreignPluginData } }),
      agyDir
    );

    // Explicit GITHUB_TASK_DISPATCH_DATA_DIR overrides both own and foreign PLUGIN_DATA
    assert.equal(
      getDataDir({
        homeDir: home,
        env: { GITHUB_TASK_DISPATCH_DATA_DIR: customDir, PLUGIN_DATA: ownPluginData },
      }),
      customDir
    );

    // Fresh home where antigravity plugin_data parent exists defaults to agyDir
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-home2-'));
    try {
      const agyParent2 = path.join(home2, '.gemini', 'antigravity', 'plugin_data');
      fs.mkdirSync(agyParent2, { recursive: true });
      assert.equal(
        getDataDir({ homeDir: home2, env: {} }),
        path.join(agyParent2, 'github-task-dispatch')
      );
      assert.equal(
        getDataDir({ homeDir: home2, env: { PLUGIN_DATA: path.join(agyParent2, 'agy-powertools') } }),
        path.join(agyParent2, 'github-task-dispatch')
      );
    } finally {
      fs.rmSync(home2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('getDataDir refuses live user plugin_data during node --test unless isolated', () => {
  const realHome = os.userInfo().homedir;
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-guard-'));
  try {
    assert.throws(
      () => getDataDir({ homeDir: realHome, env: { NODE_TEST_CONTEXT: 'child-v8' } }),
      /Refusing to resolve live user plugin_data/
    );
    assert.throws(
      () => getDataDir({ homeDir: realHome, env: {} }),
      /Refusing to resolve live user plugin_data/
    );
    assert.equal(
      getDataDir({
        homeDir: realHome,
        env: { NODE_TEST_CONTEXT: 'child-v8', GITHUB_TASK_DISPATCH_DATA_DIR: isoDir },
      }),
      isoDir
    );
  } finally {
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});

test('CLI help and error handling cover root, group, and invalid invocations', async () => {
  const rootHelp = await runCli([]);
  assert.equal(rootHelp.exitCode, 0);
  assert.equal(rootHelp.text.includes('\u00b7'), false);
  for (const cmd of ['status', 'window bind', 'repo list', 'factory preset', 'task read', 'channel send']) {
    assert.equal(rootHelp.text.includes(cmd), true, `Missing ${cmd} in root help`);
  }

  const groupHelp = await runCli(['channel', '--help']);
  assert.equal(groupHelp.text.includes('channel read-file'), true);
  assert.equal(groupHelp.text.includes('\u00b7'), false);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-err-'));
  try {
    assert.throws(
      () => runBin(['no-such-cmd'], { dataDir }),
      /Unknown command|status 1/i
    );
    assert.throws(
      () => runBin(['role', 'remove'], { dataDir }),
      /subscriptionId is required|status 1/i
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI covers repo, config, factory preset, role, window, task, channel, and status workflows', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-e2e-'));
  let lsAvailable = true;
  const lsServer = http.createServer((req, res) => {
    req.resume();
    if (!lsAvailable) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [] }));
  });
  await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
  const lsEnv = {
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsServer.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'cli-mock-csrf',
  };
  const fakeCodexBin = path.join(dataDir, 'fake-codex-bin.mjs');
  fs.writeFileSync(
    fakeCodexBin,
    `#!${process.execPath}
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'thread/list') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`,
    { mode: 0o755 }
  );
  try {
    // 1. config update
    const cfgRes = JSON.parse(
      runBin(
        [
          'config',
          'update',
          '--dispatch-enabled',
          'true',
          '--poll-interval',
          '25',
          '--channel-poll-interval',
          '7',
          '--default-model',
          'pro',
          '--fallback-models',
          'flash,flash_lite',
        ],
        { dataDir }
      )
    );
    assert.equal(cfgRes.dispatchEnabled, true);
    assert.equal(cfgRes.pollIntervalSec, 25);
    assert.equal(cfgRes.channelPollIntervalSec, 7);
    assert.equal(cfgRes.defaultModel, 'pro');
    assert.deepEqual(cfgRes.defaultFallbackModels, ['flash', 'flash_lite']);

    // 2. repo upsert -> list -> remove
    const upsertRepoRes = JSON.parse(
      runBin(['repo', 'upsert', '--repo', 'acme/cli-repo', '--alias', 'cli'], { dataDir })
    );
    assert.equal(upsertRepoRes.repo.repo, 'acme/cli-repo');
    assert.equal(upsertRepoRes.totalRepos, 1);

    const listRepoRes = JSON.parse(runBin(['repo', 'list'], { dataDir }));
    assert.equal(listRepoRes.repos.length, 1);

    // 3. factory preset + role upsert (--json + flag override) -> role remove
    const presetRes = JSON.parse(
      runBin(['factory', 'preset', '--repo', 'acme/cli-repo', '--preset', 'simple'], { dataDir })
    );
    assert.equal(presetRes.preset, 'simple');
    assert.equal(presetRes.subscriptions.length, 2);

    const roleJson = JSON.stringify({
      id: 'sub:acme__cli-repo:triage',
      repo: 'acme/cli-repo',
      unit: 'Triage',
      role: 'custom',
      rules: { anyLabels: ['bug'] },
    });
    const upsertRoleRes = JSON.parse(
      runBin(['role', 'upsert', '--json', roleJson, '--model', 'flash'], { dataDir })
    );
    assert.equal(upsertRoleRes.subscription.id, 'sub:acme__cli-repo:triage');
    assert.equal(upsertRoleRes.subscription.model, 'flash');

    // 4. window identify & window bind using multi-host env vars and --mode ephemeral
    const identifyRes = JSON.parse(
      runBin(['window', 'identify'], {
        dataDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-auto-1' },
      })
    );
    assert.equal(identifyRes.conversationId, 'conv-cli-auto-1');
    assert.equal(identifyRes.host, 'antigravity');

    const claudeIdentifyRes = JSON.parse(
      runBin(['window', 'identify'], {
        dataDir,
        env: { CLAUDE_CODE_SESSION_ID: 'claude-sess-cli-1' },
      })
    );
    assert.equal(claudeIdentifyRes.conversationId, 'claude-sess-cli-1');
    assert.equal(claudeIdentifyRes.host, 'claude-code');

    const bindRes = JSON.parse(
      runBin(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder'], {
        dataDir,
        env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-auto-1' },
      })
    );
    assert.equal(bindRes.conversationId, 'conv-cli-auto-1');
    assert.equal(bindRes.host, 'antigravity');
    assert.equal(bindRes.windowMode, 'per-role');

    // Unavailable Antigravity LS fails closed and queues unbind pendingRebind without clearing active binding
    lsAvailable = false;
    const queuedUnbindRes = JSON.parse(
      await runBinAsync(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder', '--mode', 'unbind'], {
        dataDir,
        env: lsEnv,
      })
    );
    assert.equal(queuedUnbindRes.pending, true);
    assert.equal(queuedUnbindRes.conversationId, '');
    assert.equal(queuedUnbindRes.pendingRebind?.windowMode, 'unbind');
    const coderDuringUnavail = loadConfig(path.join(dataDir, 'config.json')).subscriptions.find(
      (s) => s.id === 'sub:acme__cli-repo:coder'
    );
    assert.equal(coderDuringUnavail?.conversationId, 'conv-cli-auto-1');
    assert.equal(coderDuringUnavail?.hostId, 'antigravity');

    // Idle Antigravity LS allows explicit unbind (clears 3 fields + pendingRebind) followed by Codex bind
    lsAvailable = true;
    const unbindRes = JSON.parse(
      await runBinAsync(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder', '--mode', 'unbind'], {
        dataDir,
        env: lsEnv,
      })
    );
    assert.equal(unbindRes.pending, false);
    assert.equal(unbindRes.conversationId, '');
    const coderAfterUnbind = loadConfig(path.join(dataDir, 'config.json')).subscriptions.find(
      (s) => s.id === 'sub:acme__cli-repo:coder'
    );
    assert.equal(coderAfterUnbind?.conversationId, '');
    assert.equal(coderAfterUnbind?.hostId, '');

    const codexBindRes = JSON.parse(
      await runBinAsync(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder'], {
        dataDir,
        env: { CODEX_THREAD_ID: 'codex-thread-cli-2', ...lsEnv },
      })
    );
    assert.equal(codexBindRes.pending, false);
    assert.equal(codexBindRes.conversationId, 'codex-thread-cli-2');
    assert.equal(codexBindRes.host, 'codex');
    assert.equal(codexBindRes.windowMode, 'per-role');

    JSON.parse(
      runBin(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder', '--mode', 'unbind'], {
        dataDir,
        env: { GITHUB_TASK_DISPATCH_CODEX_BIN: fakeCodexBin },
      })
    );
    const ephRes = JSON.parse(
      runBin(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder', '--mode', 'ephemeral'], {
        dataDir,
        env: { GITHUB_TASK_DISPATCH_CODEX_BIN: fakeCodexBin },
      })
    );
    assert.equal(ephRes.pending, false);
    assert.equal(ephRes.windowMode, 'ephemeral');
    assert.equal(ephRes.conversationId, '');

    // 5. Seed task + occupancy + channel account/history for task & channel commands
    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    db.upsertRepoItem({
      scopeKey: 'github.com|default|acme/cli-repo',
      repo: 'acme/cli-repo',
      number: 42,
      kind: 'issue',
      state: 'open',
      title: 'CLI integration issue',
      body: 'Verify CLI task commands',
      html_url: 'https://github.com/acme/cli-repo/issues/42',
      labels: ['P1'],
      priority: 'P1',
      priority_rank: 1,
      updated_at_iso: '2026-12-17T00:00:00Z',
    });
    db.acquireOccupancy({
      memberId: 'coder',
      subscriptionId: 'sub:acme__cli-repo:coder',
      scopeKey: 'github.com|default|acme/cli-repo',
      repo: 'acme/cli-repo',
      number: 42,
      slot: 'default',
      unit: 'Coder',
      ttlMs: 60_000,
    });
    db.upsertChannelMessages('sub:acme__cli-repo:triage', 'slack', 'C_CLI_1', [
      {
        messageId: '1700000001.000100',
        senderId: 'U1',
        senderName: 'Alice',
        text: 'Hello from Slack cache',
        createdAtMs: 1700000001000,
      },
    ]);
    db.close();

    let cfg = loadConfig(path.join(dataDir, 'config.json'));
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-cli',
      provider: 'slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'ctrl-bot',
      scopes: ['channels:read', 'chat:write'],
    }).config;
    const triageSub = cfg.subscriptions.find((s) => s.id === 'sub:acme__cli-repo:triage');
    triageSub.role = 'control';
    triageSub.humanChannel = {
      enabled: true,
      provider: 'slack',
      accountId: 'acct-cli',
      channelId: 'C_CLI_1',
      channelName: 'ctrl-cli',
    };
    saveConfig(cfg, path.join(dataDir, 'config.json'));
    setChannelSecret('acct-cli', { botToken: 'xoxb-mock-cli-token' }, path.join(dataDir, 'channel-secrets.json'));

    const taskListRes = JSON.parse(runBin(['task', 'list', '--repo', 'acme/cli-repo'], { dataDir }));
    assert.equal(taskListRes.count, 1);
    assert.equal(taskListRes.tasks[0].number, 42);

    const taskReadRes = JSON.parse(runBin(['task', 'read', '--repo', 'acme/cli-repo', '--number', '42'], { dataDir }));
    assert.equal(taskReadRes.item.title, 'CLI integration issue');

    const triggerDryRes = JSON.parse(
      runBin(['task', 'trigger', '--repo', 'acme/cli-repo', '--number', '42', '--dry-run'], { dataDir })
    );
    assert.equal(triggerDryRes.dryRun, true);
    assert.equal(triggerDryRes.unit, 'Coder');

    const replyDryRes = JSON.parse(
      runBin(
        ['task', 'reply', '--repo', 'acme/cli-repo', '--number', '42', '--body', 'Dry reply', '--dry-run'],
        { dataDir }
      )
    );
    assert.equal(replyDryRes.dryRun, true);
    assert.equal(replyDryRes.body, 'Dry reply');

    const releaseRes = JSON.parse(
      runBin(['task', 'release-slot', '--repo', 'acme/cli-repo', '--number', '42'], { dataDir })
    );
    assert.equal(releaseRes.released, 1);

    const channelListRes = JSON.parse(runBin(['channel', 'list'], { dataDir }));
    assert.equal(channelListRes.providers.some((p) => p.id === 'slack'), true);
    assert.equal(channelListRes.controlBindings.length, 1);

    const channelReadRes = JSON.parse(
      runBin(['channel', 'read', '--sub', 'sub:acme__cli-repo:triage', '--no-refresh'], { dataDir })
    );
    assert.equal(channelReadRes.messages.length, 1);

    const channelSendDryRes = JSON.parse(
      runBin(
        ['channel', 'send', '--sub', 'sub:acme__cli-repo:triage', '--text', 'Dry Slack msg', '--dry-run'],
        { dataDir }
      )
    );
    assert.equal(channelSendDryRes.dryRun, true);
    assert.equal(channelSendDryRes.provider, 'slack');
    assert.equal(channelSendDryRes.repo, 'acme/cli-repo');

    // channel send & channel read-file resolve repo/provider from --sub and reject conflicting --repo
    const cachedFileDir = path.join(dataDir, 'channel-attachments', 'slack', 'C_CLI_1');
    fs.mkdirSync(cachedFileDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cachedFileDir, 'F_CLI_1_note.txt'), 'hello attachment', { mode: 0o600 });

    const sendWithSubOnly = JSON.parse(
      runBin(
        [
          'channel',
          'send',
          '--sub',
          'sub:acme__cli-repo:triage',
          '--channel',
          'C_CLI_1',
          '--thread',
          '1700000001.000100',
          '--text',
          'Scoped check',
          '--dry-run',
        ],
        { dataDir }
      )
    );
    assert.equal(sendWithSubOnly.provider, 'slack');
    assert.equal(sendWithSubOnly.repo, 'acme/cli-repo');
    assert.equal(sendWithSubOnly.channelId, 'C_CLI_1');
    assert.equal(sendWithSubOnly.threadId, '1700000001.000100');

    const readFileSubOnly = JSON.parse(
      runBin(
        ['channel', 'read-file', '--sub', 'sub:acme__cli-repo:triage', '--channel', 'C_CLI_1', '--file-id', 'F_CLI_1'],
        { dataDir }
      )
    );
    assert.equal(readFileSubOnly.ok, true);
    assert.equal(readFileSubOnly.provider, 'slack');
    assert.equal(readFileSubOnly.repo, 'acme/cli-repo');

    assert.throws(
      () =>
        runBin(
          [
            'channel',
            'send',
            '--sub',
            'sub:acme__cli-repo:triage',
            '--repo',
            'evil/other-repo',
            '--text',
            'Cross-repo leak',
            '--dry-run',
          ],
          { dataDir }
        ),
      /Repository mismatch|status 1/i
    );
    assert.throws(
      () =>
        runBin(
          [
            'channel',
            'read-file',
            '--sub',
            'sub:acme__cli-repo:triage',
            '--repo',
            'evil/other-repo',
            '--file-id',
            'F_CLI_1',
          ],
          { dataDir }
        ),
      /Repository mismatch|status 1/i
    );
    assert.throws(
      () =>
        runBin(
          [
            'channel',
            'anchor',
            '--sub',
            'sub:acme__cli-repo:triage',
            '--repo',
            'evil/other-repo',
            '--thread',
            '1700000001.000100',
            '--issues',
            '42',
            '--dry-run',
          ],
          { dataDir }
        ),
      /Repository mismatch|status 1/i
    );

    const statusRes = JSON.parse(runBin(['status'], { dataDir }));
    assert.equal(statusRes.reposCount, 1);
    assert.equal(statusRes.dispatchEnabled, true);

    const removeRoleRes = JSON.parse(
      runBin(['role', 'remove', '--sub', 'sub:acme__cli-repo:triage'], { dataDir })
    );
    assert.equal(removeRoleRes.removed, true);

    const removeRepoRes = JSON.parse(runBin(['repo', 'remove', '--repo', 'acme/cli-repo'], { dataDir }));
    assert.equal(removeRepoRes.removed, true);
    assert.equal(CLI_COMMANDS.length, 57);
    assert.equal(CLI_COMMANDS.includes('merge-queue run'), true);
    assert.equal(CLI_COMMANDS.includes('worktree prune'), true);
    assert.equal(CLI_COMMANDS.includes('db prune-orphans'), true);
    assert.equal(CLI_COMMANDS.includes('sessions cleanup'), true);
    assert.equal(CLI_COMMANDS.includes('channel anchor'), true);
    assert.equal(CLI_COMMANDS.includes('factory sync-labels'), true);
    assert.equal(CLI_COMMANDS.includes('factory sync-playbooks'), true);
    assert.equal(CLI_COMMANDS.includes('factory label-workflow-template'), true);
    assert.equal(CLI_COMMANDS.includes('task sync-spec'), true);
    assert.equal(CLI_COMMANDS.includes('flow init'), true);
    assert.equal(CLI_COMMANDS.includes('flow validate'), true);
    assert.equal(CLI_COMMANDS.includes('flow diff'), true);
    assert.equal(CLI_COMMANDS.includes('flow render'), true);
    assert.equal(CLI_COMMANDS.includes('flow history'), true);
    for (const ctrlCmd of [
      'control init',
      'control claim',
      'control pair create',
      'control pair accept',
      'control peers list',
      'control peers revoke',
      'control daemon start',
      'control daemon stop',
      'control daemon status',
      'control scope-map list',
      'control scope-map set',
      'control scope-map remove',
      'control scope-map check',
    ]) {
      assert.equal(CLI_COMMANDS.includes(ctrlCmd), true, `CLI_COMMANDS missing ${ctrlCmd}`);
    }
  } finally {
    await new Promise((resolve) => lsServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI status, repo list, and channel list enforce --repo isolation while keeping unscoped compatibility', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-iso-'));
  try {
    const nowMs = Date.now();
    const cfgPath = path.join(dataDir, 'config.json');
    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos = [
      {
        id: 'repo:owner/repo-a',
        repo: 'owner/repo-a',
        alias: 'repo-a',
        localPath: '',
        enabled: true,
        factoryConfigPath: 'factory/config.json',
        allowSelfWakeMarkers: true,
      },
      {
        id: 'repo:owner/repo-b',
        repo: 'owner/repo-b',
        alias: 'repo-b',
        localPath: '',
        enabled: true,
        factoryConfigPath: 'factory/config.json',
        allowSelfWakeMarkers: true,
      },
    ];
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-a',
      provider: 'slack',
      accountId: 'U_BOT_A',
      botId: 'B_BOT_A',
      accountName: 'bot-a',
      scopes: ['channels:read', 'chat:write'],
    }).config;
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-b',
      provider: 'slack',
      accountId: 'U_BOT_B',
      botId: 'B_BOT_B',
      accountName: 'bot-b',
      scopes: ['channels:read', 'chat:write'],
    }).config;
    cfg.subscriptions = [
      {
        id: 'sub:owner__repo-a:control',
        repo: 'owner/repo-a',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-a',
        rules: { itemKinds: ['issue'], anyLabels: ['stage:human-gate'] },
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-a',
          channelId: 'C_REPO_A',
          channelName: 'ctrl-repo-a',
        },
      },
      {
        id: 'sub:owner__repo-a:worker',
        repo: 'owner/repo-a',
        name: 'Worker',
        unit: 'Worker-A',
        role: 'worker',
        enabled: true,
        routeMode: 'ephemeral',
        rules: { itemKinds: ['issue'], anyLabels: ['stage:work'] },
      },
      {
        id: 'sub:owner__repo-b:control',
        repo: 'owner/repo-b',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        enabled: true,
        routeMode: 'per-role',
        conversationId: 'conv-ctrl-b',
        rules: { itemKinds: ['issue'], anyLabels: ['stage:human-gate'] },
        humanChannel: {
          enabled: true,
          provider: 'slack',
          accountId: 'acct-b',
          channelId: 'C_REPO_B',
          channelName: 'ctrl-repo-b',
        },
      },
      {
        id: 'sub:owner__repo-b:worker',
        repo: 'owner/repo-b',
        name: 'Worker',
        unit: 'Worker-B',
        role: 'worker',
        enabled: true,
        routeMode: 'ephemeral',
        rules: { itemKinds: ['issue'], anyLabels: ['stage:work'] },
      },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    db.upsertRepoSyncState('github.com|default|owner/repo-a', { last_poll_at: nowMs - 5_000 }, nowMs);
    db.upsertRepoSyncState('github.com|default|owner/repo-b', { last_poll_at: nowMs - 1_000, last_error: 'secret-b-err' }, nowMs);

    db.upsertRepoItem({
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 11,
      kind: 'issue',
      state: 'open',
      title: 'Repo A task',
      html_url: 'https://github.com/owner/repo-a/issues/11',
      labels: ['stage:work', 'P1'],
      stage: 'stage:work',
      priority: 'P1',
      priority_rank: 1,
      updated_at_ms: nowMs - 2_000,
    });
    db.upsertRepoItem({
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 22,
      kind: 'issue',
      state: 'open',
      title: 'Repo B secret task',
      html_url: 'https://github.com/owner/repo-b/issues/22',
      labels: ['stage:work', 'P0'],
      stage: 'stage:work',
      priority: 'P0',
      priority_rank: 0,
      updated_at_ms: nowMs - 1_000,
    });

    db.acquireOccupancy({
      memberId: 'worker-a',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 11,
      slot: 'default',
      unit: 'Worker-A',
      ttlMs: 120_000,
      nowMs,
    });
    db.acquireOccupancy({
      memberId: 'worker-b',
      subscriptionId: 'sub:owner__repo-b:worker',
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 22,
      slot: 'default',
      unit: 'Worker-B',
      ttlMs: 120_000,
      nowMs,
    });

    db.claimDispatchEvent({
      eventKey: 'evt-repo-a-11',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 11,
      unit: 'Worker-A',
      nowMs: nowMs - 2_000,
    });
    db.updateDispatchStatus('evt-repo-a-11', 'sent', {}, nowMs - 2_000);
    db.claimDispatchEvent({
      eventKey: 'evt-repo-b-22',
      subscriptionId: 'sub:owner__repo-b:worker',
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 22,
      unit: 'Worker-B',
      nowMs: nowMs - 1_000,
    });
    db.updateDispatchStatus('evt-repo-b-22', 'sent', {}, nowMs - 1_000);

    db.upsertChannelCursor('sub:owner__repo-a:control', 'slack', 'C_REPO_A', {
      cursor: '1700000100.000100',
      lastPollAt: nowMs - 3_000,
      nowMs,
    });
    db.upsertChannelCursor('sub:owner__repo-b:control', 'slack', 'C_REPO_B', {
      cursor: '1700000200.000200',
      lastPollAt: nowMs - 1_000,
      nowMs,
    });

    db.enqueueChannelInbox(
      {
        eventKey: 'inbox-a-1',
        subscriptionId: 'sub:owner__repo-a:control',
        provider: 'slack',
        channelId: 'C_REPO_A',
        messageId: '1700000101.000100',
        senderName: 'Alice',
        textPreview: 'Repo A inquiry',
        prompt: 'prompt-a',
        status: 'pending',
      },
      nowMs - 2_000
    );
    db.enqueueChannelInbox(
      {
        eventKey: 'inbox-b-1',
        subscriptionId: 'sub:owner__repo-b:control',
        provider: 'slack',
        channelId: 'C_REPO_B',
        messageId: '1700000201.000200',
        senderName: 'Bob',
        textPreview: 'Repo B confidential inquiry',
        prompt: 'prompt-b',
        status: 'failed',
      },
      nowMs - 1_000
    );

    db.setKv(
      'channel_runtime_status',
      {
        'acct-a': {
          accountId: 'acct-a',
          provider: 'slack',
          transportMode: 'polling',
          status: 'polling',
          lastPollAt: nowMs - 3_000,
          subscriptionIds: ['sub:owner__repo-a:control', 'sub:owner__repo-b:control'],
        },
        'acct-b': {
          accountId: 'acct-b',
          provider: 'slack',
          transportMode: 'socket',
          status: 'connected',
          lastPollAt: nowMs - 1_000,
          subscriptionIds: ['sub:owner__repo-b:control'],
        },
      },
      nowMs
    );
    db.setKv(
      'sidecar_heartbeat',
      {
        pid: process.pid,
        running: true,
        status: 'ok',
        lastTickAt: nowMs - 1_000,
        syncedRepos: ['owner/repo-a', 'owner/repo-b'],
        activeOccupancies: 2,
        updatedAt: nowMs,
      },
      nowMs
    );
    db.setKv(
      'workspace_context',
      {
        localPath: '/tmp/repo-b',
        repo: 'owner/repo-b',
        hasFactoryConfig: false,
        factoryConfigPath: '',
      },
      nowMs
    );
    db.close();

    // 1. Scoped status --repo owner/repo-a (even when saved workspace_context points to owner/repo-b)
    const scopedStatusRaw = runBin(['status', '--repo', 'owner/repo-a'], {
      dataDir,
      cwd: os.tmpdir(),
    });
    assert.equal(scopedStatusRaw.includes('owner/repo-b'), false, 'Scoped status leaked owner/repo-b');
    assert.equal(scopedStatusRaw.includes('C_REPO_B'), false, 'Scoped status leaked C_REPO_B');
    assert.equal(scopedStatusRaw.includes('acct-b'), false, 'Scoped status leaked acct-b');
    assert.equal(scopedStatusRaw.includes('inbox-b-1'), false, 'Scoped status leaked repo-b inbox');
    assert.equal(scopedStatusRaw.includes('evt-repo-b-22'), false, 'Scoped status leaked repo-b dispatch');

    const scopedStatus = JSON.parse(scopedStatusRaw);
    assert.equal(scopedStatus.repo, 'owner/repo-a');
    assert.equal(scopedStatus.reposCount, 1);
    assert.equal(scopedStatus.subscriptionsCount, 2);
    assert.equal(scopedStatus.activeOccupancies.length, 1);
    assert.equal(scopedStatus.activeOccupancies[0].repo, 'owner/repo-a');
    assert.equal(scopedStatus.recentDispatches.length, 1);
    assert.equal(scopedStatus.recentDispatches[0].repo, 'owner/repo-a');
    assert.deepEqual(Object.keys(scopedStatus.channelRuntimeStatus), ['acct-a']);
    assert.deepEqual(scopedStatus.channelRuntimeStatus['acct-a'].subscriptionIds, [
      'sub:owner__repo-a:control',
    ]);
    assert.equal(scopedStatus.channelInboxSummary.pendingCount, 1);
    assert.equal(scopedStatus.channelInboxSummary.failedCount, 0);
    assert.equal(scopedStatus.channelInboxSummary.items.length, 1);
    assert.equal(scopedStatus.channelInboxSummary.items[0].subscription_id, 'sub:owner__repo-a:control');
    assert.deepEqual(scopedStatus.sidecar.syncedRepos, ['owner/repo-a']);
    assert.equal(scopedStatus.sidecar.activeOccupancies, 1);
    assert.equal(scopedStatus.syncState.repo, 'owner/repo-a');
    assert.equal(Array.isArray(scopedStatus.agentStates), true);
    assert.equal(scopedStatus.agentStates.length, 2);
    assert.equal(scopedStatus.agentStates.every((a) => a.repo === 'owner/repo-a'), true);
    assert.equal(scopedStatus.syncSummary.totalAgentCount, 2);
    assert.equal(scopedStatus.syncSummary.activeAgentCount, 1);

    // 2. Scoped repo list --repo owner/repo-a (retains workspaceContext)
    const scopedRepos = JSON.parse(
      runBin(['repo', 'list', '--repo', 'owner/repo-a'], { dataDir, cwd: os.tmpdir() })
    );
    assert.equal(scopedRepos.workspaceContext?.repo, 'owner/repo-b');
    assert.equal(scopedRepos.repos.length, 1);
    assert.equal(scopedRepos.repos[0].repo, 'owner/repo-a');
    assert.equal(scopedRepos.subscriptions.length, 2);
    assert.equal(scopedRepos.subscriptions.every((s) => s.repo === 'owner/repo-a'), true);

    // 3. Scoped channel list --repo owner/repo-a
    const scopedChannelsRaw = runBin(['channel', 'list', '--repo', 'owner/repo-a'], { dataDir });
    assert.equal(scopedChannelsRaw.includes('owner/repo-b'), false);
    assert.equal(scopedChannelsRaw.includes('acct-b'), false);
    assert.equal(scopedChannelsRaw.includes('C_REPO_B'), false);
    const scopedChannels = JSON.parse(scopedChannelsRaw);
    assert.equal(scopedChannels.accounts.length, 1);
    assert.equal(scopedChannels.accounts[0].id, 'acct-a');
    assert.equal(scopedChannels.controlBindings.length, 1);
    assert.equal(scopedChannels.controlBindings[0].repo, 'owner/repo-a');
    assert.equal(scopedChannels.cursors.length, 1);
    assert.equal(scopedChannels.cursors[0].subscription_id, 'sub:owner__repo-a:control');

    // 4. Unscoped backward compatibility
    const fullStatus = JSON.parse(runBin(['status'], { dataDir }));
    assert.equal(fullStatus.reposCount, 2);
    assert.equal(fullStatus.subscriptionsCount, 4);
    assert.equal(fullStatus.activeOccupancies.length, 2);
    assert.equal(fullStatus.recentDispatches.length, 2);
    assert.equal(Object.keys(fullStatus.channelRuntimeStatus).length, 2);
    assert.equal(fullStatus.channelInboxSummary.pendingCount, 1);
    assert.equal(fullStatus.channelInboxSummary.failedCount, 1);
    assert.equal('agentStates' in fullStatus, false);
    assert.equal('syncSummary' in fullStatus, false);
    assert.equal('syncState' in fullStatus, false);

    const fullRepos = JSON.parse(runBin(['repo', 'list'], { dataDir }));
    assert.equal(fullRepos.repos.length, 2);
    assert.equal(fullRepos.subscriptions.length, 4);

    const fullChannels = JSON.parse(runBin(['channel', 'list'], { dataDir }));
    assert.equal(fullChannels.accounts.length, 2);
    assert.equal(fullChannels.controlBindings.length, 2);
    assert.equal(fullChannels.cursors.length, 2);

    // 5. Invalid --repo throws clear error
    for (const badArgs of [
      ['status', '--repo', 'invalid-slug'],
      ['status', '--repo', ''],
      ['repo', 'list', '--repo', 'onlyowner'],
      ['channel', 'list', '--repo', 'bad'],
    ]) {
      assert.throws(() => runBin(badArgs, { dataDir }), /Invalid repository slug|status 1/i);
    }

    // Also verify runCli rejects invalid --repo with explicit error message
    const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
    try {
      await assert.rejects(() => runCli(['status', '--repo', 'not-a-repo']), /Invalid repository slug/);
      await assert.rejects(() => runCli(['repo', 'list', '--repo', 'bad']), /Invalid repository slug/);
      await assert.rejects(() => runCli(['channel', 'list', '--repo', 'bad']), /Invalid repository slug/);
    } finally {
      closeSharedDb();
      if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
      else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    }

    // 6. Help output includes [--repo <owner/repo>]
    const rootHelp = await runCli([]);
    assert.match(rootHelp.text, /status \[--repo <owner\/repo>\]/);
    assert.match(rootHelp.text, /repo list \[--repo <owner\/repo>\]/);
    assert.match(rootHelp.text, /channel list \[--repo <owner\/repo>\]/);
    const repoHelp = await runCli(['repo', '--help']);
    assert.match(repoHelp.text, /repo list \[--repo <owner\/repo>\]/);
    const channelHelp = await runCli(['channel', '--help']);
    assert.match(channelHelp.text, /channel list \[--repo <owner\/repo>\]/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('opStatus and CLI status report schemaVersion, sidecarPause, unconfirmedDeliveries, and full hostInfo capabilities without leaking secrets', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-diag-'));
  try {
    let cfg = createDefaultConfig();
    cfg.dispatchEnabled = true;
    cfg.repos = [
      {
        id: 'repo:owner/repo-a',
        repo: 'owner/repo-a',
        alias: 'repo-a',
        localPath: '',
        enabled: true,
        factoryConfigPath: 'factory/config.json',
        allowSelfWakeMarkers: true,
      },
      {
        id: 'repo:owner/repo-b',
        repo: 'owner/repo-b',
        alias: 'repo-b',
        localPath: '',
        enabled: true,
        factoryConfigPath: 'factory/config.json',
        allowSelfWakeMarkers: true,
      },
    ];
    cfg = upsertChannelAccount(cfg, {
      id: 'acct-diag',
      provider: 'slack',
      accountId: 'U_BOT',
      botId: 'B_BOT',
      accountName: 'diag-bot',
      scopes: ['channels:read', 'chat:write'],
    }).config;
    saveConfig(cfg, path.join(dataDir, 'config.json'));
    setChannelSecret('acct-diag', { botToken: 'xoxb-mock-diag-secret' }, path.join(dataDir, 'channel-secrets.json'));

    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    assert.equal(db.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    db.claimDispatchEvent({
      eventKey: 'evt-unconfirmed-a1',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 1,
      unit: 'Worker-A',
    });
    db.updateDispatchStatus('evt-unconfirmed-a1', 'unconfirmed', { detail: 'receipt timeout' });
    db.claimDispatchEvent({
      eventKey: 'evt-unconfirmed-b1',
      subscriptionId: 'sub:owner__repo-b:worker',
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 2,
      unit: 'Worker-B',
    });
    db.updateDispatchStatus('evt-unconfirmed-b1', 'unconfirmed', { detail: 'receipt timeout b' });
    db.claimDispatchEvent({
      eventKey: 'evt-unconfirmed-b2',
      subscriptionId: 'sub:owner__repo-b:worker',
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 3,
      unit: 'Worker-B',
    });
    db.updateDispatchStatus('evt-unconfirmed-b2', 'unconfirmed', { detail: 'receipt timeout b2' });
    db.claimDispatchEvent({
      eventKey: 'evt-sent-a2',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 4,
      unit: 'Worker-A',
    });
    db.updateDispatchStatus('evt-sent-a2', 'sent', {});
    db.close();

    fs.writeFileSync(path.join(dataDir, 'sidecar.paused'), '', { mode: 0o600 });

    const globalRaw = runBin(['status'], { dataDir });
    assert.equal(globalRaw.includes('xoxb-mock-diag-secret'), false);
    const globalStatus = JSON.parse(globalRaw);
    assert.equal(globalStatus.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.deepEqual(globalStatus.sidecarPause, { paused: true, lifecyclePaused: false });
    assert.equal(globalStatus.unconfirmedDeliveries, 3);
    assert.deepEqual(globalStatus.unconfirmedDeliveriesSummary, {
      total: 3,
      last24h: 3,
      byHost: { local: 3 },
      byUnit: { 'Worker-A': 1, 'Worker-B': 2 },
      byRuleReason: { other: 3 },
      ageBuckets: { lt1h: 3, h1To24: 0, gt24h: 0 },
      oldestAt: globalStatus.unconfirmedDeliveriesSummary.oldestAt,
      latestAt: globalStatus.unconfirmedDeliveriesSummary.latestAt,
    });
    assert.equal(globalStatus.unconfirmedDeliveriesSummary.oldestAt > 0, true);
    assert.equal(
      globalStatus.unconfirmedDeliveriesSummary.latestAt >= globalStatus.unconfirmedDeliveriesSummary.oldestAt,
      true
    );
    assert.deepEqual(Object.keys(globalStatus.hostInfo?.capabilities || {}).sort(), [
      'dispatchTransport',
      'lifecycleHooks',
      'livenessProbe',
      'receiptProbe',
      'replyRelay',
      'sessionCleanup',
      'sidecarControl',
      'sidecarHost',
      'uiSurface',
    ]);

    fs.writeFileSync(path.join(dataDir, 'sidecar.lifecycle.paused'), '', { mode: 0o600 });
    const scopedRaw = runBin(['status', '--repo', 'owner/repo-a'], { dataDir });
    assert.equal(scopedRaw.includes('xoxb-mock-diag-secret'), false);
    assert.equal(scopedRaw.includes('owner/repo-b'), false);
    const scopedStatus = JSON.parse(scopedRaw);
    assert.equal(scopedStatus.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.deepEqual(scopedStatus.sidecarPause, { paused: true, lifecyclePaused: true });
    assert.equal(scopedStatus.unconfirmedDeliveries, 1);
    assert.deepEqual(scopedStatus.unconfirmedDeliveriesSummary, {
      total: 1,
      last24h: 1,
      byHost: { local: 1 },
      byUnit: { 'Worker-A': 1 },
      byRuleReason: { other: 1 },
      ageBuckets: { lt1h: 1, h1To24: 0, gt24h: 0 },
      oldestAt: scopedStatus.unconfirmedDeliveriesSummary.oldestAt,
      latestAt: scopedStatus.unconfirmedDeliveriesSummary.oldestAt,
    });
    assert.equal(scopedStatus.unconfirmedDeliveriesSummary.oldestAt > 0, true);
    const scopedSummaryJson = JSON.stringify(scopedStatus.unconfirmedDeliveriesSummary);
    for (const forbidden of [
      'owner/repo-b',
      'Worker-B',
      'receipt timeout',
      'evt-unconfirmed',
      'detail',
      'prompt_preview',
      'target_conversation_id',
      'conversation_id',
      'delivery_id',
      'event_key',
      'scope_key',
    ]) {
      assert.equal(scopedSummaryJson.includes(forbidden), false, `scoped summary must not leak ${forbidden}`);
    }
    assert.deepEqual(Object.keys(scopedStatus.hostInfo?.capabilities || {}).sort(), [
      'dispatchTransport',
      'lifecycleHooks',
      'livenessProbe',
      'receiptProbe',
      'replyRelay',
      'sessionCleanup',
      'sidecarControl',
      'sidecarHost',
      'uiSurface',
    ]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ephemeralSessionCleanup config defaults to archive, supports archive/keep/delete, and strictly rejects invalid values', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-cleanup-cfg-'));
  try {
    const def = createDefaultConfig();
    assert.equal(def.ephemeralSessionCleanup, 'archive');

    const cfgPath = path.join(dataDir, 'config.json');
    // Legacy config without key defaults cleanly to 'archive'
    fs.writeFileSync(cfgPath, JSON.stringify({ version: 1, repos: [], subscriptions: [] }), 'utf8');
    assert.equal(loadConfig(cfgPath).ephemeralSessionCleanup, 'archive');

    for (const valid of ['archive', 'keep', 'delete']) {
      const norm = normalizeConfig({ ephemeralSessionCleanup: valid });
      assert.equal(norm.ephemeralSessionCleanup, valid);
    }

    for (const invalid of ['bogus', 'auto', '', null, 123, true]) {
      assert.throws(
        () => normalizeConfig({ ephemeralSessionCleanup: invalid }),
        /Invalid ephemeralSessionCleanup/i
      );
    }

    const updatedDelete = JSON.parse(
      runBin(['config', 'update', '--ephemeral-session-cleanup', 'delete'], { dataDir })
    );
    assert.equal(updatedDelete.ephemeralSessionCleanup, 'delete');
    assert.equal(loadConfig(cfgPath).ephemeralSessionCleanup, 'delete');

    const updatedKeep = JSON.parse(
      runBin(['config', 'update', '--ephemeral-session-cleanup', 'keep'], { dataDir })
    );
    assert.equal(updatedKeep.ephemeralSessionCleanup, 'keep');

    assert.throws(
      () => runBin(['config', 'update', '--ephemeral-session-cleanup', 'invalid-mode'], { dataDir }),
      /Invalid ephemeralSessionCleanup|status 1/i
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI status unconfirmedDeliveriesSummary normalizes mention/custom rule_reason, separates hosts/ages, and isolates repos', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-audit-'));
  try {
    const cfg = createDefaultConfig();
    cfg.repos = [
      { id: 'repo:owner/repo-a', repo: 'owner/repo-a', alias: 'repo-a', localPath: '', enabled: true },
      { id: 'repo:owner/repo-b', repo: 'owner/repo-b', alias: 'repo-b', localPath: '', enabled: true },
    ];
    saveConfig(cfg, path.join(dataDir, 'config.json'));

    const nowMs = Date.now();
    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    db.claimDispatchEvent({
      eventKey: 'evt-audit-a1',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 11,
      unit: 'Worker-A',
      targetHostId: 'codex',
      ruleReason: 'mention:@private_handle',
      promptPreview: 'secret-prompt-preview-a1',
      nowMs: nowMs - 10_000,
    });
    db.updateDispatchStatus('evt-audit-a1', 'unconfirmed', {
      detail: 'secret-detail-a1',
      targetConversationId: 'conv-secret-a1',
      deliveryId: 'deliv-secret-a1',
    }, nowMs - 5_000);

    db.claimDispatchEvent({
      eventKey: 'evt-audit-a2',
      subscriptionId: 'sub:owner__repo-a:control',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 12,
      unit: 'Control',
      targetHostId: 'antigravity',
      ruleReason: 'channel:slack:keyword:custom_matched_reason',
      nowMs: nowMs - 90_000_000,
    });
    db.updateDispatchStatus('evt-audit-a2', 'unconfirmed', {
      claimedHostId: 'deepseek-harness',
      detail: 'secret-detail-a2',
    }, nowMs - 1_000);

    db.claimDispatchEvent({
      eventKey: 'evt-audit-b1',
      subscriptionId: 'sub:owner__repo-b:worker',
      scopeKey: 'github.com|default|owner/repo-b',
      repo: 'owner/repo-b',
      number: 21,
      unit: 'Worker-B',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 5_000,
    });
    db.updateDispatchStatus('evt-audit-b1', 'unconfirmed', { detail: 'secret-detail-b1' }, nowMs - 4_000);
    db.close();

    const scopedRaw = runBin(['status', '--repo', 'owner/repo-a'], { dataDir });
    const scopedStatus = JSON.parse(scopedRaw);
    assert.equal(scopedStatus.unconfirmedDeliveries, 2);
    assert.equal(scopedStatus.unconfirmedDeliveriesSummary.total, 2);
    assert.equal(scopedStatus.unconfirmedDeliveriesSummary.last24h, 1);
    assert.deepEqual(scopedStatus.unconfirmedDeliveriesSummary.ageBuckets, { lt1h: 1, h1To24: 0, gt24h: 1 });
    assert.deepEqual(scopedStatus.unconfirmedDeliveriesSummary.byHost, { codex: 1, 'deepseek-harness': 1 });
    assert.deepEqual(scopedStatus.unconfirmedDeliveriesSummary.byUnit, { Control: 1, 'Worker-A': 1 });
    assert.deepEqual(scopedStatus.unconfirmedDeliveriesSummary.byRuleReason, { mention: 1, other: 1 });

    const summaryStr = JSON.stringify(scopedStatus.unconfirmedDeliveriesSummary);
    for (const secret of [
      'private_handle',
      'custom_matched_reason',
      'secret-prompt-preview-a1',
      'secret-detail-a1',
      'secret-detail-a2',
      'secret-detail-b1',
      'conv-secret-a1',
      'deliv-secret-a1',
      'evt-audit-a1',
      'owner/repo-b',
      'Worker-B',
      'scope_key',
    ]) {
      assert.equal(summaryStr.includes(secret), false, `CLI summary must not leak ${secret}`);
    }

    const globalStatus = JSON.parse(runBin(['status'], { dataDir }));
    assert.equal(globalStatus.unconfirmedDeliveries, 3);
    assert.equal(globalStatus.unconfirmedDeliveriesSummary.total, 3);
    assert.equal(globalStatus.unconfirmedDeliveriesSummary.byHost.local, 1);
    assert.equal(globalStatus.unconfirmedDeliveriesSummary.byRuleReason.stage_enter, 1);

    // Verify __proto__ unit and claimedHostId are preserved through CLI JSON output
    const dbProto = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    dbProto.claimDispatchEvent({
      eventKey: 'evt-audit-a3-proto',
      subscriptionId: 'sub:owner__repo-a:worker',
      scopeKey: 'github.com|default|owner/repo-a',
      repo: 'owner/repo-a',
      number: 13,
      unit: '__proto__',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 2_000,
    });
    dbProto.updateDispatchStatus(
      'evt-audit-a3-proto',
      'unconfirmed',
      { claimedHostId: '__proto__' },
      nowMs - 1_000
    );
    dbProto.close();

    const protoScopedStatus = JSON.parse(runBin(['status', '--repo', 'owner/repo-a'], { dataDir }));
    assert.equal(protoScopedStatus.unconfirmedDeliveries, 3);
    assert.equal(protoScopedStatus.unconfirmedDeliveriesSummary.total, 3);
    assert.equal(
      Object.values(protoScopedStatus.unconfirmedDeliveriesSummary.byHost).reduce((a, b) => a + b, 0),
      3
    );
    assert.equal(
      Object.values(protoScopedStatus.unconfirmedDeliveriesSummary.byUnit).reduce((a, b) => a + b, 0),
      3
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(protoScopedStatus.unconfirmedDeliveriesSummary.byHost, '__proto__')?.value,
      1
    );
    assert.equal(
      Object.getOwnPropertyDescriptor(protoScopedStatus.unconfirmedDeliveriesSummary.byUnit, '__proto__')?.value,
      1
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI status fails closed with fixed sanitized message on structured JSON and multi-word summary errors in global and scoped views', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-audit-err-'));
  try {
    const cfg = createDefaultConfig();
    cfg.repos = [
      { id: 'repo:acme/a', repo: 'acme/a', alias: 'a', localPath: '', enabled: true },
    ];
    saveConfig(cfg, path.join(dataDir, 'config.json'));

    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    const nowMs = Date.now();
    db.claimDispatchEvent({
      eventKey: 'evt-cli-err-1',
      subscriptionId: 'sub:acme__a:worker',
      scopeKey: 'github.com|default|acme/a',
      repo: 'acme/a',
      number: 1,
      unit: 'Worker-A',
      ruleReason: 'stage_enter',
      nowMs: nowMs - 5_000,
    });
    db.updateDispatchStatus('evt-cli-err-1', 'unconfirmed', { detail: 'seed-detail' }, nowMs - 1_000);
    db.close();

    const preloadPath = path.join(dataDir, 'preload-throw.mjs');
    const dbModuleUrl = pathToFileURL(path.join(PROJECT_ROOT, 'src', 'shared', 'db.mjs')).href;
    fs.writeFileSync(
      preloadPath,
      [
        `import { DispatchDb } from ${JSON.stringify(dbModuleUrl)};`,
        `DispatchDb.prototype.summarizeUnconfirmedDeliveries = function () {`,
        `  const err = new Error(process.env.GTD_TEST_AUDIT_ERR_MSG || 'error');`,
        `  if (process.env.GTD_TEST_AUDIT_ERR_CODE) err.code = process.env.GTD_TEST_AUDIT_ERR_CODE;`,
        `  throw err;`,
        `};`,
      ].join('\n'),
      'utf8'
    );
    const preloadUrl = pathToFileURL(preloadPath).href;

    const cases = [
      {
        label: 'structured JSON message',
        errMsg: JSON.stringify({
          detail: 'marker-detail',
          prompt_preview: 'marker-prompt',
          event_key: 'marker-event',
        }),
        errCode: 'SQLITE_CORRUPT',
        expectedPayload: {
          ok: false,
          code: 'SQLITE_CORRUPT',
          error: 'Failed to read unconfirmedDeliveriesSummary (SQLITE_CORRUPT)',
        },
        forbidden: [
          'marker-detail',
          'marker-prompt',
          'marker-event',
          'prompt_preview',
          'event_key',
          'detail',
        ],
      },
      {
        label: 'multi-word detail message',
        errMsg: 'detail=test message marker-end',
        errCode: 'SQLITE_CORRUPT',
        expectedPayload: {
          ok: false,
          code: 'SQLITE_CORRUPT',
          error: 'Failed to read unconfirmedDeliveriesSummary (SQLITE_CORRUPT)',
        },
        forbidden: ['detail', 'test message marker-end', 'marker-end'],
      },
      {
        label: 'non-allowlisted error code',
        errMsg: 'detail=test message marker-end',
        errCode: 'SECRET_CODE_LEAK',
        expectedPayload: {
          ok: false,
          error: 'Failed to read unconfirmedDeliveriesSummary',
        },
        forbidden: ['SECRET_CODE_LEAK', 'detail', 'test message marker-end', 'marker-end'],
      },
    ];

    for (const tc of cases) {
      for (const args of [['status'], ['status', '--repo', 'acme/a']]) {
        const res = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', preloadUrl, BIN_PATH, ...args], {
          cwd: PROJECT_ROOT,
          env: buildCleanBinEnv(dataDir, {
            GTD_TEST_AUDIT_ERR_MSG: tc.errMsg,
            GTD_TEST_AUDIT_ERR_CODE: tc.errCode,
          }),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        assert.equal(res.status, 1, `${tc.label} (${args.join(' ')}) must exit 1`);
        assert.equal(res.stdout.trim(), '', `${tc.label} (${args.join(' ')}) stdout must be empty`);
        const parsedErr = JSON.parse(res.stderr);
        assert.deepEqual(parsedErr, tc.expectedPayload, `${tc.label} (${args.join(' ')}) stderr mismatch`);
        const combined = `${res.stdout}\n${res.stderr}`;
        for (const marker of tc.forbidden) {
          assert.equal(
            combined.includes(marker),
            false,
            `${tc.label} (${args.join(' ')}) must not echo ${marker}`
          );
        }
      }
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI sessions cleanup scans ephemeral dispatch_log entries, excludes bound/active sessions, guards dry-run, and executes archive/delete/unsupported', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-sessions-cleanup-'));
  const lsRequests = [];
  const mockLs = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      lsRequests.push({ url: req.url, body: parsed });
      if (
        req.url === '/product.v1.ConversationService/UpdateConversation' ||
        req.url === '/product.v1.ConversationService/DeleteConversation'
      ) {
        if (parsed.conversationId === 'conv-ephem-gone') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const addr = mockLs.address();
  const lsAddress = `127.0.0.1:${addr.port}`;

  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  closeSharedDb();
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;

  try {
    const cfgPath = path.join(dataDir, 'config.json');
    let cfg = createDefaultConfig();
    cfg.ephemeralSessionCleanup = 'delete'; // Verify CLI still defaults to archive unless --mode delete is explicit
    cfg.repos = [
      { id: 'repo:acme/alpha', repo: 'acme/alpha', alias: 'alpha', localPath: '', enabled: true },
      { id: 'repo:acme/beta', repo: 'acme/beta', alias: 'beta', localPath: '', enabled: true },
    ];
    cfg.subscriptions = [
      {
        id: 'sub:acme__alpha:control',
        repo: 'acme/alpha',
        name: 'Control',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        conversationId: 'conv-bound-control',
      },
      {
        id: 'sub:acme__alpha:judge',
        repo: 'acme/alpha',
        name: 'Judge',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        conversationId: 'conv-bound-per-role',
      },
      {
        id: 'sub:acme__alpha:pool',
        repo: 'acme/alpha',
        name: 'Pool',
        unit: 'Worker-Pool',
        role: 'worker',
        routeMode: 'pool',
        poolMembers: [
          { memberId: 'worker-a', unit: 'Worker-A', windowMode: 'bound', conversationId: 'conv-bound-pool' },
          { memberId: 'worker-b', unit: 'Worker-B', windowMode: 'ephemeral', conversationId: '' },
        ],
      },
    ];
    saveConfig(cfg, cfgPath);

    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    const nowMs = Date.now();
    // 1. Eligible ephemeral sessions in acme/alpha
    db.claimDispatchEvent({
      eventKey: 'evt-ephem-1',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 10,
      unit: 'Worker-B',
      slot: 'default',
      routeMode: 'ephemeral',
      nowMs: nowMs - 60_000,
    });
    db.updateDispatchStatus('evt-ephem-1', 'sent', { targetConversationId: 'conv-ephem-alpha-1' }, nowMs - 60_000);

    // Duplicate dispatch_log row for same conversationId -> deduplicated
    db.claimDispatchEvent({
      eventKey: 'evt-ephem-1b',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 10,
      unit: 'Worker-B',
      slot: 'default',
      routeMode: 'ephemeral',
      nowMs: nowMs - 55_000,
    });
    db.updateDispatchStatus('evt-ephem-1b', 'sent', { targetConversationId: 'conv-ephem-alpha-1' }, nowMs - 55_000);

    // Already-deleted 404 ephemeral session in acme/alpha
    db.claimDispatchEvent({
      eventKey: 'evt-ephem-gone',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 11,
      unit: 'Worker-B',
      slot: 'default',
      routeMode: 'ephemeral',
      nowMs: nowMs - 50_000,
    });
    db.updateDispatchStatus('evt-ephem-gone', 'sent', { targetConversationId: 'conv-ephem-gone' }, nowMs - 50_000);

    // 2. Ephemeral session in acme/beta
    db.claimDispatchEvent({
      eventKey: 'evt-ephem-beta',
      subscriptionId: 'sub:acme__beta:worker',
      scopeKey: 'github.com|default|acme/beta',
      repo: 'acme/beta',
      number: 20,
      unit: 'Worker-A',
      slot: 'default',
      routeMode: 'ephemeral',
      nowMs: nowMs - 40_000,
    });
    db.updateDispatchStatus('evt-ephem-beta', 'sent', { targetConversationId: 'conv-ephem-beta-1' }, nowMs - 40_000);

    // 3. Protected: active occupancy ephemeral session
    db.claimDispatchEvent({
      eventKey: 'evt-ephem-occ',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 12,
      unit: 'Worker-B',
      slot: 'default',
      routeMode: 'ephemeral',
      nowMs: nowMs - 10_000,
    });
    db.updateDispatchStatus('evt-ephem-occ', 'sent', { targetConversationId: 'conv-ephem-active-occ' }, nowMs - 10_000);
    db.acquireOccupancy({
      memberId: 'worker-b',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 12,
      slot: 'default',
      conversationId: 'conv-ephem-active-occ',
      unit: 'Worker-B',
      ttlMs: 30 * 60_000,
      nowMs,
    });

    // 4. Protected: bound sessions (Control, per-role, pool) & non-ephemeral logs
    db.claimDispatchEvent({
      eventKey: 'evt-bound-ctrl',
      subscriptionId: 'sub:acme__alpha:control',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 1,
      unit: 'Control',
      routeMode: 'per-role',
      nowMs,
    });
    db.updateDispatchStatus('evt-bound-ctrl', 'sent', { targetConversationId: 'conv-bound-control' }, nowMs);
    db.claimDispatchEvent({
      eventKey: 'evt-bound-pool-logged-ephem',
      subscriptionId: 'sub:acme__alpha:pool',
      scopeKey: 'github.com|default|acme/alpha',
      repo: 'acme/alpha',
      number: 2,
      unit: 'Worker-A',
      routeMode: 'ephemeral',
      nowMs,
    });
    db.updateDispatchStatus('evt-bound-pool-logged-ephem', 'sent', { targetConversationId: 'conv-bound-pool' }, nowMs);
    db.close();

    const agyEnv = {
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'cli-csrf-1',
    };

    // --dry-run must NOT call archive/delete and must exclude all bound & active-occupancy sessions
    const dryRes = await runCli(['sessions', 'cleanup', '--dry-run'], { env: agyEnv, configPath: cfgPath });
    assert.equal(dryRes.data.ok, true);
    assert.equal(dryRes.data.dryRun, true);
    assert.equal(dryRes.data.mode, 'archive');
    assert.equal(lsRequests.length, 0);
    const dryIds = dryRes.data.candidates.map((c) => c.conversationId).sort();
    assert.deepEqual(dryIds, ['conv-ephem-alpha-1', 'conv-ephem-beta-1', 'conv-ephem-gone']);
    assert.equal(dryIds.includes('conv-bound-control'), false);
    assert.equal(dryIds.includes('conv-bound-per-role'), false);
    assert.equal(dryIds.includes('conv-bound-pool'), false);
    assert.equal(dryIds.includes('conv-ephem-active-occ'), false);

    // --repo scoping + default archive (even though config ephemeralSessionCleanup === 'delete')
    const archRes = await runCli(['sessions', 'cleanup', '--repo', 'acme/alpha'], { env: agyEnv, configPath: cfgPath });
    assert.equal(archRes.data.ok, true);
    assert.equal(archRes.data.mode, 'archive');
    assert.equal(archRes.data.cleanedCount, 1);
    assert.equal(archRes.data.notFoundCount, 1);
    assert.equal(
      lsRequests.every((r) => r.url === '/product.v1.ConversationService/UpdateConversation'),
      true
    );
    assert.deepEqual(
      lsRequests.map((r) => r.body.conversationId).sort(),
      ['conv-ephem-alpha-1', 'conv-ephem-gone']
    );

    // Explicit --mode delete calls DeleteConversation
    lsRequests.length = 0;
    const delRes = await runCli(['sessions', 'cleanup', '--repo', 'acme/beta', '--mode', 'delete'], {
      env: agyEnv,
      configPath: cfgPath,
    });
    assert.equal(delRes.data.ok, true);
    assert.equal(delRes.data.mode, 'delete');
    assert.equal(delRes.data.cleanedCount, 1);
    assert.equal(lsRequests.length, 1);
    assert.equal(lsRequests[0].url, '/product.v1.ConversationService/DeleteConversation');
    assert.equal(lsRequests[0].body.conversationId, 'conv-ephem-beta-1');

    // DeepSeek Harness reports unsupported honestly
    const dshRes = await runCli(['sessions', 'cleanup', '--repo', 'acme/beta'], {
      env: { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir, GTD_HOST_ID: 'deepseek-harness' },
      configPath: cfgPath,
    });
    assert.equal(dshRes.data.ok, false);
    assert.equal(dshRes.data.unsupportedCount, 1);
    assert.equal(dshRes.data.results[0].status, 'unsupported');

    // Invalid --mode rejected
    await assert.rejects(
      () => runCli(['sessions', 'cleanup', '--mode', 'keep'], { env: agyEnv, configPath: cfgPath }),
      /Invalid cleanup mode/i
    );
    await assert.rejects(
      () => runCli(['sessions', 'cleanup', '--mode', ''], { env: agyEnv, configPath: cfgPath }),
      /Invalid cleanup mode/i
    );
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    await new Promise((resolve) => mockLs.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
