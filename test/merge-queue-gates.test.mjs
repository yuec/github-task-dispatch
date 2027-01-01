import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import * as specSyncMod from '../src/cli/spec-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const SPEC_REV_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src/shared/spec-rev.mjs')).href;
const GATES_URL = pathToFileURL(path.join(PROJECT_ROOT, 'src/shared/merge-queue-gates.mjs')).href;

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_UPPER = 'A'.repeat(40);
const MIDDLE_DOT = '\u00b7';

const loadSpecRev = () => import(SPEC_REV_URL);
const loadGates = () => import(GATES_URL);
const makeJudgeComment = (payload) => `<!-- factory:judge ${JSON.stringify(payload)} -->`;
const makePassPayload = (overrides = {}) => ({ verdict: 'pass', issue: 409, commit: SHA_A, specRev: 'r1', unit: 'Judge', ...overrides });
const makeCheckRun = (name, { status = 'COMPLETED', conclusion = 'SUCCESS', startedAt = '2026-12-31T01:00:00Z', completedAt = '2026-12-31T01:01:00Z' } = {}) => ({
  __typename: 'CheckRun',
  name,
  status,
  conclusion,
  startedAt,
  completedAt,
});
const makeRollup = (nodes, totalCount = nodes.length) => ({ contexts: { totalCount, nodes } });
const makeOpenIssue = (overrides = {}) => ({
  number: 409,
  state: 'open',
  labels: [{ name: 'stage:merge-queue' }, { name: 'P2' }],
  ...overrides,
});
const makeReview = (id, overrides = {}) => ({
  id,
  state: 'APPROVED',
  submittedAt: '2026-12-31T03:00:00Z',
  author: { login: 'judge-bot' },
  commit: { oid: SHA_A },
  body: makeJudgeComment(makePassPayload()),
  ...overrides,
});

test('spec-rev.mjs exports 4-key parseSpecRev re-exported by spec-sync.mjs, and parseSpecRevStrict enforces markdown stripping & conflict detection', async () => {
  const { parseSpecRev, parseSpecRevStrict } = await loadSpecRev();

  assert.equal(specSyncMod.parseSpecRev, parseSpecRev, 'src/cli/spec-sync.mjs must re-export parseSpecRev from src/shared/spec-rev.mjs');

  const expectedKeys = ['currentRev', 'currentRevNum', 'nextRev', 'nextRevNum'];
  const noneRes = parseSpecRev('No version header here');
  assert.deepEqual(Object.keys(noneRes).sort(), expectedKeys);
  assert.deepEqual(noneRes, { currentRevNum: 0, currentRev: null, nextRevNum: 1, nextRev: 'r1' });

  const rev1Res = parseSpecRev('Spec-Rev: r1\n\n## Details');
  assert.deepEqual(Object.keys(rev1Res).sort(), expectedKeys);
  assert.deepEqual(rev1Res, { currentRevNum: 1, currentRev: 'r1', nextRevNum: 2, nextRev: 'r2' });

  const rev9Res = parseSpecRev('**Spec-Rev**: r9\nBody');
  assert.deepEqual(Object.keys(rev9Res).sort(), expectedKeys);
  assert.deepEqual(rev9Res, { currentRevNum: 9, currentRev: 'r9', nextRevNum: 10, nextRev: 'r10' });
  assert.deepEqual(parseSpecRev('Spec-Rev: r1.5'), { currentRevNum: 1, currentRev: 'r1', nextRevNum: 2, nextRev: 'r2' });

  // Strict parsing positive cases (duplicate identical rev & real non-quoted list item are valid)
  assert.deepEqual(parseSpecRevStrict('Spec-Rev: r2\n\n## Body'), { ok: true, rev: 'r2', revNum: 2 });
  assert.deepEqual(parseSpecRevStrict('**Spec-Rev**: r10\n\n## Body'), { ok: true, rev: 'r10', revNum: 10 });
  assert.deepEqual(parseSpecRevStrict('Spec-Rev: r2\n\nSpec-Rev: r2'), { ok: true, rev: 'r2', revNum: 2 });
  assert.deepEqual(parseSpecRevStrict('- Spec-Rev: r3\n\n## Body'), { ok: true, rev: 'r3', revNum: 3 });

  // Strict parsing missing & conflict cases (list-wrapped blockquotes & invalid versions)
  for (const body of [
    '',
    '## No version header',
    '> Spec-Rev: r2\n  > Spec-Rev: r3\n\nBody',
    '- > Spec-Rev: r1',
    '1. > quoted\n  Spec-Rev: r1',
    '说明\n    > Spec-Rev: r1',
    '说明\n\t> Spec-Rev: r1',
    '<!-- note\n> Spec-Rev: r1',
    'Spec-Rev: r1.5',
    'Spec-Rev: r9007199254740992',
  ]) {
    const res = parseSpecRevStrict(body);
    assert.equal(res.ok, false, `Expected SPEC_REV_MISSING for ${JSON.stringify(body)}`);
    assert.equal(res.code, 'SPEC_REV_MISSING');
    assert.ok(res.error);
  }

  for (const body of ['Spec-Rev: r1\n\nSpec-Rev: r2', 'Spec-Rev: r1\n\nSpec-Rev: r1.5', 'Spec-Rev: r1\n\nSpec-Rev: r9007199254740992']) {
    const conflict = parseSpecRevStrict(body);
    assert.equal(conflict.ok, false, `Expected SPEC_REV_CONFLICT for ${JSON.stringify(body)}`);
    assert.equal(conflict.code, 'SPEC_REV_CONFLICT');
    assert.ok(conflict.error);
  }

  // Markdown-ignored fake Spec-Rev lines alongside real header must not conflict
  const ignoredVariants = [
    'Spec-Rev: r1\n\n> Spec-Rev: r2',
    'Spec-Rev: r1\n\n- > Spec-Rev: r2',
    'Spec-Rev: r1\n\n1. > Spec-Rev: r2',
    'Spec-Rev: r1\n\n```md\nSpec-Rev: r2\n```',
    'Spec-Rev: r1\n\n```md\nSpec-Rev: r2',
    'Spec-Rev: r1\n\n    Spec-Rev: r2',
    'Spec-Rev: r1\n\n`Spec-Rev: r2`',
  ];
  for (const body of ignoredVariants) {
    assert.deepEqual(parseSpecRevStrict(body), { ok: true, rev: 'r1', revNum: 1 });
  }
});

test('stripMarkdownForMarkers strips blockquotes before strict code-region stripping while preserving real comments', async () => {
  const { stripMarkdownForMarkers } = await loadGates();

  const realComment = makeJudgeComment(makePassPayload({ issue: 409 }));
  const sample = [
    'Real line before',
    '> ' + makeJudgeComment(makePassPayload()),
    '  > Spec-Rev: r2',
    '>> Closes #407',
    '- > Closes #413',
    '1. > Closes #414',
    '- Real list item > keeps non-quote text',
    '> ```',
    'Still real after quoted unclosed fence',
    '- > ```',
    'Still real after list-quoted unclosed fence',
    '```md',
    'Closes #408',
    '```',
    '    Closes #409',
    'Inline `Closes #410` here',
    realComment,
    '~~~txt',
    'Unclosed tilde Closes #411',
    'After unclosed tilde Closes #412',
  ].join('\n');

  const cleaned = stripMarkdownForMarkers(sample);
  for (const hidden of ['Spec-Rev: r2', 'Closes #407', 'Closes #408', 'Closes #409', 'Closes #410', 'Closes #411', 'Closes #412', 'Closes #413', 'Closes #414']) {
    assert.equal(cleaned.includes(hidden), false, `Must strip ${hidden}`);
  }
  assert.equal(cleaned.includes('Real line before'), true);
  assert.equal(cleaned.includes('Real list item > keeps non-quote text'), true);
  assert.equal(cleaned.includes('Still real after quoted unclosed fence'), true, 'Stripping blockquotes first prevents quoted fence from swallowing subsequent text');
  assert.equal(cleaned.includes('Still real after list-quoted unclosed fence'), true);
  assert.equal(cleaned.includes(realComment), true);
  assert.equal((cleaned.match(/factory:judge/g) || []).length, 1);
});

test('findUniqueOpenPrForIssue enforces body-first anchoring, kind:pr injection, markdown stripping, multi-issue, ambiguity, and open filtering', async () => {
  const { findUniqueOpenPrForIssue } = await loadGates();

  // Body link matches even without pr.kind property; title (#382) is ignored when body links #407
  const pr407 = { number: 501, state: 'OPEN', title: 'feat: something (#382)', body: 'Spec-Rev: r1\n\nCloses #407' };
  const match407 = findUniqueOpenPrForIssue([pr407], 407);
  assert.equal(match407.ok, true);
  assert.equal(match407.pr.number, 501);
  const miss382 = findUniqueOpenPrForIssue([pr407], 382);
  assert.equal(miss382.ok, false);
  assert.equal(miss382.code, 'PR_NOT_FOUND');

  // Title fallback only when body has 0 real links
  const titleOnlyPr = { number: 502, state: 'OPEN', title: 'feat: fallback (#407)', body: 'Spec-Rev: r1\n\nNo closing keyword here' };
  const fallbackMatch = findUniqueOpenPrForIssue([titleOnlyPr], 407);
  assert.equal(fallbackMatch.ok, true);
  assert.equal(fallbackMatch.pr.number, 502);

  // Fake Closes #407 / #409 in blockquote (incl. 4-space/tab/HTML-comment/list-wrapped) / fenced / unclosed / indented / inline backticks are ignored
  for (const body of [
    '> Closes #407',
    '- > Closes #407',
    '1. > Closes #407',
    '- > quoted\n  Closes #407',
    '说明\n    > Closes #407',
    '说明\n\t> Closes #407',
    '<!-- note\n> Closes #407',
    '```md\nCloses #407\n```',
    '```\nCloses #407',
    '    Closes #407',
    '`Closes #407`',
  ]) {
    const res = findUniqueOpenPrForIssue([{ number: 503, state: 'OPEN', title: 'unrelated', body }], 407);
    assert.equal(res.ok, false, `Spoofed body must not match: ${JSON.stringify(body)}`);
    assert.equal(res.code, 'PR_NOT_FOUND');
  }
  assert.equal(findUniqueOpenPrForIssue([{ number: 509, state: 'OPEN', title: 'list', body: '- Closes #407' }], 407).ok, true);
  assert.equal(findUniqueOpenPrForIssue([{ number: 510, state: 'OPEN', title: 'after-quote', body: '> quoted\nCloses #407' }], 407).ok, true);

  // Multi-issue body -> PR_MULTI_ISSUE_LINKED; 2 OPEN PRs -> PR_AMBIGUOUS; 0 hits -> PR_NOT_FOUND
  const multiRes = findUniqueOpenPrForIssue([{ number: 504, state: 'OPEN', title: 'multi', body: 'Closes #407\nCloses #408' }], 407);
  assert.equal(multiRes.ok, false);
  assert.equal(multiRes.code, 'PR_MULTI_ISSUE_LINKED');

  const prA = { number: 505, state: 'OPEN', title: 'a', body: 'Closes #407' };
  const prB = { number: 506, state: 'OPEN', title: 'b', body: 'Fixes #407' };
  const ambigRes = findUniqueOpenPrForIssue([prA, prB], 407);
  assert.equal(ambigRes.ok, false);
  assert.equal(ambigRes.code, 'PR_AMBIGUOUS');

  const emptyRes = findUniqueOpenPrForIssue([], 407);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, 'PR_NOT_FOUND');

  // Closed/Merged PRs are excluded from ambiguity
  const filteredRes = findUniqueOpenPrForIssue([
    { number: 507, state: 'CLOSED', title: 'old', body: 'Closes #407' },
    { number: 508, state: 'MERGED', title: 'done', body: 'Closes #407' },
    prA,
  ], 407);
  assert.equal(filteredRes.ok, true);
  assert.equal(filteredRes.pr.number, 505);
});

test('evaluatePrReadiness requires OPEN, non-draft, MERGEABLE, and CLEAN', async () => {
  const { evaluatePrReadiness } = await loadGates();

  assert.equal(
    evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }).ok,
    true
  );

  const rejected = [
    null,
    { state: 'CLOSED', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
    { state: 'MERGED', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
    { state: 'OPEN', isDraft: true, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
    { state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
    { state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'CLEAN' },
    { state: 'OPEN', isDraft: false, mergeable: 'CONFLICTING', mergeStateStatus: 'CLEAN' },
    ...['UNKNOWN', 'BLOCKED', 'BEHIND', 'DIRTY', 'UNSTABLE'].map((mergeStateStatus) => ({
      state: 'OPEN',
      isDraft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus,
    })),
  ];
  for (const pr of rejected) {
    assert.equal(evaluatePrReadiness(pr).ok, false, `Expected readiness rejection for ${JSON.stringify(pr)}`);
  }
  assert.equal(evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'BLOCKED' }).readinessReason, 'BLOCKED');
  assert.equal(evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'BEHIND' }).readinessReason, 'BEHIND');
  assert.equal(evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }).readinessReason, 'UNKNOWN');
  assert.equal(evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'CLEAN' }).readinessReason, 'UNKNOWN');
  assert.equal(evaluatePrReadiness({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNKNOWN' }).readinessReason, 'UNKNOWN');
});

test('evaluateCiChecks fails closed on empty/truncated/failing/in-progress/all-skipped and takes latest run per check name', async () => {
  const { evaluateCiChecks } = await loadGates();

  // Positive: >= 1 real SUCCESS allows SKIPPED / NEUTRAL companions
  assert.equal(evaluateCiChecks(makeRollup([
    makeCheckRun('ci-test', { conclusion: 'SUCCESS' }),
    makeCheckRun('docs-only', { conclusion: 'SKIPPED' }),
    makeCheckRun('advisory', { conclusion: 'NEUTRAL' }),
  ])).ok, true);

  // Rerun ordering: latest run for same check name wins in both array orders
  const olderFail = makeCheckRun('ci-test', { conclusion: 'FAILURE', startedAt: '2026-12-31T01:00:00Z', completedAt: '2026-12-31T01:01:00Z' });
  const newerPass = makeCheckRun('ci-test', { conclusion: 'SUCCESS', startedAt: '2026-12-31T02:00:00Z', completedAt: '2026-12-31T02:02:00Z' });
  assert.equal(evaluateCiChecks(makeRollup([olderFail, newerPass])).ok, true);
  assert.equal(evaluateCiChecks(makeRollup([newerPass, olderFail])).ok, true);
  assert.equal(evaluateCiChecks(makeRollup([
    makeCheckRun('ci-test', { conclusion: 'SUCCESS', startedAt: '2026-12-31T01:00:00Z', completedAt: '2026-12-31T01:01:00Z' }),
    makeCheckRun('ci-test', { conclusion: 'FAILURE', startedAt: '2026-12-31T02:00:00Z', completedAt: '2026-12-31T02:02:00Z' }),
  ])).ok, false);

  // Same-name old success must NOT mask newer QUEUED, FAILURE (missing startedAt), or simultaneous-start IN_PROGRESS in either order
  const oldBuildOk = makeCheckRun('build', { conclusion: 'SUCCESS', startedAt: '2026-12-31T01:00:00Z', completedAt: '2026-12-31T01:10:00Z' });
  const queuedNoTime = makeCheckRun('build', { status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null });
  const failEndOnly = makeCheckRun('build', { conclusion: 'FAILURE', startedAt: null, completedAt: '2026-12-31T02:00:00Z' });
  const sameStartRunning = makeCheckRun('build', { status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-31T01:00:00Z', completedAt: null });
  for (const pair of [
    [oldBuildOk, queuedNoTime], [queuedNoTime, oldBuildOk],
    [oldBuildOk, failEndOnly], [failEndOnly, oldBuildOk],
    [oldBuildOk, sameStartRunning], [sameStartRunning, oldBuildOk],
  ]) {
    assert.equal(evaluateCiChecks(makeRollup(pair)).ok, false);
  }
  assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('ci-test'), null], 2)).ok, false);
  assert.equal(evaluateCiChecks(makeRollup([
    makeCheckRun('build', { conclusion: 'SUCCESS', startedAt: '2026-12-31T01:00:00Z', completedAt: '2026-12-31T01:10:00Z' }),
    makeCheckRun('build', { conclusion: 'FAILURE', startedAt: '2026-12-31T01:00:00Z', completedAt: '2026-12-31T01:10:00Z' }),
  ])).ok, false);

  // Empty, truncated, and all SKIPPED/NEUTRAL
  assert.equal(evaluateCiChecks([]).ok, false);
  assert.equal(evaluateCiChecks(makeRollup([], 0)).ok, false);
  assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('ci-test')], 2)).ok, false);
  assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('only-skip', { conclusion: 'SKIPPED' })])).ok, false);
  assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('only-neutral', { conclusion: 'NEUTRAL' })])).ok, false);

  // Bad conclusions, in-flight statuses, and StatusContext errors
  for (const conclusion of ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'UNKNOWN_STATE']) {
    assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('ok'), makeCheckRun('bad', { conclusion })])).ok, false, `conclusion=${conclusion}`);
  }
  for (const status of ['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING']) {
    assert.equal(evaluateCiChecks(makeRollup([makeCheckRun('ok'), makeCheckRun('run', { status, conclusion: null })])).ok, false, `status=${status}`);
  }
  for (const [state, code] of [
    ['PENDING', 'CI_CHECKS_PENDING'],
    ['EXPECTED', 'CI_CHECKS_PENDING'],
    ['ERROR', 'CI_CHECKS_FAILED'],
    ['FAILURE', 'CI_CHECKS_FAILED'],
  ]) {
    const res = evaluateCiChecks(makeRollup([
      makeCheckRun('ci-test'),
      { __typename: 'StatusContext', context: 'ext-gate', state, startedAt: '2026-12-31T02:00:00Z' },
    ]));
    assert.equal(res.ok, false, `StatusContext=${state}`);
    assert.equal(res.code, code, `StatusContext=${state} code`);
  }
});

test('evaluateJudgeVerdict strictly parses factory:judge markers, verifies commit/order/author, and ignores markdown spoofs', async () => {
  const { evaluateJudgeVerdict } = await loadGates();
  const baseArgs = {
    headRefOid: SHA_A,
    issueNumber: 409,
    expectedJudgeLogins: ['judge-bot'],
    prAuthorLogin: 'worker-bot',
    multiAccountRequired: true,
  };

  // Positive: GraphQL (commit.oid), REST (commit_id), and single-account mode
  const graphqlPass = evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(10, { body: `${makeJudgeComment(makePassPayload())}\nLooks good.` })] });
  assert.equal(graphqlPass.ok, true);
  assert.equal(Boolean(graphqlPass.singleAccountMode), false);

  const restPass = evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [{ id: 11, state: 'COMMENTED', submitted_at: '2026-12-31T03:05:00Z', author: { login: 'judge-bot' }, commit_id: SHA_A, body: makeJudgeComment(makePassPayload()) }],
  });
  assert.equal(restPass.ok, true);

  const singleAcct = evaluateJudgeVerdict({
    reviews: [makeReview(12, { author: { login: 'solo-dev' } })],
    headRefOid: SHA_A,
    issueNumber: 409,
    expectedJudgeLogins: ['solo-dev'],
    prAuthorLogin: 'solo-dev',
    multiAccountRequired: false,
  });
  assert.equal(singleAcct.ok, true);
  assert.equal(singleAcct.singleAccountMode, true);

  // Markdown spoofing (incl. list-wrapped blockquotes) & natural-language title without marker -> MISSING_JUDGE_VERDICT
  const spoof = makeJudgeComment(makePassPayload());
  for (const body of [
    `> ${spoof}`,
    `- > ${spoof}`,
    `1. > ${spoof}`,
    `- > quoted\n  note ${spoof}`,
    `说明\n    > ${spoof}`,
    `说明\n\t> ${spoof}`,
    `<!-- note\n> ${spoof}`,
    `\`\`\`md\n${spoof}\n\`\`\``,
    `\`\`\`\n${spoof}`,
    `    ${spoof}`,
    `\`${spoof}\``,
    'Judge 独立验收 #409 | verdict: pass | APPROVED',
  ]) {
    const res = evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(20, { body })] });
    assert.equal(res.ok, false, `Must reject spoofed/unmarked body: ${body}`);
    assert.equal(res.code, 'MISSING_JUDGE_VERDICT');
  }
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(19, { body: `- ${spoof}` })] }).ok, true);
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(18, { body: `> quoted\n${spoof}` })] }).ok, true);

  // Conflicting duplicate markers in single review -> AMBIGUOUS_JUDGE_VERDICT
  const ambig = evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [makeReview(21, { body: `${makeJudgeComment(makePassPayload({ verdict: 'rework' }))}\n${makeJudgeComment(makePassPayload({ verdict: 'pass' }))}` })],
  });
  assert.equal(ambig.ok, false);
  assert.equal(ambig.code, 'AMBIGUOUS_JUDGE_VERDICT');

  // Strict field validation
  for (const bad of [{ issue: '409' }, { issue: 999 }, { commit: SHA_A.slice(0, 7) }, { commit: SHA_UPPER }, { specRev: 'r1-->injected' }, { verdict: 'approve' }]) {
    const res = evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(22, { body: makeJudgeComment(makePassPayload(bad)) })] });
    assert.equal(res.ok, false, `Must reject payload override ${JSON.stringify(bad)}`);
  }

  // Commit mismatch (stale headRefOid or review.commit != verdict.commit)
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, headRefOid: SHA_B, reviews: [makeReview(23)] }).ok, false);
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(24, { commit: { oid: SHA_B } })] }).ok, false);

  // PENDING / DISMISSED filtered out
  for (const state of ['PENDING', 'DISMISSED']) {
    const res = evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(25, { state })] });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MISSING_JUDGE_VERDICT');
  }

  // Ordering: pass -> rework (later ts or same ts higher id) and pass -> unmarked CHANGES_REQUESTED
  const reworkBody = makeJudgeComment(makePassPayload({ verdict: 'rework' }));
  assert.equal(evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [makeReview(30), makeReview(31, { state: 'CHANGES_REQUESTED', submittedAt: '2026-12-31T03:01:00Z', body: reworkBody })],
  }).ok, false);
  assert.equal(evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [makeReview(32), makeReview(33, { state: 'CHANGES_REQUESTED', body: reworkBody })],
  }).ok, false);
  assert.equal(evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [makeReview(34), makeReview(35, { state: 'CHANGES_REQUESTED', submittedAt: '2026-12-31T03:05:00Z', author: { login: 'other-reviewer' }, body: 'Please fix.' })],
  }).ok, false);

  // Boundary: earlier rework on older commit -> later pass on current headRefOid -> later non-blocking COMMENTED
  assert.equal(evaluateJudgeVerdict({
    ...baseArgs,
    reviews: [
      makeReview(36, {
        state: 'CHANGES_REQUESTED',
        submittedAt: '2026-12-31T02:00:00Z',
        commit: { oid: SHA_B },
        body: makeJudgeComment(makePassPayload({ verdict: 'rework', commit: SHA_B })),
      }),
      makeReview(37, { submittedAt: '2026-12-31T03:00:00Z' }),
      makeReview(38, { state: 'COMMENTED', submittedAt: '2026-12-31T03:10:00Z', author: { login: 'worker-bot' }, body: 'Thanks!' }),
    ],
  }).ok, true);

  // collectExpectedJudgeLogins supports poolMembers and custom stage:judge subscriptions
  const { collectExpectedJudgeLogins } = await loadGates();
  const judgeCfg = {
    githubAccounts: [
      { id: 'ghacct:j1', login: 'Judge-One' },
      { id: 'ghacct:j2', login: 'judge-two' },
      { id: 'ghacct:w1', login: 'worker-bot' },
    ],
    repos: [{ repo: 'yuec/github-task-dispatch', githubAccountId: 'ghacct:w1' }],
    subscriptions: [
      {
        enabled: true,
        repo: 'yuec/github-task-dispatch',
        role: 'judge',
        githubAccountId: 'ghacct:j1',
        poolMembers: [{ memberId: 'j2', githubAccountId: 'ghacct:j2' }],
      },
      {
        enabled: true,
        repo: 'yuec/github-task-dispatch',
        role: 'custom',
        rules: { anyLabels: ['stage:judge'] },
        githubAccountId: 'ghacct:j2',
      },
    ],
  };
  const collected = collectExpectedJudgeLogins(judgeCfg, 'yuec/github-task-dispatch');
  assert.deepEqual(collected.expectedJudgeLogins.sort(), ['judge-one', 'judge-two']);
  assert.equal(collected.multiAccountRequired, true);

  // Author allowlist, disabled pool member exclusion, & multi-account self-review guard
  const poolWithDisabled = collectExpectedJudgeLogins({
    githubAccounts: [{ id: 'ghacct:a', login: 'judge-a' }, { id: 'ghacct:b', login: 'judge-b' }],
    subscriptions: [{
      enabled: true,
      repo: 'yuec/github-task-dispatch',
      role: 'judge',
      poolMembers: [
        { memberId: 'a', githubAccountId: 'ghacct:a', enabled: true },
        { memberId: 'b', githubAccountId: 'ghacct:b', enabled: false },
      ],
    }],
  }, 'yuec/github-task-dispatch');
  assert.deepEqual(poolWithDisabled.expectedJudgeLogins, ['judge-a']);
  assert.equal(poolWithDisabled.multiAccountRequired, true);
  assert.equal(evaluateJudgeVerdict({
    ...baseArgs,
    expectedJudgeLogins: poolWithDisabled.expectedJudgeLogins,
    reviews: [makeReview(38, { author: { login: 'judge-b' } })],
  }).ok, false);
  for (const emptyAuthor of ['', null, undefined]) {
    const res = evaluateJudgeVerdict({ ...baseArgs, prAuthorLogin: emptyAuthor, reviews: [makeReview(42)] });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PR_AUTHOR_MISSING');
  }
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, expectedJudgeLogins: [], reviews: [makeReview(39)] }).ok, false);
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, reviews: [makeReview(40, { author: { login: 'unauthorized-user' } })] }).ok, false);
  assert.equal(evaluateJudgeVerdict({ ...baseArgs, expectedJudgeLogins: ['worker-bot'], reviews: [makeReview(41, { author: { login: 'worker-bot' } })] }).ok, false);
});

test('evaluateIssueBlockers checks issue kind/state/labels and fails closed on degraded or truncated blockedByResult', async () => {
  const { evaluateIssueBlockers } = await loadGates();

  assert.equal(evaluateIssueBlockers({
    issue: makeOpenIssue(),
    blockedByResult: { ok: true, degraded: false, items: [{ blocked_by_number: 408, blocked_by_state: 'closed', blocked_by_stage: 'stage:done' }] },
  }).ok, true);
  assert.equal(evaluateIssueBlockers({
    issue: makeOpenIssue(),
    blockedByResult: { ok: true, degraded: false, items: [{ blocked_by_number: 408, blocked_by_state: 'open', blocked_by_stage: 'stage:done' }] },
  }).ok, true);

  for (const issue of [
    makeOpenIssue({ pull_request: { url: 'https://example.test/pr/1' } }),
    makeOpenIssue({ state: 'closed' }),
    makeOpenIssue({ labels: [{ name: 'stage:work' }] }),
    makeOpenIssue({ labels: [{ name: 'stage:merge-queue' }, { name: 'stage:blocked' }] }),
    makeOpenIssue({ labels: [{ name: 'stage:merge-queue' }, { name: 'stage:human-gate' }] }),
    makeOpenIssue({ labels: [{ name: 'stage:merge-queue' }, { name: '叫停' }] }),
  ]) {
    assert.equal(evaluateIssueBlockers({ issue, blockedByResult: { ok: true, degraded: false, items: [] } }).ok, false);
  }

  for (const blockedByResult of [
    null,
    { items: [] },
    { ok: true, items: [null] },
    { ok: false, degraded: true, items: [] },
    { ok: true, degraded: true, items: [] },
    { ok: true, degraded: false, truncated: true, items: [] },
    { ok: true, degraded: false, items: [{ blocked_by_number: 408, blocked_by_state: 'open', blocked_by_stage: 'stage:work' }] },
  ]) {
    assert.equal(evaluateIssueBlockers({ issue: makeOpenIssue(), blockedByResult }).ok, false);
  }
});

test('evaluateHighRiskFiles intercepts all controlled paths, case/dot/dotdot tricks, renames, and truncation', async () => {
  const { evaluateHighRiskFiles } = await loadGates();

  assert.equal(evaluateHighRiskFiles({
    files: [{ filename: 'src/ui/components/Badge.tsx' }, { filename: 'test/demo.test.mjs' }],
    truncated: false,
  }).ok, true);

  const truncFlag = evaluateHighRiskFiles({ files: [{ filename: 'docs/a.md' }], truncated: true });
  assert.equal(truncFlag.ok, false);
  assert.equal(truncFlag.code, 'PR_FILES_TRUNCATED');

  const manyFiles = Array.from({ length: 3000 }, (_, i) => ({ filename: `docs/f-${i}.md` }));
  const truncCount = evaluateHighRiskFiles({ files: manyFiles, truncated: false });
  assert.equal(truncCount.ok, false);
  assert.equal(truncCount.code, 'PR_FILES_TRUNCATED');

  assert.equal(evaluateHighRiskFiles({ files: [{}], truncated: false }).ok, false);
  assert.equal(evaluateHighRiskFiles({ files: [{ filename: 'FACTORY/config.json' }], truncated: false }).ok, false);
  assert.equal(evaluateHighRiskFiles({ files: [{ filename: './src/server/mcp-server.mjs' }], truncated: false }).ok, false);
  assert.equal(evaluateHighRiskFiles({ files: [{ filename: 'src/ui/../safe.ts' }], truncated: false }).ok, false);
  assert.equal(evaluateHighRiskFiles({ files: [{ filename: 'docs/renamed.md', previous_filename: 'src/server/old.mjs' }], truncated: false }).ok, false);

  const highRiskPaths = [
    'factory/config.json', 'package.json', 'package-lock.json',
    'src/shared/db/schema.mjs', 'src/shared/db/migrations.mjs', 'src/shared/db/migration-v12.mjs',
    'src/shared/channels/secret-store.mjs', 'src/shared/channels/outgoing-files.mjs',
    'src/shared/channels/control-contract.mjs', 'src/shared/channels/engine/human-gate-suppression.mjs',
    'src/shared/github-accounts.mjs', 'src/shared/scope-key.mjs',
    'src/shared/hosts/index.mjs', 'src/shared/cluster/auth.mjs', 'src/control/server.mjs', 'src/server/mcp-server.mjs',
    'plugin.json', 'mcp_config.json', 'hooks.json', 'adapters/codex/adapter.json',
    '.github/workflows/ci.yml', 'rules/AGENTS.md', 'skills/dispatch-tasks/SKILL.md',
    'scripts/install-local.mjs', 'scripts/install-preflight.mjs', 'scripts/codex-plugin.mjs',
    'scripts/static-hygiene.mjs', 'scripts/file-size-baseline.json', 'bin/dispatch.mjs',
    'src/shared/factory-scaffold.mjs', 'src/shared/merge-queue-gates.mjs', 'src/cli/merge-queue.mjs',
  ];
  for (const p of ['src/shared/auto-merge-queue.mjs', 'src/shared/config.mjs', 'src/sidecar/daemon.mjs']) {
    assert.equal(evaluateHighRiskFiles({ files: [{ filename: p }], truncated: false }).code, 'HIGH_RISK_FILES_DETECTED', p);
    assert.equal(evaluateHighRiskFiles({ files: [{ filename: p.toUpperCase() }], truncated: false }).code, 'HIGH_RISK_FILES_DETECTED', `case:${p}`);
    assert.equal(evaluateHighRiskFiles({ files: [{ filename: 'docs/x.md', previous_filename: p }], truncated: false }).code, 'HIGH_RISK_FILES_DETECTED', `rename:${p}`);
  }
  for (const filename of highRiskPaths) {
    assert.equal(evaluateHighRiskFiles({ files: [{ filename }], truncated: false }).ok, false, `Must intercept: ${filename}`);
  }
});

test('evaluateSpecRevParity, evaluateLocalMainSyncGuard (with symlink path), and evaluateParentClose enforce boundaries', async (t) => {
  const { evaluateSpecRevParity, evaluateLocalMainSyncGuard, evaluateParentClose } = await loadGates();

  // evaluateSpecRevParity
  assert.equal(evaluateSpecRevParity({
    issueBody: 'Spec-Rev: r2\n\n> Spec-Rev: r1',
    prBody: '**Spec-Rev**: r2\n\n```md\nSpec-Rev: r3\n```',
  }).ok, true);
  assert.equal(evaluateSpecRevParity({ issueBody: 'Spec-Rev: r2', prBody: 'Spec-Rev: r1' }).ok, false);
  assert.equal(evaluateSpecRevParity({ issueBody: 'no rev', prBody: 'Spec-Rev: r1' }).ok, false);
  assert.equal(evaluateSpecRevParity({ issueBody: 'Spec-Rev: r1', prBody: '> Spec-Rev: r1' }).ok, false);
  assert.equal(evaluateSpecRevParity({ issueBody: 'Spec-Rev: r1\nSpec-Rev: r2', prBody: 'Spec-Rev: r2' }).ok, false);

  // evaluateLocalMainSyncGuard with real symlink (mirrors macOS /var -> /private/var)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-guard-'));
  const realGitDir = path.join(tmpDir, 'real-repo', '.git');
  const linkParent = path.join(tmpDir, 'var-link');
  fs.mkdirSync(realGitDir, { recursive: true });
  fs.symlinkSync(path.join(tmpDir, 'real-repo'), linkParent);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const validGuard = {
    isGitRepo: true,
    gitDirReal: path.join(linkParent, '.git'),
    gitCommonDirReal: realGitDir,
    branch: 'main',
    trackedDirtyLines: 0,
    inProgressOps: [],
    originRepoSlug: 'yuec/github-task-dispatch',
    expectedRepo: 'yuec/github-task-dispatch',
  };
  assert.equal(evaluateLocalMainSyncGuard(validGuard).ok, true);
  const missingGitDir = path.join(tmpDir, 'missing-repo', '.git');
  for (const override of [
    { isGitRepo: false },
    { gitDirReal: missingGitDir, gitCommonDirReal: missingGitDir },
    { gitDirReal: path.join(tmpDir, 'worktree-git') },
    { branch: 'work/issue-409' },
    { trackedDirtyLines: 1 },
    { inProgressOps: ['MERGE_HEAD'] },
    { inProgressOps: ['REBASE_HEAD'] },
    { inProgressOps: ['CHERRY_PICK_HEAD'] },
    { originGitHost: 'ghe.example.com', expectedGitHost: 'github.com' },
    { originRepoSlug: 'other/repo' },
  ]) {
    assert.equal(evaluateLocalMainSyncGuard({ ...validGuard, ...override }).ok, false, `override=${JSON.stringify(override)}`);
  }
  assert.equal(evaluateLocalMainSyncGuard({ ...validGuard, originGitHost: 'github.com', expectedGitHost: 'github.com' }).ok, true);

  // evaluateParentClose
  const trackingBody = ['Spec-Rev: r1', '', '> **状态：跟踪态**', '', '| 子单 | 范围 |', '| --- | --- |', '| #408 | Slice 1 |', '| #409 | Slice 2 |'].join('\n');
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: trackingBody },
    childStatuses: [
      { number: 408, state: 'closed', labels: [{ name: 'stage:done' }] },
      { number: 409, state: 'open', labels: [{ name: 'stage:done' }] },
    ],
    childApiError: null,
  }).ok, true);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: trackingBody },
    childStatuses: [
      { number: 408, state: 'closed', labels: [{ name: 'stage:done' }] },
      { number: 409, state: 'open', labels: [{ name: 'stage:work' }] },
    ],
    childApiError: null,
  }).ok, false);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '| 子单 | 范围 |\n| --- | --- |\n| #408 | Slice 1 |' },
    childStatuses: [{ number: 408, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, false);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '> **状态：跟踪态**\n\nSee #408 for context.' },
    childStatuses: [{ number: 408, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, false);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: trackingBody },
    childStatuses: [{ number: 408, state: 'closed', labels: [] }],
    childApiError: new Error('GitHub API 500'),
  }).ok, false);
  const closedParentRes = evaluateParentClose({
    parentIssue: { state: 'closed', body: trackingBody },
    childStatuses: [{ number: 408, state: 'closed', labels: [] }, { number: 409, state: 'closed', labels: [] }],
    childApiError: null,
  });
  assert.equal(closedParentRes.ok, false);
  assert.equal(closedParentRes.code, 'PARENT_NOT_OPEN');
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: trackingBody },
    childStatuses: [{ number: 408, state: 'closed', labels: [] }, { number: 409, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, true);
  // GFM tables omitting trailing or outer pipes + malformed/truncated rows + native sub_issues
  for (const noOuterBody of [
    '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |\n| #13 | open',
    '跟踪态\n\n子单 | 备注\n--- | ---\n#12 | done\n#13 | open',
  ]) {
    const openRes = evaluateParentClose({
      parentIssue: { state: 'open', body: noOuterBody },
      childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'open', labels: [] }],
      childApiError: null,
    });
    assert.equal(openRes.ok, false);
    assert.deepEqual(openRes.pendingChildren, [13]);
    const doneRes = evaluateParentClose({
      parentIssue: { state: 'open', body: noOuterBody },
      childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'closed', labels: [] }],
      childApiError: null,
    });
    assert.equal(doneRes.ok, true);
    assert.deepEqual(doneRes.childNumbers, [12, 13]);
  }
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |\n| #13' },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'closed', labels: [] }],
    childApiError: null,
  }).code, 'UNPARSEABLE_CHILD_ISSUES');
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态', sub_issues: [{ number: 101 }, { number: 102 }], sub_issues_summary: { total: 2 } },
    childStatuses: [{ number: 101, state: 'closed', labels: [] }, { number: 102, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, true);
  assert.deepEqual(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态', sub_issues: [{ number: 101 }, { number: 102 }], sub_issues_summary: { total: 2 } },
    childStatuses: [{ number: 101, state: 'closed', labels: [] }, { number: 102, state: 'open', labels: [] }],
    childApiError: null,
  }).pendingChildren, [102]);
  for (const truncIssue of [
    { state: 'open', body: '跟踪态', sub_issues: [{ number: 101 }], sub_issues_truncated: true },
    { state: 'open', body: '跟踪态', sub_issues: [{ number: 101 }, { number: 102 }], sub_issues_summary: { total: 3 } },
    { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues_truncated: true },
    { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues_summary: { total: 2, completed: 1 } },
    { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues: [12, 12], sub_issues_summary: { total: 2, completed: 1 } },
  ]) {
    assert.equal(evaluateParentClose({
      parentIssue: truncIssue,
      childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 101, state: 'closed', labels: [] }, { number: 102, state: 'closed', labels: [] }],
      childApiError: null,
    }).code, 'CHILD_ISSUES_TRUNCATED');
  }
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues: [12, 13], sub_issues_summary: { total: 2, completed: 1 } },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'open', labels: [] }],
    childApiError: null,
  }).code, 'CHILD_ISSUES_INCOMPLETE');
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues: [12, 13], sub_issues_summary: { total: 2, completed: 1 } },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'open', labels: [{ name: 'stage:done' }] }],
    childApiError: null,
  }).ok, true);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |', sub_issues_summary: { total: 0, completed: 0 } },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, true);
  // Reject non-split "相关单" table, detect bold **#13**, ignore dependency column #34, reject unparseable cells
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '> **状态：跟踪态**\n\n| 相关单 | 状态 |\n| --- | --- |\n| #17 | closed |' },
    childStatuses: [{ number: 17, state: 'closed', labels: [] }],
    childApiError: null,
  }).ok, false);
  const boldPending = evaluateParentClose({
    parentIssue: { state: 'open', body: '> **状态：跟踪态**\n\n| 子单 | 备注 |\n| --- | --- |\n| #12 | done |\n| **#13** | open |' },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }, { number: 13, state: 'open', labels: [] }],
    childApiError: null,
  });
  assert.equal(boldPending.ok, false);
  assert.deepEqual(boldPending.pendingChildren, [13]);
  const depIgnored = evaluateParentClose({
    parentIssue: { state: 'open', body: '> **状态：跟踪态**\n\n| 子单 | 依赖 |\n| --- | --- |\n| #12 | #34 |' },
    childStatuses: [{ number: 12, state: 'closed', labels: [] }],
    childApiError: null,
  });
  assert.equal(depIgnored.ok, true);
  assert.deepEqual(depIgnored.childNumbers, [12]);
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '> **状态：跟踪态**\n\n| 子单 | 备注 |\n| --- | --- |\n| TBD | pending |' },
    childStatuses: [],
    childApiError: null,
  }).ok, false);
  // Reject cross-repo native sub_issues and cross-repo markdown tracking links
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 状态 |\n| --- | --- |\n| #10 | closed |', sub_issues: [{ number: 11, repository_url: 'https://api.github.com/repos/other/repo' }], sub_issues_summary: { total: 1 } },
    childStatuses: [{ number: 10, state: 'closed', labels: [] }, { number: 11, state: 'closed', labels: [] }],
    childApiError: null,
    repoSlug: 'acme/github-task-dispatch',
  }).code, 'CROSS_REPO_CHILD_UNSUPPORTED');
  assert.equal(evaluateParentClose({
    parentIssue: { state: 'open', body: '跟踪态\n\n| 子单 | 状态 |\n| --- | --- |\n| [#10](https://github.com/other/repo/issues/10) | closed |' },
    childStatuses: [{ number: 10, state: 'closed', labels: [] }],
    childApiError: null,
    repoSlug: 'acme/github-task-dispatch',
  }).code, 'CROSS_REPO_CHILD_UNSUPPORTED');
});

test('Slice 2 line budgets and zero U+00B7 hygiene hold', () => {
  const budgets = [
    ['src/shared/spec-rev.mjs', 800],
    ['src/cli/spec-sync.mjs', 400],
    ['src/shared/merge-queue-gates.mjs', 800],
    ['scripts/install-local.mjs', 800],
    ['scripts/codex-plugin.mjs', 800],
    ['test/merge-queue-gates.test.mjs', 800],
  ];
  for (const [relPath, maxLines] of budgets) {
    const absPath = path.join(PROJECT_ROOT, relPath);
    assert.equal(fs.existsSync(absPath), true, `Expected file to exist: ${relPath}`);
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = countFileLines(content);
    assert.ok(lines <= maxLines, `${relPath} (${lines} lines) must stay <= ${maxLines} lines`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
  }
});
