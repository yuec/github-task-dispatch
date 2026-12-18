import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS, runCli } from '../src/cli/run-cli.mjs';
import { setChannelSecret } from '../src/shared/channels/index.mjs';
import { createDefaultConfig, loadConfig, saveConfig, upsertChannelAccount } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { getDataDir } from '../src/shared/paths.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

function runBin(args, { dataDir, env = {}, cwd = PROJECT_ROOT } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of [
    'ANTIGRAVITY_CONVERSATION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'GTD_CONVERSATION_ID',
    'MCP_CONVERSATION_ID',
    'GTD_HOST',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) {
      delete cleanEnv[key];
    }
  }
  const stdout = execFileSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: {
      ...cleanEnv,
      ...(dataDir ? { GITHUB_TASK_DISPATCH_DATA_DIR: dataDir } : {}),
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return stdout;
}

test('getDataDir prefers explicit env, then Antigravity plugin_data when present, then legacy plugin-data', () => {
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

    // Without antigravity parent or existing data, falls back to legacyDir
    assert.equal(getDataDir({ homeDir: home, env: {} }), legacyDir);

    // When legacy has existing config and agy does not exist, keeps legacyDir
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{}');
    assert.equal(getDataDir({ homeDir: home, env: {} }), legacyDir);

    // When antigravity dir has data, it takes precedence over legacy
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'dispatch.db'), '');
    assert.equal(getDataDir({ homeDir: home, env: {} }), agyDir);

    // Own PLUGIN_DATA matching github-task-dispatch is honored
    const ownPluginData = path.join(home, 'custom', 'github-task-dispatch');
    assert.equal(
      getDataDir({ homeDir: home, env: { PLUGIN_DATA: ownPluginData } }),
      ownPluginData
    );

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

test('CLI covers repo, config, factory preset, role, window, task, channel, and status workflows', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-cli-e2e-'));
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

    const codexBindRes = JSON.parse(
      runBin(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder'], {
        dataDir,
        env: { CODEX_THREAD_ID: 'codex-thread-cli-2' },
      })
    );
    assert.equal(codexBindRes.conversationId, 'codex-thread-cli-2');
    assert.equal(codexBindRes.host, 'codex');
    assert.equal(codexBindRes.windowMode, 'per-role');

    const ephRes = JSON.parse(
      runBin(['window', 'bind', '--sub', 'sub:acme__cli-repo:coder', '--mode', 'ephemeral'], {
        dataDir,
      })
    );
    assert.equal(ephRes.windowMode, 'ephemeral');
    assert.equal(ephRes.conversationId, '');

    // 5. Seed task + occupancy + channel account/history for task & channel commands
    const db = new DispatchDb(path.join(dataDir, 'dispatch.db'));
    db.upsertRepoItem({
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

    const statusRes = JSON.parse(runBin(['status'], { dataDir }));
    assert.equal(statusRes.reposCount, 1);
    assert.equal(statusRes.dispatchEnabled, true);

    const removeRoleRes = JSON.parse(
      runBin(['role', 'remove', '--sub', 'sub:acme__cli-repo:triage'], { dataDir })
    );
    assert.equal(removeRoleRes.removed, true);

    const removeRepoRes = JSON.parse(runBin(['repo', 'remove', '--repo', 'acme/cli-repo'], { dataDir }));
    assert.equal(removeRepoRes.removed, true);
    assert.equal(CLI_COMMANDS.length, 25);
    assert.equal(CLI_COMMANDS.includes('factory sync-labels'), true);
    assert.equal(CLI_COMMANDS.includes('factory label-workflow-template'), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
