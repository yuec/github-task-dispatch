import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const INSTALL_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'install-local.mjs');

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

function createStubEnv(t) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-installed-home-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-installed-bin-'));
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  // Stub npm so offline bundle install links repo node_modules for real MCP smoke checks.
  const npmStub = path.join(binDir, 'npm');
  fs.writeFileSync(
    npmStub,
    `#!/bin/sh
if [ ! -e "$PWD/node_modules" ]; then
  ln -s ${JSON.stringify(path.join(PROJECT_ROOT, 'node_modules'))} "$PWD/node_modules"
fi
exit 0
`,
    { mode: 0o755 }
  );

  const codexStub = path.join(binDir, 'codex-stub.cjs');
  fs.writeFileSync(codexStub, CODEX_STUB, { mode: 0o755 });

  const dshLog = path.join(tmpHome, 'dsh-invocations.log');
  const dshStub = path.join(binDir, 'dsh-stub.sh');
  fs.writeFileSync(
    dshStub,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(dshLog)}
exit 0
`,
    { mode: 0o755 }
  );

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

  return { tmpHome, binDir, env, dshLog };
}

function runInstall(scriptPath, args, env, cwd = PROJECT_ROOT) {
  return execFileSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('install:installed syncs installed hosts, skips missing hosts with reason, and passes 5-tool stdio MCP smoke (including Codex cache)', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['install:installed'], 'node scripts/install-local.mjs --host installed');
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const { tmpHome, env, dshLog } = createStubEnv(t);
  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  const dshDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'deepseek-harness');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const out = runInstall(INSTALL_SCRIPT, ['--host', 'installed'], env);

  assert.match(out, /Synced \(2\):/);
  assert.match(out, /Skipped \(1\):/);
  assert.match(out, /antigravity: .*dist\/app\.html OK.*MCP tools=5, maxNameLen=18/);
  assert.match(out, /codex: .*dist\/app\.html OK.*MCP tools=5, maxNameLen=18/);
  assert.match(out, /codex \(plugin cache\): .*dist\/app\.html OK.*MCP tools=5, maxNameLen=18/);
  assert.match(out, /deepseek-harness: .*install directory does not exist/);

  // Verify ordering: Synced summary appears before Skipped summary, and antigravity before codex.
  const agyIdx = out.indexOf('  - antigravity:');
  const codexIdx = out.indexOf('  - codex:');
  const cacheIdx = out.indexOf('  - codex (plugin cache):');
  const skippedIdx = out.indexOf('Skipped (1):');
  assert.ok(agyIdx >= 0 && codexIdx > agyIdx && cacheIdx > codexIdx && skippedIdx > cacheIdx);

  // Uninstalled host must not be created or registered.
  assert.equal(fs.existsSync(dshDir), false);
  assert.equal(fs.existsSync(dshLog), false);

  // Built dist/app.html is synced to both installed targets and Codex plugin cache.
  const srcAppHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'app.html'));
  assert.ok(fs.readFileSync(path.join(agyDir, 'dist', 'app.html')).equals(srcAppHtml));
  assert.ok(fs.readFileSync(path.join(codexDir, 'dist', 'app.html')).equals(srcAppHtml));
  assert.ok(
    fs.readFileSync(path.join(tmpHome, 'codex-plugin-cache', 'dist', 'app.html')).equals(srcAppHtml)
  );
});

test('install:installed supports GITHUB_TASK_DISPATCH_HOME injection and rejects unsafe overrides/empty target set', (t) => {
  const { tmpHome, env } = createStubEnv(t);

  // 1. Reject combination with single-target GITHUB_TASK_DISPATCH_INSTALL_DIR before touching targets.
  assert.throws(
    () =>
      runInstall(INSTALL_SCRIPT, ['--host', 'installed'], {
        ...env,
        GITHUB_TASK_DISPATCH_INSTALL_DIR: path.join(tmpHome, 'override'),
      }),
    /Cannot combine --host installed with single-target GITHUB_TASK_DISPATCH_INSTALL_DIR/i
  );

  // 2. Reject --uninstall combined with --host installed.
  assert.throws(
    () => runInstall(INSTALL_SCRIPT, ['--host', 'installed', '--uninstall'], env),
    /Cannot combine --uninstall with --host installed/
  );

  // 3. Reject live user home when running under NODE_TEST_CONTEXT without isolation.
  const liveHomeEnv = { ...env, HOME: os.userInfo().homedir, NODE_TEST_CONTEXT: '1' };
  assert.throws(
    () => runInstall(INSTALL_SCRIPT, ['--host', 'installed'], liveHomeEnv),
    /Refusing to run --host installed against live home directory/
  );

  // 4. Fail-closed when 0 hosts are installed under isolated GITHUB_TASK_DISPATCH_HOME.
  const altHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-alt-home-'));
  t.after(() => fs.rmSync(altHome, { recursive: true, force: true }));
  let zeroErr = null;
  try {
    runInstall(INSTALL_SCRIPT, ['--host', 'installed'], {
      ...env,
      GITHUB_TASK_DISPATCH_HOME: altHome,
    });
  } catch (err) {
    zeroErr = err;
  }
  assert.ok(zeroErr, 'Expected non-zero exit when 0 hosts are installed');
  const zeroOut = `${zeroErr.stdout || ''}\n${zeroErr.stderr || ''}`;
  assert.match(zeroOut, /No installed host bundles found/);
  assert.match(zeroOut, /antigravity[\s\S]*codex[\s\S]*deepseek-harness/);

  // 5. GITHUB_TASK_DISPATCH_HOME works when deepseek-harness is installed.
  const dshDir = path.join(altHome, '.github-task-dispatch', 'installs', 'deepseek-harness');
  fs.mkdirSync(dshDir, { recursive: true });
  const out = runInstall(INSTALL_SCRIPT, ['--host', 'installed'], {
    ...env,
    GITHUB_TASK_DISPATCH_HOME: altHome,
  });
  assert.match(out, /Synced \(1\):/);
  assert.match(out, /deepseek-harness: .*MCP tools=5, maxNameLen=18/);
  assert.match(out, /Skipped \(2\):/);
});

test('install:installed fails closed when MCP smoke check finds != 5 tools or tool name > 30 chars', (t) => {
  const { tmpHome, env } = createStubEnv(t);
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-fake-repo-'));
  t.after(() => fs.rmSync(fakeRepo, { recursive: true, force: true }));

  // Copy minimal files needed by install-local.mjs into fakeRepo.
  for (const rel of [
    'package.json',
    'package-lock.json',
    'README.md',
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'assets',
    'bin',
    'rules',
    'skills',
    'sidecars',
    'dist',
    'adapters',
    'scripts',
    'src/shared',
    'src/cli',
    'src/control',
    'src/client',
    'src/sidecar',
  ]) {
    fs.cpSync(path.join(PROJECT_ROOT, rel), path.join(fakeRepo, rel), { recursive: true });
  }
  fs.mkdirSync(path.join(fakeRepo, 'src', 'server'), { recursive: true });

  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  fs.mkdirSync(agyDir, { recursive: true });

  const writeFakeMcpServer = (toolNames) => {
    fs.writeFileSync(
      path.join(fakeRepo, 'src', 'server', 'mcp-server.mjs'),
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const tools = ${JSON.stringify(toolNames)}.map((name) => ({ name, inputSchema: { type: 'object' } }));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'stub', version: '1.0.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
  }
});
`
    );
  };

  const fakeInstaller = path.join(fakeRepo, 'scripts', 'install-local.mjs');

  // Case A: 6 tools -> must fail closed.
  writeFakeMcpServer(['t1', 't2', 't3', 't4', 't5', 't6']);
  assert.throws(
    () => runInstall(fakeInstaller, ['--host', 'installed'], env, fakeRepo),
    /expected 5 tools, got 6/
  );

  // Case B: 5 tools, but one exceeds 30 chars -> must fail closed.
  writeFakeMcpServer(['t1', 't2', 't3', 't4', 'a_tool_name_exceeding_thirty_chars']);
  assert.throws(
    () => runInstall(fakeInstaller, ['--host', 'installed'], env, fakeRepo),
    /exceeds 30 chars/
  );

  // Case C: Missing dist/app.html in source -> must fail closed.
  fs.rmSync(path.join(fakeRepo, 'dist', 'app.html'));
  assert.throws(
    () => runInstall(fakeInstaller, ['--host', 'installed'], env, fakeRepo),
    /dist\/app\.html not built yet/
  );
});

test('install:installed fails closed when target bundle or Codex plugin cache is missing dist/app.html', (t) => {
  const { tmpHome, binDir, env } = createStubEnv(t);
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  fs.mkdirSync(codexDir, { recursive: true });

  const brokenCacheCodexStub = path.join(binDir, 'codex-broken-cache-stub.cjs');
  fs.writeFileSync(
    brokenCacheCodexStub,
    CODEX_STUB.replace(
      'if (fs.existsSync(cache)) {',
      "if (fs.existsSync(cache)) {\n    fs.rmSync(cache + '/dist/app.html', { force: true });"
    ),
    { mode: 0o755 }
  );

  assert.throws(
    () =>
      runInstall(INSTALL_SCRIPT, ['--host', 'installed'], {
        ...env,
        GITHUB_TASK_DISPATCH_CODEX_BIN: brokenCacheCodexStub,
      }),
    /Missing dist\/app\.html in codex \(plugin cache\)/
  );
});

function runInstallSpawn(scriptPath, args, env, cwd = PROJECT_ROOT) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('install:installed --json emits pure single-line JSON without npm/dsh/codex stdout pollution', (t) => {
  const { tmpHome, binDir, env } = createStubEnv(t);
  const npmNoisyStub = path.join(binDir, 'npm');
  fs.writeFileSync(
    npmNoisyStub,
    `#!/bin/sh
echo "NPM_NOISE_STDOUT_LINE_1"
echo "NPM_NOISE_STDOUT_LINE_2"
if [ ! -e "$PWD/node_modules" ]; then
  ln -s ${JSON.stringify(path.join(PROJECT_ROOT, 'node_modules'))} "$PWD/node_modules"
fi
exit 0
`,
    { mode: 0o755 }
  );
  const dshNoisyStub = path.join(binDir, 'dsh-stub.sh');
  fs.writeFileSync(
    dshNoisyStub,
    `#!/bin/sh
echo "DSH_NOISE_STDOUT_LINE"
exit 0
`,
    { mode: 0o755 }
  );

  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  // 2 installed (antigravity + codex) + 1 missing (deepseek-harness) -> ok: true
  const res = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--json'], env);
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status} (stdout=${res.stdout}, stderr=${res.stderr})`);
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `Expected single-line JSON stdout, got ${lines.length} lines: ${res.stdout}`);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.ok, true);
  assert.equal(Array.isArray(parsed.synced), true);
  assert.equal(parsed.synced.length, 2);
  assert.equal(Array.isArray(parsed.failed), true);
  assert.equal(parsed.failed.length, 0);
  assert.equal(Array.isArray(parsed.skipped), true);
  assert.equal(parsed.skipped.length, 1);
  assert.equal(parsed.skipped[0].hostId, 'deepseek-harness');
  assert.equal(parsed.skipped[0].reason, 'install directory does not exist');
  for (const item of parsed.synced) {
    assert.ok(item.label, 'synced entry must include label');
    assert.ok(item.bundleDir, 'synced entry must include bundleDir');
    assert.ok(Number.isInteger(item.appHtmlSize) && item.appHtmlSize > 0, 'synced entry must include positive appHtmlSize');
    assert.equal(item.toolCount, 5);
    assert.ok(Number.isInteger(item.maxToolNameLength) && item.maxToolNameLength > 0 && item.maxToolNameLength <= 30);
  }

  // DeepSeek Harness installed with noisy dsh stdout -> still pure single-line JSON
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dsh-json-home-'));
  t.after(() => fs.rmSync(dshHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dshHome, '.github-task-dispatch', 'installs', 'deepseek-harness'), { recursive: true });
  const dshRes = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--json'], {
    ...env,
    GITHUB_TASK_DISPATCH_HOME: dshHome,
  });
  assert.equal(dshRes.status, 0, `Expected exit 0 for dsh --json, got ${dshRes.status} (stdout=${dshRes.stdout}, stderr=${dshRes.stderr})`);
  const dshLines = dshRes.stdout.trim().split('\n').filter(Boolean);
  assert.equal(dshLines.length, 1, `Expected single-line JSON stdout for dsh, got: ${dshRes.stdout}`);
  const dshParsed = JSON.parse(dshLines[0]);
  assert.equal(dshParsed.ok, true);
  assert.equal(dshParsed.synced.length, 1);
  assert.equal(dshParsed.failed.length, 0);
});

test('install:installed --json emits valid single-line JSON with ok=false and exit code 1 on failures', async (t) => {
  const { tmpHome, env } = createStubEnv(t);

  // Case 1: 0 installed hosts
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-empty-json-home-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
  const zeroRes = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--json'], {
    ...env,
    GITHUB_TASK_DISPATCH_HOME: emptyHome,
  });
  assert.equal(zeroRes.status, 1, `Expected exit 1 when 0 hosts installed, got ${zeroRes.status}`);
  const zeroLines = zeroRes.stdout.trim().split('\n').filter(Boolean);
  assert.equal(zeroLines.length, 1, `Expected single-line JSON stdout on failure, got: ${zeroRes.stdout}`);
  const zeroParsed = JSON.parse(zeroLines[0]);
  assert.equal(zeroParsed.ok, false);
  assert.equal(Array.isArray(zeroParsed.synced), true);
  assert.equal(zeroParsed.synced.length, 0);
  assert.equal(Array.isArray(zeroParsed.skipped), true);
  assert.equal(zeroParsed.skipped.length, 3);
  assert.equal(Array.isArray(zeroParsed.failed), true);

  // Case 2: invalid flag combination (--uninstall --host installed --json)
  const badFlagRes = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--uninstall', '--json'], env);
  assert.equal(badFlagRes.status, 1);
  const badFlagLines = badFlagRes.stdout.trim().split('\n').filter(Boolean);
  assert.equal(badFlagLines.length, 1, `Expected single-line JSON stdout on arg error, got: ${badFlagRes.stdout}`);
  const badFlagParsed = JSON.parse(badFlagLines[0]);
  assert.equal(badFlagParsed.ok, false);
  assert.equal(Array.isArray(badFlagParsed.synced), true);
  assert.equal(Array.isArray(badFlagParsed.skipped), true);
  assert.equal(Array.isArray(badFlagParsed.failed), true);

  // Case 3: installed host override conflict -> still valid single-line JSON
  const overrideRes = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--json'], {
    ...env,
    GITHUB_TASK_DISPATCH_INSTALL_DIR: path.join(tmpHome, 'override'),
  });
  assert.equal(overrideRes.status, 1);
  const overrideLines = overrideRes.stdout.trim().split('\n').filter(Boolean);
  assert.equal(overrideLines.length, 1, `Expected single-line JSON stdout on override error, got: ${overrideRes.stdout}`);
  const overrideParsed = JSON.parse(overrideLines[0]);
  assert.equal(overrideParsed.ok, false);

  // Case 4: npm writes 100KB stderr and exits 1 -> piped stdout must flush full single-line JSON (>64KB) without truncation
  const hugeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-huge-json-home-'));
  const hugeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-huge-json-bin-'));
  t.after(() => {
    fs.rmSync(hugeHome, { recursive: true, force: true });
    fs.rmSync(hugeBin, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(hugeHome, '.gemini', 'config', 'plugins', 'github-task-dispatch'), { recursive: true });
  fs.writeFileSync(
    path.join(hugeBin, 'npm'),
    `#!${process.execPath}
process.stderr.write('E'.repeat(100000));
process.exit(1);
`,
    { mode: 0o755 }
  );
  const pipedResult = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INSTALL_SCRIPT, '--host', 'installed', '--json'], {
      cwd: PROJECT_ROOT,
      env: { ...env, HOME: hugeHome, PATH: `${hugeBin}${path.delimiter}${process.env.PATH || ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(pipedResult.code, 1);
  assert.equal(pipedResult.stdout.endsWith('\n'), true, 'Piped JSON stdout must terminate with newline');
  assert.ok(Buffer.byteLength(pipedResult.stdout, 'utf8') > 65536, 'Must flush full >64KB JSON without truncation');
  const pipedParsed = JSON.parse(pipedResult.stdout.trim());
  assert.equal(pipedParsed.ok, false);
  assert.equal(pipedParsed.failed.length, 1);

  // Case 5: matched deepseek-harness where dsh executes and exits 1 -> --json fails & reports failed; text mode keeps compatibility
  const dshFailHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dsh-fail-home-'));
  const dshFailBin = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-dsh-fail-bin-'));
  t.after(() => {
    fs.rmSync(dshFailHome, { recursive: true, force: true });
    fs.rmSync(dshFailBin, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dshFailHome, '.github-task-dispatch', 'installs', 'deepseek-harness'), { recursive: true });
  const failingDsh = path.join(dshFailBin, 'dsh-fail.sh');
  fs.writeFileSync(failingDsh, '#!/bin/sh\necho "dsh failed" >&2\nexit 1\n', { mode: 0o755 });
  const dshFailJson = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed', '--json'], {
    ...env,
    HOME: dshFailHome,
    GITHUB_TASK_DISPATCH_DSH_BIN: failingDsh,
  });
  assert.equal(dshFailJson.status, 1);
  const dshFailParsed = JSON.parse(dshFailJson.stdout.trim());
  assert.equal(dshFailParsed.ok, false);
  assert.equal(dshFailParsed.synced.length, 0);
  assert.equal(dshFailParsed.failed.length, 1);
  assert.equal(dshFailParsed.failed[0].hostId, 'deepseek-harness');
  const dshFailText = runInstallSpawn(INSTALL_SCRIPT, ['--host', 'installed'], {
    ...env,
    HOME: dshFailHome,
    GITHUB_TASK_DISPATCH_DSH_BIN: failingDsh,
  });
  assert.equal(dshFailText.status, 0);
  assert.match(dshFailText.stdout, /Synced \(1\):/);

  // Case 6: single-host --json for antigravity and codex includes real smoke metrics
  for (const hostId of ['antigravity', 'codex']) {
    const singleHome = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-single-${hostId}-`));
    t.after(() => fs.rmSync(singleHome, { recursive: true, force: true }));
    const singleRes = runInstallSpawn(INSTALL_SCRIPT, ['--host', hostId, '--json'], {
      ...env,
      HOME: singleHome,
    });
    assert.equal(singleRes.status, 0, `Single-host --json failed for ${hostId}: ${singleRes.stdout} ${singleRes.stderr}`);
    const singleParsed = JSON.parse(singleRes.stdout.trim());
    assert.equal(singleParsed.ok, true);
    assert.equal(singleParsed.synced.length, 1);
    assert.equal(singleParsed.synced[0].hostId, hostId);
    assert.ok(Number.isInteger(singleParsed.synced[0].appHtmlSize) && singleParsed.synced[0].appHtmlSize > 0);
    assert.equal(singleParsed.synced[0].toolCount, 5);
    assert.equal(singleParsed.synced[0].maxToolNameLength, 18);
  }
});

test('three-host convergence docs and AGENTS.md §4 exclude OpenCode and document new capabilities', () => {
  const docPaths = [
    'AGENTS.md',
    'README.md',
    'docs/host-adapter-architecture.md',
    'docs/control-channel-contract.md',
  ];
  for (const rel of docPaths) {
    const text = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(/\bopencode\b/i.test(text), false, `${rel} must not contain OpenCode references`);
    assert.equal(text.includes('\u00b7'), false, `${rel} must not contain U+00B7 middle-dot`);
  }

  const agentsText = fs.readFileSync(path.join(PROJECT_ROOT, 'AGENTS.md'), 'utf8');
  assert.match(agentsText, /git pull --ff-only origin main && npm run build && npm run install:installed/);
  assert.match(agentsText, /GITHUB_TASK_DISPATCH_INSTALL_DIR/);

  const archText = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'host-adapter-architecture.md'), 'utf8');
  assert.match(archText, /sessionCleanup/);
  assert.match(archText, /archive-and-delete/);
  assert.match(archText, /ui_wait_handshake/);
  assert.match(archText, /Spec Contract/);
  assert.match(archText, /factory sync-playbooks/);
  assert.match(archText, /npm run install:installed/);
  assert.equal(
    archText.includes('插件清理钩子 (`replyRelay: bridge-event`)'),
    false,
    'docs/host-adapter-architecture.md must not label replyRelay: bridge-event as 插件清理钩子'
  );
  assert.match(archText, /插件清理钩子、助手回复回传 \(`replyRelay: bridge-event`\)/);

  const contractText = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'control-channel-contract.md'), 'utf8');
  assert.match(contractText, /ui_wait_handshake/);
  assert.match(contractText, /factory sync-playbooks/);
  assert.match(contractText, /npm run install:installed/);

  const readmeText = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  assert.match(readmeText, /sessionCleanup/);
  assert.match(readmeText, /ui_wait_handshake/);
  assert.match(readmeText, /Spec Contract/);
  assert.match(readmeText, /factory sync-playbooks/);
  assert.match(readmeText, /npm run install:installed/);
  const handshakeSentence = readmeText
    .split('\n')
    .find((line) => line.includes('Window identification/binding waits on bucketed'));
  assert.ok(handshakeSentence, 'README.md must document ui_wait_handshake');
  assert.equal(
    /ui_wait_handshake[^.]*sessionCleanup/.test(handshakeSentence),
    false,
    'README.md must not fold sessionCleanup into the ui_wait_handshake sentence'
  );
  assert.match(
    handshakeSentence,
    /Finished ephemeral sessions can be archived or deleted via `\$GTD sessions cleanup`[^.]*`sessionCleanup`/
  );
});
