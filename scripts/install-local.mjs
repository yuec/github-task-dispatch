import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const HOST_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

function parseHostArg(argv) {
  let hostId = 'antigravity';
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
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const clean = String(hostId || '').trim().toLowerCase();
  if (!clean || !HOST_ID_RE.test(clean)) {
    throw new Error(`Invalid host adapter id "${hostId}"`);
  }
  return clean;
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

function resolveInstallTarget(defaultInstallDir) {
  if (process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR) {
    return path.resolve(process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR);
  }
  const raw = String(defaultInstallDir || '').trim();
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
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

function main() {
  const hostId = parseHostArg(process.argv.slice(2));
  const manifest = loadHostManifest(hostId);
  const targetRoot = resolveInstallTarget(manifest.defaultInstallDir);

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
}

try {
  main();
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
