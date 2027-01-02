import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines, REAL_TOKEN_PATTERN, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { parseWakeMarkers, WAKE_RE } from '../src/shared/factory-protocol.mjs';
import {
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
  renderWorkerPlaybook,
} from '../src/shared/factory-scaffold.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const PLAYBOOK_NAMES = ['control.md', 'planner.md', 'sensor.md', 'worker.md', 'judge.md'];
const PLAYBOOK_REL_PATHS = PLAYBOOK_NAMES.map((name) => `factory/playbooks/${name}`);
const MIDDLE_DOT = '\u00b7';
const LOCAL_USER_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/;
const LITERAL_WAKE_COMMENT_RE = /<!--\s*wake:/i;
const LITERAL_WAKE_COMMENT_GLOBAL_RE = /<!--\s*wake:[^>]*-->/gi;
const REWORK_WAKE_LITERAL_RE = /wake:worker:rework/i;

/**
 * Strip markdown code fences, inline backticks, and blockquote markers so
 * wake markers hidden inside backticks/fences/quotes are exposed for verification.
 */
function unwrapMarkdownCodeAndQuotes(text = '') {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:```|~~~)/.test(line))
    .map((line) => line.replace(/^\s*(?:>\s?)+/, ''))
    .join('\n')
    .replace(/`+/g, '');
}

function loadPlaybookMap(repo = 'acme/wake-cleanup-demo', opts = { authLogin: 'octo', cliCommand: 'node /opt/gtd/bin/dispatch.mjs' }) {
  const files = buildFactoryScaffoldFiles(repo, opts);
  const byPath = new Map(files.map((f) => [f.relPath, f.content]));
  return { files, byPath };
}

function findRawWakeMatches(text = '') {
  const re = new RegExp(WAKE_RE.source, 'gi');
  return [...String(text || '').matchAll(re)].map((m) => m[0]);
}

test('positive: no generated scaffold file contains literal wake HTML comments or wake:worker:rework', () => {
  const variants = [
    ['acme/wake-cleanup-demo', { authLogin: 'octo', cliCommand: 'node /opt/gtd/bin/dispatch.mjs' }],
    ['octo/second-demo', { authLogin: 'bot' }],
  ];

  for (const [repo, opts] of variants) {
    const { files, byPath } = loadPlaybookMap(repo, opts);
    assert.ok(files.length >= 8, `Expected full scaffold set for ${repo}`);
    for (const relPath of PLAYBOOK_REL_PATHS) {
      assert.equal(byPath.has(relPath), true, `Missing playbook ${relPath} for ${repo}`);
    }

    const offenders = [];
    for (const file of files) {
      const commentMatches = [...file.content.matchAll(LITERAL_WAKE_COMMENT_GLOBAL_RE)].map((m) => m[0]);
      const rawWakeMatches = findRawWakeMatches(file.content);
      const hasOpenWakeComment = LITERAL_WAKE_COMMENT_RE.test(file.content);
      const hasReworkLiteral = REWORK_WAKE_LITERAL_RE.test(file.content);
      if (commentMatches.length || rawWakeMatches.length || hasOpenWakeComment || hasReworkLiteral) {
        offenders.push({
          relPath: file.relPath,
          commentMatches,
          rawWakeMatches,
          hasOpenWakeComment,
          hasReworkLiteral,
        });
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Scaffold files for ${repo} must remove all <!-- wake:... --> placeholders and wake:worker:rework literals (use prose or non-comment safe text like \`wake:*\`): ${JSON.stringify(offenders)}`
    );
  }
});

test('positive: parseWakeMarkers returns [] on raw and unwrapped scaffold outputs (non-vacuous control)', () => {
  // Non-vacuous positive control: ensure parseWakeMarkers and unwrapMarkdownCodeAndQuotes catch hidden markers.
  const sampleRework = '<!-- wake:worker:rework from=Judge -->';
  assert.equal(parseWakeMarkers(sampleRework).length, 1, 'Direct wake comment must parse');
  assert.equal(parseWakeMarkers(`\`${sampleRework}\``).length, 0, 'Backticked wake comment is stripped by parseWakeMarkers');
  assert.equal(
    parseWakeMarkers(unwrapMarkdownCodeAndQuotes(`\`${sampleRework}\``)).length,
    1,
    'Unwrapped backticked wake comment must parse'
  );
  assert.equal(
    parseWakeMarkers(unwrapMarkdownCodeAndQuotes(`> ${sampleRework}`)).length,
    1,
    'Unwrapped blockquoted wake comment must parse'
  );
  assert.equal(
    parseWakeMarkers(unwrapMarkdownCodeAndQuotes(`\`\`\`md\n${sampleRework}\n\`\`\``)).length,
    1,
    'Unwrapped fenced wake comment must parse'
  );

  // Also ensure placeholder syntax is caught by literal comment scan even though #476 rejects ellipsis in parseWakeMarkers.
  const samplePlaceholder = '<!-- wake:control:... -->';
  assert.deepEqual(parseWakeMarkers(samplePlaceholder), [], 'Ellipsis placeholder is rejected by parseWakeMarkers (#476)');
  assert.equal(LITERAL_WAKE_COMMENT_RE.test(samplePlaceholder), true, 'Literal comment check catches ellipsis placeholders');

  const { files } = loadPlaybookMap();
  for (const file of files) {
    assert.deepEqual(
      parseWakeMarkers(file.content),
      [],
      `${file.relPath} raw content must produce [] from parseWakeMarkers`
    );
    const unwrapped = unwrapMarkdownCodeAndQuotes(file.content);
    assert.deepEqual(
      parseWakeMarkers(unwrapped),
      [],
      `${file.relPath} must not hide actionable wake comments inside backticks, fences, or blockquotes`
    );
  }
});

test('positive: judge.md designates linked Issue stage:work as sole rework wake source without wake comment instruction', () => {
  const { byPath } = loadPlaybookMap();
  const judgeMd = byPath.get('factory/playbooks/judge.md') || '';
  assert.equal(judgeMd, renderJudgePlaybook('acme/wake-cleanup-demo'));

  assert.equal(REWORK_WAKE_LITERAL_RE.test(judgeMd), false, 'judge.md must not instruct posting wake:worker:rework');
  assert.equal(LITERAL_WAKE_COMMENT_RE.test(judgeMd), false, 'judge.md must not contain any <!-- wake: HTML comment literal');
  assert.doesNotMatch(judgeMd, /方便精确唤醒/, 'judge.md must drop legacy dual-track wake comment rationale');
  assert.doesNotMatch(judgeMd, /附上\s*[^\n。]*唤醒注释|评论附上\s*[^\n。]*wake/i, 'judge.md must not instruct attaching wake comments on rework');

  // Step 3 defect routing section ordering and sole rework wake source declaration
  const defectIdx = judgeMd.indexOf('- **存在缺陷');
  const codeRouteIdx = judgeMd.indexOf('`rc:code` / `rc:ui` / `rc:ci-ops`');
  const specRouteIdx = judgeMd.indexOf('`rc:spec` ->');
  const splitRouteIdx = judgeMd.indexOf('`rc:split` ->');
  const contractIdx = judgeMd.indexOf('- **结构化裁决标记契约（`factory:judge`）**');
  assert.ok(
    defectIdx > 0 &&
      codeRouteIdx > defectIdx &&
      specRouteIdx > codeRouteIdx &&
      splitRouteIdx > specRouteIdx &&
      contractIdx > splitRouteIdx,
    'judge.md step 3 must preserve defect routing order (code/ui/ci-ops -> spec -> split -> factory:judge contract)'
  );

  const codeRouteLine = judgeMd.slice(codeRouteIdx, specRouteIdx);
  assert.match(
    codeRouteLine,
    /(?:在)?关联\s*Issue\s*贴回\s*`?stage:work`?\s*(?:即为|是)?唯一返工唤醒源|关联\s*Issue[^\n。]*`?stage:work`?[^\n。]*唯一返工唤醒源/s,
    'judge.md rc:code/rc:ui/rc:ci-ops route must declare linked Issue stage:work as the sole rework wake source'
  );
  assert.match(judgeMd, /禁止在 PR 正文\/评审\/评论中粘贴或用反引号引用任何 `wake:\*` 注释字面量/);
  assert.match(judgeMd, /PR 评审正文严禁粘贴或反引号引用 `wake:\*` 注释字面量/);
});

test('positive: all 5 role playbooks align on Issue stage labels as sole lifecycle source of truth and forbid wake:* in PR bodies', () => {
  const { byPath } = loadPlaybookMap();
  const lifecycleTruthRe = /(?:阶段标签|生命周期标签)[^\n。]*唯一[^\n。]*真相源|唯一生命周期真相源/;
  const prForbidWakeRe =
    /PR[^\n。]*`?wake:\*`?[^\n。]*(?:禁|严禁|不得)|(?:禁|严禁|不得)[^\n。]*PR[^\n。]*`?wake:\*`?/i;

  for (const relPath of PLAYBOOK_REL_PATHS) {
    const md = byPath.get(relPath) || '';
    assert.ok(md.length > 0, `${relPath} must not be empty`);
    assert.match(
      md,
      lifecycleTruthRe,
      `${relPath} must state stage/lifecycle labels are the sole lifecycle source of truth`
    );
    assert.match(md, /关联\s*Issue/, `${relPath} must anchor lifecycle truth to the linked Issue`);
    assert.match(md, /`?stage:\*`?/, `${relPath} must reference stage:* lifecycle labels`);
    assert.match(
      md,
      prForbidWakeRe,
      `${relPath} must forbid wake:* literals in PR body/review/comments`
    );
  }
});

test('regression: preserved playbook contracts remain intact across control, worker, sensor, and judge', () => {
  const repo = 'acme/wake-cleanup-demo';
  const cli = 'node /opt/gtd/bin/dispatch.mjs';
  const { byPath } = loadPlaybookMap(repo, { authLogin: 'octo', cliCommand: cli });

  const controlMd = byPath.get('factory/playbooks/control.md') || '';
  const sensorMd = byPath.get('factory/playbooks/sensor.md') || '';
  const workerMd = byPath.get('factory/playbooks/worker.md') || '';
  const judgeMd = byPath.get('factory/playbooks/judge.md') || '';

  assert.equal(controlMd, renderControlPlaybook(repo, cli));
  assert.equal(workerMd, renderWorkerPlaybook(repo));
  assert.equal(judgeMd, renderJudgePlaybook(repo));

  // Control preserved contracts
  assert.match(controlMd, /2-3`?\s*次读文件.*2`?\s*个模块.*stage:plan.*Planner/s);
  assert.match(controlMd, new RegExp(`dispatch\\.mjs factory sync-playbooks --apply --repo ${repo}`));
  assert.equal(controlMd.includes('merge-queue run'), true);
  assert.match(controlMd, /`<!-- gtd:approved -->`/);
  assert.equal(
    unwrapMarkdownCodeAndQuotes(controlMd).includes('<!-- gtd:approved -->'),
    true
  );
  assert.equal(
    controlMd.replace(/`[^`]*<!-- gtd:approved -->[^`]*`/g, '').includes('<!-- gtd:approved -->'),
    false,
    'control.md must keep <!-- gtd:approved --> strictly inside backticks'
  );

  // Judge preserved contracts
  assert.equal(judgeMd.includes('merge-queue run'), false, 'judge.md must not mention merge-queue run');
  assert.match(
    judgeMd,
    /<!-- factory:judge \{"verdict":"pass","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"\} -->/
  );
  assert.match(
    judgeMd,
    /<!-- factory:judge \{"verdict":"rework","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"\} -->/
  );
  assert.equal(
    judgeMd.replace(/`[^`]*<!-- gtd:approved[^>]*-->[^`]*`/g, '').includes('<!-- gtd:approved'),
    false,
    'judge.md must keep <!-- gtd:approved ... --> strictly inside backticks'
  );
  assert.match(judgeMd, /`maxRework`/);

  // Worker & Sensor preserved contracts
  assert.match(workerMd, /GitHub CAS 租约/);
  assert.match(workerMd, /node factory\/runner\/lease\.mjs release --issue <N> --unit Worker-A --slot default/);
  assert.match(workerMd, /将关联 Issue 流转到 `stage:judge`/);
  assert.match(workerMd, /--test-timeout/);
  assert.match(sensorMd, /sensor\/issue-<N>/);
  assert.match(sensorMd, /--test-timeout/);

  // Channel skill must not mention merge-queue run
  const channelSkill = fs.readFileSync(path.join(PROJECT_ROOT, 'skills/dispatch-channel/SKILL.md'), 'utf8');
  assert.equal(channelSkill.includes('merge-queue run'), false, 'dispatch-channel SKILL.md must not mention merge-queue run');
});

test('positive & negative: control.md PR misplaced work handling forbids migrating legacy rework markers and separates non-stage followups', () => {
  const { byPath } = loadPlaybookMap();
  const controlMd = byPath.get('factory/playbooks/control.md') || '';
  const misplacedIdx = controlMd.indexOf('- **PR 错贴告警处置**');
  const approvalIdx = controlMd.indexOf('## 审批模式策略（approvalMode）');
  assert.ok(misplacedIdx > 0 && approvalIdx > misplacedIdx, 'control.md must contain PR 错贴告警处置 inside single-entity contract');

  const misplacedSection = controlMd.slice(misplacedIdx, approvalIdx);
  assert.match(misplacedSection, /pr_misplaced_work/);
  assert.match(misplacedSection, /仅在关联\s*Issue\s*恢复对应\s*`?stage:\*`?\s*阶段标签并清理\s*PR\s*上的错贴\s*`?stage:work`?\s*标签/);
  assert.match(misplacedSection, /禁止[^\n。]*复制、迁移或新发旧返工标记/);
  assert.match(misplacedSection, /非阶段类定向\s*`?wake:\*`?\s*跟进/);
  assert.match(misplacedSection, /保留原意[^\n。]*不据此自动回退工作阶段/);

  // Negative assertion: must not instruct moving/copying legacy rework markers back to the linked Issue
  assert.doesNotMatch(
    controlMd,
    /将\s*`?stage:work`?\s*与返工标记移至关联\s*Issue/,
    'control.md must not instruct migrating legacy rework markers onto the linked Issue'
  );
});

test('boundary: factory-scaffold.mjs line budget, zero U+00B7, zero real tokens, zero local username paths, and hygiene', () => {
  const scaffoldRel = 'src/shared/factory-scaffold.mjs';
  const scaffoldSrc = fs.readFileSync(path.join(PROJECT_ROOT, scaffoldRel), 'utf8');
  const scaffoldLines = countFileLines(scaffoldSrc);
  assert.ok(scaffoldLines <= 800, `${scaffoldRel} (${scaffoldLines} lines) must stay <= 800 lines`);

  const { files } = loadPlaybookMap();
  const scanTargets = [
    [scaffoldRel, scaffoldSrc],
    ...files.map((f) => [`generated:${f.relPath}`, f.content]),
  ];
  for (const [label, content] of scanTargets) {
    assert.equal(content.includes(MIDDLE_DOT), false, `${label} must not contain U+00B7`);
    assert.equal(REAL_TOKEN_PATTERN.test(content), false, `${label} must not contain real token patterns`);
    assert.equal(LOCAL_USER_PATH_RE.test(content), false, `${label} must not contain local username home paths`);
  }

  const testRel = 'test/scaffold-wake-cleanup.test.mjs';
  const testLines = countFileLines(fs.readFileSync(path.join(PROJECT_ROOT, testRel), 'utf8'));
  assert.ok(testLines <= 800, `${testRel} (${testLines} lines) must stay <= 800 lines`);

  const hygiene = runStaticHygiene({ rootDir: PROJECT_ROOT, files: [scaffoldRel, testRel] });
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.violations || hygiene));
});
