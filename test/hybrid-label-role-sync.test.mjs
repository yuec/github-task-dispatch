import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { normalizeConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import {
  STANDARD_FACTORY_LABELS,
  renderFactoryLabelsSyncWorkflowYaml,
  syncMissingRepoLabels,
} from '../src/shared/factory-init.mjs';
import {
  collectDesiredLabelsForRepo,
  computeFactoryConfigHash,
  inferDefaultLabelSpec,
  parseFactoryConfigToSubscriptions,
} from '../src/shared/factory-protocol.mjs';
import {
  checkFactoryConfigDrift,
  listRepoLabels,
} from '../src/shared/github-sync.mjs';
import {
  opFactoryLabelWorkflowTemplate,
  opImportFactory,
  opSyncLabels,
} from '../src/shared/operations.mjs';
import { importFactoryConfig, recordFactoryConfigSyncBaseline } from '../src/shared/workspace.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

function makeTempEnv(prefix = 'gtd-hybrid-sync-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  return {
    dir,
    dbPath,
    cfgPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeGhBin(binDir, logPath, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
${scriptBody}
`,
    { mode: 0o755 }
  );
  return binPath;
}

function startMcpStdioClient({ dataDir, extraEnv = {} }) {
  const serverPath = path.join(PROJECT_ROOT, 'src', 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_SKIP_BROWSER_OPEN: '1',
      GITHUB_TASK_DISPATCH_DISABLE_OSASCRIPT: '1',
      ...extraEnv,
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
      const t = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const init = async () => {
    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'hybrid-sync-test', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  };

  const close = async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('close', resolve));
  };

  return { rpc, init, close };
}

test('collectDesiredLabelsForRepo and inferDefaultLabelSpec merge metadata with prefix defaults and case-insensitive dedup', () => {
  const customSpec = inferDefaultLabelSpec({ name: 'stage:security', color: '#ff00aa', description: 'Sec stage' });
  assert.equal(customSpec.color, 'FF00AA');
  assert.equal(customSpec.description, 'Sec stage');

  const stageFallback = inferDefaultLabelSpec('stage:release');
  assert.equal(stageFallback.color, '0EA5E9');
  assert.equal(stageFallback.description, 'Factory custom stage label');

  const desired = collectDesiredLabelsForRepo({
    includeStandard: false,
    factoryConfig: {
      labels: [
        { name: 'stage:security', color: 'DC2626', description: 'Security audit gate' },
        'custom:flag',
      ],
      stages: ['stage:work', 'STAGE:SECURITY'],
      customRoles: [
        {
          id: 'Security',
          unit: 'Security',
          rules: {
            allLabels: ['stage:security'],
            anyLabels: ['risk:high'],
            excludeLabels: ['stage:blocked'],
          },
        },
        {
          id: 'DisabledRole',
          unit: 'DisabledRole',
          enabled: false,
          rules: { allLabels: ['stage:disabled-only'] },
        },
      ],
    },
    subscriptions: [
      {
        enabled: true,
        rules: {
          allLabels: ['need:design'],
          anyLabels: ['P0'],
          excludeLabels: ['叫停'],
        },
      },
      {
        enabled: false,
        rules: { allLabels: ['ignored:disabled-sub'] },
      },
    ],
  });

  const names = desired.map((l) => l.name);
  assert.equal(names.includes('stage:security'), true);
  assert.equal(names.filter((n) => n.toLowerCase() === 'stage:security').length, 1);
  assert.equal(names.includes('stage:work'), true);
  assert.equal(names.includes('custom:flag'), true);
  assert.equal(names.includes('risk:high'), true);
  assert.equal(names.includes('need:design'), true);
  assert.equal(names.includes('P0'), true);
  assert.equal(names.includes('stage:disabled-only'), false);
  assert.equal(names.includes('ignored:disabled-sub'), false);

  const sec = desired.find((l) => l.name === 'stage:security');
  assert.equal(sec.color, 'DC2626');
  assert.equal(sec.description, 'Security audit gate');

  const p0 = desired.find((l) => l.name === 'P0');
  assert.equal(p0.color, 'B91C1C');
});

test('listRepoLabels paginates and syncMissingRepoLabels is strictly additive without --force', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    name: `existing-${i}`,
    color: 'ededed',
    description: '',
  }));
  page1[0] = { name: 'STAGE:WORK', color: '112233', description: 'Team custom color' };
  const page2 = [{ name: 'bug', color: 'd73a4a', description: 'Existing bug label' }];

  const calls = [];
  const mockExec = async (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === 'api' && args[1].includes('&page=1')) {
      return { stdout: JSON.stringify(page1), stderr: '' };
    }
    if (args[0] === 'api' && args[1].includes('&page=2')) {
      return { stdout: JSON.stringify(page2), stderr: '' };
    }
    if (args[0] === 'label' && args[1] === 'create') {
      assert.equal(args.includes('--force'), false, 'Additive sync must NEVER pass --force');
      if (args[2] === 'race:already') {
        const err = new Error('could not create label "race:already": already exists');
        err.stderr = 'could not create label "race:already": already exists';
        throw err;
      }
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected gh invocation: ${JSON.stringify(args)}`);
  };

  const listed = await listRepoLabels('acme/hybrid', { execFn: mockExec });
  assert.equal(listed.length, 101);

  const dry = await syncMissingRepoLabels('acme/hybrid', {
    labels: ['stage:work', 'stage:security', 'BUG'],
    dryRun: true,
    execFn: mockExec,
  });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.skippedExisting, ['stage:work', 'BUG']);
  assert.deepEqual(dry.missingLabels.map((l) => l.name), ['stage:security']);
  assert.equal(calls.some((c) => c.args[0] === 'label'), false);

  const applied = await syncMissingRepoLabels('acme/hybrid', {
    labels: ['stage:work', 'stage:security', 'need:design', 'race:already'],
    dryRun: false,
    execFn: mockExec,
  });
  assert.equal(applied.syncedCount, 2);
  assert.equal(applied.failedCount, 0);
  assert.deepEqual(applied.created.sort(), ['need:design', 'stage:security']);
  assert.equal(applied.skippedExisting.includes('stage:work'), true);
  assert.equal(applied.skippedExisting.includes('race:already'), true);

  const createCalls = calls.filter((c) => c.args[0] === 'label' && c.args[1] === 'create');
  assert.equal(
    createCalls.some((c) => c.args[2].toLowerCase() === 'stage:work'),
    false,
    'Existing stage:work label must never be overwritten'
  );
});

test('parseFactoryConfigToSubscriptions parses customRoles, preserves bindings on re-import, and emits configHash', () => {
  const docA = {
    version: '3.0.0',
    repo: 'acme/hybrid',
    units: {
      control: { id: 'Control', github: 'alice' },
      planner: { id: 'Planner', github: 'alice' },
      sensor: { id: 'Sensor', github: 'alice' },
      workers: [{ id: 'Worker-A', github: 'alice', modelFamily: 'gemini' }],
      judges: [{ id: 'Judge', github: 'alice', modelFamily: 'claude' }],
      customRoles: [
        {
          id: 'ReleaseGuard',
          unit: 'ReleaseGuard',
          name: 'Release Guard',
          routeMode: 'per-role',
          rules: {
            itemKinds: ['pr'],
            allLabels: ['stage:release'],
            excludeLabels: ['stage:blocked'],
          },
        },
      ],
    },
    customRoles: [
      {
        id: 'SecurityAudit',
        unit: 'SecurityAudit',
        name: 'Security Auditor',
        routeMode: 'pool',
        poolMembers: [{ memberId: 'sec-1', unit: 'Sec-1', windowMode: 'bound' }],
        rules: {
          itemKinds: ['issue', 'pr'],
          anyLabels: ['stage:security', 'risk:high'],
        },
      },
    ],
    labels: [{ name: 'stage:security', color: 'DC2626', description: 'Security gate' }],
  };

  // Reordered keys must yield the exact same deterministic configHash
  const docB = {
    labels: docA.labels,
    customRoles: docA.customRoles,
    units: docA.units,
    repo: docA.repo,
    version: docA.version,
  };
  assert.equal(computeFactoryConfigHash(docA), computeFactoryConfigHash(docB));

  const first = parseFactoryConfigToSubscriptions(docA, { repo: 'acme/hybrid' });
  assert.equal(first.customRoleCount, 2);
  assert.equal(first.subscriptions.length, 7);
  const secRole = first.subscriptions.find((s) => s.unit === 'SecurityAudit');
  const relRole = first.subscriptions.find((s) => s.unit === 'ReleaseGuard');
  assert.ok(secRole && secRole.id.startsWith('sub:acme__hybrid:custom-'));
  assert.ok(relRole && relRole.id.startsWith('sub:acme__hybrid:custom-'));
  assert.equal(secRole.role, 'custom');
  assert.deepEqual(relRole.rules.itemKinds, ['pr']);
  assert.equal(first.declaredLabels.some((l) => l.name === 'stage:security'), true);
  assert.equal(first.declaredLabels.some((l) => l.name === 'stage:release'), true);

  // Simulate user binding windows on both custom roles + control channel
  relRole.conversationId = 'conv-release-bound';
  secRole.poolMembers[0].conversationId = 'conv-sec-member-1';
  secRole.poolMembers[0].windowMode = 'bound';

  const reimported = parseFactoryConfigToSubscriptions(docA, {
    repo: 'acme/hybrid',
    existingSubscriptions: first.subscriptions,
  });
  const relAfter = reimported.subscriptions.find((s) => s.id === relRole.id);
  const secAfter = reimported.subscriptions.find((s) => s.id === secRole.id);
  assert.equal(relAfter.conversationId, 'conv-release-bound');
  assert.equal(secAfter.poolMembers[0].conversationId, 'conv-sec-member-1');
  assert.equal(secAfter.poolMembers[0].windowMode, 'bound');
});

test('opSyncLabels, opImportFactory, checkFactoryConfigDrift, and workflow template operate cohesively', async () => {
  const env = makeTempEnv('gtd-hybrid-ops-');
  const repoDir = path.join(env.dir, 'repo');
  const db = new DispatchDb(env.dbPath);

  try {
    fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/hybrid.git'], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    const factoryV1 = {
      version: '3.0.0',
      repo: 'acme/hybrid',
      units: {
        control: { id: 'Control', github: 'alice' },
        workers: [{ id: 'Worker-A', github: 'alice' }],
      },
      customRoles: [
        {
          id: 'Security',
          unit: 'Security',
          rules: { allLabels: ['stage:security'] },
        },
      ],
    };
    fs.writeFileSync(path.join(repoDir, 'factory', 'config.json'), JSON.stringify(factoryV1, null, 2));

    // Zero baseline before import -> checkFactoryConfigDrift makes zero gh calls
    let ghCalledBeforeBaseline = false;
    const preDrift = await checkFactoryConfigDrift(db, { repo: 'acme/hybrid' }, {
      execFn: async () => {
        ghCalledBeforeBaseline = true;
        return { stdout: '{}', stderr: '' };
      },
    });
    assert.equal(preDrift.checked, false);
    assert.equal(preDrift.hasUpdate, false);
    assert.equal(ghCalledBeforeBaseline, false);

    // Import v1 with mock failing gh -> non-fatal labelSyncWarning, baseline still recorded
    const importedV1 = await opImportFactory(db, normalizeConfig({}), {
      localPath: repoDir,
      repo: 'acme/hybrid',
      syncMissingLabels: true,
      configPath: env.cfgPath,
      execFn: async () => {
        throw new Error('offline gh');
      },
    });
    assert.equal(importedV1.applied, true);
    assert.equal(importedV1.customRoleCount, 1);
    assert.match(importedV1.labelSyncWarning, /offline gh/);

    // Same file -> no drift
    const driftSame = await checkFactoryConfigDrift(db, importedV1.repo);
    assert.equal(driftSame.checked, true);
    assert.equal(driftSame.hasUpdate, false);

    // Edit factory/config.json to add a second custom role -> drift detected
    const factoryV2 = {
      ...factoryV1,
      customRoles: [
        ...factoryV1.customRoles,
        { id: 'Perf', unit: 'Perf', rules: { allLabels: ['stage:perf'] } },
      ],
    };
    fs.writeFileSync(path.join(repoDir, 'factory', 'config.json'), JSON.stringify(factoryV2, null, 2));
    const driftUpdated = await checkFactoryConfigDrift(db, importedV1.repo);
    assert.equal(driftUpdated.checked, true);
    assert.equal(driftUpdated.hasUpdate, true);

    // opSyncLabels merges factory/config.json + enabled subscriptions + extra labels additively
    const createdLabels = [];
    const syncRes = await opSyncLabels(db, importedV1.config, {
      repo: 'acme/hybrid',
      labels: ['need:design'],
      configPath: env.cfgPath,
      execFn: async (_bin, args) => {
        if (args[0] === 'api' && args[1].includes('/labels')) {
          return { stdout: JSON.stringify([{ name: 'stage:work', color: '10B981', description: '' }]), stderr: '' };
        }
        if (args[0] === 'label' && args[1] === 'create') {
          createdLabels.push(args[2]);
          return { stdout: '', stderr: '' };
        }
        throw new Error(`Unexpected gh args: ${JSON.stringify(args)}`);
      },
    });
    assert.equal(syncRes.skippedExisting.includes('stage:work'), true);
    assert.equal(createdLabels.includes('stage:security'), true);
    assert.equal(createdLabels.includes('stage:perf'), true);
    assert.equal(createdLabels.includes('need:design'), true);
    assert.equal(createdLabels.includes('stage:work'), false);

    // Re-import v2 clears drift
    const importedV2 = await opImportFactory(db, importedV1.config, {
      localPath: repoDir,
      repo: 'acme/hybrid',
      syncMissingLabels: true,
      configPath: env.cfgPath,
      execFn: async (_bin, args) => {
        if (args[0] === 'api') return { stdout: '[]', stderr: '' };
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(importedV2.customRoleCount, 2);
    const driftCleared = await checkFactoryConfigDrift(db, importedV2.repo);
    assert.equal(driftCleared.hasUpdate, false);

    // Workflow template check (strictly additive & zero U+00B7)
    const tpl = opFactoryLabelWorkflowTemplate({ factoryConfigPath: 'factory/config.json' });
    assert.equal(tpl.path, '.github/workflows/factory-labels-sync.yml');
    assert.equal(tpl.yaml.includes('"label", "create"'), true);
    assert.equal(tpl.yaml.includes('--force'), false);
    assert.equal(tpl.yaml.includes('\u00b7'), false);
    assert.equal(renderFactoryLabelsSyncWorkflowYaml().includes('actions/checkout@v4'), true);
  } finally {
    db.close();
    env.cleanup();
  }
});

test('MCP stdio exposes hybrid label/role sync via ui_action while keeping strictly 4 MCP tools <= 30 chars', async () => {
  const env = makeTempEnv('gtd-hybrid-mcp-');
  const ghLogPath = path.join(env.dir, 'gh-calls.log');
  const repoDir = path.join(env.dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/mcp-hybrid.git'], {
    cwd: repoDir,
    stdio: 'ignore',
  });

  const ghBin = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    ghLogPath,
    `
const joined = args.join(' ');
if (args[0] === 'api' && args[1] === 'user') {
  console.log(JSON.stringify({ login: 'octo', name: 'Octo' }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/labels')) {
  console.log(JSON.stringify([{ name: 'stage:existing', color: '0ea5e9', description: 'Existing' }]));
  process.exit(0);
}
if (args[0] === 'label' && args[1] === 'create') {
  console.log('');
  process.exit(0);
}
console.log('[]');
`
  );

  const factoryDoc = {
    version: '3.0.0',
    repo: 'acme/mcp-hybrid',
    units: {
      control: { id: 'Control', github: 'octo' },
      workers: [{ id: 'Worker-A', github: 'octo' }],
    },
    customRoles: [
      { id: 'TriageBot', unit: 'TriageBot', rules: { allLabels: ['stage:triage-custom'] } },
    ],
  };
  fs.writeFileSync(path.join(repoDir, 'factory', 'config.json'), JSON.stringify(factoryDoc, null, 2));

  saveConfig(
    normalizeConfig({
      repos: [{ repo: 'acme/mcp-hybrid', alias: 'mcp-hybrid', localPath: repoDir, enabled: true }],
      subscriptions: [],
    }),
    env.cfgPath
  );

  const db = new DispatchDb(env.dbPath);
  recordFactoryConfigSyncBaseline(db, 'acme/mcp-hybrid', {
    configHash: 'older-hash-to-trigger-drift',
    source: 'remote',
  });
  // Set hasUpdate directly to test dismissal in ui_get_state -> ui_dismiss_factory_drift -> ui_import_factory
  const st = db.getKv('factory_config_sync', {});
  st['github.com|default|acme/mcp-hybrid'].latestHash = 'newer-hash-123';
  st['github.com|default|acme/mcp-hybrid'].hasUpdate = true;
  db.setKv('factory_config_sync', st, Date.now());
  db.close();

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: {
      ANTIGRAVITY_CONVERSATION_ID: 'conv-hybrid-mcp',
      GITHUB_TASK_DISPATCH_GH_BIN: ghBin,
    },
  });

  try {
    await client.init();

    // 1. tools/list strictly 5 tools <= 30 chars
    const toolsRes = await client.rpc(2, 'tools/list', {});
    const toolNames = (toolsRes.result?.tools || []).map((t) => t.name);
    assert.deepEqual(
      [...toolNames].sort(),
      ['open_task_dispatch', 'ui_action', 'ui_channel_action', 'ui_get_state', 'window_handshake']
    );
    for (const n of toolNames) {
      assert.ok(n.length <= 30, `Tool name too long: ${n}`);
    }

    // 2. ui_get_state surfaces factoryConfigDrift
    const initState = await client.rpc(3, 'tools/call', {
      name: 'ui_get_state',
      arguments: {},
    });
    const mcpScopeKey = 'github.com|default|acme/mcp-hybrid';
    assert.equal(
      initState.result?.structuredContent?.factoryConfigDrift?.[mcpScopeKey]?.hasUpdate,
      true
    );

    // 3. ui_list_repo_labels returns existing repo labels
    const listRes = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_list_repo_labels',
        params: { repo: 'acme/mcp-hybrid' },
      },
    });
    assert.equal(listRes.result?.structuredContent?.labels?.[0]?.name, 'stage:existing');

    // 4. ui_save_subscription auto-creates ONLY missing label (skips stage:existing)
    const saveSubRes = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_save_subscription',
        params: {
          subscription: {
            repo: 'acme/mcp-hybrid',
            unit: 'CustomSec',
            role: 'custom',
            rules: {
              allLabels: ['stage:existing', 'stage:brand-new'],
            },
          },
          syncMissingLabels: true,
        },
      },
    });
    const savePayload = saveSubRes.result?.structuredContent;
    assert.deepEqual(savePayload?.labelSyncResult?.created, ['stage:brand-new']);
    assert.deepEqual(savePayload?.labelSyncResult?.skippedExisting, ['stage:existing']);

    // 5. ui_dismiss_factory_drift hides banner cleanly
    const dismissRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_dismiss_factory_drift',
        params: { repo: 'acme/mcp-hybrid', hash: 'newer-hash-123' },
      },
    });
    assert.equal(
      dismissRes.result?.structuredContent?.state?.factoryConfigDrift?.[mcpScopeKey]?.hasUpdate,
      false
    );

    // 6. ui_import_factory imports customRoles + additively creates stage:triage-custom + resets drift
    const importRes = await client.rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_import_factory',
        params: { repo: 'acme/mcp-hybrid', localPath: repoDir, syncMissingLabels: true },
      },
    });
    const importPayload = importRes.result?.structuredContent;
    assert.equal(importPayload?.importResult?.customRoleCount, 1);
    assert.equal(importPayload?.labelSyncResult?.created?.includes('stage:triage-custom'), true);
    assert.equal(
      importPayload?.state?.factoryConfigDrift?.[mcpScopeKey]?.hasUpdate,
      false
    );

    // 7. ui_sync_repo_labels & ui_get_label_workflow_template
    const syncLabelsRes = await client.rpc(8, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_sync_repo_labels',
        params: { repo: 'acme/mcp-hybrid', labels: ['extra:one'] },
      },
    });
    assert.equal(syncLabelsRes.result?.structuredContent?.labelSyncResult?.created?.includes('extra:one'), true);

    const tplRes = await client.rpc(9, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_get_label_workflow_template',
        params: { repo: 'acme/mcp-hybrid' },
      },
    });
    assert.equal(tplRes.result?.structuredContent?.path, '.github/workflows/factory-labels-sync.yml');
    assert.equal(tplRes.result?.structuredContent?.yaml.includes('stage:'), true);

    const ghCalls = fs
      .readFileSync(ghLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const createCalls = ghCalls.filter((c) => c[0] === 'label' && c[1] === 'create');
    assert.equal(
      createCalls.some((c) => c[2] === 'stage:existing'),
      false,
      'Existing label must never be overwritten via label create'
    );
    assert.equal(
      createCalls.some((c) => c.includes('--force')),
      false,
      'Additive MCP label creation must never pass --force'
    );
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('CLI exposes factory sync-labels, factory label-workflow-template, factory import customRoles, and role upsert label sync', () => {
  const env = makeTempEnv('gtd-hybrid-cli-');
  const ghLogPath = path.join(env.dir, 'gh-cli.log');
  const repoDir = path.join(env.dir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'factory'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/cli-hybrid.git'], {
    cwd: repoDir,
    stdio: 'ignore',
  });

  const ghBin = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    ghLogPath,
    `
if (args[0] === 'api' && args[1].includes('/labels')) {
  console.log(JSON.stringify([{ name: 'stage:work', color: '10B981', description: '' }]));
  process.exit(0);
}
console.log('');
`
  );

  fs.writeFileSync(
    path.join(repoDir, 'factory', 'config.json'),
    JSON.stringify({
      version: '3.0.0',
      repo: 'acme/cli-hybrid',
      units: { control: { id: 'Control', github: 'alice' } },
      customRoles: [{ id: 'Docs', unit: 'Docs', rules: { allLabels: ['stage:docs'] } }],
    })
  );

  const runCliBin = (args) =>
    JSON.parse(
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        cwd: repoDir,
        env: {
          ...process.env,
          GITHUB_TASK_DISPATCH_DATA_DIR: env.dir,
          GITHUB_TASK_DISPATCH_GH_BIN: ghBin,
        },
        encoding: 'utf8',
      })
    );

  try {
    const tpl = runCliBin(['factory', 'label-workflow-template']);
    assert.equal(tpl.path, '.github/workflows/factory-labels-sync.yml');
    assert.equal(tpl.yaml.includes('Create missing Factory labels'), true);

    const imp = runCliBin(['factory', 'import', '--repo', 'acme/cli-hybrid', '--local-path', repoDir]);
    assert.equal(imp.customRoleCount, 1);
    assert.equal(imp.labelSyncResult.created.includes('stage:docs'), true);
    assert.equal(imp.labelSyncResult.created.includes('stage:spec'), true);
    assert.equal(imp.labelSyncResult.skippedExisting.includes('stage:work'), true);

    const syncDry = runCliBin([
      'factory',
      'sync-labels',
      '--repo',
      'acme/cli-hybrid',
      '--labels',
      'stage:work,cli:extra',
      '--dry-run',
    ]);
    assert.equal(syncDry.dryRun, true);
    assert.equal(syncDry.skippedExisting.includes('stage:work'), true);
    const missingNames = syncDry.missingLabels.map((l) => l.name);
    assert.equal(missingNames.includes('stage:docs'), true);
    assert.equal(missingNames.includes('stage:spec'), true);
    assert.equal(missingNames.includes('cli:extra'), true);
    assert.equal(missingNames.includes('stage:work'), false);

    const roleOut = runCliBin([
      'role',
      'upsert',
      '--repo',
      'acme/cli-hybrid',
      '--unit',
      'QA',
      '--all-labels',
      'stage:work,qa:verify',
    ]);
    assert.equal(roleOut.subscription.unit, 'QA');
    assert.deepEqual(roleOut.labelSyncResult.created, ['qa:verify']);
    assert.deepEqual(roleOut.labelSyncResult.skippedExisting, ['stage:work']);
  } finally {
    env.cleanup();
  }
});

async function loadHybridUiBundle(tempDir) {
  const reactShimPath = path.join(tempDir, 'react-shim.mjs');
  const jsxRuntimePath = path.join(tempDir, 'jsx-runtime-shim.mjs');
  const extAppsShimPath = path.join(tempDir, 'ext-apps-shim.mjs');
  const entryPath = path.join(tempDir, 'entry.ts');
  const outPath = path.join(tempDir, 'bundle.mjs');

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
  if (children.length === 1) finalProps.children = children[0];
  else if (children.length > 1) finalProps.children = children;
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
export function memo(Comp) { return Comp; }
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
export function useContext(ctx) { return ctx?._currentValue; }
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
  if (idx >= c.hooks.length) c.hooks[idx] = { current: initial };
  return c.hooks[idx];
}
export function useMemo(factory, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (prev && areDepsEqual(prev.deps, deps)) return prev.value;
  const value = factory();
  c.hooks[idx] = { deps, value };
  return value;
}
export function useCallback(fn, deps) { return useMemo(() => fn, deps); }
export function useEffect(effect, deps) {
  const c = currentCtx;
  const idx = c.hookIdx++;
  const prev = c.hooks[idx];
  if (!prev || !deps || !areDepsEqual(prev.deps, deps)) {
    const rec = { deps, cleanup: prev?.cleanup || null, effect };
    c.hooks[idx] = rec;
    if (rootState) rootState.pendingEffects.push(rec);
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
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, pathKey + '.' + i, parentDom));
    if (!isValidElement(node)) return null;
    if (node.type === Fragment) return renderNode(node.props?.children, pathKey + '.frag', parentDom);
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
    const domEl = { tag: String(node.type), props: { ...(node.props || {}) }, parent: parentDom, children: [] };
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
      if (state.dirty) renderNow();
    }
  }

  let tree = null;
  function renderNow() {
    rootState = state;
    state.dirty = false;
    tree = renderNode(createElement(Component, currentProps), 'root', null);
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
  function clickElement(el) {
    let stopped = false;
    let cur = el;
    const event = {
      target: { closest: () => null },
      currentTarget: el,
      preventDefault() {},
      stopPropagation() { stopped = true; },
    };
    while (cur) {
      if (typeof cur.props?.onClick === 'function') cur.props.onClick(event);
      if (stopped) break;
      cur = cur.parent;
    }
    flushEffects();
    if (state.dirty) {
      renderNow();
      flushEffects();
    }
  }

  renderNow();
  flushEffects();
  return {
    get tree() { return tree; },
    renderNow,
    flushEffects,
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
}
export default {
  Fragment, createElement, isValidElement, cloneElement, forwardRef, memo,
  createContext, useContext, useState, useRef, useMemo, useCallback, useEffect, useId, Children,
};
`,
    'utf8'
  );

  fs.writeFileSync(
    jsxRuntimePath,
    `
import { Fragment, createElement } from 'react';
export { Fragment };
export function jsx(type, props, key) { return createElement(type, key !== undefined ? { ...props, key } : props); }
export function jsxs(type, props, key) { return createElement(type, key !== undefined ? { ...props, key } : props); }
export const jsxDEV = jsx;
`,
    'utf8'
  );

  fs.writeFileSync(
    extAppsShimPath,
    `
export const __mockAppControl = {
  toolHandler: async () => ({ content: [{ type: 'text', text: '{}' }] }),
};
export class App {
  constructor() { this.ontoolresult = null; this.onhostcontextchanged = null; this.onerror = null; }
  async connect() {}
  getHostContext() { return undefined; }
  async callServerTool(req) { return __mockAppControl.toolHandler(req); }
  async openLink() { return { isError: false }; }
}
export function applyDocumentTheme() {}
export function applyHostFonts() {}
export function applyHostStyleVariables() {}
`,
    'utf8'
  );

  fs.writeFileSync(
    entryPath,
    `
export { __mount, createElement } from 'react';
export { __mockAppControl } from '@modelcontextprotocol/ext-apps';
export { ToastProvider } from '@/components/ui/toaster';
export { TooltipProvider } from '@/components/ui/tooltip';
export { RoleSettingsForm } from '@/components/RoleSettingsForm';
export { SettingsDialog } from '@/components/settings/SettingsDialog';
export { App } from '@/App';
`,
    'utf8'
  );

  const inlineStubModule = `
import * as React from 'react';
function renderSlotOrTag(Tag, { asChild, children, ...props }, ref) {
  if (asChild && React.isValidElement(children)) return React.cloneElement(children, { ...props, ref });
  return React.createElement(Tag, { ...props, ref }, children);
}
const makeEl = (Tag, extraProps = {}) => React.forwardRef((props, ref) => renderSlotOrTag(Tag, { ...extraProps, ...props }, ref));
const Ctx = React.createContext({ onOpenChange: () => {}, open: true });
const BaseRoot = ({ open, onOpenChange, value, defaultValue, onValueChange, checked, onCheckedChange, children, ...rest }) => {
  if (open === false) return null;
  const content = typeof children === 'function' ? children() : children;
  if (typeof onCheckedChange === 'function') {
    return React.createElement('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), onClick: () => onCheckedChange(!checked), ...rest }, content);
  }
  return React.createElement(
    Ctx.Provider,
    { value: { onOpenChange: onOpenChange || (() => {}), open: open !== false, value: value ?? defaultValue, onValueChange } },
    React.createElement('div', { 'data-stub-root': '1', ...rest }, content)
  );
};
export { BaseRoot as Root };
export const Provider = ({ children }) => React.createElement(React.Fragment, null, children);
export const Portal = ({ children }) => React.createElement(React.Fragment, null, children);
export const Overlay = makeEl('div');
export const Content = React.forwardRef(({ children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, onPointerDownOutside, onInteractOutside, ...props }, ref) =>
  React.createElement('div', { 'data-stub-content': '1', ...props, ref }, children)
);
export const Trigger = makeEl('button', { type: 'button' });
export const Close = makeEl('button', { type: 'button' });
export const CollapsibleTrigger = Trigger;
export const CollapsibleContent = makeEl('div');
export const Title = makeEl('h2');
export const Description = makeEl('p');
export const Header = makeEl('div');
export const Footer = makeEl('div');
export const Action = makeEl('button', { type: 'button' });
export const Cancel = makeEl('button', { type: 'button' });
export const Anchor = makeEl('div');
export const List = makeEl('div');
export const Group = makeEl('div');
export const Label = makeEl('div');
export const Separator = makeEl('hr');
export const Icon = makeEl('span');
export const Viewport = makeEl('div');
export const Value = ({ placeholder, children }) => React.createElement('span', null, children ?? placeholder ?? '');
export const ItemText = makeEl('span');
export const ItemIndicator = makeEl('span');
export const Indicator = makeEl('span');
export const Thumb = makeEl('span');
export const Slot = makeEl('span');
export const Item = makeEl('button', { type: 'button' });
`;

  const radixStubPlugin = {
    name: 'radix-stub',
    setup(build) {
      build.onResolve({ filter: /^@radix-ui\/react-/ }, (args) => ({
        path: args.path,
        namespace: 'radix-stub',
      }));
      build.onLoad({ filter: /.*/, namespace: 'radix-stub' }, () => ({
        contents: inlineStubModule,
        loader: 'js',
      }));
    },
  };

  const reactShimSrc = fs.readFileSync(reactShimPath, 'utf8');
  const jsxRuntimeSrc = fs.readFileSync(jsxRuntimePath, 'utf8');
  const extAppsSrc = fs.readFileSync(extAppsShimPath, 'utf8');

  const shimPlugin = {
    name: 'shims',
    setup(build) {
      build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shim-react' }));
      build.onResolve({ filter: /^react\/jsx-runtime$|^react\/jsx-dev-runtime$/ }, () => ({ path: 'jsx', namespace: 'shim-jsx' }));
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'ext', namespace: 'shim-ext' }));
      build.onLoad({ filter: /.*/, namespace: 'shim-react' }, () => ({ contents: reactShimSrc, loader: 'js' }));
      build.onLoad({ filter: /.*/, namespace: 'shim-jsx' }, () => ({ contents: jsxRuntimeSrc, loader: 'js' }));
      build.onLoad({ filter: /.*/, namespace: 'shim-ext' }, () => ({ contents: extAppsSrc, loader: 'js' }));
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
    plugins: [shimPlugin, radixStubPlugin],
    define: { __GTD_VERSION__: '"1.0.0"' },
  });

  return import(pathToFileURL(outPath).href);
}

test('UI components support missing label preview, chip insert, RepoSettingsDialog sync/workflow, and App drift banner', async () => {
  const env = makeTempEnv('gtd-hybrid-ui-');
  try {
    const ui = await loadHybridUiBundle(env.dir);

    // 1. RoleSettingsForm missing label preview, chip insertion, and syncMissingLabels submit option
    const savedCalls = [];
    const formSub = {
      id: 'sub:acme__hybrid:custom-sec',
      repo: 'acme/hybrid',
      name: 'Security',
      unit: 'Security',
      role: 'custom',
      enabled: true,
      routeMode: 'ephemeral',
      conversationId: '',
      maxConcurrent: 1,
      model: 'pro',
      fallbackModels: ['flash'],
      playbookPath: '',
      promptTemplate: '',
      cooldownSec: 20,
      rules: {
        itemKinds: ['issue'],
        matchAllOpen: false,
        allLabels: ['stage:security-new'],
        anyLabels: [],
        excludeLabels: [],
        wakeAgentIds: ['security'],
        watchMentions: [],
        allowSelfWakeMarkers: true,
        respectLeases: true,
        bestOf2Enabled: false,
        bestOf2Slots: ['candidate-a', 'candidate-b'],
      },
      poolMembers: [],
    };

    const formMount = ui.__mount(
      (props) => ui.createElement(ui.RoleSettingsForm, props),
      {
        sub: formSub,
        repos: ['acme/hybrid'],
        repoLabels: [
          { name: 'stage:work', color: '10B981', description: 'Work' },
          { name: 'risk:high', color: 'DC2626', description: 'High risk' },
        ],
        onSave: async (sub, opts) => {
          savedCalls.push({ sub, opts });
        },
        onDelete: async () => {},
      }
    );

    assert.equal(formMount.textOf().includes('保存后将自动创建:'), true);
    assert.equal(formMount.textOf().includes('stage:security-new'), true);

    const chipBtn = formMount.findAll(
      (el) => el.tag === 'button' && formMount.textOf(el).includes('+ risk:high')
    )[0];
    assert.ok(chipBtn, 'Repo label suggestion chip should render');
    formMount.clickElement(chipBtn);

    const formEl = formMount.findAll((el) => el.tag === 'form')[0];
    await formEl.props.onSubmit({ preventDefault() {} });
    assert.equal(savedCalls.length, 1);
    assert.equal(savedCalls[0].opts?.syncMissingLabels, true);
    assert.equal(savedCalls[0].sub.rules.allLabels.includes('risk:high'), true);
    assert.equal(savedCalls[0].sub.rules.allLabels.includes('stage:security-new'), true);
    formMount.unmount();

    // 2. SettingsDialog (常规与仓库 tab) sync buttons & workflow template preview
    const dialogToolCalls = [];
    const dialogMount = ui.__mount(
      (props) =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.SettingsDialog, props)
        ),
      {
        open: true,
        defaultTab: 'repo',
        repoConfig: {
          id: 'repo:acme/hybrid',
          repo: 'acme/hybrid',
          alias: 'hybrid',
          localPath: '/tmp/repo',
          enabled: true,
          factoryConfigPath: 'factory/config.json',
          allowSelfWakeMarkers: true,
        },
        subscriptions: [formSub],
        callUiTool: async (name, args) => {
          dialogToolCalls.push({ name, args });
          if (name === 'ui_sync_repo_labels') {
            return { labelSyncResult: { created: ['stage:security-new'], skippedExisting: ['stage:work'] } };
          }
          if (name === 'ui_get_label_workflow_template') {
            return {
              path: '.github/workflows/factory-labels-sync.yml',
              yaml: 'name: Sync Factory Workflow Labels\non:\n  workflow_dispatch:',
            };
          }
          return { importResult: { subscriptions: [formSub], customRoleCount: 1 } };
        },
        onStateUpdated: () => {},
        onClose: () => {},
        onOpenFactoryInit: () => {},
        onDeleteRepo: async () => {},
      }
    );

    const syncLabelsBtn = dialogMount.findAll(
      (el) => el.tag === 'button' && dialogMount.textOf(el).includes('同步缺失标签')
    )[0];
    assert.ok(syncLabelsBtn, 'RepoSettingsDialog must render 同步缺失标签 button');
    dialogMount.clickElement(syncLabelsBtn);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dialogToolCalls.some((c) => c.name === 'ui_sync_repo_labels'), true);

    const exportTplBtn = dialogMount.findAll(
      (el) => el.tag === 'button' && dialogMount.textOf(el).includes('导出 CI 同步模板')
    )[0];
    assert.ok(exportTplBtn, 'RepoSettingsDialog must render 导出 CI 同步模板 button');
    dialogMount.clickElement(exportTplBtn);
    await new Promise((r) => setTimeout(r, 10));
    dialogMount.renderNow();
    assert.equal(dialogMount.textOf().includes('Sync Factory Workflow Labels'), true);
    dialogMount.unmount();

    // 3. App drift banner renders on factoryConfigDrift.hasUpdate and calls ui_import_factory / ui_dismiss_factory_drift
    const appCalls = [];
    const baseState = {
      version: '1.0.0',
      config: normalizeConfig({
        repos: [{ repo: 'acme/hybrid', alias: 'hybrid', localPath: '/tmp/repo', enabled: true }],
        subscriptions: [formSub],
      }),
      currentConversationId: 'conv-1',
      workspaceContext: null,
      sessionRepo: 'acme/hybrid',
      factoryConfigDrift: {
        'acme/hybrid': {
          repo: 'acme/hybrid',
          lastImportedHash: 'old-hash',
          latestHash: 'new-hash-xyz',
          hasUpdate: true,
        },
      },
      sidecar: { running: true, stale: false, pid: 100, updatedAt: Date.now() },
      auth: { ok: true, login: 'octo', error: '' },
      toolchain: {
        gh: { bin: 'gh', found: true },
        git: { bin: 'git', found: true },
        agentapi: { bin: 'agentapi', found: true },
      },
      syncStates: {},
      tasks: [],
      occupancies: [],
      dispatchLogs: [],
    };

    let currentMockState = structuredClone(baseState);
    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      appCalls.push({ name, args });
      if (name === 'ui_action' && args?.action === 'ui_dismiss_factory_drift') {
        currentMockState = {
          ...currentMockState,
          factoryConfigDrift: {
            'acme/hybrid': {
              ...currentMockState.factoryConfigDrift['acme/hybrid'],
              hasUpdate: false,
            },
          },
        };
        return { content: [{ type: 'text', text: JSON.stringify({ state: currentMockState }) }] };
      }
      if (name === 'ui_action' && args?.action === 'ui_import_factory') {
        currentMockState = {
          ...currentMockState,
          factoryConfigDrift: {
            'acme/hybrid': {
              ...currentMockState.factoryConfigDrift['acme/hybrid'],
              hasUpdate: false,
            },
          },
        };
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                importResult: { subscriptions: [formSub], customRoleCount: 1 },
                labelSyncResult: { created: ['stage:security-new'] },
                state: currentMockState,
              }),
            },
          ],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(currentMockState) }] };
    };

    const appMount = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    await new Promise((r) => setTimeout(r, 20));
    appMount.renderNow();
    appMount.flushEffects();

    assert.equal(appMount.textOf().includes('检测到仓库 factory/config.json 已更新'), true);
    const syncDriftBtn = appMount.findAll(
      (el) => el.tag === 'button' && appMount.textOf(el) === '一键同步'
    )[0];
    assert.ok(syncDriftBtn, 'App drift banner must render 一键同步 button');
    appMount.clickElement(syncDriftBtn);
    await new Promise((r) => setTimeout(r, 20));
    appMount.renderNow();
    appMount.flushEffects();

    assert.equal(
      appCalls.some((c) => c.name === 'ui_action' && c.args?.action === 'ui_import_factory'),
      true
    );
    assert.equal(appMount.textOf().includes('检测到仓库 factory/config.json 已更新'), false);
    appMount.unmount();
  } finally {
    env.cleanup();
  }
});
