import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const EXPECTED_PROD_DEPENDENCIES = [
  '@modelcontextprotocol/ext-apps',
  '@modelcontextprotocol/sdk',
  'zod',
];

export const REAL_TOKEN_PATTERN =
  /(xoxb|xapp|xoxe-1|xoxp)-[0-9]{6,}|\bgh[opsur]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{50,}/;

const MIDDLE_DOT = '\u00b7';

/**
 * Check repository static hygiene:
 * - Zero tracked files under `factory/`
 * - `package.json` production dependencies strictly match EXPECTED_PROD_DEPENDENCIES
 * - Zero U+00B7 middle-dot and zero real token patterns across tracked text files and `dist/app.html`
 */
export function runStaticHygiene({
  rootDir = PROJECT_ROOT,
  files = null,
  includeDist = true,
  checkGitFactory = files === null,
} = {}) {
  const violations = [];

  // 1. Ensure local-only factory/ directory is never tracked in git
  if (checkGitFactory) {
    const trackedFactory = execFileSync('git', ['ls-files', 'factory/'], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    if (trackedFactory) {
      violations.push(`factory/ must not be tracked in git: ${trackedFactory.split('\n').join(', ')}`);
    }
  }

  // 2. Enforce strict 3-package production dependency boundary
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const actualDeps = Object.keys(pkg.dependencies || {}).sort();
  const expectedDeps = [...EXPECTED_PROD_DEPENDENCIES].sort();
  if (JSON.stringify(actualDeps) !== JSON.stringify(expectedDeps)) {
    violations.push(
      `package.json dependencies mismatch: expected [${expectedDeps.join(', ')}], got [${actualDeps.join(', ')}]`
    );
  }

  // 3. Scan tracked files (plus dist/app.html when present) for U+00B7 and real tokens
  const baseFiles = Array.isArray(files)
    ? [...files]
    : execFileSync('git', ['ls-files'], { cwd: rootDir, encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter(Boolean);

  const scanTargets = [...new Set(includeDist ? [...baseFiles, 'dist/app.html'] : baseFiles)];
  let scannedCount = 0;

  for (const relPath of scanTargets) {
    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath)) continue;
    const st = fs.statSync(fullPath);
    if (!st.isFile()) continue;

    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) continue; // skip binary assets

    scannedCount += 1;
    const text = buf.toString('utf8');
    if (text.includes(MIDDLE_DOT)) {
      violations.push(`${relPath}: contains forbidden U+00B7 middle-dot`);
    }
    if (REAL_TOKEN_PATTERN.test(text)) {
      violations.push(`${relPath}: matches real token pattern`);
    }
  }

  return {
    ok: violations.length === 0,
    scannedCount,
    dependencies: actualDeps,
    violations,
  };
}

function main() {
  const result = runStaticHygiene();
  if (!result.ok) {
    console.error(`Static hygiene failed (${result.violations.length} violation(s)):`);
    for (const v of result.violations) {
      console.error(`  - ${v}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `Static hygiene passed (${result.scannedCount} files scanned, ${result.dependencies.length} prod dependencies).`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
