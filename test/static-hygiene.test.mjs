import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  EXPECTED_PROD_DEPENDENCIES,
  PROJECT_ROOT,
  runStaticHygiene,
} from '../scripts/static-hygiene.mjs';

function createTempRepoFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-hygiene-ratchet-'));
  const deps = {};
  for (const name of EXPECTED_PROD_DEPENDENCIES) {
    deps[name] = '^1.0.0';
  }
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'hygiene-test', dependencies: deps }, null, 2),
    'utf8'
  );
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  return dir;
}

function makeLines(count, prefix = 'export const v = 1;') {
  return Array.from({ length: count }, (_, idx) => `${prefix} // ${idx + 1}`).join('\n') + '\n';
}

test('static-hygiene passes on current repository including ratchet and regression locks', () => {
  const res = runStaticHygiene({ rootDir: PROJECT_ROOT });
  assert.equal(res.ok, true, `Expected static-hygiene pass, got: ${res.violations.join('; ')}`);
  assert.ok(res.scannedCount > 50);
});

test('file-size ratchet rejects net growth on >1000-line files and allows shrinking', () => {
  const tmpDir = createTempRepoFixture();
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/file-size-baseline.json'),
      JSON.stringify({
        newFileMaxLines: 800,
        ratchetThreshold: 1000,
        files: { 'src/big.mjs': 1200 },
        grandfatheredUnder1000: { 'src/legacy.mjs': 1000 },
      }),
      'utf8'
    );

    // 1. Growing past baseline fails with submodule/baseline guidance
    fs.writeFileSync(path.join(tmpDir, 'src/big.mjs'), makeLines(1201), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src/legacy.mjs'), makeLines(1001), 'utf8');
    const failRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/big.mjs', 'src/legacy.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(failRes.ok, false);
    assert.equal(
      failRes.violations.some((v) => v.includes('src/big.mjs') && v.includes('ratchet baseline 1200') && v.includes('submodule')),
      true
    );
    assert.equal(
      failRes.violations.some((v) => v.includes('src/legacy.mjs') && v.includes('1000-line ceiling')),
      true
    );

    // 2. Shrinking below baseline passes
    fs.writeFileSync(path.join(tmpDir, 'src/big.mjs'), makeLines(1180), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src/legacy.mjs'), makeLines(950), 'utf8');
    const passRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/big.mjs', 'src/legacy.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(passRes.ok, true, `Expected shrinking to pass, got: ${passRes.violations.join('; ')}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('new source files over 800 lines fail while <=800 src and >800 test files pass', () => {
  const tmpDir = createTempRepoFixture();
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/file-size-baseline.json'),
      JSON.stringify({ newFileMaxLines: 800, files: {}, grandfatheredUnder1000: {} }),
      'utf8'
    );

    fs.writeFileSync(path.join(tmpDir, 'src/too-big.ts'), makeLines(801), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src/just-right.tsx'), makeLines(800), 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'test/long.test.mjs'), makeLines(1100), 'utf8');

    const res = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/too-big.ts', 'src/just-right.tsx', 'test/long.test.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.match(res.violations[0], /src\/too-big\.ts: 801 lines exceeds 800-line limit/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('regression locks catch directives, .skip/.todo, empty/comment-only catch and allow legitimate non-empty catch & strings', () => {
  const tmpDir = createTempRepoFixture();
  try {
    const tsIgnoreTag = ['@ts', 'ignore'].join('-');
    const tsExpectTag = ['@ts', 'expect-error'].join('-');
    const tsNocheckTag = ['@ts', 'nocheck'].join('-');
    const eslintTag = ['eslint', 'disable-next-line'].join('-');

    fs.writeFileSync(
      path.join(tmpDir, 'src/bad-directives.ts'),
      [
        `// ${tsIgnoreTag}`,
        `/* ${tsExpectTag} */`,
        `// ${tsNocheckTag}`,
        `// ${eslintTag} no-console`,
        'export const ok = 1;',
      ].join('\n') + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpDir, 'test/bad-skip.test.mjs'),
      [
        "import test from 'node:test';",
        `test.${'skip'}('skipped case', () => {});`,
        `test.${'todo'}('todo case');`,
      ].join('\n') + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpDir, 'src/bad-catch.mjs'),
      [
        'export function f1() { try { a(); } catch {} }',
        'export function f2() { try { a(); } catch (err) { /* swallow */ } }',
        'export function f3() { try { a(); } catch (err) { // ignore',
        '} }',
      ].join('\n') + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpDir, 'src/good.mjs'),
      [
        `const fixtureText = "// ${tsIgnoreTag} and test.${'skip'}() and catch {}";`,
        'export function safeRun(fn, onErr) {',
        '  try {',
        '    return fn();',
        '  } catch (err) {',
        '    onErr(err);',
        '    return fixtureText;',
        '  }',
        '}',
        'export const p = Promise.resolve(1).catch(() => {});',
      ].join('\n') + '\n',
      'utf8'
    );

    const badRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/bad-directives.ts', 'test/bad-skip.test.mjs', 'src/bad-catch.mjs', 'src/good.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.violations.filter((v) => v.startsWith('src/bad-directives.ts:')).length, 4);
    assert.equal(badRes.violations.filter((v) => v.startsWith('test/bad-skip.test.mjs:')).length, 2);
    assert.equal(badRes.violations.filter((v) => v.startsWith('src/bad-catch.mjs:')).length, 3);
    assert.equal(badRes.violations.some((v) => v.startsWith('src/good.mjs:')), false);

    const goodOnlyRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/good.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(goodOnlyRes.ok, true, `Expected good.mjs to pass, got: ${goodOnlyRes.violations.join('; ')}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('catch allowlist permits only exact legacy comment-only entries and forbids pure empty catch in src/', () => {
  const tmpDir = createTempRepoFixture();
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'scripts/catch-allowlist.json'),
      JSON.stringify({
        'src/legacy.mjs': {
          empty: 1,
          comments: ['// expected cleanup'],
          reason: 'legacy test',
        },
      }),
      'utf8'
    );

    // 1. Exact allowlisted comment-only catch passes
    fs.writeFileSync(
      path.join(tmpDir, 'src/legacy.mjs'),
      'export function a() { try { x(); } catch {\n  // expected cleanup\n} }\n',
      'utf8'
    );
    const okRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/legacy.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(okRes.ok, true, `Expected allowlisted comment catch to pass, got: ${okRes.violations.join('; ')}`);

    // 2. Adding a second/new comment-only catch or empty catch in src/ fails
    fs.writeFileSync(
      path.join(tmpDir, 'src/legacy.mjs'),
      [
        'export function a() { try { x(); } catch { // expected cleanup',
        '} }',
        'export function b() { try { y(); } catch { // new swallow',
        '} }',
        'export function c() { try { z(); } catch {} }',
      ].join('\n') + '\n',
      'utf8'
    );
    const failRes = runStaticHygiene({
      rootDir: tmpDir,
      files: ['src/legacy.mjs'],
      includeDist: false,
      checkGitFactory: false,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.violations.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

