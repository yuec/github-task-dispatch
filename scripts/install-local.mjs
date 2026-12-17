import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_ROOT = path.resolve(__dirname, '..');
const TARGET_ROOT = process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR
  ? path.resolve(process.env.GITHUB_TASK_DISPATCH_INSTALL_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'github-task-dispatch');

const INCLUDE_ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'package.json',
  'package-lock.json',
  'README.md',
  'assets',
  'bin',
  'rules',
  'skills',
  'sidecars',
  'dist',
  'src/shared',
  'src/cli',
  'src/server',
  'src/sidecar',
  'scripts/workspace-hook.mjs',
];

function copyRel(relPath) {
  const src = path.join(SRC_ROOT, relPath);
  const dst = path.join(TARGET_ROOT, relPath);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source asset: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function main() {
  const distApp = path.join(SRC_ROOT, 'dist', 'app.html');
  if (!fs.existsSync(distApp)) {
    throw new Error('dist/app.html not built yet. Run `npm run build` first.');
  }

  fs.mkdirSync(TARGET_ROOT, { recursive: true });

  // Clean managed subdirectories so stale files never accumulate
  for (const dir of ['assets', 'bin', 'rules', 'skills', 'sidecars', 'dist', 'src', 'scripts']) {
    const p = path.join(TARGET_ROOT, dir);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  for (const rel of INCLUDE_ITEMS) {
    copyRel(rel);
  }

  fs.chmodSync(path.join(TARGET_ROOT, 'bin', 'dispatch.mjs'), 0o755);

  // Install production runtime dependencies only (@modelcontextprotocol/sdk, zod, ext-apps)
  execFileSync('npm', ['ci', '--omit=dev'], {
    cwd: TARGET_ROOT,
    stdio: 'inherit',
  });

  console.log(`Installed clean production bundle -> ${TARGET_ROOT}`);
}

main();
