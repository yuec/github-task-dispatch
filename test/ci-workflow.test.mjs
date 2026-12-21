import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  EXPECTED_PROD_DEPENDENCIES,
  PROJECT_ROOT,
  runStaticHygiene,
} from '../scripts/static-hygiene.mjs';

test('.github/workflows/ci.yml exists and covers required triggers, Node 22, gates, hygiene, and audit', () => {
  const ciPath = path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml');
  assert.equal(fs.existsSync(ciPath), true, 'Expected .github/workflows/ci.yml to exist');

  const yml = fs.readFileSync(ciPath, 'utf8');
  assert.equal(yml.includes('\u00b7'), false, 'ci.yml must not contain U+00B7');

  // Triggers: push on main & pull_request
  assert.match(yml, /\bpush:\s*\n\s*branches:\s*\[main\]/);
  assert.match(yml, /\bpull_request:/);

  // Runner & Node 22 alignment with package.json engines (>=22.5.0)
  assert.match(yml, /runs-on:\s*ubuntu-latest/);
  assert.match(yml, /node-version:\s*['"]?22['"]?/);

  // Core CI gates
  for (const requiredStep of [
    'npm ci',
    'npm run typecheck',
    'npm run build',
    'npm test',
    'node scripts/static-hygiene.mjs',
    'npm audit --omit=dev',
  ]) {
    assert.equal(yml.includes(requiredStep), true, `ci.yml must run: ${requiredStep}`);
  }

  // Never embed real credentials in workflow YAML
  assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}|gh[opsur]_[A-Za-z0-9]{36,}/.test(yml), false);
});

test('scripts/static-hygiene.mjs passes on the current repository', () => {
  const result = runStaticHygiene({ rootDir: PROJECT_ROOT });
  assert.equal(result.ok, true, `Expected clean static hygiene, got: ${result.violations.join('; ')}`);
  assert.deepEqual(result.dependencies, [...EXPECTED_PROD_DEPENDENCIES].sort());
  assert.ok(result.scannedCount > 10, 'Expected tracked repository files to be scanned');
});

test('scripts/static-hygiene.mjs detects U+00B7, real tokens, extra dependencies, and tracked factory/ files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-hygiene-test-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'hygiene-fixture',
        dependencies: {
          '@modelcontextprotocol/ext-apps': '^1.0.0',
          '@modelcontextprotocol/sdk': '^1.24.0',
          zod: '^4.6.7',
          'extra-dep': '^1.0.0',
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'bad-dot.txt'), `hello ${'\u00b7'} world\n`, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'bad-token.txt'), `token=${['xoxb', '1234567890'].join('-')}\n`, 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'factory'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'factory', 'config.json'), '{}\n', 'utf8');

    execFileSync('git', ['add', 'package.json', 'bad-dot.txt', 'bad-token.txt', 'factory/config.json'], {
      cwd: tmpDir,
      stdio: 'ignore',
    });

    const result = runStaticHygiene({ rootDir: tmpDir, includeDist: false });
    assert.equal(result.ok, false);
    assert.equal(result.violations.some((v) => v.includes('factory/ must not be tracked')), true);
    assert.equal(result.violations.some((v) => v.includes('dependencies mismatch')), true);
    assert.equal(result.violations.some((v) => v.includes('bad-dot.txt: contains forbidden U+00B7')), true);
    assert.equal(result.violations.some((v) => v.includes('bad-token.txt: matches real token pattern')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
