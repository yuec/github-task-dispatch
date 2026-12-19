import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopManagedSidecar } from '../src/shared/hosts/sidecar-launcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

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

function main() {
  const { hostId, uninstall } = parseArgs(process.argv.slice(2));
  const manifest = loadHostManifest(hostId);
  const targetRoot = resolveInstallTarget(manifest.defaultInstallDir);

  if (uninstall) {
    runUninstall(hostId, manifest, targetRoot);
    return;
  }

  const distApp = path.join(SRC_ROOT, 'dist', 'app.html');
  if (!fs.existsSync(distApp)) {
    throw new Error('dist/app.html not built yet. Run `npm run build` first.');
  }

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

  console.log(`Installed clean production bundle (${hostId}) -> ${targetRoot}`);

  if (hostId === 'opencode') {
    const dataDir = resolveDataDirTarget(manifest);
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
    const dataDir = resolveDataDirTarget(manifest);
    const mcpServerPath = path.join(targetRoot, 'src', 'server', 'mcp-server.mjs');
    const sidecarCtlPath = path.join(targetRoot, 'adapters', 'codex', 'sidecar-ctl.mjs');
    console.log('\nNext steps for ChatGPT / Codex Desktop (global ~/.codex config untouched):');
    console.log(
      `  codex mcp add --env GTD_HOST_ID=codex --env GITHUB_TASK_DISPATCH_DATA_DIR=${dataDir} github-task-dispatch -- node ${mcpServerPath}`
    );
    console.log(
      '  (If codex is not on PATH on macOS, use /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex)'
    );
    console.log(
      '  (Optional auto-dispatch: start `codex app-server --listen ws://127.0.0.1:49321` and set GTD_CODEX_APP_SERVER_URL=ws://127.0.0.1:49321; ChatGPT Desktop uses private stdio:// by default)'
    );
    console.log(`  node ${sidecarCtlPath} start --data-dir ${dataDir}`);
  } else if (hostId === 'deepseek-harness') {
    const dataDir = resolveDataDirTarget(manifest);
    const templatePath = path.join(
      targetRoot,
      'adapters',
      'deepseek-harness',
      'deepseek-harness-mcp.template.yml'
    );
    const sidecarCtlPath = path.join(targetRoot, 'adapters', 'deepseek-harness', 'sidecar-ctl.mjs');
    console.log('\nNext steps for DeepSeek Harness Desktop (global ~/.dsh config untouched):');
    console.log(
      `  1. Merge servers.github-task-dispatch from ${templatePath} into your Cordis patch config (cordis.patch.yml -> mcp-manager.config.servers) without overwriting existing MCP servers, expanding paths to ${targetRoot} and ${dataDir}.`
    );
    console.log(
      '  2. Optional dsh CLI path on macOS if not on PATH: /Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
    );
    console.log(
      '  3. Note: DeepSeek Harness uses pull-only dispatch (active-pane / notify-only / MCP pull); headless session injection into the Desktop UI is not supported.'
    );
    console.log(`  4. Start managed Sidecar: node ${sidecarCtlPath} start --data-dir ${dataDir}`);
  }
}

try {
  main();
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
