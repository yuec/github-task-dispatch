import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { LATEST_SCHEMA_VERSION, SCHEMA_MIGRATIONS } from '../src/shared/db/migrations.mjs';
import { initBaselineSchema } from '../src/shared/db/schema.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const INSTALL_SCRIPT = path.join(WORKTREE_ROOT, 'scripts', 'install-local.mjs');
const PREFLIGHT_PATH = path.join(WORKTREE_ROOT, 'scripts', 'install-preflight.mjs');
const MIGRATION_V8_PATH = path.join(WORKTREE_ROOT, 'src', 'shared', 'db', 'migration-v8.mjs');
const CODEX_PLUGIN_PATH = path.join(WORKTREE_ROOT, 'scripts', 'codex-plugin.mjs');

const MIDDLE_DOT = '\u00b7';

const CODEX_STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const [group, op, id] = process.argv.slice(2);
const source = home + '/.github-task-dispatch/installs/codex';
const cache = home + '/codex-plugin-cache';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
let result = {};
if (group === 'plugin' && op === 'add') {
  const market = read(home + '/.agents/plugins/marketplace.json');
  if (id !== 'github-task-dispatch@' + market.name) process.exit(2);
  fs.cpSync(source, cache, { recursive: true });
  result = { pluginId: id, installedPath: cache };
} else if (group === 'plugin' && op === 'remove') {
  fs.rmSync(cache, { recursive: true, force: true });
} else if (group === 'mcp' && op === 'list') {
  result = [];
  if (fs.existsSync(cache)) {
    const [name, transport] = Object.entries(read(cache + '/mcp.json').mcpServers)[0];
    transport.env.PLUGIN_ROOT = cache;
    transport.args[0] = transport.args[0].replace('$' + '{PLUGIN_ROOT}', cache);
    result.push({ name, enabled: true, transport });
  }
} else {
  process.exit(3);
}
console.log(JSON.stringify(result));
`;

function makeTmpDir(t, prefix = 'gtd-preflight-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function lineCount(relPath) {
  const raw = fs.readFileSync(path.join(WORKTREE_ROOT, relPath), 'utf8');
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function createStubEnv(t) {
  const tmpHome = makeTmpDir(t, 'gtd-pf-home-');
  const binDir = makeTmpDir(t, 'gtd-pf-bin-');

  const npmStub = path.join(binDir, 'npm');
  fs.writeFileSync(
    npmStub,
    `#!/bin/sh
if [ ! -e "$PWD/node_modules" ]; then
  ln -s ${JSON.stringify(path.join(WORKTREE_ROOT, 'node_modules'))} "$PWD/node_modules"
fi
exit 0
`,
    { mode: 0o755 }
  );

  const codexStub = path.join(binDir, 'codex-stub.cjs');
  fs.writeFileSync(codexStub, CODEX_STUB, { mode: 0o755 });

  const dshStub = path.join(binDir, 'dsh-stub.sh');
  fs.writeFileSync(dshStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const env = {
    ...process.env,
    HOME: tmpHome,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    GITHUB_TASK_DISPATCH_CODEX_BIN: codexStub,
    GITHUB_TASK_DISPATCH_DSH_BIN: dshStub,
  };
  delete env.GITHUB_TASK_DISPATCH_HOME;
  delete env.GITHUB_TASK_DISPATCH_INSTALL_DIR;
  delete env.GITHUB_TASK_DISPATCH_DATA_DIR;

  return { tmpHome, binDir, env };
}

function runInstallRaw(args, env) {
  try {
    const stdout = execFileSync(process.execPath, [INSTALL_SCRIPT, ...args], {
      cwd: WORKTREE_ROOT,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout, stderr: '', combined: stdout };
  } catch (err) {
    const stdout = String(err?.stdout || '');
    const stderr = String(err?.stderr || '');
    return { ok: false, status: err?.status ?? 1, stdout, stderr, combined: `${stdout}\n${stderr}` };
  }
}

function createCurrentDb(dbPath, { userVersion = LATEST_SCHEMA_VERSION, wal = false } = {}) {
  const conn = new DatabaseSync(dbPath);
  if (wal) conn.exec('PRAGMA journal_mode = WAL;');
  conn.exec(`CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER); PRAGMA user_version = ${userVersion};`);
  conn.close();
}

function createV7Db(dbPath, { seedRepo = 'acme/alpha', seedSubId = '', seedBlockerRepo = '' } = {}) {
  const conn = new DatabaseSync(dbPath);
  initBaselineSchema(conn);
  if (seedRepo) {
    conn
      .prepare("INSERT INTO repos_sync_state (repo, etag, last_poll_at, updated_at) VALUES (?, 'e1', 1000, 1000)")
      .run(seedRepo);
  }
  if (seedSubId) {
    conn
      .prepare("INSERT INTO channel_cursors (subscription_id, provider, channel_id, cursor, updated_at) VALUES (?, 'slack', 'C123', '1', 1000)")
      .run(seedSubId);
  }
  if (seedBlockerRepo) {
    conn
      .prepare("INSERT INTO issue_dependencies (repo, issue_number, blocked_by_repo, blocked_by_number, synced_at) VALUES (?, 1, ?, 2, 1000)")
      .run(seedRepo || 'acme/alpha', seedBlockerRepo);
  }
  conn.exec('PRAGMA user_version = 7');
  conn.close();
}

function writeLegacyV7Config(cfgPath, repos = [{ id: 'repo:acme/alpha', repo: 'acme/alpha', enabled: true }], subs = []) {
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify({ version: 3, dispatchEnabled: false, repos, subscriptions: subs }, null, 2)}\n`,
    'utf8'
  );
}

function spawnDummyAliveProcess(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        assert.match(String(err?.code || err), /ESRCH|EPERM/);
      }
    }
  });
  return child;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test('static contracts: generic preflight without v7 hardcode, zero DB cycles, manifests, codex verify list, and test fixtures', () => {
  assert.equal(fs.existsSync(PREFLIGHT_PATH), true, 'scripts/install-preflight.mjs must exist');
  const pfSrc = fs.readFileSync(PREFLIGHT_PATH, 'utf8');
  const migV8Src = fs.readFileSync(MIGRATION_V8_PATH, 'utf8');
  const codexPluginSrc = fs.readFileSync(CODEX_PLUGIN_PATH, 'utf8');

  // Correct URI encoding, generic migration loop, zero prune-orphans import, zero U+00B7.
  assert.match(pfSrc, /pathToFileURL/);
  assert.doesNotMatch(pfSrc, /\bencodeURI\s*\(/);
  assert.doesNotMatch(pfSrc, /schemaVersion\s*===?\s*7|userVersion\s*===?\s*7/);
  assert.match(pfSrc, /SCHEMA_MIGRATIONS/);
  assert.match(pfSrc, /\.preflight\b/);
  assert.doesNotMatch(pfSrc, /prune-orphans/);
  assert.equal(pfSrc.includes(MIDDLE_DOT), false, 'install-preflight.mjs contains U+00B7');

  assert.match(migV8Src, /export\s+function\s+preflightSchemaV8\b/);
  assert.doesNotMatch(migV8Src, /prune-orphans\.mjs/);
  assert.ok(lineCount('src/shared/db/migration-v8.mjs') <= 800);

  // SCHEMA_MIGRATIONS v8 entry mounts preflightSchemaV8.
  const v8Entry = SCHEMA_MIGRATIONS.find((m) => m.version === 8);
  assert.equal(typeof v8Entry?.preflight, 'function', 'SCHEMA_MIGRATIONS v8 entry must mount preflightSchemaV8');

  // Zero circular imports inside src/shared/db/*.mjs.
  const dbDir = path.join(WORKTREE_ROOT, 'src', 'shared', 'db');
  const graph = new Map();
  for (const file of fs.readdirSync(dbDir).filter((f) => f.endsWith('.mjs'))) {
    const full = path.join(dbDir, file);
    const text = fs.readFileSync(full, 'utf8');
    const deps = [];
    for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(dbDir, m[1]);
      if (target.startsWith(`${dbDir}${path.sep}`)) deps.push(target);
    }
    graph.set(full, deps);
  }
  const visited = new Set();
  const stack = new Set();
  const visit = (node) => {
    if (stack.has(node)) assert.fail(`Circular import detected in src/shared/db: ${path.basename(node)}`);
    if (visited.has(node)) return;
    stack.add(node);
    for (const dep of graph.get(node) || []) visit(dep);
    stack.delete(node);
    visited.add(node);
  };
  for (const node of graph.keys()) visit(node);

  // All 3 adapter manifests include "src/client".
  for (const hostId of ['antigravity', 'codex', 'deepseek-harness']) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(WORKTREE_ROOT, 'adapters', hostId, 'adapter.json'), 'utf8')
    );
    assert.ok(
      Array.isArray(manifest.includeItems) && manifest.includeItems.includes('src/client'),
      `adapters/${hostId}/adapter.json must include "src/client"`
    );
  }

  // scripts/codex-plugin.mjs checks exact concrete paths (no wildcards).
  for (const rel of [
    'src/control/server.mjs',
    'src/control/tls-pin.mjs',
    'src/control/events.mjs',
    'src/control/daemon.mjs',
    'src/client/control-client.mjs',
    'src/server/client-state.mjs',
  ]) {
    assert.ok(codexPluginSrc.includes(`'${rel}'`) || codexPluginSrc.includes(`"${rel}"`), `codex-plugin.mjs missing ${rel}`);
  }
  assert.doesNotMatch(codexPluginSrc, /src\/(?:control|client)\/\*/);

  // 3 fake-repo test fixtures stay aligned.
  const installedTestSrc = fs.readFileSync(path.join(WORKTREE_ROOT, 'test/install-local-installed.test.mjs'), 'utf8');
  assert.match(installedTestSrc, /'src\/control'/);
  assert.match(installedTestSrc, /'src\/client'/);
  for (const rel of ['test/deepseek-harness-adapter.test.mjs', 'test/codex-adapter.test.mjs']) {
    const src = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.match(src, /install-preflight\.mjs/, `${rel} must copy scripts/install-preflight.mjs`);
  }
});

test('preflight positive cases: missing DB, 0-byte DB, current DB without config, special chars URI, host-managed & legacy locks, and --host installed bundle sync', (t) => {
  const { tmpHome, env } = createStubEnv(t);

  // 1. Missing dispatch.db & missing config.json -> PASS.
  const installDir = makeTmpDir(t, 'gtd-pf-inst-');
  const dataMissing = makeTmpDir(t, 'gtd-pf-missing-');
  const rMissing = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataMissing,
  });
  assert.equal(rMissing.ok, true, rMissing.combined);

  // 2. 0-byte regular empty dispatch.db with no/empty -wal and no config.json -> PASS.
  const dataEmpty = makeTmpDir(t, 'gtd-pf-empty-');
  fs.writeFileSync(path.join(dataEmpty, 'dispatch.db'), Buffer.alloc(0));
  fs.writeFileSync(path.join(dataEmpty, 'dispatch.db-wal'), Buffer.alloc(0));
  const rEmpty = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataEmpty,
  });
  assert.equal(rEmpty.ok, true, rEmpty.combined);
  assert.equal(fs.statSync(path.join(dataEmpty, 'dispatch.db')).size, 0);

  // 3. Current-version DB without config.json -> PASS, zero bytes modified, zero -wal/-shm created.
  const dataCurr = makeTmpDir(t, 'gtd-pf-curr-');
  const currDb = path.join(dataCurr, 'dispatch.db');
  createCurrentDb(currDb);
  const currHash = sha256File(currDb);
  const rCurr = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataCurr,
  });
  assert.equal(rCurr.ok, true, rCurr.combined);
  assert.equal(sha256File(currDb), currHash);
  assert.equal(fs.existsSync(`${currDb}-wal`), false);
  assert.equal(fs.existsSync(`${currDb}-shm`), false);

  // 4. Special chars (#, ?, %, space) in path with no -wal -> pathToFileURL + mode=ro&immutable=1 succeeds with zero side-effect files.
  const specialParent = makeTmpDir(t, 'gtd-pf-special-');
  const specialData = path.join(specialParent, 'dir #1?a%20b c');
  fs.mkdirSync(specialData, { recursive: true });
  const specialDb = path.join(specialData, 'dispatch.db');
  createCurrentDb(specialDb);
  const specialHash = sha256File(specialDb);
  const rSpecial = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: specialData,
  });
  assert.equal(rSpecial.ok, true, rSpecial.combined);
  assert.equal(sha256File(specialDb), specialHash);
  assert.deepEqual(fs.readdirSync(specialData), ['dispatch.db']);

  // 5. Live sidecar.lock with mode: 'host-managed' or legacy lock without mode -> PASS.
  const alive = spawnDummyAliveProcess(t);
  for (const lockMeta of [
    { pid: alive.pid, startedAt: Date.now(), mode: 'host-managed', dataDir: dataCurr },
    { pid: alive.pid, startedAt: Date.now(), dataDir: dataCurr },
  ]) {
    fs.writeFileSync(path.join(dataCurr, 'sidecar.lock'), JSON.stringify(lockMeta));
    const res = runInstallRaw(['--host', 'antigravity'], {
      ...env,
      GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataCurr,
    });
    assert.equal(res.ok, true, `expected lock ${JSON.stringify(lockMeta)} to pass: ${res.combined}`);
  }
  fs.rmSync(path.join(dataCurr, 'sidecar.lock'), { force: true });

  // 6. Dead standalone-control lock -> PASS.
  fs.writeFileSync(
    path.join(dataCurr, 'sidecar.lock'),
    JSON.stringify({ pid: 999999, startedAt: 1, mode: 'standalone-control', dataDir: dataCurr })
  );
  const rDead = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataCurr,
  });
  assert.equal(rDead.ok, true, rDead.combined);

  // 7. Valid non-empty v7 DB with valid config.json -> PASS with zero DB/config writes and zero backups created.
  const dataV7 = makeTmpDir(t, 'gtd-pf-v7-ok-');
  const v7Db = path.join(dataV7, 'dispatch.db');
  const v7Cfg = path.join(dataV7, 'config.json');
  createV7Db(v7Db, { seedRepo: 'acme/alpha' });
  writeLegacyV7Config(v7Cfg, [{ id: 'repo:acme/alpha', repo: 'acme/alpha', enabled: true }], []);
  const v7DbHash = sha256File(v7Db);
  const v7CfgHash = sha256File(v7Cfg);
  const rV7 = runInstallRaw(['--host', 'antigravity'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataV7,
  });
  assert.equal(rV7.ok, true, rV7.combined);
  assert.equal(sha256File(v7Db), v7DbHash);
  assert.equal(sha256File(v7Cfg), v7CfgHash);
  assert.deepEqual(fs.readdirSync(dataV7).sort(), ['config.json', 'dispatch.db']);

  // 8. --host installed syncs src/client and src/control into bundles and Codex plugin cache.
  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  const rInstalled = runInstallRaw(['--host', 'installed'], env);
  assert.equal(rInstalled.ok, true, rInstalled.combined);
  for (const root of [agyDir, codexDir, path.join(tmpHome, 'codex-plugin-cache')]) {
    assert.equal(fs.existsSync(path.join(root, 'src', 'client', 'control-client.mjs')), true, root);
    assert.equal(fs.existsSync(path.join(root, 'src', 'control', 'server.mjs')), true, root);
    assert.equal(fs.existsSync(path.join(root, 'src', 'server', 'client-state.mjs')), true, root);
  }
});

test('preflight fail-closed: high version, corrupt/truncated/0-byte+WAL, symlinks, live standalone-control lock, WAL read-only dir, write lock, and v7 errors', async (t) => {
  const { env } = createStubEnv(t);
  const installDir = makeTmpDir(t, 'gtd-pf-fail-inst-');
  const sentinel = path.join(installDir, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'untouched');

  const expectFail = (dataDir, pattern, label) => {
    const res = runInstallRaw(['--host', 'antigravity'], {
      ...env,
      GITHUB_TASK_DISPATCH_INSTALL_DIR: installDir,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    });
    assert.equal(res.ok, false, `${label} must fail closed`);
    assert.match(res.combined, pattern, `${label} output mismatch: ${res.combined}`);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched', `${label} must not touch install dir`);
    return res;
  };

  // 1. user_version = 99 -> SCHEMA_DOWNGRADE_BLOCKED with version diff, dataDir, backup/upgrade guidance.
  const d99 = makeTmpDir(t, 'gtd-pf-v99-');
  const db99 = path.join(d99, 'dispatch.db');
  createCurrentDb(db99, { userVersion: 99 });
  const h99 = sha256File(db99);
  const r99 = expectFail(d99, /SCHEMA_DOWNGRADE_BLOCKED/, 'user_version=99');
  assert.ok(r99.combined.includes('99') && r99.combined.includes(d99), r99.combined);
  assert.match(r99.combined, /backup|upgrade|备份|升级/i);
  assert.equal(sha256File(db99), h99);

  // 2. Uncheckpointed WAL frame holding user_version = 99 -> immutable=1 disabled so WAL frame is seen!
  const dWal99 = makeTmpDir(t, 'gtd-pf-wal99-');
  const dbWal99 = path.join(dWal99, 'dispatch.db');
  const w99 = new DatabaseSync(dbWal99);
  w99.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  w99.exec(`CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT); PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
  w99.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  w99.exec('PRAGMA user_version = 99;');
  const snapMain = fs.readFileSync(dbWal99);
  const snapWal = fs.readFileSync(`${dbWal99}-wal`);
  w99.close();
  fs.writeFileSync(dbWal99, snapMain);
  fs.writeFileSync(`${dbWal99}-wal`, snapWal);
  const hWal99Main = sha256File(dbWal99);
  const hWal99Wal = sha256File(`${dbWal99}-wal`);
  expectFail(dWal99, /SCHEMA_DOWNGRADE_BLOCKED/, 'uncheckpointed WAL v99');
  assert.equal(sha256File(dbWal99), hWal99Main);
  assert.equal(sha256File(`${dbWal99}-wal`), hWal99Wal);

  // 3. Corrupt random bytes DB (>= 100 bytes).
  const dCorrupt = makeTmpDir(t, 'gtd-pf-corrupt-');
  const dbCorrupt = path.join(dCorrupt, 'dispatch.db');
  fs.writeFileSync(dbCorrupt, crypto.randomBytes(256));
  const hCorrupt = sha256File(dbCorrupt);
  expectFail(dCorrupt, /DB_CORRUPT_OR_UNREADABLE/, 'corrupt random bytes');
  assert.equal(sha256File(dbCorrupt), hCorrupt);

  // 4. Truncated DB (< 100 bytes, non-zero).
  const dTrunc = makeTmpDir(t, 'gtd-pf-trunc-');
  const dbTrunc = path.join(dTrunc, 'dispatch.db');
  fs.writeFileSync(dbTrunc, Buffer.from('SQLite format 3\0short'));
  const hTrunc = sha256File(dbTrunc);
  expectFail(dTrunc, /DB_CORRUPT_OR_UNREADABLE/, 'truncated DB');
  assert.equal(sha256File(dbTrunc), hTrunc);

  // 5. 0-byte main DB paired with non-empty -wal.
  const dZeroWal = makeTmpDir(t, 'gtd-pf-zerowal-');
  const dbZeroWal = path.join(dZeroWal, 'dispatch.db');
  fs.writeFileSync(dbZeroWal, Buffer.alloc(0));
  fs.writeFileSync(`${dbZeroWal}-wal`, crypto.randomBytes(64));
  const hZeroWal = sha256File(`${dbZeroWal}-wal`);
  expectFail(dZeroWal, /DB_CORRUPT_OR_UNREADABLE/, '0-byte DB with non-empty WAL');
  assert.equal(sha256File(`${dbZeroWal}-wal`), hZeroWal);

  // 6. Symlink dispatch.db, -wal, -shm, and config.json (on non-empty v7 DB).
  const dSymTarget = makeTmpDir(t, 'gtd-pf-sym-tgt-');
  const realDb = path.join(dSymTarget, 'real.db');
  createCurrentDb(realDb);
  const realHash = sha256File(realDb);

  const dSymDb = makeTmpDir(t, 'gtd-pf-sym-db-');
  fs.symlinkSync(realDb, path.join(dSymDb, 'dispatch.db'));
  expectFail(dSymDb, /symlink|DB_CORRUPT_OR_UNREADABLE/i, 'symlink dispatch.db');
  assert.equal(sha256File(realDb), realHash);

  const dSymWal = makeTmpDir(t, 'gtd-pf-sym-wal-');
  createCurrentDb(path.join(dSymWal, 'dispatch.db'));
  fs.symlinkSync(path.join(dSymTarget, 'missing.wal'), path.join(dSymWal, 'dispatch.db-wal'));
  expectFail(dSymWal, /symlink|DB_CORRUPT_OR_UNREADABLE/i, 'symlink -wal');

  const dSymShm = makeTmpDir(t, 'gtd-pf-sym-shm-');
  createCurrentDb(path.join(dSymShm, 'dispatch.db'));
  fs.symlinkSync(path.join(dSymTarget, 'missing.shm'), path.join(dSymShm, 'dispatch.db-shm'));
  expectFail(dSymShm, /symlink|DB_CORRUPT_OR_UNREADABLE/i, 'symlink -shm');

  const dSymCfg = makeTmpDir(t, 'gtd-pf-sym-cfg-');
  createV7Db(path.join(dSymCfg, 'dispatch.db'), { seedRepo: 'acme/alpha' });
  const realCfg = path.join(dSymTarget, 'real-config.json');
  writeLegacyV7Config(realCfg);
  fs.symlinkSync(realCfg, path.join(dSymCfg, 'config.json'));
  expectFail(dSymCfg, /symlink|DB_CORRUPT_OR_UNREADABLE/i, 'symlink config.json');

  // 7. Live sidecar.lock with mode: 'standalone-control' -> fails closed with stop command.
  const dLock = makeTmpDir(t, 'gtd-pf-lock-');
  const alive = spawnDummyAliveProcess(t);
  fs.writeFileSync(
    path.join(dLock, 'sidecar.lock'),
    JSON.stringify({ pid: alive.pid, startedAt: Date.now(), mode: 'standalone-control', dataDir: dLock })
  );
  expectFail(dLock, /standalone-control|control daemon stop/i, 'live standalone-control lock');
  assert.equal(isPidAlive(alive.pid), true, 'preflight must not kill standalone-control daemon');

  // 8. chmod 0555 read-only directory containing WAL DB + non-empty -wal without -shm.
  const dRo = makeTmpDir(t, 'gtd-pf-ro-');
  const dbRo = path.join(dRo, 'dispatch.db');
  const wRo = new DatabaseSync(dbRo);
  wRo.exec(`PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1); PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
  const roWalBytes = fs.existsSync(`${dbRo}-wal`) ? fs.readFileSync(`${dbRo}-wal`) : Buffer.alloc(0);
  wRo.close();
  assert.ok(roWalBytes.length > 0, 'fixture must produce non-empty WAL');
  fs.writeFileSync(`${dbRo}-wal`, roWalBytes);
  fs.rmSync(`${dbRo}-shm`, { force: true });
  const hRoMain = sha256File(dbRo);
  const hRoWal = sha256File(`${dbRo}-wal`);
  fs.chmodSync(dRo, 0o555);
  try {
    expectFail(dRo, /SQLITE_CANTOPEN|SQLITE_READONLY|DB_CORRUPT_OR_UNREADABLE|read-?only|只读/i, 'chmod 0555 WAL DB');
  } finally {
    if (fs.existsSync(dRo)) {
      fs.chmodSync(dRo, 0o755);
    }
  }
  assert.equal(sha256File(dbRo), hRoMain);
  assert.equal(sha256File(`${dbRo}-wal`), hRoWal);

  // 9. Active exclusive write lock (WAL + locking_mode=EXCLUSIVE + BEGIN IMMEDIATE + INSERT) held by a separate process
  // so sha256File() in the test runner does not close an fd on the same process and drop POSIX fcntl locks.
  const dBusy = makeTmpDir(t, 'gtd-pf-busy-');
  const dbBusy = path.join(dBusy, 'dispatch.db');
  const busyHolderScript = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t (x TEXT); PRAGMA user_version = ' + Number(process.argv[2]) + ';');
    db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES ('locked');");
    process.stdout.write('LOCKED\\n');
    setInterval(() => {}, 10000);
  `;
  const busyChild = spawn(process.execPath, ['--input-type=module', '-e', busyHolderScript, dbBusy, String(LATEST_SCHEMA_VERSION)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (busyChild.exitCode === null && busyChild.signalCode === null) {
      try {
        busyChild.kill('SIGKILL');
      } catch (err) {
        assert.match(String(err?.code || err), /ESRCH|EPERM/);
      }
    }
  });
  await new Promise((resolve, reject) => {
    let out = '';
    let errOut = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for busy holder: ${errOut}`)), 5000);
    busyChild.stderr.on('data', (c) => { errOut += c.toString(); });
    busyChild.stdout.on('data', (c) => {
      out += c.toString();
      if (out.includes('LOCKED')) {
        clearTimeout(timer);
        resolve();
      }
    });
    busyChild.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Busy holder exited early (${code}): ${errOut}`));
    });
  });
  const hBusy = sha256File(dbBusy);
  expectFail(dBusy, /SQLITE_BUSY|locked|DB_CORRUPT_OR_UNREADABLE/i, 'active write lock');
  assert.equal(sha256File(dbBusy), hBusy);

  // 10. Non-empty v7 DB missing config.json -> fail closed via preflightSchemaV8.
  const dV7NoCfg = makeTmpDir(t, 'gtd-pf-v7-nocfg-');
  const dbV7NoCfg = path.join(dV7NoCfg, 'dispatch.db');
  createV7Db(dbV7NoCfg, { seedRepo: 'acme/alpha' });
  const hV7NoCfg = sha256File(dbV7NoCfg);
  expectFail(dV7NoCfg, /config|scopeMapping|Schema v8/i, 'non-empty v7 DB missing config.json');
  assert.equal(sha256File(dbV7NoCfg), hV7NoCfg);

  // 11. Non-empty v7 DB with orphan bare repo row -> fail closed via preflightSchemaV8.
  const dV7Orphan = makeTmpDir(t, 'gtd-pf-v7-orphan-');
  const dbV7Orphan = path.join(dV7Orphan, 'dispatch.db');
  createV7Db(dbV7Orphan, { seedRepo: 'acme/orphan', seedSubId: 'sub:orphan', seedBlockerRepo: 'acme/missing' });
  writeLegacyV7Config(path.join(dV7Orphan, 'config.json'), [{ id: 'repo:acme/other', repo: 'acme/other', enabled: true }], []);
  const hV7Orphan = sha256File(dbV7Orphan);
  expectFail(dV7Orphan, /prune-orphans|orphan|missing deterministic scopeKey/i, 'v7 orphan row');
  assert.equal(sha256File(dbV7Orphan), hV7Orphan);

  // 12. Non-empty v7 DB with ambiguous bare repo row (2 accounts for same owner/repo).
  const dV7Ambig = makeTmpDir(t, 'gtd-pf-v7-ambig-');
  const dbV7Ambig = path.join(dV7Ambig, 'dispatch.db');
  createV7Db(dbV7Ambig, { seedRepo: 'acme/alpha' });
  fs.writeFileSync(
    path.join(dV7Ambig, 'config.json'),
    `${JSON.stringify(
      {
        version: 3,
        githubAccounts: [
          { id: 'work', host: 'github.com', source: 'token', login: 'a' },
          { id: 'personal', host: 'github.com', source: 'token', login: 'b' },
        ],
        repos: [
          { id: 'r1', repo: 'acme/alpha', githubAccountId: 'work', enabled: true },
          { id: 'r2', repo: 'acme/alpha', githubAccountId: 'personal', enabled: true },
        ],
        subscriptions: [],
      },
      null,
      2
    )}\n`,
    'utf8'
  );
  const hV7Ambig = sha256File(dbV7Ambig);
  expectFail(dV7Ambig, /ambiguous/i, 'v7 ambiguous bare repo row');
  assert.equal(sha256File(dbV7Ambig), hV7Ambig);

  // 13. Non-empty v7 DB with leftover .v8.staged crash artifact.
  const dV7Staged = makeTmpDir(t, 'gtd-pf-v7-staged-');
  const dbV7Staged = path.join(dV7Staged, 'dispatch.db');
  const cfgV7Staged = path.join(dV7Staged, 'config.json');
  createV7Db(dbV7Staged, { seedRepo: 'acme/alpha' });
  writeLegacyV7Config(cfgV7Staged);
  fs.writeFileSync(`${cfgV7Staged}.v8.staged`, '{}');
  expectFail(dV7Staged, /staged|incomplete/i, 'v7 leftover .v8.staged');

  // 14. Direct read-only execution of preflightSchemaV8(conn, ctx).
  const v8Mod = await import(pathToFileURL(MIGRATION_V8_PATH).href);
  assert.equal(typeof v8Mod.preflightSchemaV8, 'function');
  const roConn = new DatabaseSync(dbV7Orphan, { readOnly: true });
  t.after(() => roConn.close());
  assert.throws(
    () =>
      v8Mod.preflightSchemaV8(roConn, {
        configPath: path.join(dV7Orphan, 'config.json'),
        dbPath: dbV7Orphan,
        dataDir: dV7Orphan,
      }),
    /prune-orphans|orphan|missing deterministic scopeKey/i
  );
});

test('all-or-nothing ordering: single-host and --host installed run preflight BEFORE pausing, stopping, or modifying any host', (t) => {
  const { tmpHome, env } = createStubEnv(t);

  // A. Single-host managed-child mode: codex fails preflight -> NOT paused, live dummy NOT stopped, install dir untouched.
  const singleInst = makeTmpDir(t, 'gtd-pf-single-inst-');
  const singleSentinel = path.join(singleInst, 'keep.txt');
  fs.writeFileSync(singleSentinel, 'single-untouched');
  const singleData = makeTmpDir(t, 'gtd-pf-single-data-');
  createCurrentDb(path.join(singleData, 'dispatch.db'), { userVersion: 99 });
  const singleAlive = spawnDummyAliveProcess(t);
  fs.writeFileSync(
    path.join(singleData, 'sidecar.lock'),
    JSON.stringify({ pid: singleAlive.pid, startedAt: Date.now(), mode: 'host-managed', dataDir: singleData })
  );
  const singleRes = runInstallRaw(['--host', 'codex'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: singleInst,
    GITHUB_TASK_DISPATCH_DATA_DIR: singleData,
  });
  assert.equal(singleRes.ok, false, 'single-host install must fail on v99 DB');
  assert.match(singleRes.combined, /SCHEMA_DOWNGRADE_BLOCKED/);
  assert.equal(fs.existsSync(path.join(singleData, 'sidecar.lifecycle.paused')), false, 'must not pause before preflight');
  assert.equal(isPidAlive(singleAlive.pid), true, 'must not stop managed sidecar before preflight');
  assert.equal(fs.readFileSync(singleSentinel, 'utf8'), 'single-untouched');

  // B. --host installed: host 1 (antigravity) passes preflight, host 2 (codex) fails -> host 1 untouched, host 2 not paused/stopped/modified.
  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  const codexData = path.join(tmpHome, '.github-task-dispatch', 'hosts', 'codex');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(codexData, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'keep-agy.txt'), 'agy-untouched');
  fs.writeFileSync(path.join(codexDir, 'keep-codex.txt'), 'codex-untouched');
  const codexDb = path.join(codexData, 'dispatch.db');
  createCurrentDb(codexDb, { userVersion: 99 });
  const codexDbHash = sha256File(codexDb);
  const codexAlive = spawnDummyAliveProcess(t);
  fs.writeFileSync(
    path.join(codexData, 'sidecar.lock'),
    JSON.stringify({ pid: codexAlive.pid, startedAt: Date.now(), mode: 'host-managed', dataDir: codexData })
  );

  const installedRes = runInstallRaw(['--host', 'installed'], env);
  assert.equal(installedRes.ok, false, '--host installed must fail when codex preflight fails');
  assert.match(installedRes.combined, /SCHEMA_DOWNGRADE_BLOCKED/);
  assert.deepEqual(fs.readdirSync(agyDir), ['keep-agy.txt'], 'host 1 must not be modified when host 2 fails preflight');
  assert.deepEqual(fs.readdirSync(codexDir), ['keep-codex.txt'], 'host 2 must not be modified');
  assert.equal(fs.existsSync(path.join(codexData, 'sidecar.lifecycle.paused')), false, 'host 2 must not be paused');
  assert.equal(isPidAlive(codexAlive.pid), true, 'host 2 managed sidecar must not be stopped');
  assert.equal(sha256File(codexDb), codexDbHash, 'host 2 DB must stay byte-identical');
});
