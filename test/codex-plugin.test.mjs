import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { LATEST_SCHEMA_VERSION } from '../src/shared/db/migrations.mjs';

const installer = fileURLToPath(new URL('../scripts/install-local.mjs', import.meta.url));
const projectRoot = path.resolve(path.dirname(installer), '..');
const name = 'github-task-dispatch';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

// Simulate the CLI's preference for a direct MCP registration over a plugin
// server with the same name. All files and commands stay inside the test HOME.
const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const [group, op, id] = process.argv.slice(2);
const source = home + '/.github-task-dispatch/installs/codex';
const cache = home + '/cache';
const direct = home + '/direct.json';
const read = file => JSON.parse(fs.readFileSync(file));
let result = {};
if (group === 'plugin' && op === 'add') {
  const market = read(home + '/.agents/plugins/marketplace.json');
  if (id !== 'github-task-dispatch@' + market.name) process.exit(2);
  fs.cpSync(source, cache, { recursive: true });
  if (process.env.STALE_CACHE_REL) {
    fs.writeFileSync(cache + '/' + process.env.STALE_CACHE_REL, 'stale');
  }
  result = { pluginId: id, installedPath: cache };
} else if (group === 'plugin' && op === 'remove') {
  fs.rmSync(cache, { recursive: true });
} else if (group === 'mcp' && op === 'list') {
  result = [];
  if (fs.existsSync(direct)) {
    const { enabled_tools, disabled_tools, ...summary } = read(direct);
    result.push(summary);
  } else if (fs.existsSync(cache) && !process.env.FAIL_POST_CHECK) {
    const [name, transport] = Object.entries(read(cache + '/mcp.json').mcpServers)[0];
    transport.env.PLUGIN_ROOT = cache;
    transport.args[0] = transport.args[0].replace('$' + '{PLUGIN_ROOT}', cache);
    result.push({ name, enabled: true, transport });
  }
} else if (group === 'mcp' && op === 'get') {
  result = read(direct);
} else if (group === 'mcp' && op === 'remove') {
  fs.unlinkSync(direct);
} else if (group === 'mcp' && op === 'add') {
  const args = process.argv.slice(5);
  const env = Object.fromEntries([args[1], args[3]].map(pair => pair.split('=')));
  const transport = { type: 'stdio', command: args[5], args: args.slice(6), env };
  fs.writeFileSync(direct, JSON.stringify({ name: id, enabled: true, transport }));
} else process.exit(3);
console.log(JSON.stringify(result));
`;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd plugin '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.github-task-dispatch/installs/codex');
  const data = path.join(home, '.github-task-dispatch/hosts/codex');
  const market = path.join(home, '.agents/plugins/marketplace.json');
  const cache = path.join(home, 'cache');
  const direct = path.join(home, 'direct.json');
  const bin = path.join(home, 'codex.cjs');
  for (const dir of [root, data, path.dirname(market)]) fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(data, 'dispatch.db');
  const dbConn = new DatabaseSync(dbPath);
  dbConn.exec(`CREATE TABLE IF NOT EXISTS sentinel (v TEXT); INSERT INTO sentinel VALUES ('keep'); PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
  dbConn.close();
  const dbBytesBefore = fs.readFileSync(dbPath);
  fs.writeFileSync(path.join(root, 'README.md'), 'previous');
  fs.writeFileSync(path.join(home, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(bin, stub, { mode: 0o755 });
  const legacy = {
    name, enabled: true,
    transport: {
      type: 'stdio', command: 'node', args: [path.join(root, 'src/server/mcp-server.mjs')],
      env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: data },
    },
  };
  write(direct, legacy);
  const env = {
    HOME: home, CODEX_HOME: path.join(home, '.codex'),
    PATH: home + path.delimiter + process.env.PATH, GITHUB_TASK_DISPATCH_CODEX_BIN: bin,
  };
  const run = (...args) => execFileSync(process.execPath, [installer, '--host', 'codex', ...args], {
    cwd: home, env, encoding: 'utf8', stdio: 'pipe',
  });
  return { run, env, legacy, market, root, cache, data, direct, dbBytesBefore };
}

test('native Codex installation migrates once, refreshes five skills and preserves other plugins on uninstall', t => {
  const { run, market, cache, data, direct, root, dbBytesBefore } = fixture(t);
  const other = { name: 'another', source: { source: 'local', path: './another' } };
  const old = { name: 'personal', interface: { displayName: 'Mine' }, plugins: [other] };
  write(market, old);
  assert.match(run(), /Migrated the standalone/);
  assert.equal(fs.existsSync(direct), false);
  assert.doesNotMatch(run(), /Migrated|codex mcp add/);
  const catalog = read(market);
  assert.deepEqual(catalog.plugins.map(p => p.name), ['another', name]);
  assert.equal(catalog.plugins[1].source.path, './.github-task-dispatch/installs/codex');
  const meta = read(path.join(cache, 'plugin.json'));
  assert.equal(meta.name, name);
  const ui = meta.extensions['com.openai'].interface;
  assert.equal(ui.displayName, 'GitHub Task Dispatch');
  assert.ok(fs.existsSync(path.join(cache, ui.logo)));
  const { mcpServers } = read(path.join(cache, 'mcp.json'));
  assert.deepEqual(Object.keys(mcpServers), [name]);
  assert.deepEqual(mcpServers[name], {
    type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/src/server/mcp-server.mjs'],
    env: { GTD_HOST_ID: 'codex', GITHUB_TASK_DISPATCH_DATA_DIR: data },
  });
  const skills = ['dispatch-channel', 'dispatch-diagnostics', 'dispatch-roles', 'dispatch-setup', 'dispatch-tasks'];
  assert.deepEqual(fs.readdirSync(path.join(cache, 'skills')).sort(), skills);
  assert.equal(
    fs.readFileSync(path.join(cache, 'rules', 'AGENTS.md'), 'utf8'),
    fs.readFileSync(path.join(projectRoot, 'rules', 'AGENTS.md'), 'utf8')
  );
  for (const skill of skills) {
    const text = fs.readFileSync(path.join(cache, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('name: ' + skill));
    assert.ok(text.includes('GTD_HOST_ID=codex node "$HOME/.github-task-dispatch/installs/codex/bin/dispatch.mjs"'));
    assert.doesNotMatch(text, /\.gemini\/|\$GTD |agentapi/);
  }
  for (const rel of [
    'src/shared/handshake-events.mjs',
    'src/server/actions/handshake-wait.mjs',
    'src/shared/factory-spec-contract.mjs',
    'src/cli/spec-sync.mjs',
    'src/cli/playbook-sync.mjs',
    'src/client/remote-dispatch-worker.mjs',
    'src/client/remote-delivery-probe.mjs',
  ]) {
    assert.ok(
      fs.readFileSync(path.join(cache, rel)).equals(fs.readFileSync(path.join(root, rel))),
      `Expected Codex cache to refresh ${rel}`
    );
  }
  run('--uninstall');
  assert.deepEqual(read(market), old);
  assert.equal(fs.existsSync(root) || fs.existsSync(cache), false);
  assert.equal(fs.readFileSync(path.join(data, 'dispatch.db')).equals(dbBytesBefore), true);
});

test('native Codex installation rolls back the standalone server and source on failed activation', t => {
  const { run, env, market, root, cache, direct, legacy } = fixture(t);
  env.FAIL_POST_CHECK = '1';
  assert.throws(() => run(), /did not resolve/);
  assert.deepEqual(read(direct), legacy);
  assert.equal(fs.existsSync(market) || fs.existsSync(cache), false);
  assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), 'previous');
});

test('Codex migration refuses custom MCP settings, aliases and conflicting marketplace entries', t => {
  const { run, market, direct, cache, legacy } = fixture(t);
  const custom = structuredClone(legacy);
  custom.transport.env.CUSTOM_SETTING = 'keep';
  write(direct, custom);
  assert.throws(() => run(), /custom settings/);
  assert.deepEqual(read(direct), custom);
  const restricted = { ...legacy, disabled_tools: ['window_handshake'] };
  write(direct, restricted);
  assert.throws(() => run(), /custom settings/);
  assert.deepEqual(read(direct), restricted);
  write(direct, { ...legacy, name: 'alias' });
  assert.throws(() => run(), /Another MCP registration/);
  assert.equal(read(direct).name, 'alias');
  const conflict = { name: 'personal', plugins: [{ name, source: './elsewhere' }] };
  write(market, conflict);
  assert.throws(() => run(), /Conflicting/);
  assert.deepEqual(read(market), conflict);
  assert.equal(fs.existsSync(cache), false);
});

test('Codex installation fails closed and rolls back when handshake or spec-contract modules are stale in cache', t => {
  for (const staleRel of [
    'src/shared/handshake-events.mjs',
    'src/server/actions/handshake-wait.mjs',
    'src/shared/factory-spec-contract.mjs',
    'src/cli/spec-sync.mjs',
    'src/cli/playbook-sync.mjs',
    'src/client/remote-dispatch-worker.mjs',
    'src/client/remote-delivery-probe.mjs',
  ]) {
    const { run, env, market, root, cache, direct, legacy } = fixture(t);
    env.STALE_CACHE_REL = staleRel;
    assert.throws(() => run(), new RegExp(`Codex did not refresh ${staleRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.deepEqual(read(direct), legacy);
    assert.equal(fs.existsSync(market) || fs.existsSync(cache), false);
    assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), 'previous');
  }
});
