import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { HOST_ENV_ISOLATION_KEYS } from './helpers/env-isolation.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const GLOBAL_ISOLATION_PATH = path.join(PROJECT_ROOT, 'test', 'helpers', 'global-host-isolation.mjs');
const ENV_ISOLATION_PATH = path.join(PROJECT_ROOT, 'test', 'helpers', 'env-isolation.mjs');
const CODEX_ADAPTER_PATH = path.join(PROJECT_ROOT, 'src', 'shared', 'hosts', 'adapters', 'codex-adapter.mjs');

test('package.json scripts.test preloads global-host-isolation.mjs while preserving timeout and test glob', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const testScript = String(pkg?.scripts?.test || '');

  assert.match(testScript, /--import\s+\.\/test\/helpers\/global-host-isolation\.mjs/);
  assert.match(testScript, /--test-timeout=60000/);
  assert.match(testScript, /\btest\/\*\.test\.mjs\b/);
  assert.equal(testScript.includes('--test-force-exit'), false);

  const importIdx = testScript.indexOf('--import ./test/helpers/global-host-isolation.mjs');
  const globIdx = testScript.indexOf('test/*.test.mjs');
  assert.ok(importIdx >= 0 && globIdx > importIdx, '--import preload must precede test/*.test.mjs');
});

test('global-host-isolation.mjs delegates to env-isolation.mjs without duplicating host env key list', () => {
  const source = fs.readFileSync(GLOBAL_ISOLATION_PATH, 'utf8');

  assert.match(source, /from\s+['"]\.\/env-isolation\.mjs['"]/);
  assert.match(source, /\bisolateProcessHostEnv\b/);
  assert.match(source, /\bSymbol\.for\(/);
  assert.match(source, /\bownerPid\b/);
  assert.match(source, /\bprocess\.pid\b/);

  for (const key of HOST_ENV_ISOLATION_KEYS) {
    assert.equal(
      source.includes(key),
      false,
      `global-host-isolation.mjs must not duplicate env key literal: ${key}`
    );
  }
});

test('global --import isolates dirty host env across node --test subprocess, blocks sentinel execution, supports explicit mock override and per-test hooks', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-isolation-guard-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const fakeRealHome = path.join(tmpRoot, 'fake-real-home');
  const fakeRealCodex = path.join(tmpRoot, 'fake-real-codex');
  fs.mkdirSync(fakeRealHome, { recursive: true });
  fs.mkdirSync(fakeRealCodex, { recursive: true });

  const sentinelLog = path.join(tmpRoot, 'sentinel-invoked.log');
  const sentinelScript = path.join(tmpRoot, 'sentinel-codex.cjs');
  fs.writeFileSync(
    sentinelScript,
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(sentinelLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(0);\n`,
    { mode: 0o755 }
  );

  const explicitMockBin = path.join(tmpRoot, 'explicit-mock-codex.cjs');
  fs.writeFileSync(
    explicitMockBin,
    `#!${process.execPath}\nprocess.exit(0);\n`,
    { mode: 0o755 }
  );

  const childMetaFile = path.join(tmpRoot, 'child-meta.json');
  const fixturePath = path.join(tmpRoot, 'guard-fixture.test.mjs');

  const fixtureSource = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { codexAdapter } from ${JSON.stringify(pathToFileURL(CODEX_ADAPTER_PATH).href)};
import { HOST_ENV_ISOLATION_KEYS, installHostEnvIsolationHooks } from ${JSON.stringify(pathToFileURL(ENV_ISOLATION_PATH).href)};
import {
  GLOBAL_HOST_ISOLATION_SYMBOL,
  ensureGlobalHostIsolation,
  globalHostIsolation,
} from ${JSON.stringify(pathToFileURL(GLOBAL_ISOLATION_PATH).href)};

const FAKE_REAL_HOME = ${JSON.stringify(fakeRealHome)};
const FAKE_REAL_CODEX = ${JSON.stringify(fakeRealCodex)};
const SENTINEL_SCRIPT = ${JSON.stringify(sentinelScript)};
const EXPLICIT_MOCK_BIN = ${JSON.stringify(explicitMockBin)};
const CHILD_META_FILE = ${JSON.stringify(childMetaFile)};
const GLOBAL_ISOLATION_URL = ${JSON.stringify(pathToFileURL(GLOBAL_ISOLATION_PATH).href)};

const GLOBAL_HOME = process.env.HOME;
const GLOBAL_CODEX_HOME = process.env.CODEX_HOME;
const GLOBAL_ROOT = globalHostIsolation.root;

fs.writeFileSync(CHILD_META_FILE, JSON.stringify({
  pid: process.pid,
  root: GLOBAL_ROOT,
  home: GLOBAL_HOME,
  codexHome: GLOBAL_CODEX_HOME,
}));

test('ambient dirty host env is stripped and codexAdapter does not resolve real/sentinel codex', async () => {
  for (const key of HOST_ENV_ISOLATION_KEYS) {
    if (key === 'CODEX_HOME' || key === 'GITHUB_TASK_DISPATCH_CODEX_BIN') continue;
    assert.equal(Object.prototype.hasOwnProperty.call(process.env, key), false, key + ' must be stripped');
  }

  assert.notEqual(process.env.HOME, FAKE_REAL_HOME);
  assert.notEqual(process.env.CODEX_HOME, FAKE_REAL_CODEX);
  assert.equal(process.env.HOME, globalHostIsolation.homeDir);
  assert.equal(process.env.CODEX_HOME, globalHostIsolation.codexHome);
  assert.notEqual(process.env.GITHUB_TASK_DISPATCH_CODEX_BIN, SENTINEL_SCRIPT);
  assert.equal(fs.existsSync(process.env.GITHUB_TASK_DISPATCH_CODEX_BIN), false);

  const status = codexAdapter.getRuntimeStatus({ env: process.env });
  assert.equal(status.found, false);
  assert.equal(codexAdapter.isActiveInEnv(process.env), false);

  // Explicit override must still resolve the supplied mock binary
  const explicitStatus = codexAdapter.getRuntimeStatus({
    env: { ...process.env, GITHUB_TASK_DISPATCH_CODEX_BIN: EXPLICIT_MOCK_BIN },
  });
  assert.equal(explicitStatus.found, true);
  assert.equal(explicitStatus.bin, EXPLICIT_MOCK_BIN);
  assert.equal(explicitStatus.source, 'env');

  // Negative check: explicit nonexistent binary still reports found=false
  const missingExplicitStatus = codexAdapter.getRuntimeStatus({
    env: { ...process.env, GITHUB_TASK_DISPATCH_CODEX_BIN: path.join(GLOBAL_ROOT, 'missing-bin') },
  });
  assert.equal(missingExplicitStatus.found, false);

  // Re-importing and calling ensureGlobalHostIsolation in the same process is idempotent
  const exitCountBefore = process.listenerCount('exit');
  const mod2 = await import(GLOBAL_ISOLATION_URL + '?reimport=1');
  const again = ensureGlobalHostIsolation();
  assert.equal(mod2.globalHostIsolation, globalHostIsolation);
  assert.equal(again, globalHostIsolation);
  assert.equal(again.ownerPid, process.pid);
  assert.equal(process.listenerCount('exit'), exitCountBefore);
});

test.describe('compatibility with per-test installHostEnvIsolationHooks', () => {
  installHostEnvIsolationHooks(test);
  let perTestHome = '';

  test('runs inside per-test isolated dir', () => {
    perTestHome = process.env.HOME;
    assert.notEqual(perTestHome, GLOBAL_HOME);
    assert.notEqual(perTestHome, FAKE_REAL_HOME);
    assert.notEqual(process.env.CODEX_HOME, FAKE_REAL_CODEX);
    assert.equal(codexAdapter.getRuntimeStatus({ env: process.env }).found, false);
  });

  test('afterEach restores to global isolated temp dir rather than dirty host env', () => {
    assert.notEqual(perTestHome, '');
    assert.notEqual(process.env.HOME, FAKE_REAL_HOME);
    assert.notEqual(process.env.CODEX_HOME, FAKE_REAL_CODEX);
    assert.notEqual(process.env.HOME, perTestHome);
  });
});

test('after per-test suite completes, process remains in global isolated dirs', () => {
  assert.equal(process.env.HOME, GLOBAL_HOME);
  assert.equal(process.env.CODEX_HOME, GLOBAL_CODEX_HOME);
  assert.equal(fs.existsSync(GLOBAL_ROOT), true);
  assert.equal(globalThis[GLOBAL_HOST_ISOLATION_SYMBOL].ownerPid, process.pid);
});
`;
  fs.writeFileSync(fixturePath, fixtureSource, 'utf8');

  const dirtyEnv = {
    ...process.env,
    HOME: fakeRealHome,
    CODEX_HOME: fakeRealCodex,
    GTD_HOST_ID: 'codex',
    GTD_HOST: 'codex',
    CODEX_THREAD_ID: '01900000-0000-7000-8000-000000000999',
    CODEX_SESSION_ID: 'dirty-codex-session',
    GITHUB_TASK_DISPATCH_CODEX_BIN: sentinelScript,
    GTD_CODEX_APP_SERVER_URL: 'ws://127.0.0.1:9999',
    GTD_CODEX_APP_SERVER_TOKEN: 'dirty-token-value',
    ANTIGRAVITY_CONVERSATION_ID: 'dirty-agy-conv',
    ANTIGRAVITY_ROOT_CONVERSATION_ID: 'dirty-agy-root',
    ANTIGRAVITY_SOURCE_METADATA: '{}',
    ANTIGRAVITY_TRAJECTORY_ID: 'dirty-traj',
    ANTIGRAVITY_PROJECT_ID: 'dirty-proj',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234',
    ANTIGRAVITY_CSRF_TOKEN: 'dirty-csrf',
    CLAUDE_CODE_SESSION_ID: 'dirty-claude-session',
    GTD_CONVERSATION_ID: 'dirty-gtd-conv',
    MCP_CONVERSATION_ID: 'dirty-mcp-conv',
    DSH_HOME: path.join(tmpRoot, 'dirty-dsh-home'),
    DSH_SESSION_ID: 'dirty-dsh-session',
    DSH_WEB_URL: 'http://127.0.0.1:8888',
    GITHUB_TASK_DISPATCH_DSH_BIN: sentinelScript,
  };
  delete dirtyEnv.NODE_TEST_CONTEXT;

  const { stdout } = await execFileAsync(
    process.execPath,
    ['--test', '--test-reporter=tap', '--import', GLOBAL_ISOLATION_PATH, fixturePath],
    {
      cwd: PROJECT_ROOT,
      env: dirtyEnv,
      timeout: 30000,
    }
  );

  assert.match(stdout, /# tests 4\b/);
  assert.match(stdout, /# pass 4\b/);
  assert.match(stdout, /# fail 0\b/);
  assert.match(stdout, /# skipped 0\b/);
  assert.equal(fs.existsSync(sentinelLog), false, 'sentinel codex binary must never be executed');
  assert.deepEqual(fs.readdirSync(fakeRealCodex), [], 'fake real CODEX_HOME must have zero writes');
  assert.deepEqual(fs.readdirSync(fakeRealHome), [], 'fake real HOME must have zero writes');

  assert.equal(fs.existsSync(childMetaFile), true);
  const childMeta = JSON.parse(fs.readFileSync(childMetaFile, 'utf8'));
  assert.notEqual(childMeta.pid, process.pid);
  assert.equal(
    fs.existsSync(childMeta.root),
    false,
    'child global isolation temp directory must be cleaned up on child exit'
  );
});

test('ownerPid mismatch boundary creates isolated state for current pid without invoking foreign restore', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-ownerpid-guard-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const foreignMarker = path.join(tmpRoot, 'foreign-restore-called');
  const script = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const sym = Symbol.for('github-task-dispatch.test.global-host-isolation');
const foreignState = {
  ownerPid: process.pid + 999999,
  root: ${JSON.stringify(tmpRoot)},
  restore() {
    fs.writeFileSync(${JSON.stringify(foreignMarker)}, 'called');
  },
};
globalThis[sym] = foreignState;

const mod = await import(${JSON.stringify(pathToFileURL(GLOBAL_ISOLATION_PATH).href)});
assert.equal(mod.globalHostIsolation.ownerPid, process.pid);
assert.notEqual(mod.globalHostIsolation.root, ${JSON.stringify(tmpRoot)});
assert.equal(fs.existsSync(${JSON.stringify(foreignMarker)}), false);
`;

  const scriptPath = path.join(tmpRoot, 'ownerpid-check.mjs');
  fs.writeFileSync(scriptPath, script, 'utf8');

  await execFileAsync(process.execPath, [scriptPath], {
    cwd: PROJECT_ROOT,
    timeout: 15000,
  });

  assert.equal(fs.existsSync(foreignMarker), false);
});
