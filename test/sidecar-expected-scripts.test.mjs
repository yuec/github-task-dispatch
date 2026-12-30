import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  isExpectedSidecarScriptPath,
  inspectManagedSidecarProcess,
} from '../src/shared/hosts/sidecar-process-inspect.mjs';
import { stopManagedSidecar } from '../src/shared/hosts/sidecar-launcher.mjs';
import {
  WORKTREE_ROOT,
  inspectSidecarProcess,
  isPidAlive,
  makeTmpDir,
  onCleanup,
} from './helpers/sidecar-cleanup.mjs';

const EXPECTED_SCRIPTS_MODULE_URL = pathToFileURL(
  path.join(WORKTREE_ROOT, 'src/shared/hosts/sidecar-expected-scripts.mjs')
).href;
const PROCESS_INSPECT_MODULE_URL = pathToFileURL(
  path.join(WORKTREE_ROOT, 'src/shared/hosts/sidecar-process-inspect.mjs')
).href;
const LAUNCHER_MODULE_URL = pathToFileURL(
  path.join(WORKTREE_ROOT, 'src/shared/hosts/sidecar-launcher.mjs')
).href;
const HOSTS_INDEX_MODULE_URL = pathToFileURL(
  path.join(WORKTREE_ROOT, 'src/shared/hosts/index.mjs')
).href;
const DEFAULT_SIDECAR_SCRIPT = path.join(WORKTREE_ROOT, 'src/sidecar/daemon.mjs');
const DEFAULT_CONTROL_SCRIPT = path.join(WORKTREE_ROOT, 'src/control/daemon.mjs');
const MIDDLE_DOT = '\u00b7';

function countLines(text) {
  if (!text) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function writeDummyDaemon(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const source = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const dataDirIdx = process.argv.indexOf("--data-dir");',
    'const dataDir = dataDirIdx >= 0 ? process.argv[dataDirIdx + 1] : process.env.GITHUB_TASK_DISPATCH_DATA_DIR;',
    'const lockMode = process.env.STUB_LOCK_MODE;',
    'const writeLock = process.env.STUB_WRITE_LOCK !== "0";',
    'if (dataDir && writeLock) {',
    '  const meta = { pid: process.pid, dataDir, startedAt: Date.now() };',
    '  if (lockMode) meta.mode = lockMode;',
    '  fs.writeFileSync(path.join(dataDir, "sidecar.lock"), JSON.stringify(meta));',
    '}',
    'if (process.env.READY_FILE) fs.writeFileSync(process.env.READY_FILE, String(process.pid));',
    'process.on("SIGTERM", () => process.exit(0));',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  fs.writeFileSync(filePath, `${source}\n`, 'utf8');
  return filePath;
}

function touchFile(filePath, content = '// stub daemon\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(filePath), true, `Timed out waiting for ${filePath}`);
}

async function waitForExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

function spawnStubDaemon(t, scriptPath, { dataDir, mode = 'host-managed', writeLock = true } = {}) {
  const readyFile = path.join(dataDir, `ready-${Math.random().toString(36).slice(2, 8)}.txt`);
  const child = spawn(process.execPath, [scriptPath, '--data-dir', dataDir], {
    cwd: WORKTREE_ROOT,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      READY_FILE: readyFile,
      STUB_WRITE_LOCK: writeLock ? '1' : '0',
      ...(mode ? { STUB_LOCK_MODE: mode } : {}),
    },
  });
  child.unref();
  onCleanup(t, async () => {
    if (child.pid && isPidAlive(child.pid)) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch (err) {
        if (err?.code !== 'ESRCH') throw err;
      }
      await waitForExit(child.pid, 2000);
    }
  });
  return { child, readyFile };
}

function runProbeWithHome({ homeDir, codexHome, script, payload }) {
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: homeDir,
      CODEX_HOME: codexHome,
      PROBE_PAYLOAD: JSON.stringify(payload),
    },
  });
  return JSON.parse(raw.trim());
}

test('sidecar-expected-scripts module exists, stays <= 800 lines, has zero U+00B7, and never reads CODEX_HOME', () => {
  const filePath = path.join(WORKTREE_ROOT, 'src/shared/hosts/sidecar-expected-scripts.mjs');
  assert.equal(fs.existsSync(filePath), true, 'Expected src/shared/hosts/sidecar-expected-scripts.mjs to exist');
  const source = fs.readFileSync(filePath, 'utf8');
  assert.ok(countLines(source) <= 800, `sidecar-expected-scripts.mjs exceeds 800 lines: ${countLines(source)}`);
  assert.equal(source.includes(MIDDLE_DOT), false, 'sidecar-expected-scripts.mjs must not contain U+00B7');
  assert.equal(/\bCODEX_HOME\b/.test(source), false, 'sidecar-expected-scripts.mjs must never read process.env.CODEX_HOME');
});

test('sidecar-process-inspect.mjs and sidecar-launcher.mjs stay <= 800 lines with zero U+00B7', () => {
  for (const rel of [
    'src/shared/hosts/sidecar-process-inspect.mjs',
    'src/shared/hosts/sidecar-launcher.mjs',
  ]) {
    const source = fs.readFileSync(path.join(WORKTREE_ROOT, rel), 'utf8');
    assert.ok(countLines(source) <= 800, `${rel} exceeds 800 lines: ${countLines(source)}`);
    assert.equal(source.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }
});

test('resolveDefaultExpectedSidecarScripts returns canonical base scripts and ignores CODEX_HOME', async (t) => {
  const mod = await import(EXPECTED_SCRIPTS_MODULE_URL);
  assert.equal(typeof mod.resolveDefaultExpectedSidecarScripts, 'function');

  const evilCodexHome = makeTmpDir(t, 'gtd-evil-codex-home-');
  const evilDaemon = touchFile(
    path.join(evilCodexHome, 'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  const customBaseSidecar = touchFile(path.join(makeTmpDir(t, 'gtd-base-sidecar-'), 'src/sidecar/daemon.mjs'));
  const customBaseControl = touchFile(path.join(makeTmpDir(t, 'gtd-base-control-'), 'src/control/daemon.mjs'));

  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = evilCodexHome;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });

  const defaults = mod.resolveDefaultExpectedSidecarScripts();
  assert.equal(Array.isArray(defaults), true);
  assert.equal(defaults.includes(fs.realpathSync(DEFAULT_SIDECAR_SCRIPT)), true);
  assert.equal(defaults.includes(fs.realpathSync(DEFAULT_CONTROL_SCRIPT)), true);
  assert.equal(defaults.includes(fs.realpathSync(evilDaemon)), false);

  const custom = mod.resolveDefaultExpectedSidecarScripts({
    baseSidecarScript: customBaseSidecar,
    baseControlScript: customBaseControl,
  });
  assert.equal(custom.includes(fs.realpathSync(customBaseSidecar)), true);
  assert.equal(custom.includes(fs.realpathSync(customBaseControl)), true);
  assert.equal(custom.includes(fs.realpathSync(evilDaemon)), false);
});

test('isTrustedCodexCacheDaemonScript enforces strict 6-segment layout under codexCacheRoot and ignores CODEX_HOME', async (t) => {
  const mod = await import(EXPECTED_SCRIPTS_MODULE_URL);
  assert.equal(typeof mod.isTrustedCodexCacheDaemonScript, 'function');

  const cacheRoot = makeTmpDir(t, 'gtd-codex-cache-');
  const outsideRoot = makeTmpDir(t, 'gtd-outside-cache-');
  const evilCodexHome = makeTmpDir(t, 'gtd-evil-home-');

  const validSidecar = touchFile(
    path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  const validControl = touchFile(
    path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/control/daemon.mjs')
  );
  const validRichNames = touchFile(
    path.join(cacheRoot, 'My_Market.1/github-task-dispatch/2.3.4-beta.1/src/sidecar/daemon.mjs')
  );

  assert.equal(mod.isTrustedCodexCacheDaemonScript(validSidecar, { codexCacheRoot: cacheRoot }), true);
  assert.equal(mod.isTrustedCodexCacheDaemonScript(validControl, { codexCacheRoot: cacheRoot }), true);
  assert.equal(mod.isTrustedCodexCacheDaemonScript(validRichNames, { codexCacheRoot: cacheRoot }), true);

  const invalidCases = [
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    [
      'outside cacheRoot (/tmp style)',
      touchFile(path.join(outsideRoot, 'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')),
    ],
    [
      'directory traversal escaping cacheRoot',
      path.join(
        cacheRoot,
        '..',
        path.basename(outsideRoot),
        'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs'
      ),
    ],
    ['5 segments (missing src)', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/sidecar/daemon.mjs'))],
    [
      '7 segments (extra nesting)',
      touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/extra/src/sidecar/daemon.mjs')),
    ],
    ['wrong plugin name', touchFile(path.join(cacheRoot, 'gtd-local/other-plugin/1.0.0/src/sidecar/daemon.mjs'))],
    ['wrong src segment', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/lib/sidecar/daemon.mjs'))],
    ['wrong kind', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/other/daemon.mjs'))],
    ['wrong filename (.bak)', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs.bak'))],
    ['wrong filename (.js)', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.js'))],
    ['marketplace starts with dot', touchFile(path.join(cacheRoot, '.hidden/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs'))],
    ['marketplace starts with dash', touchFile(path.join(cacheRoot, '-bad/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs'))],
    ['marketplace contains ..', touchFile(path.join(cacheRoot, 'bad..market/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs'))],
    ['version starts with underscore', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/_1.0.0/src/sidecar/daemon.mjs'))],
    ['version contains ..', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1..0/src/sidecar/daemon.mjs'))],
    ['version contains space', touchFile(path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0 0/src/sidecar/daemon.mjs'))],
  ];

  for (const [label, candidate] of invalidCases) {
    assert.equal(
      mod.isTrustedCodexCacheDaemonScript(candidate, { codexCacheRoot: cacheRoot }),
      false,
      `Must reject ${label}: ${String(candidate)}`
    );
  }

  // Setting process.env.CODEX_HOME must never widen the default cache root.
  const evilDaemon = touchFile(
    path.join(evilCodexHome, 'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = evilCodexHome;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });
  assert.equal(mod.isTrustedCodexCacheDaemonScript(evilDaemon), false);
});

test('isTrustedCodexCacheDaemonScript blocks file and directory symlink escapes via realpathSync', async (t) => {
  const mod = await import(EXPECTED_SCRIPTS_MODULE_URL);
  assert.equal(typeof mod.isTrustedCodexCacheDaemonScript, 'function');

  const cacheRoot = makeTmpDir(t, 'gtd-codex-sym-cache-');
  const evilDir = makeTmpDir(t, 'gtd-codex-sym-evil-');
  const evilDaemon = touchFile(path.join(evilDir, 'daemon.mjs'));

  const fileSymPath = path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs');
  fs.mkdirSync(path.dirname(fileSymPath), { recursive: true });
  fs.symlinkSync(evilDaemon, fileSymPath);
  assert.equal(mod.isTrustedCodexCacheDaemonScript(fileSymPath, { codexCacheRoot: cacheRoot }), false);

  const evilMarketRoot = path.join(evilDir, 'evil-market');
  touchFile(path.join(evilMarketRoot, 'github-task-dispatch/1.0.0/src/sidecar/daemon.mjs'));
  const dirSymMarket = path.join(cacheRoot, 'evil-market');
  fs.symlinkSync(evilMarketRoot, dirSymMarket);
  const dirSymCandidate = path.join(dirSymMarket, 'github-task-dispatch/1.0.0/src/sidecar/daemon.mjs');
  assert.equal(mod.isTrustedCodexCacheDaemonScript(dirSymCandidate, { codexCacheRoot: cacheRoot }), false);

  // A symlinked cacheRoot itself still accepts real files strictly inside its canonical target.
  const realRoot = makeTmpDir(t, 'gtd-codex-real-root-');
  const symlinkRootParent = makeTmpDir(t, 'gtd-codex-root-link-');
  const symlinkCacheRoot = path.join(symlinkRootParent, 'cache-link');
  fs.symlinkSync(realRoot, symlinkCacheRoot);
  const insideTarget = touchFile(
    path.join(realRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  assert.equal(mod.isTrustedCodexCacheDaemonScript(insideTarget, { codexCacheRoot: symlinkCacheRoot }), true);
});

test('inspectManagedSidecarProcess and test helper inspectSidecarProcess pass -ww to ps to avoid 80-col truncation', (t) => {
  const longDir = makeTmpDir(t, 'gtd-long-data-dir-for-macos-non-tty-ps-truncation-check-');
  const fullCmd = `${process.execPath} ${DEFAULT_SIDECAR_SCRIPT} --data-dir ${longDir}`;
  assert.ok(fullCmd.length > 120, `Expected command length > 120, got ${fullCmd.length}`);

  const seenProdCommandArgs = [];
  const makePsMock = (seen) => (_bin, args) => {
    if (args.includes('command=') && !args.includes('eww')) {
      seen.push([...args]);
      return args.includes('-ww') ? `${fullCmd}\n` : `${fullCmd.slice(0, 80)}\n`;
    }
    if (args.includes('lstart=')) return `${new Date().toUTCString()}\n`;
    if (args.includes('ppid=')) return '1\n';
    return '';
  };

  const prodRes = inspectManagedSidecarProcess(99401, {
    dataDir: longDir,
    platform: 'darwin',
    execFileSyncFn: makePsMock(seenProdCommandArgs),
  });
  assert.deepEqual(seenProdCommandArgs[0], ['-ww', '-p', '99401', '-o', 'command=']);
  assert.equal(prodRes.verified, true);

  const seenHelperCommandArgs = [];
  const helperRes = inspectSidecarProcess(99402, {
    daemonScriptPath: DEFAULT_SIDECAR_SCRIPT,
    platform: 'darwin',
    execFileSyncFn: makePsMock(seenHelperCommandArgs),
  });
  assert.deepEqual(seenHelperCommandArgs[0], ['-ww', '-p', '99402', '-o', 'command=']);
  assert.equal(helperRes.verified, true);
});

test('explicit expectedScripts never overlays the default Codex plugin cache whitelist', (t) => {
  const tmpHome = makeTmpDir(t, 'gtd-codex-explicit-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-codex-explicit-evil-');
  const cacheScript = touchFile(
    path.join(tmpHome, '.codex/plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  const otherScript = touchFile(path.join(makeTmpDir(t, 'gtd-explicit-other-'), 'daemon.mjs'));
  const dataDir = makeTmpDir(t, 'gtd-explicit-data-');

  const out = runProbeWithHome({
    homeDir: tmpHome,
    codexHome: evilCodexHome,
    payload: { cacheScript, otherScript, dataDir },
    script: `
      const { isExpectedSidecarScriptPath, inspectManagedSidecarProcess } = await import(${JSON.stringify(PROCESS_INSPECT_MODULE_URL)});
      const { cacheScript, otherScript, dataDir } = JSON.parse(process.env.PROBE_PAYLOAD);
      const match = isExpectedSidecarScriptPath(cacheScript, [otherScript]);
      const inspectRes = inspectManagedSidecarProcess(99403, {
        dataDir,
        platform: 'darwin',
        expectedScripts: [otherScript],
        execFileSyncFn: (_bin, args) => {
          if (args.includes('command=') && !args.includes('eww')) {
            return process.execPath + ' ' + cacheScript + ' --data-dir ' + dataDir;
          }
          if (args.includes('lstart=')) return new Date().toUTCString();
          return '';
        },
      });
      console.log(JSON.stringify({ match, inspectRes }));
    `,
  });

  assert.equal(out.match, false);
  assert.equal(out.inspectRes.verified, false);
  assert.equal(out.inspectRes.reason, 'not_sidecar_process');
});

test('real >120 char Codex cache sidecar and control daemons pass inspectManagedSidecarProcess and stopManagedSidecar', async (t) => {
  const tmpHome = makeTmpDir(t, 'gtd-codex-real-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-codex-real-evil-');

  for (const kind of ['sidecar', 'control']) {
    const cacheScript = writeDummyDaemon(
      path.join(tmpHome, `.codex/plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/${kind}/daemon.mjs`)
    );
    const dataDir = makeTmpDir(t, `gtd-codex-real-${kind}-data-`);
    const cmdLine = `${process.execPath} ${cacheScript} --data-dir ${dataDir}`;
    assert.ok(cmdLine.length > 120, `Expected command length > 120 for ${kind}, got ${cmdLine.length}`);

    const { child, readyFile } = spawnStubDaemon(t, cacheScript, { dataDir, mode: 'host-managed' });
    await waitForFile(readyFile);
    await waitForFile(path.join(dataDir, 'sidecar.lock'));

    const out = runProbeWithHome({
      homeDir: tmpHome,
      codexHome: evilCodexHome,
      payload: { pid: child.pid, dataDir },
      script: `
        const { inspectManagedSidecarProcess } = await import(${JSON.stringify(PROCESS_INSPECT_MODULE_URL)});
        const { stopManagedSidecar } = await import(${JSON.stringify(LAUNCHER_MODULE_URL)});
        const { pid, dataDir } = JSON.parse(process.env.PROBE_PAYLOAD);
        const inspectRes = inspectManagedSidecarProcess(pid, { dataDir });
        const stopRes = stopManagedSidecar({ dataDir });
        console.log(JSON.stringify({ inspectRes, stopRes }));
      `,
    });

    assert.equal(out.inspectRes.verified, true, `${kind} inspect failed: ${JSON.stringify(out.inspectRes)}`);
    assert.ok(String(out.inspectRes.command || '').length > 120, `${kind} command must not be truncated`);
    assert.equal(out.stopRes.stopped, true, `${kind} stop failed: ${JSON.stringify(out.stopRes)}`);
    assert.equal(await waitForExit(child.pid, 5000), true, `${kind} daemon must exit after SIGTERM`);
  }
});

test('stopManagedSidecarWithWait stops a real >120 char Codex cache daemon', async (t) => {
  const launcher = await import(LAUNCHER_MODULE_URL);
  assert.equal(typeof launcher.stopManagedSidecarWithWait, 'function');

  const tmpHome = makeTmpDir(t, 'gtd-codex-wait-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-codex-wait-evil-');
  const cacheScript = writeDummyDaemon(
    path.join(tmpHome, '.codex/plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  const dataDir = makeTmpDir(t, 'gtd-codex-wait-long-data-dir-');
  assert.ok(`${process.execPath} ${cacheScript} --data-dir ${dataDir}`.length > 120);

  const { child, readyFile } = spawnStubDaemon(t, cacheScript, { dataDir, mode: 'host-managed' });
  await waitForFile(readyFile);
  await waitForFile(path.join(dataDir, 'sidecar.lock'));

  const out = runProbeWithHome({
    homeDir: tmpHome,
    codexHome: evilCodexHome,
    payload: { dataDir },
    script: `
      const { stopManagedSidecarWithWait } = await import(${JSON.stringify(HOSTS_INDEX_MODULE_URL)});
      const { dataDir } = JSON.parse(process.env.PROBE_PAYLOAD);
      const res = await stopManagedSidecarWithWait({
        dataDir,
        skipModes: ['standalone-control'],
        timeoutMs: 5000,
      });
      console.log(JSON.stringify(res));
    `,
  });

  assert.equal(out.attempted, true);
  assert.equal(out.stopped, true);
  assert.equal(out.pid, child.pid);
  assert.equal(await waitForExit(child.pid, 5000), true);
});

test('real CODEX_HOME spoof and outside-home cache daemon paths are rejected with not_sidecar_process and 0 signals', async (t) => {
  const tmpHome = makeTmpDir(t, 'gtd-codex-spoof-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-codex-spoof-env-');
  const fakeTmpCache = makeTmpDir(t, 'gtd-codex-fake-tmp-cache-');

  const cases = [
    [
      'CODEX_HOME env spoof',
      writeDummyDaemon(
        path.join(evilCodexHome, 'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
      ),
    ],
    [
      'outside-home /tmp plugins cache',
      writeDummyDaemon(
        path.join(fakeTmpCache, 'plugins/cache/gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
      ),
    ],
  ];

  for (const [label, scriptPath] of cases) {
    const dataDir = makeTmpDir(t, 'gtd-codex-spoof-data-');
    const { child, readyFile } = spawnStubDaemon(t, scriptPath, { dataDir, mode: 'host-managed' });
    await waitForFile(readyFile);
    await waitForFile(path.join(dataDir, 'sidecar.lock'));

    const out = runProbeWithHome({
      homeDir: tmpHome,
      codexHome: evilCodexHome,
      payload: { pid: child.pid, dataDir },
      script: `
        const { inspectManagedSidecarProcess } = await import(${JSON.stringify(PROCESS_INSPECT_MODULE_URL)});
        const { stopManagedSidecar } = await import(${JSON.stringify(LAUNCHER_MODULE_URL)});
        const { pid, dataDir } = JSON.parse(process.env.PROBE_PAYLOAD);
        const signals = [];
        const inspectRes = inspectManagedSidecarProcess(pid, { dataDir });
        const stopRes = stopManagedSidecar({
          dataDir,
          killFn: (p, sig) => signals.push({ pid: p, sig }),
        });
        console.log(JSON.stringify({ inspectRes, stopRes, signals }));
      `,
    });

    assert.equal(out.inspectRes.verified, false, `${label} must be rejected by inspect`);
    assert.equal(out.inspectRes.reason, 'not_sidecar_process', `${label} inspect reason`);
    assert.equal(out.stopRes.stopped, false, `${label} must be rejected by stop`);
    assert.equal(out.stopRes.reason, 'not_sidecar_process', `${label} stop reason`);
    assert.deepEqual(out.signals, [], `${label} must emit 0 signals`);
    assert.equal(isPidAlive(child.pid), true, `${label} process must remain alive`);
  }
});

test('stopManagedSidecar skipModes atomically skips before pid === process.pid check with 0 signals', (t) => {
  const dataDir = makeTmpDir(t, 'gtd-skip-modes-');
  const otherDir = makeTmpDir(t, 'gtd-skip-modes-other-');
  const lockPath = path.join(dataDir, 'sidecar.lock');
  const startedAt = Date.now();
  const signals = [];
  const killFn = (pid, sig) => signals.push({ pid, sig });

  // Boundary 1: pid === process.pid with matching mode must return mode_skipped before invalid_pid.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, dataDir, startedAt, mode: 'standalone-control' })
  );
  const skippedSelf = stopManagedSidecar({
    dataDir,
    skipModes: ['standalone-control'],
    killFn,
    isPidAliveFn: () => true,
    inspectProcessFn: () => {
      throw new Error('inspectProcessFn must not be called when mode is skipped');
    },
  });
  assert.deepEqual(skippedSelf, {
    stopped: false,
    reason: 'mode_skipped',
    mode: 'standalone-control',
    pid: process.pid,
    dataDir: path.resolve(dataDir),
  });
  assert.deepEqual(signals, []);

  // Without matching skipModes, pid === process.pid still falls through to invalid_pid.
  const selfNoSkip = stopManagedSidecar({
    dataDir,
    killFn,
    isPidAliveFn: () => true,
  });
  assert.equal(selfNoSkip.stopped, false);
  assert.equal(selfNoSkip.reason, 'invalid_pid');
  assert.deepEqual(signals, []);

  // Non-matching dataDir must fail data_dir_mismatch BEFORE skipModes check.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, dataDir: otherDir, startedAt, mode: 'standalone-control' })
  );
  const mismatchDir = stopManagedSidecar({
    dataDir,
    skipModes: ['standalone-control'],
    killFn,
    isPidAliveFn: () => true,
  });
  assert.equal(mismatchDir.stopped, false);
  assert.equal(mismatchDir.reason, 'data_dir_mismatch');
  assert.deepEqual(signals, []);

  // Boundary 2: legacy lock with missing holder.mode is NOT skipped and proceeds to stop.
  const fakePid = process.pid + 100000;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: fakePid, dataDir, startedAt }));
  const legacyStop = stopManagedSidecar({
    dataDir,
    skipModes: ['standalone-control'],
    killFn,
    isPidAliveFn: () => true,
    inspectProcessFn: () => ({ verified: true, startedAtMs: startedAt, dataDir }),
  });
  assert.equal(legacyStop.stopped, true);
  assert.deepEqual(signals, [{ pid: fakePid, sig: 'SIGTERM' }]);

  // Non-matching mode (host-managed) and non-array skipModes also proceed normally.
  signals.length = 0;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: fakePid, dataDir, startedAt, mode: 'host-managed' }));
  const hostManagedStop = stopManagedSidecar({
    dataDir,
    skipModes: ['standalone-control'],
    killFn,
    isPidAliveFn: () => true,
    inspectProcessFn: () => ({ verified: true, startedAtMs: startedAt, dataDir }),
  });
  assert.equal(hostManagedStop.stopped, true);
  assert.deepEqual(signals, [{ pid: fakePid, sig: 'SIGTERM' }]);

  signals.length = 0;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: fakePid, dataDir, startedAt, mode: 'standalone-control' }));
  const nonArraySkip = stopManagedSidecar({
    dataDir,
    skipModes: 'standalone-control',
    killFn,
    isPidAliveFn: () => true,
    inspectProcessFn: () => ({ verified: true, startedAtMs: startedAt, dataDir }),
  });
  assert.equal(nonArraySkip.stopped, true);
  assert.deepEqual(signals, [{ pid: fakePid, sig: 'SIGTERM' }]);
});

test('stopManagedSidecarWithWait is re-exported from hosts/index.mjs and computes attempted + forwards args', async (t) => {
  const hosts = await import(HOSTS_INDEX_MODULE_URL);
  const launcher = await import(LAUNCHER_MODULE_URL);
  assert.equal(typeof hosts.stopManagedSidecarWithWait, 'function');
  assert.equal(hosts.stopManagedSidecarWithWait, launcher.stopManagedSidecarWithWait);

  const dataDir = makeTmpDir(t, 'gtd-with-wait-cases-');
  const resolvedDataDir = path.resolve(dataDir);

  for (const reason of ['no_lock', 'not_alive', 'mode_skipped']) {
    let waitCalls = 0;
    const res = await hosts.stopManagedSidecarWithWait({
      dataDir,
      skipModes: ['standalone-control'],
      stopFn: () => ({
        stopped: false,
        reason,
        ...(reason === 'mode_skipped' ? { mode: 'standalone-control', pid: 4242 } : {}),
        dataDir: resolvedDataDir,
      }),
      waitFn: async () => {
        waitCalls += 1;
        return true;
      },
    });
    assert.equal(res.attempted, false, `${reason} must have attempted: false`);
    assert.equal(res.stopped, false);
    assert.equal(res.reason, reason);
    assert.equal(res.dataDir, resolvedDataDir);
    assert.equal(waitCalls, 0);
    if (reason === 'mode_skipped') {
      assert.equal(res.mode, 'standalone-control');
      assert.equal(res.pid, 4242);
    }
  }

  let waitCalls = 0;
  const rejected = await hosts.stopManagedSidecarWithWait({
    dataDir,
    stopFn: () => ({ stopped: false, reason: 'not_sidecar_process', pid: 5151, dataDir: resolvedDataDir }),
    waitFn: async () => {
      waitCalls += 1;
      return true;
    },
  });
  assert.equal(rejected.attempted, true);
  assert.equal(rejected.stopped, false);
  assert.equal(rejected.reason, 'not_sidecar_process');
  assert.equal(rejected.pid, 5151);
  assert.equal(waitCalls, 0);

  const stopCalls = [];
  const waitSeq = [];
  const graceful = await hosts.stopManagedSidecarWithWait({
    dataDir,
    skipModes: ['standalone-control'],
    expectedStartedAt: 1700000000000,
    timeoutMs: 2500,
    stopFn: (args) => {
      stopCalls.push(args);
      return {
        stopped: true,
        pid: 6262,
        startedAt: 1700000000000,
        signal: 'SIGTERM',
        dataDir: resolvedDataDir,
      };
    },
    waitFn: async (args) => {
      waitSeq.push(args);
      return true;
    },
  });
  assert.equal(stopCalls.length, 1);
  assert.deepEqual(stopCalls[0].skipModes, ['standalone-control']);
  assert.equal(stopCalls[0].expectedStartedAt, 1700000000000);
  assert.equal(waitSeq.length, 1);
  assert.equal(waitSeq[0].pid, 6262);
  assert.equal(waitSeq[0].timeoutMs, 2500);
  assert.equal(graceful.attempted, true);
  assert.equal(graceful.stopped, true);
  assert.equal(graceful.pid, 6262);
  assert.equal(graceful.startedAt, 1700000000000);
  assert.equal(graceful.dataDir, resolvedDataDir);
});

test('stopManagedSidecarWithWait escalates to SIGKILL with exact expectedInstance after SIGTERM timeout', async (t) => {
  const { stopManagedSidecarWithWait } = await import(HOSTS_INDEX_MODULE_URL);
  assert.equal(typeof stopManagedSidecarWithWait, 'function');

  const dataDir = makeTmpDir(t, 'gtd-with-wait-sigkill-');
  const resolvedDataDir = path.resolve(dataDir);
  const startedAt = 1700000001234;

  const stopCalls = [];
  const waitResults = [false, true];
  const resKilled = await stopManagedSidecarWithWait({
    dataDir,
    timeoutMs: 1500,
    stopFn: (args) => {
      stopCalls.push(args);
      return {
        stopped: true,
        pid: 7373,
        startedAt,
        signal: args.signal || 'SIGTERM',
        dataDir: resolvedDataDir,
      };
    },
    waitFn: async () => waitResults.shift(),
  });
  assert.equal(stopCalls.length, 2);
  assert.equal(stopCalls[0].signal === undefined || stopCalls[0].signal === 'SIGTERM', true);
  assert.equal(stopCalls[1].signal, 'SIGKILL');
  assert.deepEqual(stopCalls[1].expectedInstance, {
    pid: 7373,
    startedAt,
    dataDir: resolvedDataDir,
  });
  assert.equal(resKilled.attempted, true);
  assert.equal(resKilled.stopped, true);
  assert.equal(resKilled.pid, 7373);
  assert.equal(resKilled.startedAt, startedAt);
  assert.equal(resKilled.dataDir, resolvedDataDir);

  const stubbornWaitResults = [false, false];
  const resStubborn = await stopManagedSidecarWithWait({
    dataDir,
    timeoutMs: 1500,
    stopFn: (args) => ({
      stopped: true,
      pid: 7474,
      startedAt,
      signal: args.signal || 'SIGTERM',
      dataDir: resolvedDataDir,
    }),
    waitFn: async () => stubbornWaitResults.shift(),
  });
  assert.equal(resStubborn.attempted, true);
  assert.equal(resStubborn.stopped, false);
  assert.equal(resStubborn.pid, 7474);
  assert.equal(resStubborn.startedAt, startedAt);
  assert.equal(resStubborn.dataDir, resolvedDataDir);
});

test('stopManagedSidecarWithWait handles real lock files for no_lock, not_alive, and mode_skipped boundaries', async (t) => {
  const { stopManagedSidecarWithWait } = await import(HOSTS_INDEX_MODULE_URL);
  assert.equal(typeof stopManagedSidecarWithWait, 'function');

  const dataDir = makeTmpDir(t, 'gtd-with-wait-real-lock-');
  const resolvedDataDir = path.resolve(dataDir);
  const lockPath = path.join(dataDir, 'sidecar.lock');

  const noLock = await stopManagedSidecarWithWait({ dataDir });
  assert.equal(noLock.attempted, false);
  assert.equal(noLock.stopped, false);
  assert.equal(noLock.reason, 'no_lock');
  assert.equal(noLock.dataDir, resolvedDataDir);

  // Spawn and exit a real child to obtain a dead PID without risking hitting a live process.
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise((resolve) => deadChild.once('exit', resolve));
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadChild.pid, dataDir: resolvedDataDir, startedAt: Date.now(), mode: 'host-managed' })
  );
  const notAlive = await stopManagedSidecarWithWait({ dataDir });
  assert.equal(notAlive.attempted, false);
  assert.equal(notAlive.stopped, false);
  assert.equal(notAlive.reason, 'not_alive');
  assert.equal(notAlive.pid, deadChild.pid);
  assert.equal(notAlive.dataDir, resolvedDataDir);

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, dataDir: resolvedDataDir, startedAt: Date.now(), mode: 'standalone-control' })
  );
  const modeSkipped = await stopManagedSidecarWithWait({
    dataDir,
    skipModes: ['standalone-control'],
  });
  assert.equal(modeSkipped.attempted, false);
  assert.equal(modeSkipped.stopped, false);
  assert.equal(modeSkipped.reason, 'mode_skipped');
  assert.equal(modeSkipped.mode, 'standalone-control');
  assert.equal(modeSkipped.pid, process.pid);
  assert.equal(modeSkipped.dataDir, resolvedDataDir);
});

test('raw ../ and ./ segments staying inside codexCacheRoot are rejected across inspect and stop with 0 signals', async (t) => {
  const expectedMod = await import(EXPECTED_SCRIPTS_MODULE_URL);
  const tmpHome = makeTmpDir(t, 'gtd-raw-trav-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-raw-trav-evil-');
  const cacheRoot = path.join(tmpHome, '.codex', 'plugins', 'cache');
  const realScript = touchFile(
    path.join(cacheRoot, 'gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs')
  );
  fs.mkdirSync(path.join(cacheRoot, 'nested'), { recursive: true });
  const rawParentTraversal = `${cacheRoot}/nested/../gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs`;
  const rawDotSegment = `${cacheRoot}/./gtd-local/github-task-dispatch/1.0.0/src/sidecar/daemon.mjs`;
  const explicitScript = touchFile(path.join(makeTmpDir(t, 'gtd-raw-trav-explicit-'), 'daemon.mjs'));

  assert.equal(expectedMod.isTrustedCodexCacheDaemonScript(realScript, { codexCacheRoot: cacheRoot }), true);
  assert.equal(expectedMod.isTrustedCodexCacheDaemonScript(rawParentTraversal, { codexCacheRoot: cacheRoot }), false);
  assert.equal(expectedMod.isTrustedCodexCacheDaemonScript(rawDotSegment, { codexCacheRoot: cacheRoot }), false);

  const dataDir = makeTmpDir(t, 'gtd-raw-trav-data-');
  const resolvedDataDir = path.resolve(dataDir);
  const startedAt = Date.now();
  const fakePid = process.pid + 100101;
  fs.writeFileSync(
    path.join(resolvedDataDir, 'sidecar.lock'),
    JSON.stringify({ pid: fakePid, dataDir: resolvedDataDir, startedAt, mode: 'host-managed' })
  );

  const out = runProbeWithHome({
    homeDir: tmpHome,
    codexHome: evilCodexHome,
    payload: {
      pid: fakePid,
      dataDir: resolvedDataDir,
      startedAt,
      realScript,
      rawParentTraversal,
      rawDotSegment,
      explicitScript,
    },
    script: `
      const { isExpectedSidecarScriptPath, inspectManagedSidecarProcess } = await import(${JSON.stringify(PROCESS_INSPECT_MODULE_URL)});
      const { stopManagedSidecar } = await import(${JSON.stringify(LAUNCHER_MODULE_URL)});
      const p = JSON.parse(process.env.PROBE_PAYLOAD);
      const lstart = new Date(p.startedAt).toUTCString();
      const makePs = (scriptPath) => (_bin, args) => {
        if (args.includes('command=') && !args.includes('eww')) {
          return process.execPath + ' ' + scriptPath + ' --data-dir ' + p.dataDir;
        }
        if (args.includes('lstart=')) return lstart;
        if (args.includes('ppid=')) return '1';
        return '';
      };
      const runCase = (scriptPath) => {
        const signals = [];
        const match = isExpectedSidecarScriptPath(scriptPath);
        const inspectRes = inspectManagedSidecarProcess(p.pid, {
          dataDir: p.dataDir,
          platform: 'darwin',
          execFileSyncFn: makePs(scriptPath),
        });
        const stopRes = stopManagedSidecar({
          dataDir: p.dataDir,
          killFn: (pid, sig) => signals.push({ pid, sig }),
          isPidAliveFn: () => true,
          inspectProcessFn: (pid, opts) =>
            inspectManagedSidecarProcess(pid, {
              ...opts,
              platform: 'darwin',
              execFileSyncFn: makePs(scriptPath),
            }),
        });
        return { match, inspectRes, stopRes, signals };
      };
      console.log(JSON.stringify({
        traversal: runCase(p.rawParentTraversal),
        dotSeg: runCase(p.rawDotSegment),
        validControl: runCase(p.realScript),
        explicitMatchesOwn: isExpectedSidecarScriptPath(p.explicitScript, [p.explicitScript]),
        explicitRejectsCache: isExpectedSidecarScriptPath(p.realScript, [p.explicitScript]),
      }));
    `,
  });

  for (const [label, res] of [
    ['parent traversal inside cache', out.traversal],
    ['dot segment inside cache', out.dotSeg],
  ]) {
    assert.equal(res.match, false, `${label}: isExpectedSidecarScriptPath must reject`);
    assert.equal(res.inspectRes.verified, false, `${label}: inspect must reject`);
    assert.equal(res.inspectRes.reason, 'not_sidecar_process', `${label}: inspect reason`);
    assert.equal(res.stopRes.stopped, false, `${label}: stop must reject`);
    assert.equal(res.stopRes.reason, 'not_sidecar_process', `${label}: stop reason`);
    assert.deepEqual(res.signals, [], `${label}: must send 0 signals`);
  }

  assert.equal(out.validControl.match, true);
  assert.equal(out.validControl.inspectRes.verified, true);
  assert.equal(out.validControl.stopRes.stopped, true);
  assert.deepEqual(out.validControl.signals, [{ pid: fakePid, sig: 'SIGTERM' }]);
  assert.equal(out.explicitMatchesOwn, true);
  assert.equal(out.explicitRejectsCache, false);
});

test('stopManagedSidecarWithWait handles lock deletion, lock takeover, escalation error, late exit, and timeout', async (t) => {
  const { stopManagedSidecar, stopManagedSidecarWithWait } = await import(HOSTS_INDEX_MODULE_URL);
  const oldPid = process.pid + 100201;
  const newPid = process.pid + 100202;
  const oldStartedAt = Date.now();
  const newStartedAt = oldStartedAt + 5000;

  const setupCase = (name) => {
    const dataDir = makeTmpDir(t, `gtd-esc-${name}-`);
    const resolvedDataDir = path.resolve(dataDir);
    const lockPath = path.join(resolvedDataDir, 'sidecar.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: oldPid, dataDir: resolvedDataDir, startedAt: oldStartedAt, mode: 'host-managed' })
    );
    return { resolvedDataDir, lockPath };
  };

  const makeWrappedStop = (signals, { onEscalation = null } = {}) => (args) => {
    if (args.signal === 'SIGKILL' && onEscalation) {
      return onEscalation(args);
    }
    return stopManagedSidecar({
      ...args,
      killFn: (pid, sig) => signals.push({ pid, sig }),
      isPidAliveFn: () => true,
      inspectProcessFn: () => ({ verified: true, startedAtMs: oldStartedAt, dataDir: args.dataDir }),
    });
  };

  // 1. Lock deleted before escalation + persistent timeout -> attempted: false, reason: no_lock, 2 waits on oldPid.
  {
    const { resolvedDataDir, lockPath } = setupCase('del-timeout');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        if (waitTargets.length === 1) {
          fs.rmSync(lockPath, { force: true });
          return false;
        }
        return false;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: false,
      stopped: false,
      reason: 'no_lock',
      dataDir: resolvedDataDir,
    });
  }

  // 2. Lock deleted before escalation + original PID exits on 2nd wait -> stopped: true, attempted: true.
  {
    const { resolvedDataDir, lockPath } = setupCase('del-late-exit');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        if (waitTargets.length === 1) {
          fs.rmSync(lockPath, { force: true });
          return false;
        }
        return true;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: oldPid,
      startedAt: oldStartedAt,
      mode: 'host-managed',
      dataDir: resolvedDataDir,
    });
  }

  // 3. New PID standalone-control takes over lock + persistent timeout -> mode_skipped with newPid & standalone-control, attempted: false.
  {
    const { resolvedDataDir, lockPath } = setupCase('swap-new-pid');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        if (waitTargets.length === 1) {
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: newPid, dataDir: resolvedDataDir, startedAt: newStartedAt, mode: 'standalone-control' })
          );
          return false;
        }
        return false;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: false,
      stopped: false,
      reason: 'mode_skipped',
      pid: newPid,
      mode: 'standalone-control',
      dataDir: resolvedDataDir,
    });
  }

  // 4. Same PID switches mode to standalone-control + persistent timeout -> mode_skipped with standalone-control, attempted: false.
  {
    const { resolvedDataDir, lockPath } = setupCase('swap-same-pid');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        if (waitTargets.length === 1) {
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: oldPid, dataDir: resolvedDataDir, startedAt: oldStartedAt, mode: 'standalone-control' })
          );
          return false;
        }
        return false;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: false,
      stopped: false,
      reason: 'mode_skipped',
      pid: oldPid,
      mode: 'standalone-control',
      dataDir: resolvedDataDir,
    });
  }

  // 5. New PID standalone-control takes over lock + original PID exits on 2nd wait -> stopped: true, attempted: true.
  {
    const { resolvedDataDir, lockPath } = setupCase('swap-late-exit');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        if (waitTargets.length === 1) {
          fs.writeFileSync(
            lockPath,
            JSON.stringify({ pid: newPid, dataDir: resolvedDataDir, startedAt: newStartedAt, mode: 'standalone-control' })
          );
          return false;
        }
        return true;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: oldPid,
      startedAt: oldStartedAt,
      mode: 'host-managed',
      dataDir: resolvedDataDir,
    });
  }

  // 6. Escalation stopFn throws + original PID exits on 2nd wait -> waits twice on oldPid and resolves stopped: true.
  {
    const { resolvedDataDir } = setupCase('err-late-exit');
    const signals = [];
    const waitTargets = [];
    const escalationInstances = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals, {
        onEscalation: (args) => {
          escalationInstances.push(args.expectedInstance);
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        },
      }),
      waitFn: async (args) => {
        waitTargets.push(args);
        return waitTargets.length > 1;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(escalationInstances, [{ pid: oldPid, startedAt: oldStartedAt, dataDir: resolvedDataDir }]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
    assert.deepEqual(res, {
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: oldPid,
      startedAt: oldStartedAt,
      mode: 'host-managed',
      dataDir: resolvedDataDir,
    });
  }

  // 7. Escalation stopFn throws + persistent timeout -> waits twice on oldPid then rethrows error.
  {
    const { resolvedDataDir } = setupCase('err-timeout');
    const signals = [];
    const waitTargets = [];
    await assert.rejects(
      () =>
        stopManagedSidecarWithWait({
          dataDir: resolvedDataDir,
          skipModes: ['standalone-control'],
          stopFn: makeWrappedStop(signals, {
            onEscalation: () => {
              throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
            },
          }),
          waitFn: async (args) => {
            waitTargets.push(args);
            return false;
          },
        }),
      (err) => err?.code === 'EPERM'
    );
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [{ pid: oldPid, sig: 'SIGTERM' }]);
  }

  // 8. Control group: unchanged lock -> SIGTERM + wait + SIGKILL(expectedInstance) + wait -> stopped: true.
  {
    const { resolvedDataDir } = setupCase('control-unchanged');
    const signals = [];
    const waitTargets = [];
    const res = await stopManagedSidecarWithWait({
      dataDir: resolvedDataDir,
      skipModes: ['standalone-control'],
      stopFn: makeWrappedStop(signals),
      waitFn: async (args) => {
        waitTargets.push(args);
        return waitTargets.length > 1;
      },
    });
    assert.deepEqual(waitTargets.map((w) => w.pid), [oldPid, oldPid]);
    assert.deepEqual(signals, [
      { pid: oldPid, sig: 'SIGTERM' },
      { pid: oldPid, sig: 'SIGKILL' },
    ]);
    assert.deepEqual(res, {
      attempted: true,
      stopped: true,
      reason: 'stopped',
      pid: oldPid,
      startedAt: oldStartedAt,
      mode: 'host-managed',
      dataDir: resolvedDataDir,
    });
  }
});

test('codex cache rules apply across normal install and cache-copy loaders for both sidecar and control daemons', async (t) => {
  const tmpHome = makeTmpDir(t, 'gtd-loader-matrix-home-');
  const evilCodexHome = makeTmpDir(t, 'gtd-loader-matrix-evil-home-');
  const evilOutsideDir = makeTmpDir(t, 'gtd-loader-matrix-evil-out-');
  const evilOutsideDaemon = touchFile(path.join(evilOutsideDir, 'daemon.mjs'));

  const copyInspectStack = (targetRoot, { symlinkToEvil = false } = {}) => {
    const hostsDir = path.join(targetRoot, 'src/shared/hosts');
    fs.mkdirSync(hostsDir, { recursive: true });
    for (const file of [
      'sidecar-expected-scripts.mjs',
      'sidecar-process-inspect.mjs',
      'sidecar-launcher.mjs',
    ]) {
      fs.copyFileSync(
        path.join(WORKTREE_ROOT, 'src/shared/hosts', file),
        path.join(hostsDir, file)
      );
    }
    for (const kind of ['sidecar', 'control']) {
      const daemonPath = path.join(targetRoot, 'src', kind, 'daemon.mjs');
      fs.mkdirSync(path.dirname(daemonPath), { recursive: true });
      if (symlinkToEvil) {
        fs.symlinkSync(evilOutsideDaemon, daemonPath);
      } else {
        touchFile(daemonPath);
      }
    }
    return hostsDir;
  };

  const installRoot = path.join(tmpHome, '.github-task-dispatch/installs/codex');
  const cacheRootReal = path.join(tmpHome, '.codex/plugins/cache/gtd-local/github-task-dispatch/1.0.0');
  const cacheRootSymlink = path.join(tmpHome, '.codex/plugins/cache/gtd-local/github-task-dispatch/1.0.1');
  fs.mkdirSync(path.join(tmpHome, '.codex/plugins/cache/nested'), { recursive: true });

  const installHostsDir = copyInspectStack(installRoot, { symlinkToEvil: false });
  const cacheRealHostsDir = copyInspectStack(cacheRootReal, { symlinkToEvil: false });
  const cacheSymHostsDir = copyInspectStack(cacheRootSymlink, { symlinkToEvil: true });
  const explicitScript = touchFile(path.join(makeTmpDir(t, 'gtd-loader-explicit-'), 'daemon.mjs'));

  const dataDir = makeTmpDir(t, 'gtd-loader-matrix-data-');
  const resolvedDataDir = path.resolve(dataDir);
  const startedAt = Date.now();
  const fakePid = process.pid + 100301;
  fs.writeFileSync(
    path.join(resolvedDataDir, 'sidecar.lock'),
    JSON.stringify({ pid: fakePid, dataDir: resolvedDataDir, startedAt, mode: 'host-managed' })
  );

  const probeScript = `
    const { pathToFileURL } = await import('node:url');
    const path = (await import('node:path')).default;
    const p = JSON.parse(process.env.PROBE_PAYLOAD);
    const lstart = new Date(p.startedAt).toUTCString();
    const makePs = (scriptPath) => (_bin, args) => {
      if (args.includes('command=') && !args.includes('eww')) {
        return process.execPath + ' ' + scriptPath + ' --data-dir ' + p.dataDir;
      }
      if (args.includes('lstart=')) return lstart;
      if (args.includes('ppid=')) return '1';
      return '';
    };
    const loadPair = async (hostsDir) => {
      const inspectMod = await import(pathToFileURL(path.join(hostsDir, 'sidecar-process-inspect.mjs')).href);
      const launcherMod = await import(pathToFileURL(path.join(hostsDir, 'sidecar-launcher.mjs')).href);
      return { inspectMod, launcherMod };
    };
    const evalCase = async (hostsDir, scriptPath, { processCwd = '', expectedScripts = null } = {}) => {
      const { inspectMod, launcherMod } = await loadPair(hostsDir);
      const signals = [];
      const match = inspectMod.isExpectedSidecarScriptPath(scriptPath, expectedScripts, {
        platform: 'darwin',
        processCwd,
      });
      const inspectRes = inspectMod.inspectManagedSidecarProcess(p.pid, {
        dataDir: p.dataDir,
        platform: 'darwin',
        expectedScripts,
        processCwd,
        execFileSyncFn: makePs(scriptPath),
      });
      const stopRes = launcherMod.stopManagedSidecar({
        dataDir: p.dataDir,
        killFn: (pid, sig) => signals.push({ pid, sig }),
        isPidAliveFn: () => true,
        inspectProcessFn: (pid, opts) =>
          inspectMod.inspectManagedSidecarProcess(pid, {
            ...opts,
            platform: 'darwin',
            expectedScripts,
            processCwd,
            execFileSyncFn: makePs(scriptPath),
          }),
      });
      return { match, inspectRes, stopRes, signals };
    };

    const results = { cases: [], controls: {} };
    for (const kind of ['sidecar', 'control']) {
      const validCache = path.join(p.cacheRootReal, 'src', kind, 'daemon.mjs');
      const innerTrav = path.join(p.cacheRootReal, 'src', kind) + '/../' + kind + '/daemon.mjs';
      const outerTrav = p.tmpHome + '/.codex/plugins/cache/nested/../gtd-local/github-task-dispatch/1.0.0/src/' + kind + '/daemon.mjs';
      const symlinkCache = path.join(p.cacheRootSymlink, 'src', kind, 'daemon.mjs');

      for (const [loaderLabel, hostsDir] of [
        ['install', p.installHostsDir],
        ['cacheReal', p.cacheRealHostsDir],
      ]) {
        results.cases.push({
          label: loaderLabel + ':' + kind + ':valid',
          expectPass: true,
          ...(await evalCase(hostsDir, validCache)),
        });
        results.cases.push({
          label: loaderLabel + ':' + kind + ':innerTrav',
          expectPass: false,
          ...(await evalCase(hostsDir, innerTrav)),
        });
        results.cases.push({
          label: loaderLabel + ':' + kind + ':outerTrav',
          expectPass: false,
          ...(await evalCase(hostsDir, outerTrav)),
        });
      }

      for (const [loaderLabel, hostsDir] of [
        ['install', p.installHostsDir],
        ['cacheSym', p.cacheSymHostsDir],
      ]) {
        results.cases.push({
          label: loaderLabel + ':' + kind + ':symlinkEscape',
          expectPass: false,
          ...(await evalCase(hostsDir, symlinkCache)),
        });
      }

      results.cases.push({
        label: 'install:' + kind + ':normalAbs',
        expectPass: true,
        ...(await evalCase(p.installHostsDir, path.join(p.installRoot, 'src', kind, 'daemon.mjs'))),
      });
      results.cases.push({
        label: 'install:' + kind + ':normalRel',
        expectPass: true,
        ...(await evalCase(p.installHostsDir, path.join('src', kind, 'daemon.mjs'), {
          processCwd: p.installRoot,
        })),
      });
    }

    results.cases.push({
      label: 'cacheSym:outsideTargetDirect',
      expectPass: false,
      ...(await evalCase(p.cacheSymHostsDir, p.evilOutsideDaemon)),
    });
    results.controls.explicitMatchesOwn = await evalCase(p.cacheRealHostsDir, p.explicitScript, {
      expectedScripts: [p.explicitScript],
    });
    results.controls.explicitRejectsCache = await evalCase(
      p.cacheRealHostsDir,
      path.join(p.cacheRootReal, 'src/sidecar/daemon.mjs'),
      { expectedScripts: [p.explicitScript] }
    );
    console.log(JSON.stringify(results));
  `;

  const out = runProbeWithHome({
    homeDir: tmpHome,
    codexHome: evilCodexHome,
    payload: {
      tmpHome,
      pid: fakePid,
      dataDir: resolvedDataDir,
      startedAt,
      installRoot,
      cacheRootReal,
      cacheRootSymlink,
      installHostsDir,
      cacheRealHostsDir,
      cacheSymHostsDir,
      evilOutsideDaemon,
      explicitScript,
    },
    script: probeScript,
  });

  for (const item of out.cases) {
    if (item.expectPass) {
      assert.equal(item.match, true, `${item.label}: match must be true`);
      assert.equal(item.inspectRes.verified, true, `${item.label}: inspect must pass`);
      assert.equal(item.stopRes.stopped, true, `${item.label}: stop must succeed`);
      assert.deepEqual(item.signals, [{ pid: fakePid, sig: 'SIGTERM' }], `${item.label}: must send SIGTERM`);
    } else {
      assert.equal(item.match, false, `${item.label}: match must be false`);
      assert.equal(item.inspectRes.verified, false, `${item.label}: inspect must reject`);
      assert.equal(item.inspectRes.reason, 'not_sidecar_process', `${item.label}: inspect reason`);
      assert.equal(item.stopRes.stopped, false, `${item.label}: stop must not stop`);
      assert.equal(item.stopRes.reason, 'not_sidecar_process', `${item.label}: stop reason`);
      assert.deepEqual(item.signals, [], `${item.label}: signal log must be empty`);
    }
  }

  assert.equal(out.controls.explicitMatchesOwn.match, true);
  assert.equal(out.controls.explicitMatchesOwn.inspectRes.verified, true);
  assert.equal(out.controls.explicitMatchesOwn.stopRes.stopped, true);
  assert.equal(out.controls.explicitRejectsCache.match, false);
  assert.equal(out.controls.explicitRejectsCache.inspectRes.reason, 'not_sidecar_process');
  assert.equal(out.controls.explicitRejectsCache.stopRes.stopped, false);
  assert.deepEqual(out.controls.explicitRejectsCache.signals, []);
});
