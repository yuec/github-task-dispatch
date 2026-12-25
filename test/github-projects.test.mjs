import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  normalizeRepoConfig,
  saveConfig,
  upsertRepo,
} from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { initFactoryRepository } from '../src/shared/factory-init.mjs';
import {
  BOARD_VIEW_HINT,
  checkGhProjectScope,
  ensureRepoGithubProject,
  importRepoItemsToProject,
  MISSING_PROJECT_SCOPE_HINT,
  redactSensitiveText,
  resolveProjectPriorityForItem,
  resolveProjectStatusForItem,
  STAGE_TO_STATUS_MAP,
} from '../src/shared/github-projects.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempEnv(prefix = 'gtd-gh-projects-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    dbPath: path.join(dir, 'dispatch.db'),
    cfgPath: path.join(dir, 'config.json'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeGhBin(binDir, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'gh');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function initGitRepo(repoDir, remoteUrl) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: repoDir, stdio: 'ignore' });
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
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  return {
    rpc,
    async init() {
      await rpc(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gh-projects-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async close() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

test('config normalization backward-compatibly adds githubProject and upsertRepo preserves it when omitted', () => {
  const legacyRepo = normalizeRepoConfig({
    repo: 'acme/alpha',
    alias: 'alpha-custom',
    localPath: '/tmp/alpha',
    enabled: true,
    allowSelfWakeMarkers: false,
  });
  assert.equal(legacyRepo.alias, 'alpha-custom');
  assert.equal(legacyRepo.allowSelfWakeMarkers, false);
  assert.deepEqual(legacyRepo.githubProject, {
    enabled: false,
    number: 0,
    projectId: '',
    url: '',
    title: '',
    statusFieldId: '',
    priorityFieldId: '',
    statusOptionIds: {},
    priorityOptionIds: {},
    mode: '',
  });

  const cfg = normalizeConfig({
    repos: [
      {
        repo: 'acme/alpha',
        githubProject: {
          enabled: true,
          number: 7,
          projectId: 'PVT_7',
          url: 'https://github.com/users/acme/projects/7',
          title: 'alpha Task Dispatch',
          statusFieldId: 'PVTSSF_status',
          priorityFieldId: 'PVTSSF_prio',
          statusOptionIds: { Spec: 'opt_spec', Work: 'opt_work' },
          priorityOptionIds: { P0: 'opt_p0' },
          mode: 'factory-v3',
        },
      },
    ],
  });

  // Upserting localPath without githubProject must preserve existing githubProject
  const afterPathUpdate = upsertRepo(cfg, {
    repo: 'acme/alpha',
    localPath: '/tmp/alpha-new',
  });
  assert.equal(afterPathUpdate.repo.localPath, '/tmp/alpha-new');
  assert.equal(afterPathUpdate.repo.githubProject.enabled, true);
  assert.equal(afterPathUpdate.repo.githubProject.number, 7);
  assert.equal(afterPathUpdate.repo.githubProject.statusOptionIds.Work, 'opt_work');

  // Partial update with githubProject must preserve custom alias, localPath, factoryConfigPath, enabled=false, allowSelfWakeMarkers=false
  const customCfg = normalizeConfig({
    repos: [
      {
        repo: 'acme/demo',
        alias: 'MyCustomAlias',
        localPath: '/Users/dev/demo',
        enabled: false,
        factoryConfigPath: 'custom/factory.json',
        allowSelfWakeMarkers: false,
      },
    ],
  });
  const afterProjectPatch = upsertRepo(customCfg, {
    repo: 'acme/demo',
    githubProject: { enabled: true, number: 5 },
  });
  assert.equal(afterProjectPatch.repo.alias, 'MyCustomAlias');
  assert.equal(afterProjectPatch.repo.localPath, '/Users/dev/demo');
  assert.equal(afterProjectPatch.repo.enabled, false);
  assert.equal(afterProjectPatch.repo.factoryConfigPath, 'custom/factory.json');
  assert.equal(afterProjectPatch.repo.allowSelfWakeMarkers, false);
  assert.equal(afterProjectPatch.repo.githubProject.enabled, true);
  assert.equal(afterProjectPatch.repo.githubProject.number, 5);
});

test('checkGhProjectScope parses JSON & text scopes, detects missing project scope, and redacts tokens', async () => {
  const missingRes = await checkGhProjectScope({
    execFn: async () => ({
      stdout: JSON.stringify({
        hosts: {
          'github.com': [
            { active: true, state: 'success', login: 'octocat', scopes: 'gist, read:org, repo' },
          ],
        },
      }),
      stderr: '',
    }),
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.hasProjectScope, false);
  assert.equal(missingRes.hint, MISSING_PROJECT_SCOPE_HINT);
  assert.ok(missingRes.error.includes('gh auth refresh -s project'));

  const okJsonRes = await checkGhProjectScope({
    execFn: async () => ({
      stdout: JSON.stringify({
        hosts: {
          'github.com': [
            { active: true, state: 'success', login: 'octocat', scopes: 'gist, project, repo' },
          ],
        },
      }),
      stderr: '',
    }),
  });
  assert.equal(okJsonRes.ok, true);
  assert.equal(okJsonRes.hasProjectScope, true);

  const okTextRes = await checkGhProjectScope({
    execFn: async (_bin, args) => {
      if (args.includes('--json')) {
        throw new Error('unknown flag: --json');
      }
      return {
        stdout: "github.com\n  ✓ Logged in to github.com account octocat\n  - Token scopes: 'repo', 'project'\n",
        stderr: '',
      };
    },
  });
  assert.equal(okTextRes.ok, true);
  assert.equal(okTextRes.hasProjectScope, true);

  const leakedErrRes = await checkGhProjectScope({
    execFn: async () => {
      const err = new Error('auth failed with ghp_secretToken1234567890 and Bearer mySecretBearer999');
      err.stderr = 'token=github_pat_AbCdEf1234567890';
      throw err;
    },
  });
  assert.equal(leakedErrRes.hasProjectScope, false);
  assert.equal(leakedErrRes.error.includes('ghp_secretToken'), false);
  assert.equal(leakedErrRes.error.includes('github_pat_AbCdEf'), false);
  assert.ok(redactSensitiveText('Authorization: Bearer abcdef123456').includes('[REDACTED_TOKEN]'));
});

test('ensureRepoGithubProject gracefully skips on missing project scope without calling project create', async () => {
  const calls = [];
  const res = await ensureRepoGithubProject({
    repo: 'acme/demo',
    mode: 'factory-v3',
    execFn: async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'auth') {
        return {
          stdout: JSON.stringify({
            hosts: { 'github.com': [{ active: true, login: 'octocat', scopes: 'repo, read:org' }] },
          }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'missing_project_scope');
  assert.equal(res.hint, 'gh auth refresh -s project');
  assert.equal(calls.some((a) => a[0] === 'project' && a[1] === 'create'), false);
});

test('ensureRepoGithubProject reuses matching existing project to avoid duplicates and configures 9-column Factory v3 fields', async () => {
  const calls = [];
  let updatedStatus = false;
  let createdPriority = false;

  const res = await ensureRepoGithubProject({
    repo: 'acme/demo',
    mode: 'factory-v3',
    execFn: async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'auth') {
        return {
          stdout: JSON.stringify({
            hosts: { 'github.com': [{ active: true, login: 'acme', scopes: 'repo, project' }] },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'project' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            projects: [
              {
                id: 'PVT_existing_12',
                number: 12,
                title: 'demo Task Dispatch',
                url: 'https://github.com/users/acme/projects/12',
                closed: false,
              },
            ],
          }),
          stderr: '',
        };
      }
      if (args[0] === 'project' && args[1] === 'link') {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'project' && args[1] === 'field-list') {
        const fields = [
          {
            id: 'PVTSSF_status',
            name: 'Status',
            options: updatedStatus
              ? Object.values(STAGE_TO_STATUS_MAP).map((name, i) => ({ id: `opt_s_${i}`, name }))
              : [{ id: 'opt_todo', name: 'Todo' }],
          },
        ];
        if (createdPriority) {
          fields.push({
            id: 'PVTSSF_prio',
            name: 'Priority',
            options: ['P0', 'P1', 'P2', 'P3'].map((name, i) => ({ id: `opt_p_${i}`, name })),
          });
        }
        return { stdout: JSON.stringify({ fields }), stderr: '' };
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        updatedStatus = true;
        return {
          stdout: JSON.stringify({
            data: {
              updateProjectV2Field: {
                projectV2Field: {
                  id: 'PVTSSF_status',
                  name: 'Status',
                  options: Object.values(STAGE_TO_STATUS_MAP).map((name, i) => ({ id: `opt_s_${i}`, name })),
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'project' && args[1] === 'field-create') {
        createdPriority = true;
        return {
          stdout: JSON.stringify({
            id: 'PVTSSF_prio',
            name: 'Priority',
            options: ['P0', 'P1', 'P2', 'P3'].map((name, i) => ({ id: `opt_p_${i}`, name })),
          }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reused, true);
  assert.equal(res.hint, BOARD_VIEW_HINT);
  assert.equal(calls.some((a) => a[0] === 'project' && a[1] === 'create'), false);
  assert.equal(res.project.number, 12);
  assert.equal(res.project.statusFieldId, 'PVTSSF_status');
  assert.equal(res.project.priorityFieldId, 'PVTSSF_prio');
  assert.equal(Object.keys(res.project.statusOptionIds).length, 9);
  assert.equal(res.project.statusOptionIds['Human Gate'], 'opt_s_5');
  assert.deepEqual(Object.keys(res.project.priorityOptionIds), ['P0', 'P1', 'P2', 'P3']);
});

test('ensureRepoGithubProject creates simple 4-column board when missing and handles GraphQL scope failure gracefully', async () => {
  const simpleColumns = ['Todo', 'In Progress', 'Review', 'Done'];
  let createdStatus = false;
  let createdPrio = false;

  const simpleRes = await ensureRepoGithubProject({
    repo: 'acme/simple-app',
    mode: 'simple',
    title: 'Simple Board',
    execFn: async (_bin, args) => {
      if (args[0] === 'auth') {
        return { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, scopes: 'repo, project' }] } }) };
      }
      if (args[0] === 'project' && args[1] === 'list') {
        return { stdout: JSON.stringify({ projects: [] }) };
      }
      if (args[0] === 'project' && args[1] === 'create') {
        return {
          stdout: JSON.stringify({
            id: 'PVT_new_3',
            number: 3,
            title: 'Simple Board',
            url: 'https://github.com/users/acme/projects/3',
          }),
        };
      }
      if (args[0] === 'project' && args[1] === 'link') {
        return { stdout: '' };
      }
      if (args[0] === 'project' && args[1] === 'field-list') {
        const fields = [];
        if (createdStatus) {
          fields.push({
            id: 'PVTSSF_st',
            name: 'Status',
            options: simpleColumns.map((name, i) => ({ id: `s_${i}`, name })),
          });
        }
        if (createdPrio) {
          fields.push({
            id: 'PVTSSF_pr',
            name: 'Priority',
            options: ['P0', 'P1', 'P2', 'P3'].map((name, i) => ({ id: `p_${i}`, name })),
          });
        }
        return { stdout: JSON.stringify({ fields }) };
      }
      if (args[0] === 'project' && args[1] === 'field-create') {
        const nameIdx = args.indexOf('--name');
        const fieldName = nameIdx >= 0 ? args[nameIdx + 1] : '';
        if (fieldName === 'Status') createdStatus = true;
        if (fieldName === 'Priority') createdPrio = true;
        return { stdout: JSON.stringify({ id: `PVTSSF_${fieldName}` }) };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
  });

  assert.equal(simpleRes.ok, true);
  assert.equal(simpleRes.reused, false);
  assert.equal(simpleRes.mode, 'simple');
  assert.equal(simpleRes.project.number, 3);
  assert.deepEqual(Object.keys(simpleRes.project.statusOptionIds), simpleColumns);

  // Simulate GraphQL INSUFFICIENT_SCOPES error with sensitive token inside stderr
  const errRes = await ensureRepoGithubProject({
    repo: 'acme/simple-app',
    mode: 'factory-v3',
    execFn: async (_bin, args) => {
      if (args[0] === 'auth') {
        return { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, scopes: 'repo, project' }] } }) };
      }
      if (args[0] === 'project' && args[1] === 'list') {
        const err = new Error('INSUFFICIENT_SCOPES: ghp_leakTestToken999999');
        err.stderr = 'INSUFFICIENT_SCOPES: your token lacks project scope';
        throw err;
      }
      throw new Error('Unexpected call');
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.skipped, true);
  assert.equal(errRes.reason, 'missing_project_scope');
  assert.equal(errRes.hint, 'gh auth refresh -s project');
  assert.equal(errRes.error.includes('ghp_leakTestToken'), false);
});

test('importRepoItemsToProject performs one-way Status/Priority sync without modifying repo labels and throttles closed items', async () => {
  const ghCalls = [];
  const project = {
    enabled: true,
    number: 9,
    projectId: 'PVT_9',
    statusFieldId: 'PVTSSF_status',
    priorityFieldId: 'PVTSSF_prio',
    mode: 'factory-v3',
    statusOptionIds: {
      Spec: 'opt_spec',
      Work: 'opt_work',
      Judge: 'opt_judge',
      Done: 'opt_done',
    },
    priorityOptionIds: {
      P0: 'opt_p0',
      P1: 'opt_p1',
    },
  };

  const items = [
    { number: 1, kind: 'issue', state: 'open', stage: 'stage:work', priority: 'P0' },
    { number: 2, kind: 'pr', state: 'open', stage: 'stage:judge', priority: 'P1' },
    { number: 3, kind: 'issue', state: 'closed', stage: 'stage:done', priority: 'P2', updated_at_ms: 100 },
    { number: 4, kind: 'issue', state: 'closed', stage: 'stage:done', priority: 'P3', updated_at_ms: 200 },
  ];

  const openOnlyRes = await importRepoItemsToProject({
    repo: 'acme/demo',
    project,
    items,
    includeClosed: false,
    execFn: async (_bin, args) => {
      ghCalls.push(args);
      if (args[0] === 'project' && args[1] === 'item-add') {
        const url = args[args.indexOf('--url') + 1];
        const num = url.split('/').pop();
        return { stdout: JSON.stringify({ id: `PVTI_${num}` }) };
      }
      if (args[0] === 'project' && args[1] === 'item-edit') {
        return { stdout: '' };
      }
      throw new Error(`Forbidden or unexpected gh call: ${args.join(' ')}`);
    },
  });

  assert.equal(openOnlyRes.ok, true);
  assert.equal(openOnlyRes.total, 2);
  assert.equal(openOnlyRes.syncedCount, 2);
  assert.equal(openOnlyRes.results[0].status, 'Work');
  assert.equal(openOnlyRes.results[0].priority, 'P0');
  assert.equal(openOnlyRes.results[1].status, 'Judge');
  assert.equal(openOnlyRes.results[1].priority, 'P1');
  assert.equal(
    ghCalls.every((a) => a[0] === 'project' && (a[1] === 'item-add' || a[1] === 'item-edit')),
    true,
    'Must strictly execute only gh project item-add/item-edit, never issue/pr label mutations'
  );

  // includeClosed with maxClosed=1 picks only the most recently updated closed item (#4)
  const withClosedRes = await importRepoItemsToProject({
    repo: 'acme/demo',
    project,
    items,
    includeClosed: true,
    maxClosed: 1,
    execFn: async (_bin, args) => {
      if (args[0] === 'project' && args[1] === 'item-add') {
        const url = args[args.indexOf('--url') + 1];
        return { stdout: JSON.stringify({ id: `PVTI_${url.split('/').pop()}` }) };
      }
      return { stdout: '' };
    },
  });
  assert.equal(withClosedRes.total, 3);
  assert.equal(withClosedRes.results.some((r) => r.number === 4 && r.status === 'Done'), true);
  assert.equal(withClosedRes.results.some((r) => r.number === 3), false);

  // Check simple mode status mapping helper
  assert.equal(resolveProjectStatusForItem({ kind: 'pr', state: 'open' }, 'simple'), 'Review');
  assert.equal(resolveProjectStatusForItem({ kind: 'issue', state: 'open', stage: 'stage:work' }, 'simple'), 'In Progress');
  assert.equal(resolveProjectStatusForItem({ kind: 'issue', state: 'closed' }, 'simple'), 'Done');
  assert.equal(resolveProjectPriorityForItem({ labels: ['P1', 'stage:work'] }), 'P1');
});

test('initFactoryRepository optionally creates GitHub Project and degrades gracefully without rolling back on missing scope', async () => {
  const env = makeTempEnv('gtd-init-proj-');
  const repoDir = path.join(env.dir, 'demo-repo');
  initGitRepo(repoDir, 'https://github.com/acme/demo.git');

  try {
    // 1. Missing scope -> Factory init succeeds, warning includes gh auth refresh -s project
    const missingScopeRes = await initFactoryRepository(createDefaultConfig(), {
      repo: 'acme/demo',
      localPath: repoDir,
      authLogin: 'octocat',
      syncLabels: true,
      writeScaffold: true,
      createGithubProject: true,
      configPath: env.cfgPath,
      execFn: async (_bin, args) => {
        if (args[0] === 'label' && args[1] === 'create') return { stdout: '' };
        if (args[0] === 'auth') {
          return { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, scopes: 'repo' }] } }) };
        }
        throw new Error(`Unexpected call: ${args.join(' ')}`);
      },
    });
    assert.equal(missingScopeRes.applied, true);
    assert.equal(fs.existsSync(path.join(repoDir, 'factory', 'config.json')), true);
    assert.equal(missingScopeRes.githubProjectResult.skipped, true);
    assert.equal(missingScopeRes.githubProjectResult.reason, 'missing_project_scope');
    assert.ok(missingScopeRes.warnings.some((w) => w.includes('gh auth refresh -s project')));

    // 2. With project scope -> persists githubProject & imports projectItems
    const okRes = await initFactoryRepository(loadConfig(env.cfgPath), {
      repo: 'acme/demo',
      localPath: repoDir,
      authLogin: 'octocat',
      syncLabels: false,
      writeScaffold: false,
      createGithubProject: true,
      projectItems: [{ number: 42, kind: 'issue', state: 'open', stage: 'stage:work', priority: 'P1' }],
      configPath: env.cfgPath,
      execFn: async (_bin, args) => {
        if (args[0] === 'auth') {
          return { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, scopes: 'repo, project' }] } }) };
        }
        if (args[0] === 'project' && args[1] === 'list') {
          return { stdout: JSON.stringify({ projects: [] }) };
        }
        if (args[0] === 'project' && args[1] === 'create') {
          return { stdout: JSON.stringify({ id: 'PVT_42', number: 42, title: 'demo Task Dispatch', url: 'https://github.com/users/acme/projects/42' }) };
        }
        if (args[0] === 'project' && args[1] === 'link') return { stdout: '' };
        if (args[0] === 'project' && args[1] === 'field-list') {
          return {
            stdout: JSON.stringify({
              fields: [
                {
                  id: 'PVTSSF_status',
                  name: 'Status',
                  options: Object.values(STAGE_TO_STATUS_MAP).map((name, i) => ({ id: `opt_s_${i}`, name })),
                },
                {
                  id: 'PVTSSF_prio',
                  name: 'Priority',
                  options: ['P0', 'P1', 'P2', 'P3'].map((name, i) => ({ id: `opt_p_${i}`, name })),
                },
              ],
            }),
          };
        }
        if (args[0] === 'project' && (args[1] === 'item-add' || args[1] === 'item-edit')) {
          return { stdout: JSON.stringify({ id: 'PVTI_42' }) };
        }
        throw new Error(`Unexpected call: ${args.join(' ')}`);
      },
    });
    assert.equal(okRes.githubProjectResult.ok, true);
    assert.equal(okRes.githubProjectResult.project.number, 42);
    assert.equal(okRes.githubProjectResult.importResult.syncedCount, 1);
    const savedRepo = loadConfig(env.cfgPath).repos.find((r) => r.repo === 'acme/demo');
    assert.equal(savedRepo.githubProject.enabled, true);
    assert.equal(savedRepo.githubProject.number, 42);

    // 3. Re-running initFactoryRepository with createGithubProject=true on repo with custom settings preserves all fields
    const customSeedCfg = normalizeConfig({
      repos: [
        {
          repo: 'acme/demo',
          alias: 'CustomDemoAlias',
          localPath: repoDir,
          enabled: false,
          factoryConfigPath: 'custom/factory.json',
          allowSelfWakeMarkers: false,
        },
      ],
    });
    saveConfig(customSeedCfg, env.cfgPath);
    const preserveRes = await initFactoryRepository(loadConfig(env.cfgPath), {
      repo: 'acme/demo',
      localPath: repoDir,
      authLogin: 'octocat',
      syncLabels: false,
      writeScaffold: false,
      applySubscriptions: false,
      createGithubProject: true,
      configPath: env.cfgPath,
      execFn: async (_bin, args) => {
        if (args[0] === 'auth') {
          return { stdout: JSON.stringify({ hosts: { 'github.com': [{ active: true, scopes: 'repo, project' }] } }) };
        }
        if (args[0] === 'project' && args[1] === 'list') {
          return {
            stdout: JSON.stringify({
              projects: [{ id: 'PVT_42', number: 42, title: 'demo Task Dispatch', url: 'https://github.com/users/acme/projects/42' }],
            }),
          };
        }
        if (args[0] === 'project' && args[1] === 'link') return { stdout: '' };
        if (args[0] === 'project' && args[1] === 'field-list') {
          return {
            stdout: JSON.stringify({
              fields: [
                {
                  id: 'PVTSSF_status',
                  name: 'Status',
                  options: Object.values(STAGE_TO_STATUS_MAP).map((name, i) => ({ id: `opt_s_${i}`, name })),
                },
                {
                  id: 'PVTSSF_prio',
                  name: 'Priority',
                  options: ['P0', 'P1', 'P2', 'P3'].map((name, i) => ({ id: `opt_p_${i}`, name })),
                },
              ],
            }),
          };
        }
        throw new Error(`Unexpected call: ${args.join(' ')}`);
      },
    });
    assert.equal(preserveRes.githubProjectResult.ok, true);
    const preservedRepo = loadConfig(env.cfgPath).repos.find((r) => r.repo === 'acme/demo');
    assert.equal(preservedRepo.alias, 'CustomDemoAlias');
    assert.equal(preservedRepo.localPath, repoDir);
    assert.equal(preservedRepo.factoryConfigPath, 'custom/factory.json');
    assert.equal(preservedRepo.enabled, false);
    assert.equal(preservedRepo.allowSelfWakeMarkers, false);
    assert.equal(preservedRepo.githubProject.enabled, true);
    assert.equal(preservedRepo.githubProject.number, 42);
  } finally {
    env.cleanup();
  }
});

test('MCP server keeps strictly 5 tools (<=30 chars) and handles ui_init_factory + ui_setup_github_project', async () => {
  const env = makeTempEnv('gtd-mcp-proj-');
  const repoDir = path.join(env.dir, 'acme-board');
  initGitRepo(repoDir, 'https://github.com/acme/board.git');
  const scopeFlag = path.join(env.dir, 'has-project-scope.flag');
  const ghCallLog = path.join(env.dir, 'gh-calls.log');

  const fakeGh = makeFakeGhBin(
    path.join(env.dir, 'bin'),
    `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(ghCallLog)}, JSON.stringify(args) + '\\n');
    const hasScope = fs.existsSync(${JSON.stringify(scopeFlag)});
    if (args[0] === 'api' && args[1] === 'user') {
      process.stdout.write(JSON.stringify({ login: 'octocat' }));
      process.exit(0);
    }
    if (args[0] === 'label' && args[1] === 'create') {
      process.exit(0);
    }
    if (args[0] === 'auth' && args[1] === 'status') {
      process.stdout.write(JSON.stringify({
        hosts: { 'github.com': [{ active: true, state: 'success', login: 'octocat', scopes: hasScope ? 'repo, project' : 'repo, read:org' }] }
      }));
      process.exit(0);
    }
    if (args[0] === 'project' && args[1] === 'list') {
      process.stdout.write(JSON.stringify({ projects: [] }));
      process.exit(0);
    }
    if (args[0] === 'project' && args[1] === 'create') {
      process.stdout.write(JSON.stringify({
        id: 'PVT_88',
        number: 88,
        title: 'board Task Dispatch',
        url: 'https://github.com/users/acme/projects/88'
      }));
      process.exit(0);
    }
    if (args[0] === 'project' && args[1] === 'link') {
      process.exit(0);
    }
    if (args[0] === 'project' && args[1] === 'field-list') {
      process.stdout.write(JSON.stringify({
        fields: [
          {
            id: 'PVTSSF_s',
            name: 'Status',
            options: [
              { id: 'os_0', name: 'Spec' },
              { id: 'os_1', name: 'Plan' },
              { id: 'os_2', name: 'Sensor' },
              { id: 'os_3', name: 'Work' },
              { id: 'os_4', name: 'Judge' },
              { id: 'os_5', name: 'Human Gate' },
              { id: 'os_6', name: 'Merge Queue' },
              { id: 'os_7', name: 'Done' },
              { id: 'os_8', name: 'Blocked' },
            ],
          },
          {
            id: 'PVTSSF_p',
            name: 'Priority',
            options: [
              { id: 'op_0', name: 'P0' },
              { id: 'op_1', name: 'P1' },
              { id: 'op_2', name: 'P2' },
              { id: 'op_3', name: 'P3' },
            ],
          },
        ],
      }));
      process.exit(0);
    }
    if (args[0] === 'project' && (args[1] === 'item-add' || args[1] === 'item-edit')) {
      process.stdout.write(JSON.stringify({ id: 'PVTI_101' }));
      process.exit(0);
    }
    process.stdout.write('[]');
    `
  );

  // Seed DB with one cached issue
  const db = new DispatchDb(env.dbPath);
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/board',
    repo: 'acme/board',
    number: 101,
    kind: 'issue',
    title: 'Seeded issue',
    state: 'open',
    labels: ['stage:work', 'P1'],
    stage: 'stage:work',
    priority: 'P1',
    priority_rank: 1,
    html_url: 'https://github.com/acme/board/issues/101',
    updated_at_ms: Date.now(),
  });
  db.close();
  saveConfig(createDefaultConfig(), env.cfgPath);

  const client = startMcpStdioClient({
    dataDir: env.dir,
    extraEnv: { GITHUB_TASK_DISPATCH_GH_BIN: fakeGh },
  });

  try {
    await client.init();
    const listRes = await client.rpc(2, 'tools/list');
    const toolNames = (listRes.result?.tools || []).map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'open_task_dispatch',
      'ui_action',
      'ui_channel_action',
      'ui_get_state',
      'window_handshake',
    ]);
    for (const name of toolNames) {
      assert.ok(name.length <= 30, `MCP tool ${name} exceeds 30-char limit`);
    }

    // 1. ui_init_factory with createGithubProject: true & missing scope -> succeeds with warning
    const initNoScope = await client.rpc(3, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_init_factory',
        params: {
          repo: 'acme/board',
          localPath: repoDir,
          createGithubProject: true,
        },
      },
    });
    assert.equal(initNoScope.result?.isError, undefined);
    const initPayload = initNoScope.result?.structuredContent?.initResult;
    assert.equal(initPayload.applied, true);
    assert.equal(initPayload.githubProjectResult.skipped, true);
    assert.equal(initPayload.githubProjectResult.reason, 'missing_project_scope');

    // 2. ui_setup_github_project without scope -> graceful skipped response
    const setupNoScope = await client.rpc(4, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_setup_github_project',
        params: { repo: 'acme/board' },
      },
    });
    assert.equal(setupNoScope.result?.structuredContent?.ok, false);
    assert.equal(setupNoScope.result?.structuredContent?.skipped, true);
    assert.equal(setupNoScope.result?.structuredContent?.hint, 'gh auth refresh -s project');

    // 3. Grant project scope -> ui_setup_github_project creates & links board + imports issue #101
    fs.writeFileSync(scopeFlag, '1');
    const setupOk = await client.rpc(5, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_setup_github_project',
        params: { repo: 'acme/board' },
      },
    });
    const okPayload = setupOk.result?.structuredContent;
    assert.equal(okPayload?.ok, true);
    assert.equal(okPayload?.project?.number, 88);
    assert.equal(okPayload?.importResult?.syncedCount, 1);
    const persistedRepo = loadConfig(env.cfgPath).repos.find((r) => r.repo === 'acme/board');
    assert.equal(persistedRepo?.githubProject?.number, 88);

    // Ensure zero label mutations on issues/PRs happened
    const loggedCalls = fs
      .readFileSync(ghCallLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(
      loggedCalls.some((a) => (a[0] === 'issue' || a[0] === 'pr') && a[1] === 'edit'),
      false
    );

    // 4. Custom repo fields (alias, localPath, factoryConfigPath, enabled=false, allowSelfWakeMarkers=false)
    //    are preserved across both ui_init_factory(createGithubProject: true) and ui_setup_github_project,
    //    and closed P0 items do not crowd out open P2 items.
    const customRepoDir = path.join(env.dir, 'acme-custom');
    initGitRepo(customRepoDir, 'https://github.com/acme/custom.git');
    const customCfg = normalizeConfig({
      repos: [
        {
          repo: 'acme/custom',
          alias: 'CustomBoardAlias',
          localPath: customRepoDir,
          enabled: false,
          factoryConfigPath: 'custom/factory.json',
          allowSelfWakeMarkers: false,
        },
      ],
    });
    saveConfig(customCfg, env.cfgPath);

    const db2 = new DispatchDb(env.dbPath);
    for (let i = 1; i <= 5; i += 1) {
      db2.upsertRepoItem({
        scopeKey: 'github.com|default|acme/custom',
        repo: 'acme/custom',
        number: i,
        kind: 'issue',
        title: `Closed P0 #${i}`,
        state: 'closed',
        labels: ['stage:done', 'P0'],
        stage: 'stage:done',
        priority: 'P0',
        priority_rank: 0,
        html_url: `https://github.com/acme/custom/issues/${i}`,
        updated_at_ms: Date.now() - i * 1000,
      });
    }
    db2.upsertRepoItem({
      scopeKey: 'github.com|default|acme/custom',
      repo: 'acme/custom',
      number: 202,
      kind: 'issue',
      title: 'Open P2 task',
      state: 'open',
      labels: ['stage:work', 'P2'],
      stage: 'stage:work',
      priority: 'P2',
      priority_rank: 2,
      html_url: 'https://github.com/acme/custom/issues/202',
      updated_at_ms: Date.now(),
    });
    db2.close();

    const initCustomRes = await client.rpc(6, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_init_factory',
        params: {
          repo: 'acme/custom',
          localPath: customRepoDir,
          syncLabels: false,
          writeScaffold: false,
          applySubscriptions: false,
          createGithubProject: true,
        },
      },
    });
    assert.equal(initCustomRes.result?.isError, undefined);
    const initCustomPayload = initCustomRes.result?.structuredContent?.initResult;
    assert.equal(initCustomPayload?.githubProjectResult?.ok, true);
    assert.equal(initCustomPayload?.githubProjectResult?.importResult?.syncedCount, 1);
    assert.equal(initCustomPayload?.githubProjectResult?.importResult?.results?.[0]?.number, 202);

    const afterInitCustom = loadConfig(env.cfgPath).repos.find((r) => r.repo === 'acme/custom');
    assert.equal(afterInitCustom?.alias, 'CustomBoardAlias');
    assert.equal(afterInitCustom?.localPath, customRepoDir);
    assert.equal(afterInitCustom?.factoryConfigPath, 'custom/factory.json');
    assert.equal(afterInitCustom?.enabled, false);
    assert.equal(afterInitCustom?.allowSelfWakeMarkers, false);
    assert.equal(afterInitCustom?.githubProject?.number, 88);

    const setupCustomRes = await client.rpc(7, 'tools/call', {
      name: 'ui_action',
      arguments: {
        action: 'ui_setup_github_project',
        params: { repo: 'acme/custom' },
      },
    });
    assert.equal(setupCustomRes.result?.structuredContent?.ok, true);
    assert.equal(setupCustomRes.result?.structuredContent?.importResult?.syncedCount, 1);
    const afterSetupCustom = loadConfig(env.cfgPath).repos.find((r) => r.repo === 'acme/custom');
    assert.equal(afterSetupCustom?.alias, 'CustomBoardAlias');
    assert.equal(afterSetupCustom?.localPath, customRepoDir);
    assert.equal(afterSetupCustom?.factoryConfigPath, 'custom/factory.json');
    assert.equal(afterSetupCustom?.enabled, false);
    assert.equal(afterSetupCustom?.allowSelfWakeMarkers, false);
    assert.equal(afterSetupCustom?.githubProject?.number, 88);
  } finally {
    await client.close();
    env.cleanup();
  }
});

test('UI dialogs support optional GitHub Projects toggle in FactoryInitDialog and setup/link buttons in RepoSettingsDialog', async (t) => {
  const uiEnv = createUiTestHarness(t);
  const mod = await uiEnv.loadBundle({
    exports: [
      `export * as React from 'react';`,
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { FactoryInitDialog } from '@/components/FactoryInitDialog';`,
      `export { SettingsDialog } from '@/components/settings/SettingsDialog';`,
    ],
  });

  // 1. FactoryInitDialog: default OFF switch, toggles createGithubProject=true on confirm
  const calls = [];
  let successSummary = '';
  const initMounted = await uiEnv.mount(
    (props) => mod.createElement(mod.FactoryInitDialog, props),
    {
      repo: 'acme/demo',
      initialLocalPath: '/tmp/demo',
      hasExistingSubs: false,
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        return {
          initResult: {
            repo: args.repo,
            localPath: args.localPath,
            localPathValid: true,
            labelsPlan: [{ name: 'stage:work' }],
            filesPlan: [{ relPath: 'factory/config.json', action: 'create' }],
            githubProjectResult: args.createGithubProject
              ? { ok: true, project: { number: 19 } }
              : null,
          },
        };
      },
      onClose: () => {},
      onSuccess: (_state, summary) => {
        successSummary = summary;
      },
    },
    { ui: mod }
  );

  const projectSwitch = initMounted.findAll(
    (el) => el.props?.role === 'switch' && el.props?.id === 'factory-create-github-project'
  )[0];
  assert.ok(projectSwitch, 'FactoryInitDialog must render GitHub Projects switch');
  assert.equal(projectSwitch.props?.['aria-checked'], false, 'Switch must default to OFF');
  assert.ok(projectSwitch.props?.['aria-label']);
  const switchLabel = initMounted.findAll(
    (el) => el.tag === 'label' && el.props?.htmlFor === 'factory-create-github-project'
  )[0];
  assert.ok(switchLabel, 'Switch must have matching <Label htmlFor>');
  assert.ok(initMounted.textOf().includes('gh auth refresh -s project'));
  assert.ok(initMounted.textOf().includes('Board'));

  initMounted.clickElement(projectSwitch);
  await new Promise((r) => setTimeout(r, 220));
  initMounted.settle();

  const nextBtn = initMounted.findAll(
    (el) => el.tag === 'button' && initMounted.textOf(el).trim() === '下一步'
  )[0];
  initMounted.clickElement(nextBtn);
  await new Promise((r) => setTimeout(r, 30));
  initMounted.settle();

  assert.ok(initMounted.textOf().includes('GitHub Projects v2'));
  const confirmBtn = initMounted.findAll(
    (el) => el.tag === 'button' && initMounted.textOf(el).trim() === '确认初始化'
  )[0];
  initMounted.clickElement(confirmBtn);
  await new Promise((r) => setTimeout(r, 30));
  initMounted.settle();

  const confirmCall = calls.find((c) => c.name === 'ui_init_factory' && c.args?.dryRun === false);
  assert.equal(confirmCall?.args?.createGithubProject, true);
  assert.ok(successSummary.includes('#19'));

  // 2. SettingsDialog: handles missing scope gracefully, then renders #number + 打开 GitHub 看板 when linked
  let returnMissingScope = true;
  const openedUrls = [];
  const baseRepo = {
    id: 'repo:acme/demo',
    repo: 'acme/demo',
    alias: 'demo',
    localPath: '/tmp/demo',
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
  };
  let currentRepo = { ...baseRepo };

  const settingsMounted = await uiEnv.mount(
    (props) =>
      mod.createElement(
        mod.ToastProvider,
        null,
        mod.createElement(mod.TooltipProvider, null, mod.createElement(mod.SettingsDialog, props))
      ),
    {
      open: true,
      defaultTab: 'repo',
      repoConfig: currentRepo,
      subscriptions: [],
      callUiTool: async (name) => {
        if (name === 'ui_setup_github_project') {
          if (returnMissingScope) {
            return {
              ok: false,
              skipped: true,
              reason: 'missing_project_scope',
              hint: 'gh auth refresh -s project',
              error: '缺少 project 权限',
            };
          }
          const linkedProject = {
            enabled: true,
            number: 55,
            projectId: 'PVT_55',
            url: 'https://github.com/users/acme/projects/55',
            title: 'demo Task Dispatch',
            statusFieldId: 'PVTSSF_s',
            priorityFieldId: 'PVTSSF_p',
            statusOptionIds: {},
            priorityOptionIds: {},
            mode: 'factory-v3',
          };
          return {
            ok: true,
            project: linkedProject,
            importResult: { total: 2, syncedCount: 2, failedCount: 0 },
            hint: BOARD_VIEW_HINT,
            state: {
              config: { repos: [{ ...baseRepo, githubProject: linkedProject }], subscriptions: [] },
            },
          };
        }
        return {};
      },
      onStateUpdated: (nextState) => {
        const updated = nextState?.config?.repos?.find((r) => r.repo === 'acme/demo');
        if (updated) currentRepo = updated;
      },
      onClose: () => {},
      onOpenFactoryInit: () => {},
      onDeleteRepo: async () => {},
      onOpenExternalUrl: async (url) => {
        openedUrls.push(url);
        return true;
      },
    },
    { ui: mod }
  );

  const setupBtn = settingsMounted.findAll(
    (el) => el.tag === 'button' && settingsMounted.textOf(el).includes('创建 / 同步 GitHub 看板')
  )[0];
  assert.ok(setupBtn, 'RepoSettingsDialog must render 创建 / 同步 GitHub 看板 button');
  settingsMounted.clickElement(setupBtn);
  await new Promise((r) => setTimeout(r, 30));
  settingsMounted.settle();
  assert.ok(settingsMounted.textOf().includes('gh auth refresh -s project'));

  returnMissingScope = false;
  settingsMounted.clickElement(setupBtn);
  await new Promise((r) => setTimeout(r, 30));
  settingsMounted.settle();
  settingsMounted.update({
    open: true,
    repoConfig: currentRepo,
    subscriptions: [],
    callUiTool: async () => ({}),
    onStateUpdated: () => {},
    onClose: () => {},
    onOpenFactoryInit: () => {},
    onDeleteRepo: async () => {},
    onOpenExternalUrl: async (url) => {
      openedUrls.push(url);
      return true;
    },
  });

  assert.ok(settingsMounted.textOf().includes('#55'));
  const openBtn = settingsMounted.findAll(
    (el) => el.tag === 'button' && settingsMounted.textOf(el).includes('打开 GitHub 看板')
  )[0];
  assert.ok(openBtn, 'RepoSettingsDialog must render 打开 GitHub 看板 button once linked');
  settingsMounted.clickElement(openBtn);
  assert.deepEqual(openedUrls, ['https://github.com/users/acme/projects/55']);
});

test('Static hygiene: zero U+00B7, zero real tokens, and 3 production dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const filesToScan = [
    'src/shared/github-projects.mjs',
    'src/shared/config.mjs',
    'src/shared/factory-init.mjs',
    'src/server/mcp-server.mjs',
    'src/ui/types.ts',
    'src/ui/components/FactoryInitDialog.tsx',
    'src/ui/components/settings/SettingsDialog.tsx',
    'src/ui/components/settings/RepoGeneralTab.tsx',
    'src/ui/App.tsx',
    'test/github-projects.test.mjs',
  ];
  for (const rel of filesToScan) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${rel} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${rel} must not contain Slack tokens`);
  }
  const distHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'app.html'), 'utf8');
  assert.equal(distHtml.includes('\u00B7'), false, 'dist/app.html must not contain U+00B7');
});
