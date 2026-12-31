import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  setSidecarLifecyclePaused,
  stopManagedSidecar,
} from '../src/shared/hosts/sidecar-launcher.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';
import { preflightSingleHostInstall, runAllInstallPreflights } from './install-preflight.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const BUILTIN_HOSTS = Object.freeze(['antigravity', 'codex', 'deepseek-harness']);
const INSTALLED_MODE = 'installed';
const EXPECTED_MCP_TOOL_COUNT = 5;
const MAX_MCP_TOOL_NAME_LEN = 30;
const SMOKE_TIMEOUT_MS = 15_000;
const SCENARIO_SKILLS = ['dispatch-setup', 'dispatch-roles', 'dispatch-tasks', 'dispatch-channel', 'dispatch-diagnostics'];

function parseArgs(argv) {
  let hostId = 'antigravity';
  let uninstall = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --host');
      }
      hostId = next;
      i++;
    } else if (arg.startsWith('--host=')) {
      const val = arg.slice('--host='.length);
      if (!val) {
        throw new Error('Missing value for --host=');
      }
      hostId = val;
    } else if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const clean = String(hostId || '').trim().toLowerCase();
  if (!clean || !HOST_ID_RE.test(clean)) {
    throw new Error(`Invalid host adapter id "${hostId}"`);
  }
  return { hostId: clean, uninstall, json };
}

function loadHostManifest(hostId) {
  const adaptersRoot = path.join(SRC_ROOT, 'adapters');
  const manifestPath = path.resolve(adaptersRoot, hostId, 'adapter.json');
  if (!manifestPath.startsWith(`${adaptersRoot}${path.sep}`)) {
    throw new Error(`Invalid host adapter path for "${hostId}"`);
  }
  if (!fs.existsSync(manifestPath)) {
    const available = fs.existsSync(adaptersRoot)
      ? fs
          .readdirSync(adaptersRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [];
    throw new Error(
      `Unknown host adapter "${hostId}". Available adapters: ${available.join(', ') || 'none'}`
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (
    manifest?.id !== hostId ||
    typeof manifest.defaultInstallDir !== 'string' ||
    !manifest.defaultInstallDir.trim() ||
    !Array.isArray(manifest.includeItems) ||
    !Array.isArray(manifest.cleanDirs) ||
    !Array.isArray(manifest.executableItems)
  ) {
    throw new Error(`Invalid host adapter manifest at ${manifestPath}`);
  }
  return manifest;
}

function resolveEffectiveHomeDir() {
  const override = String(process.env.GITHUB_TASK_DISPATCH_HOME || '').trim();
  return override ? path.resolve(override) : os.homedir();
}

function assertSafeTestHomeIsolation(homeDir) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  let realHome = '';
  try {
    realHome = os.userInfo().homedir || '';
  } catch {
    realHome = '';
  }
  if (!realHome || canonicalExistingPath(homeDir) === canonicalExistingPath(realHome)) {
    throw new Error(
      'Refusing to run --host installed against live home directory during node --test without isolated HOME or GITHUB_TASK_DISPATCH_HOME'
    );
  }
}

function expandHomePath(rawPath, homeDir = resolveEffectiveHomeDir()) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, raw.slice(2));
  }
  return path.resolve(raw);
}

function resolveInstallTarget(defaultInstallDir, homeDir = resolveEffectiveHomeDir()) {
  if (process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR) {
    return path.resolve(process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR);
  }
  return expandHomePath(defaultInstallDir, homeDir);
}

function resolveDataDirTarget(manifest, homeDir = resolveEffectiveHomeDir()) {
  const override = String(process.env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  if (override) {
    return path.resolve(override);
  }
  if (typeof manifest.defaultDataDir === 'string' && manifest.defaultDataDir.trim()) {
    return expandHomePath(manifest.defaultDataDir, homeDir);
  }
  return '';
}

function canonicalExistingPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

function isSameOrNestedPath(parentPath, childPath) {
  return childPath === parentPath || childPath.startsWith(`${parentPath}${path.sep}`);
}

function assertSafeUninstallTarget(targetRoot, dataDir = '') {
  const resolvedTarget = path.resolve(targetRoot);
  const resolvedHome = path.resolve(os.homedir());
  const resolvedSrcRoot = path.resolve(SRC_ROOT);
  const realTarget = canonicalExistingPath(resolvedTarget);
  const realHome = canonicalExistingPath(resolvedHome);
  const realSrcRoot = canonicalExistingPath(resolvedSrcRoot);

  const isRoot =
    path.parse(resolvedTarget).root === resolvedTarget ||
    path.parse(realTarget).root === realTarget;
  const isHome = resolvedTarget === resolvedHome || realTarget === realHome;
  const isSrcOrAncestor =
    isSameOrNestedPath(resolvedTarget, resolvedSrcRoot) ||
    isSameOrNestedPath(realTarget, realSrcRoot);

  let containsDataDir = false;
  if (dataDir) {
    const resolvedData = path.resolve(dataDir);
    const realData = canonicalExistingPath(resolvedData);
    containsDataDir =
      isSameOrNestedPath(resolvedTarget, resolvedData) ||
      isSameOrNestedPath(realTarget, realData);
  }

  if (isRoot || isHome || isSrcOrAncestor || containsDataDir) {
    throw new Error(`Refusing to uninstall unsafe target directory: ${resolvedTarget}`);
  }
}

function copyRel(relPath, targetRoot) {
  const src = path.join(SRC_ROOT, relPath);
  const dst = path.join(targetRoot, relPath);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source asset: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function runUninstall(hostId, manifest, targetRoot, homeDir = resolveEffectiveHomeDir(), { quiet = false } = {}) {
  const dataDir = resolveDataDirTarget(manifest, homeDir);
  assertSafeUninstallTarget(targetRoot, dataDir);

  if (manifest.sidecarHost === 'managed-child' && dataDir) {
    stopManagedSidecar({ dataDir });
  }

  if (fs.existsSync(targetRoot)) {
    fs.rmSync(targetRoot, { recursive: true, force: true });
    if (!quiet) console.log(`Uninstalled (${hostId}) -> removed ${targetRoot}`);
  } else if (!quiet) {
    console.log(`Already uninstalled (${hostId}) -> ${targetRoot} does not exist`);
  }

  if (dataDir && !quiet) {
    console.log(`Preserved data directory (${hostId}) -> ${dataDir}`);
  }
}

function installBundle(manifest, targetRoot, { homeDir = resolveEffectiveHomeDir(), quiet = false } = {}) {
  fs.mkdirSync(targetRoot, { recursive: true });

  // Clean managed subdirectories so stale files never accumulate
  for (const dir of manifest.cleanDirs) {
    const p = path.join(targetRoot, dir);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  for (const rel of manifest.includeItems) {
    copyRel(rel, targetRoot);
  }

  for (const execRel of manifest.executableItems) {
    const targetExec = path.join(targetRoot, execRel);
    if (fs.existsSync(targetExec)) {
      fs.chmodSync(targetExec, 0o755);
    }
  }

  // Install production runtime dependencies only (@modelcontextprotocol/sdk, zod, ext-apps)
  execFileSync('npm', ['ci', '--omit=dev'], {
    cwd: targetRoot,
    env: { ...process.env, HOME: homeDir },
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function renderInstalledSkills(hostId, targetRoot) {
  const adapter = getHostAdapter(hostId);
  if (!adapter) throw new Error(`Unknown host adapter "${hostId}"`);
  const cli = adapter.getCliCommand({ env: { GITHUB_TASK_DISPATCH_INSTALL_DIR: targetRoot } });
  for (const skillName of SCENARIO_SKILLS) {
    const skillPath = path.join(targetRoot, 'skills', skillName, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    const rendered = fs.readFileSync(skillPath, 'utf8')
      .replace(/(?:GTD="|`)?node ~\/\.gemini\/config\/plugins\/github-task-dispatch\/bin\/dispatch\.mjs(?:"|`)?/g, cli)
      .replaceAll('$GTD ', `${cli} `);
    if (rendered.includes('~/.gemini/config/plugins/github-task-dispatch/bin/dispatch.mjs') || rendered.includes('$GTD ')) {
      throw new Error(`Invalid ${hostId} CLI reference in ${skillName}`);
    }
    fs.writeFileSync(skillPath, rendered);
  }
}

function writeStdoutLine(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${text}\n`, (err) => (err ? reject(err) : resolve()));
  });
}

function registerDeepSeekBundle(targetRoot, homeDir = resolveEffectiveHomeDir(), { quiet = false } = {}) {
  const profile = String(process.env.GITHUB_TASK_DISPATCH_DSH_PROFILE || 'desktop').trim() || 'desktop';
  const candidates = [
    String(process.env.GITHUB_TASK_DISPATCH_DSH_BIN || '').trim(),
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    'dsh',
  ].filter(Boolean);
  const dsh = candidates.find((candidate) => candidate === 'dsh' || fs.existsSync(candidate));
  if (!dsh) return { registered: false, executed: false, profile, reason: 'dsh-not-found' };
  try {
    execFileSync(dsh, ['plugin', '--profile', profile, 'add', targetRoot], {
      env: { ...process.env, HOME: homeDir },
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    return { registered: true, executed: true, profile, dsh };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { registered: false, executed: false, profile, dsh, reason: 'dsh-not-found' };
    }
    const detail = String(error?.stderr || error?.message || '').trim();
    return {
      registered: false,
      executed: true,
      profile,
      dsh,
      exitCode: error?.status ?? 1,
      reason: error?.code || 'dsh-plugin-add-failed',
      detail,
    };
  }
}

function assertBuiltAppHtml(rootDir = SRC_ROOT, label = 'source') {
  const appHtmlPath = path.join(rootDir, 'dist', 'app.html');
  if (!fs.existsSync(appHtmlPath)) {
    throw new Error(
      label === 'source'
        ? 'dist/app.html not built yet. Run `npm run build` first.'
        : `Missing dist/app.html in ${label} (${appHtmlPath})`
    );
  }
  const st = fs.statSync(appHtmlPath);
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`Invalid or empty dist/app.html in ${label} (${appHtmlPath})`);
  }
  return { appHtmlPath, size: st.size, mtimeIso: st.mtime.toISOString() };
}

async function runStdioMcpSmokeCheck({ hostId, bundleDir, homeDir, label = hostId }) {
  const appHtmlInfo = assertBuiltAppHtml(bundleDir, label);
  const serverPath = path.join(bundleDir, 'src', 'server', 'mcp-server.mjs');
  if (!fs.existsSync(serverPath)) {
    throw new Error(`Missing src/server/mcp-server.mjs in ${label} (${serverPath})`);
  }

  const smokeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mcp-smoke-'));
  let child = null;
  let stderrBuf = '';
  try {
    const tools = await new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      const pending = new Map();
      const timeout = setTimeout(() => {
        fail(new Error(`MCP smoke check timed out for ${label} (stderr: ${stderrBuf.trim() || 'none'})`));
      }, SMOKE_TIMEOUT_MS);

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        for (const entry of pending.values()) {
          clearTimeout(entry.timer);
        }
        pending.clear();
        fn(value);
      };

      const fail = (err) => finish(reject, err);

      child = spawn(process.execPath, [serverPath], {
        cwd: bundleDir,
        env: {
          ...process.env,
          HOME: homeDir,
          GTD_HOST_ID: hostId,
          GITHUB_TASK_DISPATCH_DATA_DIR: smokeDataDir,
          GTD_NO_SIDECAR_AUTOSTART: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      child.once('error', (err) => {
        fail(new Error(`Failed to spawn MCP server for ${label}: ${err?.message || err}`));
      });
      child.once('exit', (code, signal) => {
        fail(
          new Error(
            `MCP server exited unexpectedly for ${label} (code=${code}, signal=${signal}, stderr=${stderrBuf.trim() || 'none'})`
          )
        );
      });
      child.stdin.on('error', (err) => {
        if (err?.code === 'EPIPE') return;
        fail(new Error(`MCP server stdin error for ${label}: ${err?.message || err}`));
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk;
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id && pending.has(msg.id)) {
            const entry = pending.get(msg.id);
            pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.resolve(msg);
          }
        }
      });

      const sendRpc = (id, method, params = {}) =>
        new Promise((resRpc, rejRpc) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rejRpc(new Error(`RPC timeout for ${method} on ${label} (stderr: ${stderrBuf.trim() || 'none'})`));
          }, SMOKE_TIMEOUT_MS);
          pending.set(id, { resolve: resRpc, timer });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      (async () => {
        const initRes = await sendRpc(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'gtd-install-smoke', version: '1.0.0' },
        });
        if (initRes?.error) {
          throw new Error(`MCP initialize error for ${label}: ${JSON.stringify(initRes.error)}`);
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        const listRes = await sendRpc(2, 'tools/list', {});
        if (listRes?.error) {
          throw new Error(`MCP tools/list error for ${label}: ${JSON.stringify(listRes.error)}`);
        }
        finish(resolve, listRes?.result?.tools);
      })().catch(fail);
    });

    if (!Array.isArray(tools) || tools.length !== EXPECTED_MCP_TOOL_COUNT) {
      const names = Array.isArray(tools) ? tools.map((t) => t?.name).join(', ') : String(tools);
      throw new Error(
        `MCP smoke check failed for ${label}: expected ${EXPECTED_MCP_TOOL_COUNT} tools, got ${Array.isArray(tools) ? tools.length : 'invalid'} (${names})`
      );
    }

    let maxToolNameLength = 0;
    const toolNames = [];
    for (const tool of tools) {
      const name = typeof tool?.name === 'string' ? tool.name : '';
      if (!name) {
        throw new Error(`MCP smoke check failed for ${label}: empty tool name`);
      }
      if (name.length > MAX_MCP_TOOL_NAME_LEN) {
        throw new Error(
          `MCP smoke check failed for ${label}: tool "${name}" exceeds ${MAX_MCP_TOOL_NAME_LEN} chars (${name.length})`
        );
      }
      maxToolNameLength = Math.max(maxToolNameLength, name.length);
      toolNames.push(name);
    }

    return {
      label,
      bundleDir,
      appHtmlPath: appHtmlInfo.appHtmlPath,
      appHtmlSize: appHtmlInfo.size,
      toolCount: tools.length,
      maxToolNameLength,
      toolNames,
    };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {
        // Ignore teardown races on already exited process.
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore SIGKILL failure if already exited.
          }
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(smokeDataDir, { recursive: true, force: true });
  }
}

async function installSingleHost({ hostId, manifest, targetRoot, dataDir, homeDir, quiet = false }) {
  // An explicit non-default installation directory is an isolated bundle export.
  const native = hostId === 'codex' && targetRoot === expandHomePath(manifest.defaultInstallDir, homeDir);
  const managedSidecar = manifest.sidecarHost === 'managed-child' && dataDir;
  if (managedSidecar) {
    setSidecarLifecyclePaused(dataDir, true);
    stopManagedSidecar({ dataDir });
  }

  let cachePath = null;
  try {
    if (hostId === 'codex') {
      assertSafeUninstallTarget(targetRoot, dataDir);
      const { installCodexPlugin } = await import('./codex-plugin.mjs');
      const res = installCodexPlugin({
        manifest,
        targetRoot,
        dataDir,
        native,
        installBundle: (m, dst) => installBundle(m, dst, { homeDir, quiet }),
        homeDir,
        quiet,
      });
      cachePath = res?.cachePath || null;
    } else {
      installBundle(manifest, targetRoot, { homeDir, quiet });
      renderInstalledSkills(hostId, targetRoot);
      if (hostId === 'deepseek-harness') {
        const registration = registerDeepSeekBundle(targetRoot, homeDir, { quiet });
        if (quiet && registration.executed && !registration.registered) {
          const err = new Error(
            `DeepSeek Harness plugin registration failed (${registration.reason}${registration.exitCode != null ? `, exit=${registration.exitCode}` : ''})${registration.detail ? `: ${registration.detail}` : ''}`
          );
          err.code = 'DSH_REGISTER_FAILED';
          throw err;
        }
        if (!quiet) {
          if (registration.registered) {
            console.log(`Registered DeepSeek Harness native sidebar bundle in profile ${registration.profile}.`);
          } else {
            console.log(`DeepSeek Harness native sidebar bundle registration deferred (${registration.reason}).`);
          }
        }
      }
    }
  } finally {
    // DeepSeek clears this marker after its native bridge connects. Codex can
    // resume its existing panel-managed supervisor immediately.
    if (managedSidecar && hostId !== 'deepseek-harness') {
      setSidecarLifecyclePaused(dataDir, false);
    }
  }

  if (!quiet) {
    console.log(`Installed clean production bundle (${hostId}) -> ${targetRoot}`);

    if (hostId === 'codex') {
      const sidecarCtlPath = path.join(targetRoot, 'adapters', 'codex', 'sidecar-ctl.mjs');
      if (!native) {
        console.log('Export only. To use standalone MCP without the native plugin, run');
        console.log(
          `  codex mcp add github-task-dispatch --env GTD_HOST_ID=codex --env GITHUB_TASK_DISPATCH_DATA_DIR="${dataDir}" -- node "${path.join(targetRoot, 'src/server/mcp-server.mjs')}"`
        );
        console.log('  macOS CLI path /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
      }
      console.log(
        'Auto-dispatch uses the local Codex CLI on demand (app-server --listen stdio://). No extra listener required.'
      );
      console.log(`  node "${sidecarCtlPath}" start --data-dir "${dataDir}"`);
    } else if (hostId === 'deepseek-harness') {
      const templatePath = path.join(
        targetRoot,
        'adapters',
        'deepseek-harness',
        'deepseek-harness-mcp.template.yml'
      );
      const sidecarCtlPath = path.join(targetRoot, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');
      console.log('\nNext steps for DeepSeek Harness Desktop (global ~/.dsh config untouched):');
      console.log('  0. Restart DeepSeek Harness after this install or update so the native client bundle and Sidecar lifecycle hook are loaded.');
      console.log(
        `  1. Merge servers.github-task-dispatch from ${templatePath} into your Cordis patch config (cordis.patch.yml -> mcp-manager.config.servers) without overwriting existing MCP servers, expanding paths to ${targetRoot} and ${dataDir}.`
      );
      console.log(
        '  2. Optional dsh CLI path on macOS if not on PATH: /Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
      );
      console.log(
        '  3. Note: DeepSeek Harness uses pull-only dispatch. The native sidebar injects claimed messages into the selected current conversation; headless session injection remains unsupported.'
      );
      console.log(
        `  4. The native plugin now restarts the managed Sidecar with its lifecycle. If the panel reports a manual pause, resume it with: node ${sidecarCtlPath} start --data-dir ${dataDir}`
      );
    }
  }

  return { hostId, targetRoot, dataDir, native, cachePath };
}

async function verifyInstalledBundle({ hostId, targetRoot, cachePath = null, homeDir }) {
  const smokeTargets = [{ label: hostId, bundleDir: targetRoot }];
  if (
    hostId === 'codex' &&
    cachePath &&
    fs.existsSync(cachePath) &&
    path.resolve(cachePath) !== path.resolve(targetRoot)
  ) {
    smokeTargets.push({ label: `${hostId} (plugin cache)`, bundleDir: cachePath });
  }
  const smokeResults = [];
  for (const target of smokeTargets) {
    smokeResults.push(
      await runStdioMcpSmokeCheck({
        hostId,
        bundleDir: target.bundleDir,
        homeDir,
        label: target.label,
      })
    );
  }
  const primary = smokeResults[0];
  return {
    hostId,
    label: primary.label,
    bundleDir: primary.bundleDir,
    targetRoot,
    appHtmlSize: primary.appHtmlSize,
    toolCount: primary.toolCount,
    maxToolNameLength: primary.maxToolNameLength,
    smokeResults,
  };
}

async function runInstalledMode({ uninstall, json = false, report = null }) {
  if (uninstall) {
    throw new Error('Cannot combine --uninstall with --host installed');
  }
  if (String(process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR || '').trim()) {
    throw new Error(
      'Cannot combine --host installed with single-target GITHUB_TASK_DISPATCH_INSTALL_DIR override'
    );
  }

  assertBuiltAppHtml(SRC_ROOT, 'source');
  const homeDir = resolveEffectiveHomeDir();
  assertSafeTestHomeIsolation(homeDir);

  const matched = [];
  const skipped = [];
  for (const hostId of BUILTIN_HOSTS) {
    const manifest = loadHostManifest(hostId);
    const targetRoot = expandHomePath(manifest.defaultInstallDir, homeDir);
    const dataDir = expandHomePath(manifest.defaultDataDir, homeDir);
    if (!fs.existsSync(targetRoot)) {
      skipped.push({ hostId, targetRoot, reason: 'install directory does not exist' });
      continue;
    }
    if (!fs.statSync(targetRoot).isDirectory()) {
      throw new Error(`Install target for "${hostId}" exists but is not a directory: ${targetRoot}`);
    }
    matched.push({ hostId, manifest, targetRoot, dataDir });
  }
  if (report) {
    report.skipped = skipped;
  }

  if (matched.length === 0) {
    if (!json) {
      console.log('Skipped hosts (0 installed):');
      for (const item of skipped) {
        console.log(`  - ${item.hostId}: ${item.targetRoot} (${item.reason})`);
      }
    }
    throw new Error(
      `No installed host bundles found under ${homeDir}. Run \`npm run install:local -- --host <antigravity|codex|deepseek-harness>\` first.`
    );
  }

  runAllInstallPreflights(matched);

  const synced = [];
  for (const entry of matched) {
    try {
      const installRes = await installSingleHost({ ...entry, homeDir, quiet: json });
      const syncedEntry = await verifyInstalledBundle({
        hostId: entry.hostId,
        targetRoot: entry.targetRoot,
        cachePath: installRes.cachePath,
        homeDir,
      });
      synced.push(syncedEntry);
      if (report) {
        report.synced = synced;
      }
    } catch (err) {
      if (report) {
        report.failed.push({
          hostId: entry.hostId,
          targetRoot: entry.targetRoot,
          error: err?.message || String(err),
          code: err?.code || 'INSTALL_ERROR',
        });
      }
      throw err;
    }
  }

  if (json) {
    await writeStdoutLine(JSON.stringify({ ok: true, synced, skipped, failed: [] }));
    return;
  }

  console.log('\n=== Installed Host Sync Summary ===');
  console.log(`Synced (${synced.length}):`);
  for (const item of synced) {
    for (const smoke of item.smokeResults) {
      console.log(
        `  - ${smoke.label}: ${smoke.bundleDir} [dist/app.html OK (${smoke.appHtmlSize} B), MCP tools=${smoke.toolCount}, maxNameLen=${smoke.maxToolNameLength}]`
      );
    }
  }
  console.log(`Skipped (${skipped.length}):`);
  if (skipped.length === 0) {
    console.log('  - none');
  } else {
    for (const item of skipped) {
      console.log(`  - ${item.hostId}: ${item.targetRoot} (${item.reason})`);
    }
  }
}

async function main(report) {
  const { hostId, uninstall, json } = parseArgs(process.argv.slice(2));
  if (hostId === INSTALLED_MODE) {
    await runInstalledMode({ uninstall, json, report });
    return;
  }

  const homeDir = resolveEffectiveHomeDir();
  const manifest = loadHostManifest(hostId);
  const targetRoot = resolveInstallTarget(manifest.defaultInstallDir, homeDir);
  const dataDir = resolveDataDirTarget(manifest, homeDir);
  const native = hostId === 'codex' && targetRoot === expandHomePath(manifest.defaultInstallDir, homeDir);

  if (uninstall) {
    if (native) {
      assertSafeUninstallTarget(targetRoot, dataDir);
      const { unregisterCodexPlugin } = await import('./codex-plugin.mjs');
      unregisterCodexPlugin(targetRoot, { homeDir });
    }
    runUninstall(hostId, manifest, targetRoot, homeDir, { quiet: json });
    if (json) {
      await writeStdoutLine(JSON.stringify({ ok: true, synced: [], skipped: [], failed: [], uninstalled: hostId }));
    }
    return;
  }

  assertBuiltAppHtml(SRC_ROOT, 'source');
  preflightSingleHostInstall({ hostId, dataDir, targetRoot });
  try {
    const res = await installSingleHost({ hostId, manifest, targetRoot, dataDir, homeDir, quiet: json });
    if (json) {
      const syncedEntry = await verifyInstalledBundle({
        hostId,
        targetRoot: res.targetRoot,
        cachePath: res.cachePath,
        homeDir,
      });
      if (report) {
        report.synced = [syncedEntry];
      }
      await writeStdoutLine(JSON.stringify({ ok: true, synced: [syncedEntry], skipped: [], failed: [] }));
    }
  } catch (err) {
    if (report) {
      report.failed.push({
        hostId,
        targetRoot,
        error: err?.message || String(err),
        code: err?.code || 'INSTALL_ERROR',
      });
    }
    throw err;
  }
}

const wantJson = process.argv.slice(2).includes('--json');
const jsonReport = { ok: false, synced: [], skipped: [], failed: [] };
try {
  await main(jsonReport);
} catch (err) {
  const msg = err?.message || String(err);
  if (wantJson) {
    const failed =
      jsonReport.failed.length > 0
        ? jsonReport.failed
        : [{ error: msg, code: err?.code || 'INSTALL_ERROR' }];
    await writeStdoutLine(
      JSON.stringify({
        ok: false,
        synced: jsonReport.synced,
        skipped: jsonReport.skipped,
        failed,
        error: msg,
      })
    );
  } else {
    console.error(msg);
  }
  process.exitCode = 1;
}
