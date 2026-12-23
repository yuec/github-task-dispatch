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

export const DEFAULT_NEW_FILE_MAX_LINES = 800;
export const RATCHET_FILE_THRESHOLD = 1000;

const MIDDLE_DOT = '\u00b7';
const SOURCE_EXT_RE = /\.(mjs|ts|tsx)$/;
const CODE_SCAN_EXT_RE = /\.(mjs|js|ts|tsx)$/;
const FORBIDDEN_DIRECTIVE_RE =
  /@ts-ignore\b|@ts-expect-error\b|@ts-nocheck\b|\beslint-disable(?:-next-line|-line)?\b/;

const REGEX_PREV_CHARS = new Set([
  '',
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
]);
const REGEX_PREV_WORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'await',
  'void',
  'delete',
  'yield',
  'in',
  'of',
  'new',
  'else',
  'do',
]);

/** Count logical lines matching `wc -l` (ignoring a single trailing newline). */
export function countFileLines(text) {
  if (!text) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/** Normalize a comment-only catch body into an indentation-independent fingerprint. */
export function normalizeCatchComment(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Tokenize JS/TS/JSX source into comments and non-comment/non-string tokens
 * so static checks never misfire on test fixture strings.
 */
export function scanSourceTokens(text) {
  const n = text.length;
  let i = 0;
  let line = 1;
  const comments = [];
  const tokens = [];
  let prevSignificantChar = '';
  let lastWord = '';

  function advance(count = 1) {
    for (let k = 0; k < count; k += 1) {
      if (text[i] === '\n') line += 1;
      i += 1;
    }
  }

  function skipQuotedString(quote) {
    const startLine = line;
    advance();
    while (i < n && text[i] !== quote) {
      if (text[i] === '\\') advance(2);
      else if (text[i] === '\n') break;
      else advance();
    }
    if (i < n && text[i] === quote) advance();
    tokens.push({ type: 'str', line: startLine, value: quote });
    prevSignificantChar = quote;
    lastWord = '';
  }

  function skipTemplateLiteral() {
    const startLine = line;
    advance();
    while (i < n) {
      if (text[i] === '\\') {
        advance(2);
        continue;
      }
      if (text[i] === '`') {
        advance();
        break;
      }
      if (text[i] === '$' && text[i + 1] === '{') {
        advance(2);
        scanUntilClosingBrace();
        continue;
      }
      advance();
    }
    tokens.push({ type: 'str', line: startLine, value: '`' });
    prevSignificantChar = '`';
    lastWord = '';
  }

  function scanUntilClosingBrace() {
    let depth = 1;
    while (i < n && depth > 0) {
      const ch = text[i];
      if (ch === '{') {
        tokens.push({ type: 'punct', line, value: '{', start: i, end: i + 1 });
        prevSignificantChar = '{';
        lastWord = '';
        depth += 1;
        advance();
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          advance();
          break;
        }
        tokens.push({ type: 'punct', line, value: '}', start: i, end: i + 1 });
        prevSignificantChar = '}';
        lastWord = '';
        advance();
      } else {
        scanOneToken();
      }
    }
  }

  function scanOneToken() {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '/' && next === '/') {
      const startLine = line;
      const start = i;
      while (i < n && text[i] !== '\n') advance();
      comments.push({ line: startLine, text: text.slice(start, i) });
      return;
    }

    if (ch === '/' && next === '*') {
      const startLine = line;
      const start = i;
      advance(2);
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) advance();
      if (i < n) advance(2);
      comments.push({ line: startLine, text: text.slice(start, i) });
      return;
    }

    if (ch === '"' || ch === "'") {
      skipQuotedString(ch);
      return;
    }

    if (ch === '`') {
      skipTemplateLiteral();
      return;
    }

    if (ch === '/' && (REGEX_PREV_CHARS.has(prevSignificantChar) || REGEX_PREV_WORDS.has(lastWord))) {
      let j = i + 1;
      let inClass = false;
      let validRegex = false;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '[') {
          inClass = true;
          j += 1;
          continue;
        }
        if (text[j] === ']') {
          inClass = false;
          j += 1;
          continue;
        }
        if (text[j] === '/' && !inClass) {
          validRegex = true;
          break;
        }
        j += 1;
      }
      if (validRegex) {
        const startLine = line;
        while (i <= j) advance();
        while (i < n && /[a-z]/i.test(text[i])) advance();
        tokens.push({ type: 'regex', line: startLine, value: '//' });
        prevSignificantChar = '/';
        lastWord = '';
        return;
      }
    }

    if (/\s/.test(ch)) {
      advance();
      return;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const startLine = line;
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(text[i])) advance();
      const word = text.slice(start, i);
      tokens.push({ type: 'word', line: startLine, value: word, start, end: i });
      prevSignificantChar = word[word.length - 1];
      lastWord = word;
      return;
    }

    tokens.push({ type: 'punct', line, value: ch, start: i, end: i + 1 });
    prevSignificantChar = ch;
    lastWord = '';
    advance();
  }

  while (i < n) {
    scanOneToken();
  }
  return { comments, tokens };
}

/** Find all empty or comment-only `try/catch` blocks in JS/TS source. */
export function findEmptyCatchBlocks(text, parsed = null) {
  const { tokens } = parsed || scanSourceTokens(text);
  const hits = [];

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.type !== 'word' || tok.value !== 'catch') continue;
    // Skip promise `.catch(...)` method calls.
    if (idx > 0 && tokens[idx - 1].value === '.') continue;

    let p = idx + 1;
    if (p < tokens.length && tokens[p].value === '(') {
      let parenDepth = 1;
      p += 1;
      while (p < tokens.length && parenDepth > 0) {
        if (tokens[p].value === '(') parenDepth += 1;
        else if (tokens[p].value === ')') parenDepth -= 1;
        p += 1;
      }
    }

    if (p >= tokens.length || tokens[p].value !== '{') continue;
    const openTok = tokens[p];
    let braceDepth = 1;
    let q = p + 1;
    while (q < tokens.length && braceDepth > 0) {
      if (tokens[q].value === '{') braceDepth += 1;
      else if (tokens[q].value === '}') braceDepth -= 1;
      q += 1;
    }
    if (braceDepth !== 0) continue;

    const closeTok = tokens[q - 1];
    if (q - 1 - (p + 1) !== 0) continue;

    const innerRaw = text.slice(openTok.end, closeTok.start).trim();
    if (innerRaw.length === 0) {
      hits.push({ line: tok.line, kind: 'empty', comment: '' });
    } else {
      hits.push({
        line: tok.line,
        kind: 'commentOnly',
        comment: normalizeCatchComment(innerRaw),
      });
    }
  }

  return hits;
}

function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/');
}

function walkFilesUnder(rootDir, subDir, extRe) {
  const base = path.join(rootDir, subDir);
  if (!fs.existsSync(base)) return [];
  const results = [];
  const stack = [base];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push(fullPath);
      } else if (entry.isFile() && extRe.test(entry.name)) {
        results.push(normalizeRelPath(path.relative(rootDir, fullPath)));
      }
    }
  }
  return results.sort();
}

function loadJsonIfExists(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function checkFileSizeRatchet(relPath, text, baseline, violations) {
  if (!relPath.startsWith('src/') || !SOURCE_EXT_RE.test(relPath)) return;
  const lines = countFileLines(text);
  const ratchetFiles = baseline.files || {};
  const grandfathered = baseline.grandfatheredUnder1000 || {};
  const newFileMax = Number.isFinite(baseline.newFileMaxLines)
    ? baseline.newFileMaxLines
    : DEFAULT_NEW_FILE_MAX_LINES;

  if (Object.prototype.hasOwnProperty.call(ratchetFiles, relPath)) {
    const limit = ratchetFiles[relPath];
    if (lines > limit) {
      violations.push(
        `${relPath}: ${lines} lines exceeds ratchet baseline ${limit} (+${lines - limit}); extract a submodule instead of growing this file, or explicitly review and update scripts/file-size-baseline.json`
      );
    }
    return;
  }

  if (Object.prototype.hasOwnProperty.call(grandfathered, relPath)) {
    const limit = grandfathered[relPath];
    if (lines > limit) {
      violations.push(
        `${relPath}: ${lines} lines exceeds ${limit}-line ceiling; extract a submodule before crossing ${limit} lines`
      );
    }
    return;
  }

  if (lines > newFileMax) {
    violations.push(
      `${relPath}: ${lines} lines exceeds ${newFileMax}-line limit for new/unbaselined source files; split into smaller modules`
    );
  }
}

function checkRegressionLocks(relPath, text, catchAllowlist, violations) {
  if (relPath === 'scripts/static-hygiene.mjs') return;
  if (!(relPath.startsWith('src/') || relPath.startsWith('test/')) || !CODE_SCAN_EXT_RE.test(relPath)) {
    return;
  }

  const parsed = scanSourceTokens(text);

  for (const comment of parsed.comments) {
    const match = FORBIDDEN_DIRECTIVE_RE.exec(comment.text);
    if (match) {
      violations.push(`${relPath}:${comment.line}: forbidden directive ${match[0]}`);
    }
  }

  const { tokens } = parsed;
  for (let i = 1; i + 1 < tokens.length; i += 1) {
    const prev = tokens[i - 1];
    const curr = tokens[i];
    const next = tokens[i + 1];
    if (
      prev.value === '.' &&
      curr.type === 'word' &&
      (curr.value === 'skip' || curr.value === 'todo') &&
      next.value === '('
    ) {
      violations.push(`${relPath}:${curr.line}: forbidden .${curr.value}( call`);
    }
  }

  const catchHits = findEmptyCatchBlocks(text, parsed);
  if (catchHits.length === 0) return;

  const entry = Object.prototype.hasOwnProperty.call(catchAllowlist, relPath)
    ? catchAllowlist[relPath]
    : null;
  // Pure empty `catch {}` is strictly disallowed in `src/` regardless of allowlist.
  const allowedEmpty = relPath.startsWith('src/') ? 0 : Number(entry?.empty || 0);
  const remainingComments = Array.isArray(entry?.comments) ? [...entry.comments] : [];

  let seenEmpty = 0;
  for (const hit of catchHits) {
    if (hit.kind === 'empty') {
      seenEmpty += 1;
      if (seenEmpty > allowedEmpty) {
        violations.push(`${relPath}:${hit.line}: forbidden empty catch block`);
      }
      continue;
    }

    const matchIdx = remainingComments.indexOf(hit.comment);
    if (matchIdx >= 0) {
      remainingComments.splice(matchIdx, 1);
    } else {
      violations.push(
        `${relPath}:${hit.line}: forbidden comment-only catch block without real handling or explicit allowlist`
      );
    }
  }
}

/**
 * Check repository static hygiene:
 * - Zero tracked files under `factory/`
 * - `package.json` production dependencies strictly match EXPECTED_PROD_DEPENDENCIES
 * - Zero U+00B7 middle-dot and zero real token patterns across tracked text files and `dist/app.html`
 * - `src/` file-size ratchet (>1,000 existing files cannot grow; new files <= 800 lines)
 * - Regression locks across `src/` and `test/` (directives, `.skip(`/`.todo(`, empty/comment-only catch)
 */
export function runStaticHygiene({
  rootDir = PROJECT_ROOT,
  files = null,
  includeDist = true,
  checkGitFactory = files === null,
  fileSizeBaseline = undefined,
  catchAllowlist = undefined,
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

  const resolvedBaseline =
    fileSizeBaseline ??
    loadJsonIfExists(path.join(rootDir, 'scripts/file-size-baseline.json'), {
      newFileMaxLines: DEFAULT_NEW_FILE_MAX_LINES,
      files: {},
      grandfatheredUnder1000: {},
    });
  const resolvedCatchAllowlist =
    catchAllowlist ?? loadJsonIfExists(path.join(rootDir, 'scripts/catch-allowlist.json'), {});

  // 3. Collect target files (tracked files + untracked src/test code files + dist/app.html)
  const baseFiles = Array.isArray(files)
    ? files.map(normalizeRelPath)
    : [
        ...execFileSync('git', ['ls-files'], { cwd: rootDir, encoding: 'utf8' })
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(normalizeRelPath),
        ...walkFilesUnder(rootDir, 'src', CODE_SCAN_EXT_RE),
        ...walkFilesUnder(rootDir, 'test', CODE_SCAN_EXT_RE),
      ];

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

    checkFileSizeRatchet(relPath, text, resolvedBaseline, violations);
    checkRegressionLocks(relPath, text, resolvedCatchAllowlist, violations);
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
