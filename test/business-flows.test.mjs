import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildFlowHistory,
  createInitialBusinessFlow,
  detectFlowImpactConflicts,
  diffBusinessFlow,
  evaluateFlowReceipts,
  parseCommitIssueRefs,
  parseFlowImpacts,
  renderBusinessFlowMarkdown,
  renderBusinessFlowMermaid,
  validateBusinessFlow,
  validateFlowReceipt,
} from '../src/shared/business-flows.mjs';
import {
  assertSafeFlowId,
  buildFlowDraftIssueSpec,
  confirmBusinessFlowFiles,
  ensureLocalDraftFlowFiles,
  initBusinessFlowFiles,
  resolveSafeFlowsContext,
  writeBusinessFlowArtifacts,
} from '../src/shared/business-flow-files.mjs';
import { runCli } from '../src/cli/run-cli.mjs';
import { closeSharedDb } from '../src/shared/db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');
const MIDDLE_DOT = '\u00b7';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleFlow(overrides = {}) {
  return {
    version: 1,
    id: 'checkout',
    title: 'Checkout Flow',
    goal: 'Complete customer payment and order confirmation',
    status: 'confirmed',
    actors: ['customer', 'payment-gateway', 'order-service'],
    nodes: [
      {
        id: 'submit_cart',
        type: 'action',
        label: 'Submit cart',
        actor: 'customer',
        rules: ['Cart must have >= 1 item'],
        scenarios: [
          {
            id: 'sc_submit_ok',
            title: 'Valid cart submission',
            given: 'Customer has 2 items in cart',
            when: 'Customer clicks Checkout',
            then: 'Order enters payment decision',
          },
        ],
      },
      {
        id: 'risk_check',
        type: 'decision',
        label: 'Fraud risk check',
        actor: 'payment-gateway',
        rules: ['Score < 80 passes'],
        scenarios: [
          {
            id: 'sc_risk_pass',
            title: 'Low risk passes',
            given: 'Order total is $50',
            when: 'Gateway scores risk',
            then: 'Proceeds to await capture',
          },
          {
            id: 'sc_risk_block',
            title: 'High risk rejected',
            given: 'Risk score is 95',
            when: 'Gateway scores risk',
            then: 'Order fails risk check',
          },
        ],
      },
      {
        id: 'await_capture',
        type: 'wait',
        label: 'Wait for capture webhook',
        actor: 'payment-gateway',
        scenarios: [
          {
            id: 'sc_capture_ok',
            title: 'Webhook captured',
            given: 'Payment authorized',
            when: 'Webhook arrives',
            then: 'Order confirmed',
          },
        ],
      },
      {
        id: 'order_confirmed',
        type: 'outcome',
        label: 'Order confirmed',
        actor: 'order-service',
      },
    ],
    edges: [
      { id: 'e_submit_risk', from: 'submit_cart', to: 'risk_check' },
      { id: 'e_risk_wait', from: 'risk_check', to: 'await_capture', condition: 'score < 80' },
      { id: 'e_wait_done', from: 'await_capture', to: 'order_confirmed', condition: 'captured' },
    ],
    ...overrides,
  };
}

function initGitRepo(dir) {
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'test-bot@example.com']);
  return git;
}

function runBinCli(args, { dataDir, cwd = PROJECT_ROOT } = {}) {
  return execFileSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
      GITHUB_TASK_DISPATCH_GH_BIN: '/nonexistent/gh',
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

test('AC-1: validateBusinessFlow accepts valid BusinessFlow v1 and fails closed on schema/topology/filename errors', () => {
  const valid = makeSampleFlow();
  const okRes = validateBusinessFlow(valid, {
    filePath: '/repo/docs/flows/checkout.json',
    expectedFlowId: 'checkout',
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.errors.length, 0);
  assert.equal(okRes.flow.id, 'checkout');

  // Filename mismatch
  const badName = validateBusinessFlow(valid, { filePath: '/repo/docs/flows/other.json' });
  assert.equal(badName.ok, false);
  assert.ok(badName.errors.some((e) => e.code === 'filename_mismatch'));

  // Illegal primitive type
  const badPrimitive = makeSampleFlow({
    nodes: [{ id: 'n1', type: 'stage', label: 'Bad', actor: 'customer' }],
    edges: [],
  });
  assert.equal(validateBusinessFlow(badPrimitive).ok, false);

  // Forbidden extra field (changelog / callStack anti-goal)
  const withChangelog = { ...valid, changelog: ['manual entry'] };
  assert.equal(validateBusinessFlow(withChangelog).ok, false);

  // Duplicate node ID
  const dupNode = makeSampleFlow({
    nodes: [...valid.nodes, { id: 'submit_cart', type: 'action', label: 'Dup', actor: 'customer' }],
  });
  const dupNodeRes = validateBusinessFlow(dupNode);
  assert.equal(dupNodeRes.ok, false);
  assert.ok(dupNodeRes.errors.some((e) => e.code === 'duplicate_node_id'));

  // Duplicate edge ID
  const dupEdge = makeSampleFlow({
    edges: [...valid.edges, { id: 'e_submit_risk', from: 'submit_cart', to: 'order_confirmed' }],
  });
  const dupEdgeRes = validateBusinessFlow(dupEdge);
  assert.equal(dupEdgeRes.ok, false);
  assert.ok(dupEdgeRes.errors.some((e) => e.code === 'duplicate_edge_id'));

  // Duplicate scenario ID across nodes
  const dupScenario = makeSampleFlow({
    nodes: [
      valid.nodes[0],
      {
        ...valid.nodes[1],
        scenarios: [
          {
            id: 'sc_submit_ok',
            title: 'Collision',
            given: 'g',
            when: 'w',
            then: 't',
          },
        ],
      },
      valid.nodes[2],
      valid.nodes[3],
    ],
  });
  const dupScenarioRes = validateBusinessFlow(dupScenario);
  assert.equal(dupScenarioRes.ok, false);
  assert.ok(dupScenarioRes.errors.some((e) => e.code === 'duplicate_scenario_id'));

  // Dangling actor / from / to
  const dangling = makeSampleFlow({
    nodes: [
      { id: 'n1', type: 'action', label: 'Step', actor: 'ghost_actor' },
    ],
    edges: [{ id: 'e1', from: 'missing_from', to: 'missing_to' }],
  });
  const danglingRes = validateBusinessFlow(dangling);
  assert.equal(danglingRes.ok, false);
  const codes = new Set(danglingRes.errors.map((e) => e.code));
  assert.ok(codes.has('dangling_actor'));
  assert.ok(codes.has('dangling_from'));
  assert.ok(codes.has('dangling_to'));
});

test('AC-2: evaluateFlowReceipts strictly computes verified | failed | stale | unverified without false greens', () => {
  const flow = makeSampleFlow();
  const shaNow = '1111111111111111111111111111111111111111';
  const shaOld = '0000000000000000000000000000000000000000';

  // 1. No receipt -> all unverified (never verified)
  const noReceipt = evaluateFlowReceipts(flow, null, { currentCommitSha: shaNow });
  assert.equal(noReceipt.status, 'unverified');
  assert.equal(noReceipt.nodes.submit_cart.status, 'unverified');
  assert.equal(noReceipt.nodes.order_confirmed.status, 'unverified');

  // 2. Partial receipt: missing sc_risk_block on risk_check, and order_confirmed has 0 scenarios
  const partialReceipt = {
    version: 1,
    flowId: 'checkout',
    commitSha: shaNow,
    scenarios: {
      sc_submit_ok: 'passed',
      sc_risk_pass: 'passed',
      sc_capture_ok: { status: 'passed', durationMs: 12 },
    },
  };
  const partialEval = evaluateFlowReceipts(flow, partialReceipt, { currentCommitSha: shaNow });
  assert.equal(partialEval.nodes.submit_cart.status, 'verified');
  assert.equal(partialEval.nodes.risk_check.status, 'unverified');
  assert.equal(partialEval.nodes.await_capture.status, 'verified');
  assert.equal(partialEval.nodes.order_confirmed.status, 'unverified');
  assert.equal(partialEval.status, 'unverified');

  // 3. Stale commit with all scenarios passed (array receipt format)
  const allPassedOldReceipt = {
    version: 1,
    flowId: 'checkout',
    commitSha: shaOld,
    scenarios: [
      { id: 'sc_submit_ok', status: 'passed' },
      { id: 'sc_risk_pass', status: 'passed' },
      { scenarioId: 'sc_risk_block', status: 'passed' },
      { id: 'sc_capture_ok', status: 'passed' },
    ],
  };
  const staleEval = evaluateFlowReceipts(flow, allPassedOldReceipt, { currentCommitSha: shaNow });
  assert.equal(staleEval.nodes.submit_cart.status, 'stale');
  assert.equal(staleEval.nodes.submit_cart.isStale, true);
  assert.equal(staleEval.nodes.risk_check.status, 'stale');
  assert.equal(staleEval.nodes.order_confirmed.status, 'unverified');
  assert.equal(staleEval.status, 'unverified');

  // 4. Failed scenario on stale commit still prioritizes failed AND exposes isStale metadata
  const failedOldReceipt = {
    version: 1,
    flowId: 'checkout',
    commitSha: shaOld,
    scenarios: {
      sc_submit_ok: 'passed',
      sc_risk_pass: 'passed',
      sc_risk_block: { status: 'failed', message: 'score=95 was allowed' },
      sc_capture_ok: 'passed',
    },
  };
  const failedEval = evaluateFlowReceipts(flow, failedOldReceipt, { currentCommitSha: shaNow });
  assert.equal(failedEval.nodes.risk_check.status, 'failed');
  assert.equal(failedEval.nodes.risk_check.isStale, true);
  assert.equal(failedEval.nodes.risk_check.hasFailed, true);
  assert.equal(failedEval.status, 'failed');
  assert.equal(failedEval.isStale, true);

  // 5. Verified when exact commit match and every node has passed scenarios
  const flowAllScenarios = makeSampleFlow({
    nodes: makeSampleFlow().nodes.map((n) =>
      n.id === 'order_confirmed'
        ? {
            ...n,
            scenarios: [
              { id: 'sc_confirmed', title: 'Confirmed', given: 'g', when: 'w', then: 't' },
            ],
          }
        : n
    ),
  });
  const fullPassReceipt = {
    version: 1,
    flowId: 'checkout',
    commitSha: shaNow,
    scenarios: {
      sc_submit_ok: 'passed',
      sc_risk_pass: 'passed',
      sc_risk_block: 'passed',
      sc_capture_ok: 'passed',
      sc_confirmed: 'passed',
    },
  };
  const verifiedEval = evaluateFlowReceipts(flowAllScenarios, fullPassReceipt, {
    currentCommitSha: shaNow,
  });
  assert.equal(verifiedEval.status, 'verified');
  assert.equal(verifiedEval.counts.verified, 4);

  // 5b. Full-flow stale when every node has passed scenarios but commitSha differs
  const staleFullEval = evaluateFlowReceipts(flowAllScenarios, fullPassReceipt, {
    currentCommitSha: shaOld,
  });
  assert.equal(staleFullEval.status, 'stale');
  assert.equal(staleFullEval.isStale, true);
  assert.equal(staleFullEval.counts.stale, 4);

  // 6. Receipt flowId mismatch fails closed
  const mismatchedReceipt = validateFlowReceipt(
    { version: 1, flowId: 'other-flow', commitSha: shaNow, scenarios: {} },
    { expectedFlowId: 'checkout' }
  );
  assert.equal(mismatchedReceipt.ok, false);
});

test('AC-3: diffBusinessFlow, parseFlowImpacts, and detectFlowImpactConflicts operate strictly by ID and explicit Flow-Impact blocks', () => {
  const base = makeSampleFlow();
  const target = makeSampleFlow({
    nodes: [
      {
        ...base.nodes[0],
        label: 'Submit cart with coupon',
        rules: ['Cart must have >= 1 item', 'Coupon validated'],
      },
      base.nodes[1],
      // await_capture removed
      base.nodes[3],
      {
        id: 'apple_pay',
        type: 'action',
        label: 'Authorize Apple Pay',
        actor: 'payment-gateway',
      },
    ],
    edges: [
      base.edges[0],
      { id: 'e_risk_wait', from: 'risk_check', to: 'apple_pay', condition: 'score < 70' },
      { id: 'e_apple_done', from: 'apple_pay', to: 'order_confirmed', condition: 'authorized' },
    ],
  });

  const diff = diffBusinessFlow(base, target);
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(diff.nodes.added.map((n) => n.id), ['apple_pay']);
  assert.deepEqual(diff.nodes.modified.map((n) => n.id), ['submit_cart']);
  assert.deepEqual(diff.nodes.modified[0].changedFields, ['label', 'rules']);
  assert.deepEqual(diff.nodes.removed.map((n) => n.id), ['await_capture']);
  assert.deepEqual(diff.edges.added.map((e) => e.id), ['e_apple_done']);
  assert.deepEqual(diff.edges.modified.map((e) => e.id), ['e_risk_wait']);
  assert.deepEqual(diff.edges.modified[0].changedFields, ['to', 'condition']);
  assert.deepEqual(diff.edges.removed.map((e) => e.id), ['e_wait_done']);

  // Null boundary (creation)
  const createdDiff = diffBusinessFlow(null, base);
  assert.equal(createdDiff.counts.nodesAdded, base.nodes.length);
  assert.equal(createdDiff.counts.edgesAdded, base.edges.length);

  // parseFlowImpacts: must NOT guess from prose or title
  const proseOnlyMd = [
    '# Fix checkout fraud risk check and await_capture bug',
    '',
    'This issue updates `checkout` flow `risk_check` node in normal prose without Flow-Impact.',
  ].join('\n');
  assert.deepEqual(parseFlowImpacts(proseOnlyMd), []);

  // parseFlowImpacts: explicit bullet, multi-line, table, and directive forms
  const structuredMd = [
    '## Summary',
    'Regular text mentioning flow: fake | node: fake | change: remove',
    '',
    '## Flow-Impact',
    '- flow: checkout | node: risk_check | change: modify | note: tighten threshold',
    '- flow: checkout',
    '  edge: e_risk_wait',
    '  change: add',
    '  note: retry branch',
    '',
    '| flow | edge | change | note |',
    '| --- | --- | --- | --- |',
    '| checkout | e_wait_done | remove | replaced by instant capture |',
    '',
    'Flow-Impact: flow=billing node=invoice_emit change=add note="PDF receipt"',
  ].join('\n');
  const parsed = parseFlowImpacts(structuredMd);
  assert.equal(parsed.length, 4);
  assert.deepEqual(
    parsed.map((p) => `${p.flow}:${p.targetType}:${p.targetId}:${p.change}`),
    [
      'checkout:node:risk_check:modify',
      'checkout:edge:e_risk_wait:add',
      'checkout:edge:e_wait_done:remove',
      'billing:node:invoice_emit:add',
    ]
  );
  assert.equal(parsed[1].note, 'retry branch');

  // Conflict detection across open Issues/PRs (closed ones ignored)
  const conflictReport = detectFlowImpactConflicts([
    {
      number: 10,
      kind: 'issue',
      state: 'open',
      impacts: [{ flow: 'checkout', node: 'risk_check', change: 'modify', note: 'Issue 10' }],
    },
    {
      number: 12,
      kind: 'pr',
      state: 'open',
      impacts: [{ flow: 'checkout', node: 'risk_check', change: 'remove', note: 'PR 12' }],
    },
    {
      number: 9,
      kind: 'issue',
      state: 'closed',
      impacts: [{ flow: 'checkout', node: 'submit_cart', change: 'modify', note: 'Old closed' }],
    },
  ]);
  assert.equal(conflictReport.hasConflicts, true);
  assert.equal(conflictReport.conflicts.length, 1);
  assert.equal(conflictReport.conflicts[0].targetId, 'risk_check');
  assert.deepEqual(conflictReport.conflicts[0].sources, ['issue#10', 'pr#12']);
  assert.equal(conflictReport.byFlow.checkout.nodes.submit_cart, undefined);

  // parseFlowImpacts: must ignore Flow-Impact headings/directives inside unrelated fenced code blocks
  const fencedExampleMd = [
    '## Example',
    '```markdown',
    '## Flow-Impact',
    '- flow: checkout | node: risk_check | change: remove | note: fake example',
    'Flow-Impact: flow=checkout node=submit_cart change=modify note=ignored',
    '```',
    '',
    '~~~markdown',
    '## Flow-Impact',
    '- flow: checkout | node: await_capture | change: remove | note: tilde example',
    '~~~',
    '',
    '````markdown',
    '## Flow-Impact',
    '```json',
    '{"flow":"checkout","node":"risk_check","change":"remove"}',
    '```',
    '````',
  ].join('\n');
  assert.deepEqual(parseFlowImpacts(fencedExampleMd), []);

  // Real Flow-Impact after an example fence is still parsed
  const afterFenceMd = `${fencedExampleMd}\n\n## Flow-Impact\n- flow: checkout | node: submit_cart | change: add | note: real change\n`;
  assert.deepEqual(
    parseFlowImpacts(afterFenceMd).map((p) => `${p.flow}:${p.targetId}:${p.change}`),
    ['checkout:submit_cart:add']
  );

  // Invalid JSON inside explicit ## Flow-Impact fails closed by default, or collects structured error when strict=false
  const badImpactJsonMd = [
    '## Flow-Impact',
    '```json',
    '{ bad json }',
    '```',
  ].join('\n');
  assert.throws(() => parseFlowImpacts(badImpactJsonMd), /Invalid Flow-Impact JSON block/i);
  const collectedErrors = [];
  assert.deepEqual(parseFlowImpacts(badImpactJsonMd, { strict: false, errors: collectedErrors }), []);
  assert.equal(collectedErrors.length, 1);
  assert.equal(collectedErrors[0].code, 'invalid_flow_impact_json');
});

test('AC-4: Mermaid 4-color highlight rendering and flow init/render/validate CLI round-trip', async () => {
  const dir = createTempDir('gtd-flow-cli-');
  const dataDir = createTempDir('gtd-flow-data-');
  const cliEnv = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir };
  const cfgPath = path.join(dataDir, 'config.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  try {
    initGitRepo(dir);

    // flow init creates draft skeleton (.json + derived .md atomically)
    const initRes = await runCli(['flow', 'init', 'refund', '--title', 'Refund Flow', '--local-path', dir], {
      cwd: dir,
      env: cliEnv,
      configPath: cfgPath,
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.data.flow.status, 'draft');
    const flowFile = path.join(dir, 'docs', 'flows', 'refund.json');
    const flowMdFile = path.join(dir, 'docs', 'flows', 'refund.md');
    assert.ok(fs.existsSync(flowFile));
    assert.ok(fs.existsSync(flowMdFile));
    assert.match(fs.readFileSync(flowMdFile, 'utf8'), /- Status: `draft`/);
    assert.equal(
      fs.readdirSync(path.join(dir, 'docs', 'flows')).some((n) => n.includes('.tmp-')),
      false,
      'must not leave temporary atomic-write files behind'
    );

    // flow init without --force refuses overwrite
    await assert.rejects(
      () => runCli(['flow', 'init', 'refund', '--local-path', dir], { cwd: dir, env: cliEnv, configPath: cfgPath }),
      /already exists/i
    );

    // flow validate passes on initialized draft
    const valRes = await runCli(['flow', 'validate', '--local-path', dir], {
      cwd: dir,
      env: cliEnv,
      configPath: cfgPath,
    });
    assert.equal(valRes.ok, true);
    assert.equal(valRes.exitCode, 0);
    assert.equal(valRes.data.results[0].receiptEvaluation.status, 'unverified');

    // Write full sample flow and render with impacts + receipt
    const checkoutPath = path.join(dir, 'docs', 'flows', 'checkout.json');
    const checkoutFlow = makeSampleFlow();
    fs.writeFileSync(checkoutPath, `${JSON.stringify(checkoutFlow, null, 2)}\n`, 'utf8');

    const impactsPath = path.join(dir, 'impacts.json');
    fs.writeFileSync(
      impactsPath,
      JSON.stringify([
        { number: 1, kind: 'issue', state: 'open', flow: 'checkout', node: 'submit_cart', change: 'modify', note: 'edit' },
        { number: 2, kind: 'issue', state: 'open', flow: 'checkout', node: 'risk_check', change: 'conflict', note: 'clash' },
        { number: 3, kind: 'issue', state: 'open', flow: 'checkout', node: 'new_step', change: 'add', note: 'added node' },
        { number: 4, kind: 'issue', state: 'open', flow: 'checkout', edge: 'e_submit_risk', change: 'add', note: 'new edge' },
      ]),
      'utf8'
    );

    const receiptPath = path.join(dir, 'receipt.json');
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({
        version: 1,
        flowId: 'checkout',
        commitSha: 'deadbeef',
        scenarios: {
          sc_submit_ok: 'passed',
          sc_risk_pass: 'failed',
          sc_risk_block: 'passed',
          sc_capture_ok: 'passed',
        },
      }),
      'utf8'
    );

    const renderRes = await runCli(
      [
        'flow',
        'render',
        '--flow',
        'checkout',
        '--local-path',
        dir,
        '--impacts-json',
        impactsPath,
        '--receipt',
        receiptPath,
        '--commit',
        'deadbeef',
        '--write-md',
      ],
      { cwd: dir, env: cliEnv, configPath: cfgPath }
    );
    assert.equal(renderRes.ok, true);
    const mermaid = renderRes.data.mermaid;
    assert.equal(mermaid.includes(MIDDLE_DOT), false);
    assert.ok(mermaid.includes('flowchart TD'));
    assert.ok(mermaid.includes('classDef bfBaseline'));
    assert.ok(mermaid.includes('classDef bfAdd'));
    assert.ok(mermaid.includes('classDef bfModify'));
    assert.ok(mermaid.includes('classDef bfRemove'));
    assert.ok(mermaid.includes('classDef bfConflict'));
    assert.ok(mermaid.includes('[verified]'));
    assert.ok(mermaid.includes('[failed]'));
    assert.ok(mermaid.includes('[unverified]'));
    assert.ok(mermaid.includes('-.->'));

    const mdPath = path.join(dir, 'docs', 'flows', 'checkout.md');
    assert.ok(fs.existsSync(mdPath));
    const mdText = fs.readFileSync(mdPath, 'utf8');
    assert.equal(mdText.includes(MIDDLE_DOT), false);
    assert.ok(mdText.includes('```mermaid'));

    // HTML entity escaping preserves comparison operators like < and > without raw tags or U+00B7
    const exprFlow = makeSampleFlow({
      nodes: checkoutFlow.nodes.map((n) =>
        n.id === 'risk_check' ? { ...n, label: 'Check <tag> & score >= 80' } : n
      ),
    });
    const exprMermaid = renderBusinessFlowMermaid(exprFlow);
    assert.equal(exprMermaid.includes(MIDDLE_DOT), false);
    assert.ok(exprMermaid.includes('score &lt; 80'), 'edge condition must preserve < as &lt;');
    assert.ok(exprMermaid.includes('Check &lt;tag&gt; &amp; score &gt;= 80'));
    assert.equal(exprMermaid.includes('<tag>'), false);
    assert.ok(exprMermaid.includes('<br/>'), 'Mermaid node line breaks must remain <br/>');
    const exprMd = renderBusinessFlowMarkdown(exprFlow);
    assert.ok(exprMd.includes('Check &lt;tag&gt; &amp; score &gt;= 80'));
    assert.equal(exprMd.includes('<tag>'), false);

    // CLI flow render --impacts-md validates Flow-Impact JSON blocks fail-closed
    const validImpactsMd = path.join(dir, 'impacts-valid.md');
    fs.writeFileSync(validImpactsMd, '## Flow-Impact\n- flow: checkout | node: risk_check | change: modify | note: ok\n');
    const mdRenderRes = await runCli(
      ['flow', 'render', '--flow', 'checkout', '--local-path', dir, '--impacts-md', validImpactsMd],
      { cwd: dir, env: cliEnv, configPath: cfgPath }
    );
    assert.equal(mdRenderRes.ok, true);
    assert.ok(mdRenderRes.data.mermaid.includes('class risk_check bfModify'));

    const invalidImpactsMd = path.join(dir, 'impacts-bad.md');
    fs.writeFileSync(invalidImpactsMd, '## Flow-Impact\n```flow-impact\n{ bad json }\n```\n');
    await assert.rejects(
      () => runCli(['flow', 'render', '--flow', 'checkout', '--local-path', dir, '--impacts-md', invalidImpactsMd], { cwd: dir, env: cliEnv, configPath: cfgPath }),
      /Invalid Flow-Impact JSON block/i
    );

    // Real git execution failure in readGitHeadSha must throw rather than silently returning ''
    await assert.rejects(
      () =>
        runCli(['flow', 'validate', '--flow', 'checkout', '--local-path', dir], {
          cwd: dir,
          env: { ...cliEnv, GITHUB_TASK_DISPATCH_GIT_BIN: '/nonexistent/git-bin' },
          configPath: cfgPath,
        }),
      /Failed to resolve git HEAD/i
    );

    // Also verify real bin/dispatch.mjs exits non-zero on invalid flow
    fs.writeFileSync(path.join(dir, 'docs', 'flows', 'broken.json'), JSON.stringify({ version: 1, id: 'wrong' }));
    assert.throws(
      () => runBinCli(['flow', 'validate', '--flow', 'broken', '--local-path', dir], { dataDir, cwd: dir }),
      (err) => err.status === 1
    );

    // Direct renderBusinessFlowMermaid supports diffBusinessFlow output
    const diffMermaid = renderBusinessFlowMermaid(
      checkoutFlow,
      {
        impacts: diffBusinessFlow(
          makeSampleFlow({ edges: checkoutFlow.edges.slice(0, 2) }),
          checkoutFlow
        ),
      }
    );
    assert.ok(diffMermaid.includes('-.->'));
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-5: parseCommitIssueRefs and flow history derive reverse-chronological diffs, PR/Issues, and shallow clone flag', async () => {
  const refs = parseCommitIssueRefs(
    'feat(flows): support Apple Pay (#186)\n\nCloses #180\nFixes: acme/demo#181, #182\nResolves #183'
  );
  assert.deepEqual(refs.prs, [186]);
  assert.deepEqual(refs.issues, [180, 181, 182, 183]);

  const mergeRefs = parseCommitIssueRefs('Merge pull request #42 from dev/branch\n\nFixes #40');
  assert.deepEqual(mergeRefs.prs, [42]);
  assert.deepEqual(mergeRefs.issues, [40]);

  const upstreamDir = createTempDir('gtd-flow-upstream-');
  const shallowDir = createTempDir('gtd-flow-shallow-');
  const dataDir = createTempDir('gtd-flow-hist-data-');
  const cliEnv = { ...process.env, GITHUB_TASK_DISPATCH_DATA_DIR: dataDir };
  const cfgPath = path.join(dataDir, 'config.json');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dataDir;
  try {
    const git = initGitRepo(upstreamDir);
    const flowPath = path.join(upstreamDir, 'docs', 'flows', 'checkout.json');
    fs.mkdirSync(path.dirname(flowPath), { recursive: true });

    // Commit 1: initial draft
    const v1 = makeSampleFlow({ status: 'draft', edges: makeSampleFlow().edges.slice(0, 2) });
    fs.writeFileSync(flowPath, `${JSON.stringify(v1, null, 2)}\n`, 'utf8');
    git(['add', 'docs/flows/checkout.json']);
    git(['commit', '-m', 'feat(flows): init checkout flow (#101)\n\nCloses #90']);

    // Commit 2: confirm and add edge
    const v2 = makeSampleFlow({ status: 'confirmed' });
    fs.writeFileSync(flowPath, `${JSON.stringify(v2, null, 2)}\n`, 'utf8');
    git(['add', 'docs/flows/checkout.json']);
    git(['commit', '-m', 'feat(flows): confirm checkout and capture edge (#105)\n\nFixes #95, Resolves #96']);

    // Commit 3: modify rule
    const v3 = makeSampleFlow({
      nodes: v2.nodes.map((n) =>
        n.id === 'risk_check' ? { ...n, rules: ['Score < 75 passes'] } : n
      ),
    });
    fs.writeFileSync(flowPath, `${JSON.stringify(v3, null, 2)}\n`, 'utf8');
    git(['add', 'docs/flows/checkout.json']);
    git(['commit', '-m', 'fix(flows): tighten fraud threshold (#110)\n\nCloses #108']);

    const hist = await runCli(['flow', 'history', 'checkout', '--local-path', upstreamDir], {
      cwd: upstreamDir,
      env: cliEnv,
      configPath: cfgPath,
    });
    assert.equal(hist.ok, true);
    assert.equal(hist.data.isShallow, false);
    assert.equal(hist.data.totalEntries, 3);
    // Reverse-chronological order (newest first)
    assert.deepEqual(hist.data.entries[0].prs, [110]);
    assert.deepEqual(hist.data.entries[0].issues, [108]);
    assert.deepEqual(hist.data.entries[0].diff.nodes.modified.map((n) => n.id), ['risk_check']);
    assert.deepEqual(hist.data.entries[0].diff.nodes.modified[0].ruleChanges, {
      added: ['Score < 75 passes'],
      removed: ['Score < 80 passes'],
    });

    assert.deepEqual(hist.data.entries[1].prs, [105]);
    assert.deepEqual(hist.data.entries[1].issues, [95, 96]);
    assert.deepEqual(hist.data.entries[1].diff.edges.added.map((e) => e.id), ['e_wait_done']);

    assert.deepEqual(hist.data.entries[2].prs, [101]);
    assert.deepEqual(hist.data.entries[2].issues, [90]);
    assert.equal(hist.data.entries[2].diff.counts.nodesAdded, 4);

    // --limit 1 still diffs against commit 2 (does NOT falsely report 4 added nodes)
    const limited = buildFlowHistory({ localPath: upstreamDir, flowId: 'checkout', limit: 1 });
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.truncatedByLimit, true);
    assert.equal(limited.entries[0].diff.counts.nodesAdded, 0);
    assert.equal(limited.entries[0].diff.counts.nodesModified, 1);

    // CLI flow diff between HEAD~1 and HEAD
    const cliDiff = await runCli(
      ['flow', 'diff', '--flow', 'checkout', '--base', 'HEAD~1', '--head', 'HEAD', '--local-path', upstreamDir],
      { cwd: upstreamDir, env: cliEnv, configPath: cfgPath }
    );
    assert.equal(cliDiff.ok, true);
    assert.deepEqual(cliDiff.data.diff.nodes.modified.map((n) => n.id), ['risk_check']);

    // Shallow clone test via file:// URL
    execFileSync(
      'git',
      ['clone', '--depth', '1', pathToFileURL(upstreamDir).href, shallowDir],
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const shallowHist = buildFlowHistory({ localPath: shallowDir, flowId: 'checkout' });
    assert.equal(shallowHist.isShallow, true);
    assert.ok(typeof shallowHist.shallowNotice === 'string' && shallowHist.shallowNotice.length > 0);
    assert.equal(shallowHist.entries.length, 1);

    // Non-git directory fails closed
    const nonGitDir = createTempDir('gtd-flow-nongit-');
    try {
      assert.throws(() => buildFlowHistory({ localPath: nonGitDir, flowId: 'checkout' }), /git/i);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }

    // Strict positive-integer validation for limit (both JS API and CLI)
    for (const badLimit of [0, -1, 1.5, 'abc', '', null]) {
      assert.throws(
        () => buildFlowHistory({ localPath: upstreamDir, flowId: 'checkout', limit: badLimit }),
        /Invalid history limit/i
      );
    }
    await assert.rejects(
      () => runCli(['flow', 'history', 'checkout', '--local-path', upstreamDir, '--limit', '0'], { cwd: upstreamDir, env: cliEnv, configPath: cfgPath }),
      /Invalid history limit/i
    );
    await assert.rejects(
      () => runCli(['flow', 'history', 'checkout', '--local-path', upstreamDir, '--limit', '1.5'], { cwd: upstreamDir, env: cliEnv, configPath: cfgPath }),
      /Invalid history limit/i
    );
    await assert.rejects(
      () => runCli(['flow', 'history', 'checkout', '--local-path', upstreamDir, '--limit'], { cwd: upstreamDir, env: cliEnv, configPath: cfgPath }),
      /Missing value for --limit/i
    );
    await assert.rejects(
      () => runCli(['flow', 'history', 'checkout', '--local-path', upstreamDir, '--limit', ''], { cwd: upstreamDir, env: cliEnv, configPath: cfgPath }),
      /Invalid number for --limit/i
    );

    // Shallow-check error handling: old git unrecognized option warns cleanly, real git error throws
    const shallowMockRes = buildFlowHistory({
      localPath: upstreamDir,
      flowId: 'checkout',
      execFileSyncFn: (bin, args, opts) => {
        if (args.includes('--is-shallow-repository')) {
          const err = new Error('usage: git rev-parse');
          err.stderr = 'fatal: unrecognized argument: --is-shallow-repository';
          throw err;
        }
        return execFileSync(bin, args, opts);
      },
    });
    assert.equal(shallowMockRes.isShallow, false);
    assert.ok(shallowMockRes.shallowCheckWarning.includes('unrecognized argument'));

    assert.throws(
      () =>
        buildFlowHistory({
          localPath: upstreamDir,
          flowId: 'checkout',
          execFileSyncFn: (bin, args, opts) => {
            if (args.includes('--is-shallow-repository')) {
              const err = new Error('fatal: corrupt git index');
              err.stderr = 'fatal: corrupt git index';
              throw err;
            }
            return execFileSync(bin, args, opts);
          },
        }),
      /Failed to check shallow repository status/i
    );

    // Corrupt JSON commit vs real deletion: never fabricate removed/added nodes on parseError
    const corruptDir = createTempDir('gtd-flow-corrupt-');
    try {
      const cgit = initGitRepo(corruptDir);
      const cFlowPath = path.join(corruptDir, 'docs', 'flows', 'checkout.json');
      fs.mkdirSync(path.dirname(cFlowPath), { recursive: true });

      const c1 = makeSampleFlow({ status: 'draft', goal: 'Initial goal' });
      fs.writeFileSync(cFlowPath, `${JSON.stringify(c1, null, 2)}\n`, 'utf8');
      cgit(['add', 'docs/flows/checkout.json']);
      cgit(['commit', '-m', 'feat(flows): init (#201)']);

      const c2 = makeSampleFlow({ status: 'confirmed', goal: 'Confirmed goal' });
      fs.writeFileSync(cFlowPath, `${JSON.stringify(c2, null, 2)}\n`, 'utf8');
      cgit(['add', 'docs/flows/checkout.json']);
      cgit(['commit', '-m', 'feat(flows): confirm (#202)']);
      const confirmSha = cgit(['rev-parse', 'HEAD']);

      // Commit 3: corrupt JSON
      fs.writeFileSync(cFlowPath, '{ corrupt json !!!\n', 'utf8');
      cgit(['add', 'docs/flows/checkout.json']);
      cgit(['commit', '-m', 'chore: oops corrupt json']);

      // Commit 4: fix JSON and only change goal
      const c4 = makeSampleFlow({ status: 'confirmed', goal: 'Fixed goal' });
      fs.writeFileSync(cFlowPath, `${JSON.stringify(c4, null, 2)}\n`, 'utf8');
      cgit(['add', 'docs/flows/checkout.json']);
      cgit(['commit', '-m', 'fix(flows): fix json (#203)']);

      const corruptHist = buildFlowHistory({ localPath: corruptDir, flowId: 'checkout' });
      assert.equal(corruptHist.totalEntries, 4);
      // Commit 4 (fix json) compares against Commit 2 (confirm), not fabricating nodesAdded
      assert.equal(corruptHist.entries[0].diff.counts.nodesAdded, 0);
      assert.equal(corruptHist.entries[0].diff.counts.nodesRemoved, 0);
      assert.deepEqual(corruptHist.entries[0].diff.metaChanges, [
        { field: 'goal', before: 'Confirmed goal', after: 'Fixed goal' },
      ]);
      assert.equal(corruptHist.entries[0].skippedCorruptCommits, 1);
      assert.equal(corruptHist.entries[0].baselineCommitSha, confirmSha);
      // Commit 3 (corrupt) has parseError and diff: null (never fabricates nodesRemoved)
      assert.ok(corruptHist.entries[1].parseError);
      assert.equal(corruptHist.entries[1].diff, null);
      assert.equal(corruptHist.entries[1].deleted, undefined);

      // When limit=1 and the immediate predecessor is corrupt, diff is null with baselineMissingReason
      const limitedCorrupt = buildFlowHistory({ localPath: corruptDir, flowId: 'checkout', limit: 1 });
      assert.equal(limitedCorrupt.entries[0].diff, null);
      assert.equal(limitedCorrupt.entries[0].baselineMissingReason, 'prior_commit_parse_error');

      // Commit 5: actual file deletion reports deleted: true and real nodesRemoved
      cgit(['rm', 'docs/flows/checkout.json']);
      cgit(['commit', '-m', 'chore(flows): remove checkout flow (#204)']);
      const delHist = buildFlowHistory({ localPath: corruptDir, flowId: 'checkout' });
      assert.equal(delHist.entries[0].deleted, true);
      assert.equal(delHist.entries[0].parseError, undefined);
      assert.equal(delHist.entries[0].diff.counts.nodesRemoved, 4);
    } finally {
      fs.rmSync(corruptDir, { recursive: true, force: true });
    }
  } finally {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(upstreamDir, { recursive: true, force: true });
    fs.rmSync(shallowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-6: static hygiene, file-size bounds, zero U+00B7, and 3-dep boundary hold', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), [
    '@modelcontextprotocol/ext-apps',
    '@modelcontextprotocol/sdk',
    'zod',
  ]);

  const filesToCheck = [
    'src/shared/business-flow-core.mjs',
    'src/shared/business-flow-files.mjs',
    'src/shared/business-flows.mjs',
    'src/cli/business-flows.mjs',
    'src/cli/run-cli.mjs',
    'src/cli/help.mjs',
    'test/business-flows.test.mjs',
  ];
  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.equal(content.includes(MIDDLE_DOT), false, `${rel} must not contain U+00B7`);
  }

  const coreLines = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/business-flow-core.mjs'), 'utf8').split('\n').length;
  const filesLines = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/business-flow-files.mjs'), 'utf8').split('\n').length;
  const sharedLines = fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/business-flows.mjs'), 'utf8').split('\n').length;
  const cliFlowLines = fs.readFileSync(path.join(PROJECT_ROOT, 'src/cli/business-flows.mjs'), 'utf8').split('\n').length;
  const runCliLines = fs.readFileSync(path.join(PROJECT_ROOT, 'src/cli/run-cli.mjs'), 'utf8').split('\n').length;
  assert.ok(coreLines <= 800, `src/shared/business-flow-core.mjs line count ${coreLines} exceeds 800`);
  assert.ok(filesLines <= 800, `src/shared/business-flow-files.mjs line count ${filesLines} exceeds 800`);
  assert.ok(sharedLines <= 800, `src/shared/business-flows.mjs line count ${sharedLines} exceeds 800`);
  assert.ok(cliFlowLines <= 800, `src/cli/business-flows.mjs line count ${cliFlowLines} exceeds 800`);
  assert.ok(runCliLines <= 1533, `src/cli/run-cli.mjs line count ${runCliLines} exceeds 1533`);
});

test('AC-1 (shared files): atomic init, confirmBusinessFlowFiles, overwrite rejection, and traversal/symlink rejection', () => {
  const root = createTempDir('gtd-flow-files-');
  const repoDir = path.join(root, 'repo');
  const outsideFile = path.join(root, 'outside.json');
  const outsideDir = path.join(root, 'outside-dir');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, '{"secret":true}', 'utf8');

  try {
    // Path traversal & invalid flowId rejection
    for (const badId of ['', '../escape', 'a/b', 'BadId', 'flow.json']) {
      assert.throws(() => assertSafeFlowId(badId), /Invalid flow id/);
      assert.throws(
        () => initBusinessFlowFiles({ localPath: repoDir, flowId: badId }),
        /Invalid flow id/
      );
    }

    // Atomic init creates both .json (draft) and .md
    const created = initBusinessFlowFiles({
      localPath: repoDir,
      flowId: 'core-flow',
      title: 'Core Flow',
      goal: 'Handle core lifecycle',
    });
    assert.equal(created.flow.status, 'draft');
    assert.ok(fs.existsSync(created.filePath));
    assert.ok(fs.existsSync(created.mdFilePath));
    assert.match(fs.readFileSync(created.mdFilePath, 'utf8'), /- Status: `draft`/);

    // Overwrite without force fails closed and preserves original content
    const origJson = fs.readFileSync(created.filePath, 'utf8');
    assert.throws(
      () => initBusinessFlowFiles({ localPath: repoDir, flowId: 'core-flow', title: 'Overwrite' }),
      /already exists/i
    );
    assert.equal(fs.readFileSync(created.filePath, 'utf8'), origJson);

    // Overwrite with force succeeds
    const forced = initBusinessFlowFiles({
      localPath: repoDir,
      flowId: 'core-flow',
      title: 'Core Flow v2',
      force: true,
    });
    assert.equal(forced.overwritten, true);
    assert.equal(forced.flow.title, 'Core Flow v2');

    // confirmBusinessFlowFiles validates and promotes draft -> confirmed + updates .md
    const confirmed = confirmBusinessFlowFiles({
      localPath: repoDir,
      flowId: 'core-flow',
    });
    assert.equal(confirmed.previousStatus, 'draft');
    assert.equal(confirmed.flow.status, 'confirmed');
    assert.equal(JSON.parse(fs.readFileSync(created.filePath, 'utf8')).status, 'confirmed');
    assert.match(fs.readFileSync(created.mdFilePath, 'utf8'), /- Status: `confirmed`/);

    // ensureLocalDraftFlowFiles & buildFlowDraftIssueSpec fail closed on confirmed flows
    const ctx = resolveSafeFlowsContext(repoDir, { createIfMissing: false });
    assert.throws(
      () => ensureLocalDraftFlowFiles({ ctx, flowId: 'core-flow' }),
      (err) => err?.code === 'flow_already_confirmed' && /已确认基线/.test(err.message)
    );
    assert.throws(
      () => buildFlowDraftIssueSpec({ repoSlug: 'acme/alpha', flow: confirmed.flow }),
      /non-draft flow/i
    );

    // confirmBusinessFlowFiles fails closed on invalid JSON or missing file
    const badPath = path.join(repoDir, 'docs', 'flows', 'bad-flow.json');
    fs.writeFileSync(badPath, '{"version":1,"id":"bad-flow","status":"draft"}', 'utf8');
    assert.throws(
      () => confirmBusinessFlowFiles({ localPath: repoDir, flowId: 'bad-flow' }),
      /Invalid business flow/i
    );
    assert.equal(JSON.parse(fs.readFileSync(badPath, 'utf8')).status, 'draft');
    assert.throws(
      () => confirmBusinessFlowFiles({ localPath: repoDir, flowId: 'nonexistent-flow' }),
      /not found/i
    );

    // Symlink escape on .json / .md / docs/flows is rejected fail-closed
    fs.symlinkSync(outsideFile, path.join(repoDir, 'docs', 'flows', 'sym-escape.json'));
    assert.throws(
      () => initBusinessFlowFiles({ localPath: repoDir, flowId: 'sym-escape', force: true }),
      /symlink escapes docs\/flows/i
    );
    fs.symlinkSync(path.join(root, 'dangling.md'), path.join(repoDir, 'docs', 'flows', 'dangling.md'));
    assert.throws(
      () =>
        writeBusinessFlowArtifacts({
          localPath: repoDir,
          flow: createInitialBusinessFlow({ id: 'dangling' }),
        }),
      /symlink escapes docs\/flows/i
    );

    const escapeRepo = path.join(root, 'escape-repo');
    fs.mkdirSync(path.join(escapeRepo, 'docs'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(escapeRepo, 'docs', 'flows'));
    assert.throws(
      () => resolveSafeFlowsContext(escapeRepo, { createIfMissing: true }),
      /symlink escapes repository root/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
