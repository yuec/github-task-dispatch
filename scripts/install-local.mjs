import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  setSidecarLifecyclePaused,
  stopManagedSidecar,
} from '../src/shared/hosts/sidecar-launcher.mjs';
import { getHostAdapter } from '../src/shared/hosts/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const SCENARIO_SKILLS = ['dispatch-setup', 'dispatch-roles', 'dispatch-tasks', 'dispatch-channel', 'dispatch-diagnostics'];

function parseArgs(argv) {
  let hostId = 'antigravity';
  let uninstall = false;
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
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const clean = String(hostId || '').trim().toLowerCase();
  if (!clean || !HOST_ID_RE.test(clean)) {
    throw new Error(`Invalid host adapter id "${hostId}"`);
  }
  return { hostId: clean, uninstall };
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

function expandHomePath(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

function resolveInstallTarget(defaultInstallDir) {
  if (process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR) {
    return path.resolve(process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR);
  }
  return expandHomePath(defaultInstallDir);
}

function resolveDataDirTarget(manifest) {
  const override = String(process.env.GITHUB_TASK_DISPATCH_DATA_DIR || '').trim();
  if (override) {
    return path.resolve(override);
  }
  if (typeof manifest.defaultDataDir === 'string' && manifest.defaultDataDir.trim()) {
    return expandHomePath(manifest.defaultDataDir);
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

function runUninstall(hostId, manifest, targetRoot) {
  const dataDir = resolveDataDirTarget(manifest);
  assertSafeUninstallTarget(targetRoot, dataDir);

  if (manifest.sidecarHost === 'managed-child' && dataDir) {
    stopManagedSidecar({ dataDir });
  }

  if (fs.existsSync(targetRoot)) {
    fs.rmSync(targetRoot, { recursive: true, force: true });
    console.log(`Uninstalled (${hostId}) -> removed ${targetRoot}`);
  } else {
    console.log(`Already uninstalled (${hostId}) -> ${targetRoot} does not exist`);
  }

  if (dataDir) {
    console.log(`Preserved data directory (${hostId}) -> ${dataDir}`);
  }
}

function installBundle(manifest, targetRoot) {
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
    stdio: 'inherit',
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

function registerDeepSeekBundle(targetRoot) {
  const profile = String(process.env.GITHUB_TASK_DISPATCH_DSH_PROFILE || 'desktop').trim() || 'desktop';
  const candidates = [
    String(process.env.GITHUB_TASK_DISPATCH_DSH_BIN || '').trim(),
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
    'dsh',
  ].filter(Boolean);
  const dsh = candidates.find((candidate) => candidate === 'dsh' || fs.existsSync(candidate));
  if (!dsh) return { registered: false, profile, reason: 'dsh-not-found' };
  try {
    execFileSync(dsh, ['plugin', '--profile', profile, 'add', targetRoot], { stdio: 'inherit' });
    return { registered: true, profile, dsh };
  } catch (error) {
    return { registered: false, profile, dsh, reason: error?.code || 'dsh-plugin-add-failed' };
  }
}

async function main() {
  const { hostId, uninstall } = parseArgs(process.argv.slice(2));
  const manifest = loadHostManifest(hostId);
  const targetRoot = resolveInstallTarget(manifest.defaultInstallDir);
  const dataDir = resolveDataDirTarget(manifest);
  // An explicit non-default installation directory is an isolated bundle export.
  const native = hostId === 'codex' && targetRoot === expandHomePath(manifest.defaultInstallDir);

  if (uninstall) {
    if (native) {
      assertSafeUninstallTarget(targetRoot, dataDir);
      const { unregisterCodexPlugin } = await import('./codex-plugin.mjs');
      unregisterCodexPlugin(targetRoot);
    }
    runUninstall(hostId, manifest, targetRoot);
    return;
  }

  if (!fs.existsSync(path.join(SRC_ROOT, 'dist', 'app.html'))) {
    throw new Error('dist/app.html not built yet. Run `npm run build` first.');
  }

  const managedSidecar = manifest.sidecarHost === 'managed-child' && dataDir;
  if (managedSidecar) {
    setSidecarLifecyclePaused(dataDir, true);
    stopManagedSidecar({ dataDir });
  }

  try {
    if (hostId === 'codex') {
      assertSafeUninstallTarget(targetRoot, dataDir);
      const { installCodexPlugin } = await import('./codex-plugin.mjs');
      installCodexPlugin({ manifest, targetRoot, dataDir, native, installBundle });
    } else {
      installBundle(manifest, targetRoot);
      renderInstalledSkills(hostId, targetRoot);
      if (hostId === 'deepseek-harness') {
        const registration = registerDeepSeekBundle(targetRoot);
        if (registration.registered) {
          console.log(`Registered DeepSeek Harness native sidebar bundle in profile ${registration.profile}.`);
        } else {
          console.log(`DeepSeek Harness native sidebar bundle registration deferred (${registration.reason}).`);
        }
      }
    }
  } finally {
    // DeepSeek clears this marker after its native bridge connects. Codex and
    // OpenCode can resume their existing panel-managed supervisors immediately.
    if (managedSidecar && hostId !== 'deepseek-harness') {
      setSidecarLifecyclePaused(dataDir, false);
    }
  }

  console.log(`Installed clean production bundle (${hostId}) -> ${targetRoot}`);

  if (hostId === 'opencode') {
    const mcpServerPath = path.join(targetRoot, 'src', 'server', 'mcp-server.mjs');
    const sidecarCtlPath = path.join(targetRoot, 'adapters', 'opencode', 'sidecar-ctl.mjs');
    console.log('\nNext steps for OpenCode Desktop (global config untouched):');
    console.log(
      `  opencode-cli mcp add --global --env GTD_HOST_ID=opencode --env GITHUB_TASK_DISPATCH_DATA_DIR=${dataDir} github-task-dispatch -- node ${mcpServerPath}`
    );
    console.log(
      '  (If opencode-cli is not on PATH on macOS, use /Applications/OpenCode.app/Contents/Resources/opencode-cli)'
    );
    console.log(`  node ${sidecarCtlPath} start --data-dir ${dataDir}`);
  } else if (hostId === 'codex') {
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

try {
  await main();
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
