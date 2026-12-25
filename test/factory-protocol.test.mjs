import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractHumanOverrides,
  extractItemSignals,
  getActiveLeasesBySlot,
  hasHumanOverride,
  parseLeaseRecords,
  parseWakeMarkers,
  stripMarkdownCodeRegions,
} from '../src/shared/factory-protocol.mjs';
import { detectMisplacedPrWorkSignals } from '../src/shared/rule-engine.mjs';

test('stripMarkdownCodeRegions ignores fenced code blocks and inline backticks while preventing unclosed-delimiter tail swallowing', () => {
  const input = [
    '   ```markdown',
    '<!-- wake:worker:rework from=Judge -->',
    '<!-- factory:human-override -->',
    '<!-- factory:lease {"unit":"Worker-A","slot":"default","status":"active","expiresAt":"2099-01-01T00:00:00.000Z"} -->',
    '   ```',
    '',
    '  - Indented list fence:',
    '    ~~~~json',
    '    <!-- wake:coder:retry from=Reviewer -->',
    '    ~~~~',
    '',
    '````md',
    '```',
    '<!-- wake:worker:nested -->',
    '```',
    '````',
    '',
    'Inline `<!-- wake:worker:inline1 -->` and multi-backtick `` `<!-- wake:worker:inline2 -->` ``.',
    'Adjacent: `<!-- wake:worker:before -->`<!-- wake:worker:real-adjacent from=Judge -->`<!-- wake:worker:after -->`',
    '',
    'Unclosed backtick ` in para 1',
    '',
    '<!-- wake:worker:between-paras from=Judge -->',
    '',
    'Another unclosed backtick ` in para 3',
  ].join('\r\n');

  const stripped = stripMarkdownCodeRegions(input);
  assert.doesNotMatch(stripped, /wake:worker:rework/);
  assert.doesNotMatch(stripped, /factory:human-override/);
  assert.doesNotMatch(stripped, /factory:lease/);
  assert.doesNotMatch(stripped, /wake:coder:retry/);
  assert.doesNotMatch(stripped, /wake:worker:nested/);
  assert.doesNotMatch(stripped, /wake:worker:inline1/);
  assert.doesNotMatch(stripped, /wake:worker:inline2/);
  assert.doesNotMatch(stripped, /wake:worker:before/);
  assert.doesNotMatch(stripped, /wake:worker:after/);
  assert.match(stripped, /<!-- wake:worker:real-adjacent from=Judge -->/);
  assert.match(stripped, /<!-- wake:worker:between-paras from=Judge -->/);

  // Unclosed fence must not swallow trailing real control comments
  const unclosedFence = [
    '```ts',
    'const broken = 1;',
    '<!-- wake:worker:after-unclosed-fence from=Judge -->',
    '<!-- factory:human-override -->',
  ].join('\n');
  const markers = parseWakeMarkers(unclosedFence);
  assert.deepEqual(
    markers.map((m) => `${m.agentId}:${m.delivery}:${m.fromUnit}`),
    ['worker:after-unclosed-fence:Judge']
  );
  assert.equal(hasHumanOverride(unclosedFence), true);

  // Isolated unclosed backtick on same line or with escaped backtick must not swallow real marker
  const unclosedInline = 'typo ` before <!-- wake:worker:after-unclosed-tick from=Judge -->';
  assert.deepEqual(
    parseWakeMarkers(unclosedInline).map((m) => m.delivery),
    ['after-unclosed-tick']
  );
  const escapedTick = 'escaped \\` <!-- wake:worker:after-escaped from=Judge --> \\`';
  assert.deepEqual(
    parseWakeMarkers(escapedTick).map((m) => m.delivery),
    ['after-escaped']
  );
});

test('parseWakeMarkers, hasHumanOverride, parseLeaseRecords, and extractItemSignals ignore code-quoted control comments', () => {
  const codeOnlyBody = [
    '说明：请勿在 PR 中贴 `<!-- wake:worker:rework from=Judge -->` 或 `<!-- factory:human-override -->`。',
    '',
    '```md',
    '<!-- wake:planner:rework from=Judge -->',
    '<!-- factory:human-override -->',
    '<!-- factory:lease {"unit":"Worker-A","slot":"default","nonce":"n-fake","status":"active","expiresAt":"2099-01-01T00:00:00.000Z"} -->',
    '```',
  ].join('\n');

  assert.deepEqual(parseWakeMarkers(codeOnlyBody), []);
  assert.equal(hasHumanOverride(codeOnlyBody), false);
  assert.deepEqual(parseLeaseRecords([{ body: codeOnlyBody }]), []);
  assert.deepEqual(extractHumanOverrides([{ body: codeOnlyBody }]), []);
  assert.deepEqual(getActiveLeasesBySlot([{ body: codeOnlyBody }]), {});

  const signalsOnlyCode = extractItemSignals(
    { labels: ['stage:work'] },
    [{ event_uid: 'c1', author_login: 'judge', body: codeOnlyBody }]
  );
  assert.equal(signalsOnlyCode.hasHumanOverride, false);
  assert.deepEqual(signalsOnlyCode.activeLeases, {});

  // Mixed body: code-quoted examples + real lease/override/wake outside code
  const mixedBody = [
    '示例 `` `<!-- factory:lease {"unit":"Fake","slot":"default","nonce":"n0","status":"active","expiresAt":"2099-01-01T00:00:00.000Z"} -->` ``',
    '<!-- factory:lease {"unit":"Worker-B","slot":"default","nonce":"n-real","status":"active","expiresAt":"2099-01-01T00:00:00.000Z"} -->',
    '<!-- factory:human-override -->',
    '`<!-- wake:worker:ignored -->`<!-- wake:worker:real from=Judge -->`<!-- wake:worker:ignored2 -->`',
  ].join('\n');

  assert.deepEqual(
    parseWakeMarkers(mixedBody).map((m) => m.delivery),
    ['real']
  );
  assert.equal(hasHumanOverride(mixedBody), true);
  const leases = parseLeaseRecords([{ body: mixedBody, event_uid: 'c2', author_login: 'worker-b' }]);
  assert.equal(leases.length, 1);
  assert.equal(leases[0].unit, 'Worker-B');
  assert.equal(leases[0].nonce, 'n-real');
});

test('detectMisplacedPrWorkSignals ignores code-quoted wake:worker markers on PRs while still catching real ones', () => {
  const subs = [
    {
      id: 'sub:acme__repo:worker-pool',
      role: 'worker',
      enabled: true,
      rules: {
        itemKinds: ['issue'],
        allLabels: ['stage:work'],
        wakeAgentIds: ['worker'],
      },
    },
  ];
  const openPr = { repo: 'acme/repo', number: 204, kind: 'pr', state: 'open', labels: [] };

  // Reproduces PR #201 / #204 false positive: Judge mentions marker in backticks/code block only
  const quotedOnly = detectMisplacedPrWorkSignals(
    openPr,
    [
      {
        event_uid: 'review-6496211777',
        author_login: 'judge',
        body: '已将 `<!-- wake:worker:rework from=Judge -->` 与 `stage:work` 打在关联 Issue。\n```md\n<!-- wake:worker:rework from=Judge -->\n```',
      },
    ],
    subs
  );
  assert.equal(quotedOnly, null);

  // Real unquoted marker on open PR still triggers alert
  const realSignal = detectMisplacedPrWorkSignals(
    openPr,
    [
      {
        event_uid: 'review-real',
        author_login: 'judge',
        body: '<!-- wake:worker:rework from=Judge -->\n请修复',
      },
    ],
    subs
  );
  assert.ok(realSignal);
  assert.equal(realSignal.misplacedWakeMarkers.length, 1);
  assert.equal(realSignal.misplacedWakeMarkers[0].delivery, 'rework');
});
