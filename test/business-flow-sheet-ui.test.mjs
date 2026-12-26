import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createUiTestHarness } from './helpers/ui-harness.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { setConversationRepoBinding } from '../src/shared/operations/session.mjs';
import {
  assertSafeFlowId,
  handleConfirmBusinessFlow,
  handleGetBusinessFlowDetail,
  handleGetBusinessFlows,
  handleInitBusinessFlow,
  handleRequestBusinessFlowDraft,
} from '../src/server/actions/business-flows.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'gtd-bf-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeSampleFlow(overrides = {}) {
  return {
    version: 1,
    id: 'checkout',
    title: 'Checkout Flow',
    goal: 'Complete customer payment and order confirmation',
    status: 'confirmed',
    actors: [
      { id: 'customer', label: '客户' },
      { id: 'gateway', label: '支付网关' },
      { id: 'order-svc', label: '订单服务' },
    ],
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
        actor: 'gateway',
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
        actor: 'gateway',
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
        actor: 'order-svc',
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

function makeFakeStateRuntime(repoPaths, { convId = '' } = {}) {
  return {
    resolveCallConversationIdentity: () => ({ convId, identifyNonce: '', identifiedSession: null }),
    resolveLocalPathForRepo: async (_db, _cfg, slug) => ({
      localPath: repoPaths[slug] || '',
      autoDetected: true,
    }),
  };
}

test('AC-1 & AC-3 (server): single-repo reading, symlink/traversal rejection, 4-state receipts, Flow-Impact conflicts, and history', async (t) => {
  const root = makeTempDir('gtd-bf-server-');
  const repoADir = path.join(root, 'repo-a');
  const repoBDir = path.join(root, 'repo-b');
  const secretFile = path.join(root, 'outside-secret.json');
  fs.mkdirSync(repoADir, { recursive: true });
  fs.mkdirSync(repoBDir, { recursive: true });
  fs.writeFileSync(secretFile, '{"secret":"do-not-read"}', 'utf8');

  const dbPath = path.join(root, 'test.db');
  const db = new DispatchDb(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cfg = {
    repos: [
      { id: 'repo:acme/alpha', repo: 'acme/alpha', localPath: repoADir },
      { id: 'repo:acme/beta', repo: 'acme/beta', localPath: repoBDir },
    ],
    subscriptions: [],
  };
  const stateRuntime = makeFakeStateRuntime({ 'acme/alpha': repoADir, 'acme/beta': repoBDir });

  // 1. Empty docs/flows state (must NOT expose initCommand)
  const emptyRes = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: 'acme/alpha' },
    extra: {},
    stateRuntime,
  });
  assert.equal(emptyRes.flowsDirExists, false);
  assert.equal(emptyRes.flows.length, 0);
  assert.equal('initCommand' in emptyRes, false);

  // 2. Initialize git history in repoA (v1 -> v2) and add receipt + invalid json + symlink escape
  const gitA = initGitRepo(repoADir);
  const flowsDirA = path.join(repoADir, 'docs', 'flows');
  fs.mkdirSync(path.join(flowsDirA, 'receipts'), { recursive: true });

  const flowV1 = makeSampleFlow({
    nodes: makeSampleFlow().nodes.slice(0, 2),
    edges: [{ id: 'e_submit_risk', from: 'submit_cart', to: 'risk_check' }],
  });
  fs.writeFileSync(path.join(flowsDirA, 'checkout.json'), `${JSON.stringify(flowV1, null, 2)}\n`, 'utf8');
  gitA(['add', 'docs/flows/checkout.json']);
  gitA(['commit', '-m', 'feat(flow): init checkout (#10)\n\nCloses #5']);

  const flowV2 = makeSampleFlow();
  fs.writeFileSync(path.join(flowsDirA, 'checkout.json'), `${JSON.stringify(flowV2, null, 2)}\n`, 'utf8');
  gitA(['add', 'docs/flows/checkout.json']);
  gitA(['commit', '-m', 'feat(flow): add wait and outcome (#14)\n\nCloses #12']);
  const headSha = gitA(['rev-parse', 'HEAD']);

  // Receipt at HEAD with mixed scenario states -> verified/failed/unverified
  fs.writeFileSync(
    path.join(flowsDirA, 'receipts', 'checkout.json'),
    JSON.stringify({
      version: 1,
      flowId: 'checkout',
      commitSha: headSha,
      scenarios: {
        sc_submit_ok: { status: 'passed', evidence: 'test/checkout.test.mjs:12' },
        sc_risk_pass: { status: 'passed' },
        sc_risk_block: { status: 'failed', message: 'Risk score 95 unexpectedly passed' },
      },
    }),
    'utf8'
  );

  // Invalid flow JSON in same directory must not crash valid flow
  fs.writeFileSync(path.join(flowsDirA, 'broken.json'), '{ invalid json', 'utf8');

  // Symlink escape in docs/flows must be rejected safely
  fs.symlinkSync(secretFile, path.join(flowsDirA, 'escape.json'));

  // SQLite open items: repoA has concurrent Flow-Impact; repoB must NOT leak into repoA
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/alpha',
    repo: 'acme/alpha',
    number: 21,
    kind: 'issue',
    title: 'Update risk score threshold',
    body: '## Flow-Impact\n- flow: checkout | node: risk_check | change: modify | note: raise threshold\n- flow: checkout | edge: e_risk_wait | change: modify | note: score < 85',
    state: 'open',
    stage: 'stage:work',
    priority: 'P1',
    html_url: 'https://github.com/acme/alpha/issues/21',
  });
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/alpha',
    repo: 'acme/alpha',
    number: 22,
    kind: 'pr',
    title: 'Also touch risk_check & add notify',
    body: '## Flow-Impact\n- flow: checkout | node: risk_check | change: modify | note: concurrent edit\n- flow: checkout | node: send_notify | change: add | note: notify customer',
    state: 'open',
    stage: 'stage:judge',
    priority: 'P1',
    html_url: 'https://github.com/acme/alpha/pull/22',
  });
  db.upsertRepoItem({
    scopeKey: 'github.com|default|acme/beta',
    repo: 'acme/beta',
    number: 99,
    kind: 'issue',
    title: 'Cross-repo item should never appear in alpha',
    body: '## Flow-Impact\n- flow: checkout | node: submit_cart | change: remove | note: beta leak',
    state: 'open',
    stage: 'stage:work',
    priority: 'P0',
    html_url: 'https://github.com/acme/beta/issues/99',
  });

  // Working tree modification for Before/After diff
  const workingFlow = makeSampleFlow({
    nodes: [
      { ...flowV2.nodes[0], rules: ['Cart must have >= 1 item', 'Max 50 items per order'] },
      ...flowV2.nodes.slice(1),
    ],
  });
  fs.writeFileSync(path.join(flowsDirA, 'checkout.json'), `${JSON.stringify(workingFlow, null, 2)}\n`, 'utf8');

  const loaded = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: 'acme/alpha' },
    extra: {},
    stateRuntime,
  });

  assert.equal(loaded.flowsDirExists, true);
  assert.equal(loaded.flows.length, 1);
  assert.equal(loaded.invalidFlows.length, 2);
  assert.ok(loaded.invalidFlows.some((x) => x.fileName === 'broken.json'));
  assert.ok(loaded.invalidFlows.some((x) => x.fileName === 'escape.json' && x.errors[0].code === 'unsafe_path'));
  assert.equal(JSON.stringify(loaded).includes('do-not-read'), false);

  const checkout = loaded.flows[0];
  assert.equal(checkout.receiptEvaluation.nodes.submit_cart.status, 'verified');
  assert.equal(checkout.receiptEvaluation.nodes.risk_check.status, 'failed');
  assert.equal(checkout.receiptEvaluation.nodes.await_capture.status, 'unverified');
  assert.equal(checkout.receiptEvaluation.nodes.order_confirmed.status, 'unverified');
  assert.equal(checkout.inFlight.nodes.risk_check.change, 'conflict');
  assert.equal(checkout.inFlight.nodes.risk_check.conflict, true);
  assert.equal(checkout.inFlight.nodes.submit_cart, undefined, 'cross-repo item #99 must not leak');
  assert.equal(checkout.inFlight.virtualAddedNodes.length, 1);
  assert.equal(checkout.inFlight.virtualAddedNodes[0].id, 'send_notify');
  assert.equal(checkout.workingDiff.hasChanges, true);
  assert.equal(checkout.workingDiff.nodes.modified[0].id, 'submit_cart');

  // 3. History detail & security boundaries
  const detail = await handleGetBusinessFlowDetail({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'checkout', limit: 20 },
    extra: {},
    stateRuntime,
  });
  assert.equal(detail.history.totalEntries, 2);
  assert.deepEqual(detail.history.entries[0].prs, [14]);
  assert.deepEqual(detail.history.entries[0].issues, [12]);
  assert.equal(detail.history.entries[0].shortSha, headSha.slice(0, 7));
  assert.equal(detail.history.isShallow, false);

  // Real shallow git clone detection
  const shallowDir = path.join(root, 'repo-a-shallow');
  execFileSync('git', ['clone', '--depth=1', `file://${repoADir}`, shallowDir], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const shallowCfg = {
    repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', localPath: shallowDir }],
    subscriptions: [],
  };
  const shallowRuntime = makeFakeStateRuntime({ 'acme/alpha': shallowDir });
  const shallowDetail = await handleGetBusinessFlowDetail({
    db,
    cfg: shallowCfg,
    args: { repo: 'acme/alpha', flowId: 'checkout', limit: 20 },
    extra: {},
    stateRuntime: shallowRuntime,
  });
  assert.equal(shallowDetail.history.isShallow, true);
  assert.match(shallowDetail.history.shallowNotice || '', /shallow/i);

  // Security negative checks: traversal, symlink escape, unconfigured repo, cross-repo conv binding
  assert.throws(() => assertSafeFlowId('../secret'), /Invalid flow id/);
  assert.throws(() => assertSafeFlowId('a/b'), /Invalid flow id/);
  await assert.rejects(
    () =>
      handleGetBusinessFlowDetail({
        db,
        cfg,
        args: { repo: 'acme/alpha', flowId: 'escape' },
        extra: {},
        stateRuntime,
      }),
    /symlink escapes docs\/flows/
  );
  await assert.rejects(
    () =>
      handleGetBusinessFlows({
        db,
        cfg,
        args: { repo: 'acme/unknown' },
        extra: {},
        stateRuntime,
      }),
    /Repository not configured/
  );

  setConversationRepoBinding(db, 'conv-bound-alpha', 'acme/alpha');
  const boundRuntime = makeFakeStateRuntime(
    { 'acme/alpha': repoADir, 'acme/beta': repoBDir },
    { convId: 'conv-bound-alpha' }
  );
  await assert.rejects(
    () =>
      handleGetBusinessFlows({
        db,
        cfg,
        args: { repo: 'acme/beta' },
        extra: {},
        stateRuntime: boundRuntime,
      }),
    /Cross-repository access denied/
  );

  // Negative check: non-benign git failure (e.g. ENOENT / corrupt index) must surface gitError and NOT fabricate untrackedInHead
  const failingExec = (_bin, gitArgs) => {
    if (gitArgs[0] === 'rev-parse') {
      const err = new Error('spawn git ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    throw new Error('unexpected');
  };
  const gitErrList = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: 'acme/alpha' },
    extra: {},
    stateRuntime,
    execFileSyncFn: failingExec,
  });
  assert.match(gitErrList.gitError || '', /ENOENT/);
  assert.equal(gitErrList.flows[0].gitError, gitErrList.gitError);
  assert.equal(gitErrList.flows[0].workingDiff, null, 'must NOT fabricate untrackedInHead on git error');

  const failingShowExec = (_bin, gitArgs) => {
    if (gitArgs[0] === 'rev-parse') return `${headSha}\n`;
    if (gitArgs[0] === 'show') throw new Error('fatal: index file corrupt');
    throw new Error('unexpected');
  };
  const showErrList = await handleGetBusinessFlows({
    db,
    cfg,
    args: { repo: 'acme/alpha' },
    extra: {},
    stateRuntime,
    execFileSyncFn: failingShowExec,
  });
  assert.match(showErrList.gitError || '', /index file corrupt/);
  assert.equal(showErrList.flows[0].workingDiff, null, 'must NOT fabricate untrackedInHead on git show failure');
});

test('AC-2, AC-3, AC-4 (UI): BusinessFlowSheet renders empty, invalid, full multi-state, filter, Mermaid, history, and shallow clone', async (t) => {
  const copiedTexts = [];
  const harness = createUiTestHarness(t, {
    prefix: 'gtd-bf-ui-',
    navigator: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
        readText: async () => '',
      },
    },
  });

  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';`,
    ],
  });

  const wrap = (node) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, node));

  // Case 1: Empty state renders cold-start form (zero <pre> command box)
  let mode = 'empty';
  let draftStatus = 'draft';
  const openedTasks = [];
  const detailCalls = [];
  const toolCalls = [];
  const mockCallUiTool = async (name, args) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_business_flows') {
      if (mode === 'empty') {
        return {
          ok: true,
          repo: 'acme/alpha',
          localPath: '/tmp/alpha',
          localPathMissing: false,
          flowsDirExists: false,
          currentCommitSha: null,
          flows: [],
          invalidFlows: [],
          hasConflicts: false,
        };
      }
      if (mode === 'unbound') {
        return {
          ok: true,
          repo: 'acme/alpha',
          localPath: '',
          localPathMissing: true,
          flowsDirExists: false,
          currentCommitSha: null,
          flows: [],
          invalidFlows: [],
          hasConflicts: false,
        };
      }
      if (mode === 'invalid') {
        return {
          ok: true,
          repo: 'acme/alpha',
          localPath: '/tmp/alpha',
          localPathMissing: false,
          flowsDirExists: true,
          currentCommitSha: 'abcdef1234567',
          flows: [],
          invalidFlows: [
            {
              flowId: 'broken',
              fileName: 'broken.json',
              errors: [{ code: 'invalid_json', path: '(root)', message: 'Unexpected token' }],
            },
          ],
          hasConflicts: false,
        };
      }
      const baseSample = makeSampleFlow({ status: draftStatus });
      const sample = {
        ...baseSample,
        edges: [
          ...baseSample.edges,
          { id: 'e_risk_override', from: 'risk_check', to: 'order_confirmed', condition: 'manual override' },
        ],
      };
      return {
        ok: true,
        repo: 'acme/alpha',
        localPath: '/tmp/alpha',
        localPathMissing: false,
        flowsDirExists: true,
        currentCommitSha: 'abcdef1234567',
        gitError: 'fatal: simulated git warning',
        hasConflicts: true,
        invalidFlows: [
          {
            flowId: 'bad_flow',
            fileName: 'bad_flow.json',
            errors: [{ code: 'schema_error', path: 'nodes', message: 'Required' }],
          },
        ],
        flows: [
          {
            flow: sample,
            receiptPath: 'receipts/checkout.json',
            receiptError: '',
            receiptEvaluation: {
              flowId: 'checkout',
              status: 'failed',
              isStale: false,
              hasFailed: true,
              currentCommitSha: 'abcdef1234567',
              receiptCommitSha: 'abcdef1234567',
              counts: { verified: 1, failed: 1, stale: 1, unverified: 1, totalNodes: 4 },
              nodes: {
                submit_cart: {
                  nodeId: 'submit_cart',
                  status: 'verified',
                  reason: 'all_scenarios_passed',
                  isStale: false,
                  hasFailed: false,
                  scenarioCount: 1,
                  passedCount: 1,
                  failedCount: 0,
                  unverifiedCount: 0,
                  scenarios: [
                    { id: 'sc_submit_ok', title: 'Valid cart submission', status: 'passed', evidence: 'test/cart.test.mjs:10' },
                  ],
                },
                risk_check: {
                  nodeId: 'risk_check',
                  status: 'failed',
                  reason: 'scenario_failed',
                  isStale: false,
                  hasFailed: true,
                  scenarioCount: 2,
                  passedCount: 1,
                  failedCount: 1,
                  unverifiedCount: 0,
                  scenarios: [
                    { id: 'sc_risk_pass', title: 'Low risk passes', status: 'passed' },
                    { id: 'sc_risk_block', title: 'High risk rejected', status: 'failed', message: 'Expected block' },
                  ],
                },
                await_capture: {
                  nodeId: 'await_capture',
                  status: 'stale',
                  reason: 'commit_mismatch',
                  isStale: true,
                  hasFailed: false,
                  scenarioCount: 1,
                  passedCount: 1,
                  failedCount: 0,
                  unverifiedCount: 0,
                  scenarios: [{ id: 'sc_capture_ok', title: 'Webhook captured', status: 'passed' }],
                },
                order_confirmed: {
                  nodeId: 'order_confirmed',
                  status: 'unverified',
                  reason: 'no_scenarios_bound',
                  isStale: false,
                  hasFailed: false,
                  scenarioCount: 0,
                  passedCount: 0,
                  failedCount: 0,
                  unverifiedCount: 0,
                  scenarios: [],
                },
              },
              nodeList: [],
            },
            workingDiff: {
              flowId: 'checkout',
              hasChanges: true,
              metaChanges: [
                {
                  field: 'actors',
                  before: [{ id: 'customer', label: '客户' }],
                  after: [{ id: 'customer', label: '客户' }, { id: 'risk', label: '风控审核' }],
                },
              ],
              nodes: {
                added: [],
                modified: [
                  {
                    id: 'risk_check',
                    changedFields: ['label', 'actor', 'type', 'description', 'rules', 'scenarios'],
                    before: { ...sample.nodes[1], description: 'Old risk check desc' },
                    after: {
                      ...sample.nodes[1],
                      label: 'Fraud risk screening',
                      actor: 'order-svc',
                      type: 'action',
                      description: 'New risk check desc',
                      rules: ['Score < 85 passes'],
                    },
                    ruleChanges: { added: ['Score < 85 passes'], removed: ['Score < 80 passes'] },
                    scenarioChanges: {
                      added: [
                        {
                          id: 'sc_risk_vip',
                          title: 'VIP fast pass',
                          given: 'VIP tier',
                          when: 'Score checked',
                          then: 'Auto approved',
                        },
                      ],
                      modified: [
                        {
                          id: 'sc_risk_pass',
                          before: sample.nodes[1].scenarios[0],
                          after: { ...sample.nodes[1].scenarios[0], then: 'Proceeds immediately' },
                        },
                      ],
                      removed: [sample.nodes[1].scenarios[1]],
                    },
                  },
                ],
                removed: [],
              },
              edges: { added: [], modified: [], removed: [] },
              counts: { nodesAdded: 0, nodesModified: 1, nodesRemoved: 0, edgesAdded: 0, edgesModified: 0, edgesRemoved: 0 },
              summary: '+0 ~1 -0 nodes | +0 ~0 -0 edges',
            },
            inFlight: {
              hasInFlight: true,
              hasConflicts: true,
              counts: { add: 1, modify: 1, remove: 1, conflict: 1 },
              nodes: {
                risk_check: {
                  change: 'conflict',
                  conflict: true,
                  sources: ['issue#21', 'pr#22'],
                  items: [
                    { sourceKey: 'issue#21', kind: 'issue', number: 21, title: 'Raise threshold', change: 'modify', note: 'score < 85' },
                    { sourceKey: 'pr#22', kind: 'pr', number: 22, title: 'Risk refactor', change: 'modify', note: 'concurrent' },
                  ],
                },
                await_capture: {
                  change: 'modify',
                  conflict: false,
                  sources: ['issue#23'],
                  items: [{ sourceKey: 'issue#23', kind: 'issue', number: 23, title: 'Webhook retry', change: 'modify', note: 'backoff' }],
                },
                order_confirmed: {
                  change: 'remove',
                  conflict: false,
                  sources: ['issue#24'],
                  items: [{ sourceKey: 'issue#24', kind: 'issue', number: 24, title: 'Merge confirmation', change: 'remove', note: 'legacy' }],
                },
              },
              edges: {
                e_risk_override: {
                  change: 'add',
                  conflict: false,
                  sources: ['pr#22'],
                  items: [{ sourceKey: 'pr#22', kind: 'pr', number: 22, title: 'Add fast path', change: 'add', note: 'new edge' }],
                },
                e_risk_wait: {
                  change: 'modify',
                  conflict: false,
                  sources: ['issue#21'],
                  items: [{ sourceKey: 'issue#21', kind: 'issue', number: 21, title: 'Raise threshold', change: 'modify', note: 'edge' }],
                },
                e_wait_done: {
                  change: 'remove',
                  conflict: false,
                  sources: ['issue#24'],
                  items: [{ sourceKey: 'issue#24', kind: 'issue', number: 24, title: 'Remove legacy edge', change: 'remove', note: 'drop' }],
                },
              },
              virtualAddedNodes: [
                {
                  id: 'send_notify',
                  change: 'add',
                  conflict: false,
                  note: 'Notify customer via email',
                  items: [{ sourceKey: 'pr#22', kind: 'pr', number: 22, title: 'Long virtual node title that must wrap cleanly inside 360px mobile drawer without overflow', change: 'add', note: 'notify' }],
                },
              ],
              relatedItems: [],
            },
            mermaid: 'flowchart TD\n  submit_cart["Submit cart"]\n  risk_check{"Fraud risk check"}',
          },
        ],
      };
    }
    if (name === 'ui_get_business_flow_detail') {
      detailCalls.push(args);
      return {
        ok: true,
        repo: 'acme/alpha',
        flowId: args.flowId,
        currentCommitSha: 'abcdef1234567',
        detail: null,
        validationErrors: [],
        history: {
          ok: true,
          flowId: args.flowId,
          filePath: 'docs/flows/checkout.json',
          existsOnDisk: true,
          isShallow: true,
          shallowNotice: 'Shallow git clone detected',
          totalEntries: 2,
          truncatedByLimit: false,
          entries: [
            {
              commitSha: '11111112222222',
              shortSha: '1111111',
              committedAt: '2026-12-24T05:00:00Z',
              author: 'Alice',
              authorEmail: 'alice@example.com',
              subject: 'feat(flow): adjust risk edge (#14)',
              prs: [14],
              issues: [12],
              filePath: 'docs/flows/checkout.json',
              diff: {
                flowId: 'checkout',
                hasChanges: true,
                metaChanges: [],
                nodes: {
                  added: [],
                  modified: [
                    {
                      id: 'risk_check',
                      changedFields: ['label', 'actor', 'description', 'rules', 'scenarios'],
                      before: { ...makeSampleFlow().nodes[1], description: 'Old desc' },
                      after: {
                        ...makeSampleFlow().nodes[1],
                        label: 'Fraud risk v2',
                        actor: 'order-svc',
                        description: 'Updated desc',
                      },
                      ruleChanges: { added: ['Score < 80 passes'], removed: ['Score < 70 passes'] },
                      scenarioChanges: {
                        added: [
                          {
                            id: 'sc_hist_add',
                            title: 'Added hist scenario',
                            given: 'Amount < 10',
                            when: 'Checked',
                            then: 'Pass fast',
                          },
                        ],
                        modified: [],
                        removed: [],
                      },
                    },
                  ],
                  removed: [],
                },
                edges: {
                  added: [{ id: 'e_risk_wait', after: { id: 'e_risk_wait', from: 'risk_check', to: 'await_capture', condition: 'score < 80' } }],
                  modified: [],
                  removed: [],
                },
                counts: { nodesAdded: 0, nodesModified: 1, nodesRemoved: 0, edgesAdded: 1, edgesModified: 0, edgesRemoved: 0 },
                summary: '+0 ~1 -0 nodes | +1 ~0 -0 edges',
              },
            },
            {
              commitSha: '0000000aaaaaaa',
              shortSha: '0000000',
              committedAt: '2026-12-23T04:00:00Z',
              author: 'Bob',
              authorEmail: 'bob@example.com',
              subject: 'feat(flow): init checkout (#10)',
              prs: [10],
              issues: [5],
              filePath: 'docs/flows/checkout.json',
              diff: {
                flowId: 'checkout',
                hasChanges: true,
                metaChanges: [],
                nodes: { added: [{ id: 'submit_cart', after: makeSampleFlow().nodes[0] }], modified: [], removed: [] },
                edges: { added: [], modified: [], removed: [] },
                counts: { nodesAdded: 1, nodesModified: 0, nodesRemoved: 0, edgesAdded: 0, edgesModified: 0, edgesRemoved: 0 },
                summary: '+1 ~0 -0 nodes | +0 ~0 -0 edges',
              },
            },
          ],
        },
      };
    }
    if (name === 'ui_confirm_business_flow') {
      draftStatus = 'confirmed';
      mode = 'full';
      return {
        ...(await mockCallUiTool('ui_get_business_flows', args)),
        confirmedFlowId: args.flowId,
      };
    }
    throw new Error(`Unexpected tool ${name}`);
  };

  const mounted = await harness.mount(
    (props) => wrap(ui.createElement(ui.BusinessFlowSheet, props)),
    {
      open: true,
      onOpenChange: () => {},
      repo: 'acme/alpha',
      callUiTool: mockCallUiTool,
      onOpenTask: (r, num) => openedTasks.push({ repo: r, number: num }),
    },
    { ui }
  );
  const settleAsync = async () => {
    await new Promise((r) => setTimeout(r, 10));
    mounted.settle();
  };
  await settleAsync();

  // Verify empty state renders cold-start form (zero <pre> command box and zero 复制 flow init 命令)
  const emptyText = mounted.textOf();
  assert.match(emptyText, /暂无业务流程地图/);
  assert.match(emptyText, /一键创建并请 Control 起草/);
  assert.match(emptyText, /仅创建空白草案/);
  assert.equal(emptyText.includes('复制 flow init 命令'), false);
  assert.equal(emptyText.includes('npx github-task-dispatch'), false, 'must never show fake npx package');
  assert.equal(mounted.findAll((n) => n.tag === 'pre').length, 0, 'empty state must not render <pre> terminal command box');

  // Case 1b: Unbound localPath disables create buttons and guides user to Settings
  mode = 'unbound';
  const refreshBtn = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '刷新业务地图'
  )[0];
  mounted.clickElement(refreshBtn);
  await settleAsync();
  const unboundText = mounted.textOf();
  assert.match(unboundText, /尚未绑定本地仓库目录/);
  const disabledDraftBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('一键创建并请 Control 起草')
  )[0];
  const disabledInitBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('仅创建空白草案')
  )[0];
  assert.equal(Boolean(disabledDraftBtn?.props?.disabled), true);
  assert.equal(Boolean(disabledInitBtn?.props?.disabled), true);

  // Case 2: Invalid JSON state
  mode = 'invalid';
  mounted.clickElement(refreshBtn);
  await settleAsync();
  const invalidText = mounted.textOf();
  assert.match(invalidText, /发现 1 个流程 JSON 校验失败/);
  assert.match(invalidText, /broken\.json/);
  assert.match(invalidText, /Unexpected token/);

  // Case 3: Full-loaded multi-state, draft confirm baseline, actors Diff, and 4-color highlights
  mode = 'full';
  mounted.clickElement(refreshBtn);
  await settleAsync();
  const fullText = mounted.textOf();
  assert.match(fullText, /Checkout Flow/);
  assert.match(fullText, /草稿/);
  assert.match(fullText, /确认基线/);
  assert.match(fullText, /客户 \(customer\)/);
  assert.match(fullText, /风控审核 \(risk\)/);
  assert.equal(fullText.includes('[object Object]'), false, 'actors diff must never render [object Object]');

  // Confirm baseline promotes draft -> confirmed and hides 确认基线 button
  const confirmBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('确认基线')
  )[0];
  assert.ok(confirmBtn);
  mounted.clickElement(confirmBtn);
  await settleAsync();
  assert.ok(toolCalls.some((c) => c.name === 'ui_confirm_business_flow' && c.args.flowId === 'checkout'));
  const confirmedText = mounted.textOf();
  assert.match(confirmedText, /已确认/);
  assert.equal(
    mounted.findAll((n) => n.tag === 'button' && mounted.textOf(n).includes('确认基线')).length,
    0,
    '确认基线 button must hide once confirmed'
  );
  assert.ok(
    mounted.findAll((n) => n.tag === 'button' && n.props['aria-label'] === '新增业务线').length === 1,
    'top bar must provide + 新增业务线 trigger when flows exist'
  );
  // Order assertion for step cards
  const stepTriggers = mounted
    .findAll((n) => n.tag === 'button' && /^[1-4]/.test(mounted.textOf(n)))
    .map((n) => mounted.textOf(n));
  assert.equal(stepTriggers.length >= 4, true);
  assert.ok(stepTriggers[0].includes('Submit cart'));
  assert.ok(stepTriggers[1].includes('Fraud risk check'));
  assert.ok(stepTriggers[2].includes('Wait for capture webhook'));
  assert.ok(stepTriggers[3].includes('Order confirmed'));
  // 4 receipt states + 4 in-flight labels + actor + branch condition
  assert.match(fullText, /已验证/);
  assert.match(fullText, /验真失败/);
  assert.match(fullText, /已过期/);
  assert.match(fullText, /未验证/);
  assert.match(fullText, /冲突/);
  assert.match(fullText, /修改/);
  assert.match(fullText, /下线/);
  assert.match(fullText, /新增（规划中节点）/);
  assert.match(fullText, /条件: score < 80/);
  assert.match(fullText, /Before \/ After 路径差异/);
  assert.match(fullText, /Git 状态读取异常/);
  assert.match(fullText, /VIP fast pass/);
  assert.match(fullText, /名称:/);
  assert.match(fullText, /角色:/);
  assert.match(fullText, /说明:/);

  // Verify semantic 4-color edge chip classes (add=emerald-dashed, modify=amber, remove=red-dashed)
  const edgeAddChip = mounted.findAll(
    (n) => n.tag === 'span' && mounted.textOf(n).includes('manual override') && mounted.textOf(n).includes('新增')
  )[0];
  assert.ok(edgeAddChip && String(edgeAddChip.props.className || '').includes('border-emerald-500/60'));
  const edgeModifyChip = mounted.findAll(
    (n) => n.tag === 'span' && mounted.textOf(n).includes('score < 80') && mounted.textOf(n).includes('修改')
  )[0];
  assert.ok(edgeModifyChip && String(edgeModifyChip.props.className || '').includes('border-amber-500/55'));
  const edgeRemoveChip = mounted.findAll(
    (n) => n.tag === 'span' && mounted.textOf(n).includes('captured') && mounted.textOf(n).includes('下线')
  )[0];
  assert.ok(edgeRemoveChip && String(edgeRemoveChip.props.className || '').includes('border-red-500/60'));

  // Verify virtualAddedNodes button has wrapping classes for 360px narrow screen
  const virtualBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('Long virtual node title')
  )[0];
  assert.ok(virtualBtn);
  assert.match(String(virtualBtn.props.className || ''), /whitespace-normal/);
  assert.match(String(virtualBtn.props.className || ''), /max-w-full/);

  // Filter toggle: 只看在途/差异 hides Submit cart (unaffected) and keeps Fraud risk check (conflict) WITH original step #2
  const filterSwitch = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '只看在途/差异'
  )[0];
  assert.ok(filterSwitch);
  mounted.clickElement(filterSwitch);
  await settleAsync();
  const filteredText = mounted.textOf();
  assert.equal(filteredText.includes('Submit cart'), false, 'baseline node must be hidden when 只看在途/差异 is active');
  assert.match(filteredText, /Fraud risk check/);
  const filteredRiskBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('Fraud risk check')
  )[0];
  assert.ok(filteredRiskBtn);
  assert.ok(
    mounted.textOf(filteredRiskBtn).startsWith('2'),
    `filtered step card must preserve original step number 2, got: ${mounted.textOf(filteredRiskBtn)}`
  );
  // Toggle back off (re-query element after re-render so updated onClick closure is used)
  const filterSwitchOff = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '只看在途/差异'
  )[0];
  mounted.clickElement(filterSwitchOff);
  await settleAsync();
  assert.match(mounted.textOf(), /Submit cart/);

  // Click node card #2 (Fraud risk check) to expand rules, 假如/当/那么 examples, and linked Issue/PR button
  const riskTrigger = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).startsWith('2') && mounted.textOf(n).includes('Fraud risk check')
  )[0];
  assert.ok(riskTrigger);
  mounted.clickElement(riskTrigger);
  await settleAsync();
  const expandedText = mounted.textOf();
  assert.match(expandedText, /Score < 80 passes/);
  assert.match(expandedText, /假如：/);
  assert.match(expandedText, /当：/);
  assert.match(expandedText, /那么：/);
  assert.match(expandedText, /Expected block/);
  assert.match(expandedText, /工作区 Before \/ After 差异/);
  assert.match(expandedText, /Fraud risk screening/);
  assert.match(expandedText, /VIP fast pass/);
  const issue21Btn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('Issue #21')
  )[0];
  assert.ok(issue21Btn);
  mounted.clickElement(issue21Btn);
  assert.deepEqual(openedTasks[0], { repo: 'acme/alpha', number: 21 });

  // Mermaid preview & copy
  const mermaidPreviewBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('Mermaid 预览')
  )[0];
  mounted.clickElement(mermaidPreviewBtn);
  await settleAsync();
  assert.match(mounted.textOf(), /flowchart TD/);
  const copyMermaidBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('复制 Mermaid')
  )[0];
  mounted.clickElement(copyMermaidBtn);
  await settleAsync();
  assert.ok(copiedTexts.some((t) => t.startsWith('flowchart TD')));

  // Case 4: Switch to 变更历史 Tab -> shallow notice + reverse-chronological commits + clickable PR #14 + node filter
  const historyTabBtn = mounted.findAll(
    (n) => n.tag === 'button' && n.props['data-value'] === 'history'
  )[0];
  assert.ok(historyTabBtn);
  mounted.clickElement(historyTabBtn);
  await settleAsync();
  assert.equal(detailCalls.length, 1);

  const histText = mounted.textOf();
  assert.match(histText, /浅克隆历史可能不完整/);
  assert.match(histText, /git fetch --unshallow/);
  const idxNew = histText.indexOf('1111111');
  const idxOld = histText.indexOf('0000000');
  assert.ok(idxNew >= 0 && idxNew < idxOld, 'history must be reverse-chronological');
  assert.match(histText, /\+ 规则: Score < 80 passes/);
  assert.match(histText, /Added hist scenario/);
  assert.match(histText, /Updated desc/);
  const pr14Btn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('PR #14')
  )[0];
  assert.ok(pr14Btn);
  mounted.clickElement(pr14Btn);
  assert.deepEqual(openedTasks[1], { repo: 'acme/alpha', number: 14 });

  // Node filter in history tab narrows down to risk_check (hiding 0000000 init commit)
  const submitFilterOption = mounted.findAll(
    (n) => n.tag === 'button' && n.props['data-value'] === 'risk_check'
  )[0];
  assert.ok(submitFilterOption);
  mounted.clickElement(submitFilterOption);
  await settleAsync();
  const filteredHistText = mounted.textOf();
  assert.match(filteredHistText, /1111111/);
  assert.equal(filteredHistText.includes('0000000'), false);
});

test('AC-4 & AC-5 (UI): AppHeader trigger, dark-mode/narrow-360px classes, 5 MCP tools, and zero U+00B7 in dist/app.html', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-bf-hdr-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { AppHeader } from '@/components/AppHeader';`,
    ],
  });

  let opened = 0;
  const mounted = await harness.mount(
    (props) => ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.AppHeader, props)),
    {
      state: {
        version: '1.0.0',
        config: { dispatchEnabled: true, repos: [{ repo: 'acme/alpha' }] },
        toolchain: {
          gh: { bin: 'gh', found: true },
          git: { bin: 'git', found: true },
          agentapi: { bin: '', found: false },
        },
        sidecar: { running: true, pid: 123, lastTickAt: 0 },
        auth: { ok: true, login: 'alice', error: '' },
        syncStates: {},
      },
      activeRepo: 'acme/alpha',
      activeSubs: [{ id: 's1', repo: 'acme/alpha', unit: 'Worker-A', role: 'worker', enabled: true, rules: { allLabels: ['stage:work'], anyLabels: [], excludeLabels: [], wakeAgentIds: [], watchMentions: [], itemKinds: ['issue'], matchAllOpen: false, allowSelfWakeMarkers: false, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [] }, poolMembers: [] }],
      busyMsg: '',
      alertCount: 0,
      onOpenSettings: () => {},
      onToggleDispatch: () => {},
      onSyncNow: () => {},
      onOpenActivity: () => {},
      onOpenBusinessFlow: () => { opened += 1; },
    },
    { ui }
  );

  const flowBtn = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '业务地图'
  )[0];
  assert.ok(flowBtn, 'AppHeader must render 业务地图 icon button');
  mounted.clickElement(flowBtn);
  assert.equal(opened, 1);

  const sheetSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/components/BusinessFlowSheet.tsx'), 'utf8');
  const createPanelSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/components/BusinessFlowCreatePanel.tsx'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/ui/components/BusinessFlowStepCard.tsx'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'src/server/actions/business-flows.mjs'), 'utf8');
  assert.match(sheetSrc, /\[overflow-wrap:anywhere\]/);
  assert.match(createPanelSrc, /\[overflow-wrap:anywhere\]/);
  assert.match(cardSrc, /\[overflow-wrap:anywhere\]/);
  assert.match(cardSrc, /dark:bg-/);
  assert.equal(sheetSrc.includes('npx github-task-dispatch'), false, 'BusinessFlowSheet must not hardcode fake npx package');
  assert.equal(serverSrc.includes('npx github-task-dispatch'), false, 'business-flows.mjs must not hardcode fake npx package');
  assert.equal(sheetSrc.includes('formatInitCommand'), false, 'must remove formatInitCommand');
  assert.equal(sheetSrc.includes('initCommand'), false, 'must remove initCommand');
  assert.equal(sheetSrc.includes('复制 flow init 命令'), false, 'must remove 复制 flow init 命令');
  assert.equal(serverSrc.includes('formatInitCommand'), false, 'server must remove formatInitCommand');
  assert.equal(serverSrc.includes('initCommand'), false, 'server must remove initCommand');

  const distHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist/app.html'), 'utf8');
  assert.equal(distHtml.includes('\u00b7'), false);
  assert.equal(distHtml.includes('formatInitCommand'), false);
  assert.match(distHtml, /\[data-theme=dark\]/);
  assert.match(distHtml, /ui_get_business_flows/);
  assert.match(distHtml, /ui_get_business_flow_detail/);
  assert.match(distHtml, /ui_init_business_flow/);
  assert.match(distHtml, /ui_confirm_business_flow/);
  assert.match(distHtml, /ui_request_business_flow_draft/);
  assert.match(distHtml, /\\u4e1a\\u52a1\\u5730\\u56fe/i);
});

test('AC-1 (UI): switching repo discards in-flight detail response to prevent cross-repo cache contamination', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-bf-race-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';`,
    ],
  });

  let resolveAlphaDetail;
  const alphaDetailPromise = new Promise((resolve) => {
    resolveAlphaDetail = resolve;
  });

  const makeListPayload = (repo) => ({
    ok: true,
    repo,
    localPath: `/tmp/${repo}`,
    localPathMissing: false,
    flowsDirExists: true,
    currentCommitSha: 'abcdef1234567',
    hasConflicts: false,
    invalidFlows: [],
    flows: [
      {
        flow: makeSampleFlow(),
        receiptPath: '',
        receiptError: '',
        receiptEvaluation: {
          flowId: 'checkout',
          status: 'unverified',
          isStale: false,
          hasFailed: false,
          currentCommitSha: 'abcdef1234567',
          receiptCommitSha: null,
          counts: { verified: 0, failed: 0, stale: 0, unverified: 4, totalNodes: 4 },
          nodes: {},
          nodeList: [],
        },
        workingDiff: null,
        inFlight: {
          hasInFlight: false,
          hasConflicts: false,
          counts: { add: 0, modify: 0, remove: 0, conflict: 0 },
          nodes: {},
          edges: {},
          virtualAddedNodes: [],
          relatedItems: [],
        },
        mermaid: 'flowchart TD\n  submit_cart["Submit cart"]',
      },
    ],
  });

  const callUiTool = async (name, args) => {
    if (name === 'ui_get_business_flows') {
      return makeListPayload(args.repo);
    }
    if (name === 'ui_get_business_flow_detail') {
      if (args.repo === 'acme/alpha') {
        return alphaDetailPromise;
      }
      return {
        ok: true,
        repo: 'acme/beta',
        flowId: args.flowId,
        currentCommitSha: 'bbbbbbb',
        detail: null,
        validationErrors: [],
        history: {
          ok: true,
          flowId: args.flowId,
          filePath: 'docs/flows/checkout.json',
          existsOnDisk: true,
          isShallow: false,
          totalEntries: 1,
          truncatedByLimit: false,
          entries: [
            {
              commitSha: 'bbbbbbb1111111',
              shortSha: 'bbbbbbb',
              committedAt: '2026-12-24T06:00:00Z',
              author: 'Beta Author',
              authorEmail: 'beta@example.com',
              subject: 'BETA_ONLY_COMMIT (#88)',
              prs: [88],
              issues: [],
              filePath: 'docs/flows/checkout.json',
              diff: null,
            },
          ],
        },
      };
    }
    if (name === 'ui_confirm_business_flow') {
      draftStatus = 'confirmed';
      mode = 'full';
      return {
        ...(await mockCallUiTool('ui_get_business_flows', args)),
        confirmedFlowId: args.flowId,
      };
    }
    throw new Error(`Unexpected tool ${name}`);
  };

  const mounted = await harness.mount(
    (props) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BusinessFlowSheet, {
            open: true,
            onOpenChange: () => {},
            repo: props.repo,
            callUiTool,
          })
        )
      ),
    { repo: 'acme/alpha' },
    { ui }
  );
  const settleAsync = async () => {
    await new Promise((r) => setTimeout(r, 10));
    mounted.settle();
  };
  await settleAsync();

  // Switch to history tab on alpha -> detail request for alpha is now pending
  const historyTabBtn = mounted.findAll(
    (n) => n.tag === 'button' && n.props['data-value'] === 'history'
  )[0];
  mounted.clickElement(historyTabBtn);
  await settleAsync();

  // Switch repo to beta while alpha detail is still in-flight
  mounted.update({ repo: 'acme/beta' });
  await settleAsync();

  // Resolve delayed alpha detail AFTER repo already switched to beta
  resolveAlphaDetail({
    ok: true,
    repo: 'acme/alpha',
    flowId: 'checkout',
    currentCommitSha: 'aaaaaaa',
    detail: null,
    validationErrors: [],
    history: {
      ok: true,
      flowId: 'checkout',
      filePath: 'docs/flows/checkout.json',
      existsOnDisk: true,
      isShallow: false,
      totalEntries: 1,
      truncatedByLimit: false,
      entries: [
        {
          commitSha: 'aaaaaaa9999999',
          shortSha: 'aaaaaaa',
          committedAt: '2026-12-24T05:00:00Z',
          author: 'Alpha Author',
          authorEmail: 'alpha@example.com',
          subject: 'ALPHA_LEAKED_COMMIT (#77)',
          prs: [77],
          issues: [],
          filePath: 'docs/flows/checkout.json',
          diff: null,
        },
      ],
    },
  });
  await settleAsync();

  const betaText = mounted.textOf();
  assert.match(betaText, /BETA_ONLY_COMMIT/);
  assert.equal(betaText.includes('ALPHA_LEAKED_COMMIT'), false, 'stale alpha detail must never contaminate beta');
});

test('AC-2 & AC-3 (server): ui_init_business_flow, ui_confirm_business_flow, and ui_request_business_flow_draft', async (t) => {
  const root = makeTempDir('gtd-bf-coldstart-');
  const repoDir = path.join(root, 'repo-alpha');
  fs.mkdirSync(repoDir, { recursive: true });
  const git = initGitRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# alpha\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-m', 'chore: init']);

  const db = new DispatchDb(path.join(root, 'test.db'));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cfg = {
    repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', localPath: repoDir }],
    githubAccounts: [],
    subscriptions: [],
  };
  const stateRuntime = makeFakeStateRuntime({ 'acme/alpha': repoDir });

  // 1. ui_init_business_flow creates draft .json + .md and refuses overwrite without force
  const initRes = await handleInitBusinessFlow({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'core-flow', title: '核心业务流', goal: '打通闭环' },
    extra: {},
    stateRuntime,
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.createdFlowId, 'core-flow');
  assert.equal(initRes.flows.length, 1);
  assert.equal(initRes.flows[0].flow.status, 'draft');
  assert.ok(fs.existsSync(path.join(repoDir, 'docs', 'flows', 'core-flow.json')));
  assert.ok(fs.existsSync(path.join(repoDir, 'docs', 'flows', 'core-flow.md')));

  await assert.rejects(
    () =>
      handleInitBusinessFlow({
        db,
        cfg,
        args: { repo: 'acme/alpha', flowId: 'core-flow' },
        extra: {},
        stateRuntime,
      }),
    /already exists/i
  );

  // 2. ui_confirm_business_flow validates fail-closed and promotes draft -> confirmed
  fs.writeFileSync(path.join(repoDir, 'docs', 'flows', 'broken-draft.json'), '{"version":1,"id":"broken-draft"}', 'utf8');
  await assert.rejects(
    () =>
      handleConfirmBusinessFlow({
        db,
        cfg,
        args: { repo: 'acme/alpha', flowId: 'broken-draft' },
        extra: {},
        stateRuntime,
      }),
    /Invalid business flow/i
  );
  fs.rmSync(path.join(repoDir, 'docs', 'flows', 'broken-draft.json'));

  const confirmRes = await handleConfirmBusinessFlow({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'core-flow' },
    extra: {},
    stateRuntime,
  });
  assert.equal(confirmRes.ok, true);
  assert.equal(confirmRes.confirmedFlowId, 'core-flow');
  assert.equal(confirmRes.flow.status, 'confirmed');
  assert.equal(confirmRes.flows.find((f) => f.flow.id === 'core-flow').flow.status, 'confirmed');
  assert.match(fs.readFileSync(path.join(repoDir, 'docs', 'flows', 'core-flow.md'), 'utf8'), /- Status: `confirmed`/);

  // 3. ui_request_business_flow_draft: auth failure creates local draft honestly and returns ok:false without faking Issue
  const badAcctCfg = {
    repos: [{ id: 'repo:acme/alpha', repo: 'acme/alpha', localPath: repoDir, githubAccountId: 'missing-acct' }],
    githubAccounts: [],
    subscriptions: [],
  };
  const authFailRes = await handleRequestBusinessFlowDraft({
    db,
    cfg: badAcctCfg,
    args: { repo: 'acme/alpha', flowId: 'refund-flow', title: '退款流程' },
    extra: {},
    stateRuntime,
  });
  assert.equal(authFailRes.ok, false);
  assert.equal(authFailRes.localDraftCreated, true);
  assert.equal(authFailRes.issueCreated, false);
  assert.equal(authFailRes.errorCode, 'github_account_auth_failed');
  assert.ok(authFailRes.flows.some((f) => f.flow.id === 'refund-flow'));
  assert.ok(fs.existsSync(path.join(repoDir, 'docs', 'flows', 'refund-flow.json')));

  // 4. ui_request_business_flow_draft: happy path uses arg-array runGh (no shell concat) to create stage:spec Issue
  const ghCalls = [];
  const mockExecFn = async (_bin, ghArgs) => {
    ghCalls.push(ghArgs);
    if (ghArgs[0] === 'api' && !ghArgs.includes('POST')) {
      return { stdout: '[]', stderr: '' };
    }
    if (ghArgs[0] === 'api' && ghArgs.includes('POST')) {
      return {
        stdout: JSON.stringify({
          number: 301,
          title: 'spec(flows): 起草业务地图 退款流程 (refund-flow)',
          html_url: 'https://github.com/acme/alpha/issues/301',
          state: 'open',
          labels: [{ name: 'stage:spec' }],
        }),
        stderr: '',
      };
    }
    throw new Error(`Unexpected gh call: ${ghArgs.join(' ')}`);
  };
  const okDraftRes = await handleRequestBusinessFlowDraft({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'refund-flow', title: '退款流程' },
    extra: {},
    stateRuntime,
    execFn: mockExecFn,
  });
  assert.equal(okDraftRes.ok, true);
  assert.equal(okDraftRes.localDraftCreated, false);
  assert.equal(okDraftRes.localDraftExisted, true);
  assert.equal(okDraftRes.issueCreated, true);
  assert.equal(okDraftRes.issue.number, 301);
  const postCall = ghCalls.find((c) => c.includes('POST'));
  assert.ok(postCall);
  assert.ok(postCall.includes('labels[]=stage:spec'));
  const bodyArg = postCall.find((a) => a.startsWith('body=')) || '';
  assert.match(bodyArg, /Spec-Rev: r1/);
  assert.match(bodyArg, /## Flow-Impact/);
  assert.match(bodyArg, /flow: refund-flow/);
  assert.match(bodyArg, /假如 \/ 当 \/ 那么/);
  const cachedCreated = db.getRepoItem('github.com|default|acme/alpha', 301);
  assert.ok(cachedCreated && cachedCreated.updated_at_ms > 0, 'upserted draft issue must populate updated_at_ms');
  assert.ok(cachedCreated && cachedCreated.updated_at_iso.length > 0, 'upserted draft issue must populate updated_at_iso');

  // 5. Duplicate open draft Issue for same flowId fails closed cleanly
  const dupRes = await handleRequestBusinessFlowDraft({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'refund-flow' },
    extra: {},
    stateRuntime,
    execFn: mockExecFn,
  });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.errorCode, 'duplicate_draft_issue');
  assert.equal(dupRes.issueCreated, false);
  assert.equal(dupRes.existingIssue.number, 301);

  // 6. Calling ui_request_business_flow_draft on an already confirmed flow fails closed without calling gh
  let confirmedGhCalled = false;
  const confirmedDraftRes = await handleRequestBusinessFlowDraft({
    db,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'core-flow' },
    extra: {},
    stateRuntime,
    execFn: async () => {
      confirmedGhCalled = true;
      throw new Error('should not call gh');
    },
  });
  assert.equal(confirmedDraftRes.ok, false);
  assert.equal(confirmedDraftRes.errorCode, 'flow_already_confirmed');
  assert.equal(confirmedDraftRes.localDraftCreated, false);
  assert.equal(confirmedDraftRes.localDraftExisted, false);
  assert.equal(confirmedDraftRes.issueCreated, false);
  assert.match(confirmedDraftRes.error || '', /已确认基线/);
  assert.equal(confirmedGhCalled, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(repoDir, 'docs', 'flows', 'core-flow.json'), 'utf8')).status,
    'confirmed'
  );

  // 7. Remote deduplication with EMPTY local DB catches open issue that moved to stage:work (no stage:spec label)
  // and paginates beyond page 1 when page 1 has 100 items
  const emptyDb = new DispatchDb(path.join(root, 'empty-dedup.db'));
  t.after(() => emptyDb.close());

  const workStageQueries = [];
  const workStageRes = await handleRequestBusinessFlowDraft({
    db: emptyDb,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'refund-flow' },
    extra: {},
    stateRuntime,
    execFn: async (_bin, ghArgs) => {
      workStageQueries.push(ghArgs);
      if (ghArgs[0] === 'api' && !ghArgs.includes('POST')) {
        return {
          stdout: JSON.stringify([
            {
              number: 405,
              title: 'spec(flows): 起草业务地图 退款流程 (refund-flow)',
              body: 'Spec-Rev: r1\n<!-- gtd:flow-draft:refund-flow -->',
              html_url: 'https://github.com/acme/alpha/issues/405',
              state: 'open',
              labels: [{ name: 'stage:work' }],
            },
          ]),
          stderr: '',
        };
      }
      throw new Error(`Must not POST duplicate issue: ${ghArgs.join(' ')}`);
    },
  });
  assert.equal(workStageRes.ok, false);
  assert.equal(workStageRes.errorCode, 'duplicate_draft_issue');
  assert.equal(workStageRes.existingIssue.number, 405);
  assert.equal(
    workStageQueries.some((q) => q.join(' ').includes('labels=stage:spec')),
    false,
    'remote dedup query must NOT restrict labels=stage:spec'
  );
  assert.equal(
    workStageQueries.some((q) => q.includes('POST')),
    false,
    'must NOT POST new issue when remote stage:work draft exists'
  );

  const page1Items = Array.from({ length: 100 }, (_, idx) => ({
    number: 1000 + idx,
    title: `Unrelated #${idx}`,
    body: 'normal item',
    state: 'open',
    labels: [{ name: idx % 2 === 0 ? 'stage:work' : 'stage:judge' }],
    ...(idx % 3 === 0 ? { pull_request: { url: 'https://api.github.com/repos/acme/alpha/pulls/1' } } : {}),
  }));
  const pagedQueries = [];
  const pagedRes = await handleRequestBusinessFlowDraft({
    db: emptyDb,
    cfg,
    args: { repo: 'acme/alpha', flowId: 'refund-flow' },
    extra: {},
    stateRuntime,
    execFn: async (_bin, ghArgs) => {
      pagedQueries.push(ghArgs);
      const endpoint = ghArgs[1] || '';
      if (!ghArgs.includes('POST') && !endpoint.includes('page=2')) {
        return { stdout: JSON.stringify(page1Items), stderr: '' };
      }
      if (!ghArgs.includes('POST') && endpoint.includes('page=2')) {
        return {
          stdout: JSON.stringify([
            {
              number: 502,
              title: 'spec(flows): 起草业务地图 退款流程 (refund-flow)',
              body: 'Spec-Rev: r1\n<!-- gtd:flow-draft:refund-flow -->',
              html_url: 'https://github.com/acme/alpha/issues/502',
              state: 'open',
              labels: [{ name: 'stage:judge' }],
            },
          ]),
          stderr: '',
        };
      }
      throw new Error(`Unexpected gh call: ${ghArgs.join(' ')}`);
    },
  });
  assert.equal(pagedRes.ok, false);
  assert.equal(pagedRes.errorCode, 'duplicate_draft_issue');
  assert.equal(pagedRes.existingIssue.number, 502);
  assert.equal(pagedQueries.length, 2, 'must paginate to page 2 and stop without POST');
});

test('AC-2, AC-3, AC-4 (UI): cold-start create form, + modal, draft failure honesty, and confirm flow', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-bf-cold-ui-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';`,
    ],
  });

  let flows = [];
  let failGithubDraft = true;
  const calls = [];
  const makeItem = (id, title, status = 'draft') => ({
    flow: makeSampleFlow({ id, title, status }),
    receiptPath: '',
    receiptError: '',
    receiptEvaluation: {
      flowId: id,
      status: 'unverified',
      isStale: false,
      hasFailed: false,
      currentCommitSha: 'abcdef1',
      receiptCommitSha: null,
      counts: { verified: 0, failed: 0, stale: 0, unverified: 4, totalNodes: 4 },
      nodes: {},
      nodeList: [],
    },
    workingDiff: null,
    inFlight: {
      hasInFlight: false,
      hasConflicts: false,
      counts: { add: 0, modify: 0, remove: 0, conflict: 0 },
      nodes: {},
      edges: {},
      virtualAddedNodes: [],
      relatedItems: [],
    },
    mermaid: `flowchart TD\n  submit_cart["${title}"]`,
  });

  const openedTasks = [];
  const callUiTool = async (name, args) => {
    calls.push({ name, args });
    if (name === 'ui_get_business_flows') {
      return {
        ok: true,
        repo: 'acme/alpha',
        localPath: '/tmp/alpha',
        localPathMissing: false,
        flowsDirExists: flows.length > 0,
        currentCommitSha: 'abcdef1',
        flows,
        invalidFlows: [],
        hasConflicts: false,
      };
    }
    if (name === 'ui_request_business_flow_draft') {
      flows = [makeItem(args.flowId, args.title || args.flowId, 'draft')];
      if (failGithubDraft === 'duplicate') {
        return {
          ok: false,
          repo: 'acme/alpha',
          localPath: '/tmp/alpha',
          localPathMissing: false,
          flowsDirExists: true,
          currentCommitSha: 'abcdef1',
          flows,
          invalidFlows: [],
          hasConflicts: false,
          flowId: args.flowId,
          localDraftCreated: false,
          localDraftExisted: true,
          issueCreated: false,
          errorCode: 'duplicate_draft_issue',
          error: '已存在针对业务线 "dup-flow" 的开放起草单 (#405: Draft)',
          existingIssue: { number: 405, title: 'Draft', htmlUrl: 'https://github.com/acme/alpha/issues/405' },
        };
      }
      if (failGithubDraft) {
        return {
          ok: false,
          repo: 'acme/alpha',
          localPath: '/tmp/alpha',
          localPathMissing: false,
          flowsDirExists: true,
          currentCommitSha: 'abcdef1',
          flows,
          invalidFlows: [],
          hasConflicts: false,
          flowId: args.flowId,
          localDraftCreated: true,
          localDraftExisted: false,
          issueCreated: false,
          errorCode: 'github_account_auth_failed',
          error: 'GitHub 401 unauthorized',
        };
      }
      return {
        ok: true,
        repo: 'acme/alpha',
        localPath: '/tmp/alpha',
        localPathMissing: false,
        flowsDirExists: true,
        currentCommitSha: 'abcdef1',
        flows,
        invalidFlows: [],
        hasConflicts: false,
        flowId: args.flowId,
        localDraftCreated: true,
        localDraftExisted: false,
        issueCreated: true,
        issue: { number: 77, title: 'Draft', htmlUrl: 'https://github.com/acme/alpha/issues/77', stage: 'stage:spec' },
      };
    }
    if (name === 'ui_init_business_flow') {
      const nextStatus = args.flowId === 'confirmed-flow' ? 'confirmed' : 'draft';
      flows = [...flows, makeItem(args.flowId, args.title || args.flowId, nextStatus)];
      return {
        ok: true,
        repo: 'acme/alpha',
        localPath: '/tmp/alpha',
        localPathMissing: false,
        flowsDirExists: true,
        currentCommitSha: 'abcdef1',
        flows,
        invalidFlows: [],
        hasConflicts: false,
        createdFlowId: args.flowId,
      };
    }
    throw new Error(`Unexpected ${name}`);
  };

  const mounted = await harness.mount(
    (props) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.BusinessFlowSheet, props))
      ),
    {
      open: true,
      onOpenChange: () => {},
      repo: 'acme/alpha',
      callUiTool,
      onOpenTask: (r, num) => openedTasks.push({ repo: r, number: num }),
    },
    { ui }
  );
  const settleAsync = async () => {
    await new Promise((r) => setTimeout(r, 10));
    mounted.settle();
  };
  await settleAsync();

  // Click 一键创建并请 Control 起草 when GitHub fails -> local draft shown + error alert shown
  const draftBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('一键创建并请 Control 起草')
  )[0];
  mounted.clickElement(draftBtn);
  await settleAsync();
  const afterPartialFail = mounted.textOf();
  assert.match(afterPartialFail, /core-flow/);
  assert.match(afterPartialFail, /本地草案 docs\/flows\/core-flow\.json 已创建，但未能创建 GitHub 起草单/);
  assert.match(afterPartialFail, /GitHub 401 unauthorized/);

  // Click + 新增业务线 to open Dialog and create 2nd flow via 仅创建空白草案 (confirmed-flow)
  const addBtn = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '新增业务线'
  )[0];
  mounted.clickElement(addBtn);
  await settleAsync();
  assert.match(mounted.textOf(), /新增业务线/);
  const modalInput = mounted.findAll((n) => n.tag === 'input' && n.props.id === 'bf-modal-create-id')[0];
  assert.ok(modalInput);
  mounted.changeValue(modalInput, 'confirmed-flow');
  const modalInitBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('仅创建空白草案')
  )[0];
  mounted.clickElement(modalInitBtn);
  await settleAsync();
  assert.ok(calls.some((c) => c.name === 'ui_init_business_flow' && c.args.flowId === 'confirmed-flow'));
  assert.match(mounted.textOf(), /confirmed-flow/);

  // Reopen + 新增业务线 and try 一键创建并请 Control 起草 on confirmed-flow -> rejected without calling backend
  const callsBeforeConfirmedTry = calls.length;
  const addBtn2 = mounted.findAll(
    (n) => n.tag === 'button' && n.props['aria-label'] === '新增业务线'
  )[0];
  mounted.clickElement(addBtn2);
  await settleAsync();
  const modalInput2 = mounted.findAll((n) => n.tag === 'input' && n.props.id === 'bf-modal-create-id')[0];
  mounted.changeValue(modalInput2, 'confirmed-flow');
  const modalDraftBtn2 = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('一键创建并请 Control 起草')
  )[0];
  mounted.clickElement(modalDraftBtn2);
  await settleAsync();
  assert.equal(calls.length, callsBeforeConfirmedTry, 'must block confirmed flow draft request before calling backend');
  assert.match(mounted.textOf(), /已确认基线/);

  // Duplicate draft issue error offers clickable 查看 Issue #405 button
  failGithubDraft = 'duplicate';
  mounted.changeValue(
    mounted.findAll((n) => n.tag === 'input' && n.props.id === 'bf-modal-create-id')[0],
    'dup-flow'
  );
  mounted.clickElement(
    mounted.findAll((n) => n.tag === 'button' && mounted.textOf(n).includes('一键创建并请 Control 起草'))[0]
  );
  await settleAsync();
  const viewDupBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('查看 Issue #405')
  )[0];
  assert.ok(viewDupBtn, 'duplicate_draft_issue banner must render 查看 Issue #405 shortcut');
  mounted.clickElement(viewDupBtn);
  assert.deepEqual(openedTasks[0], { repo: 'acme/alpha', number: 405 });
});

test('AC-2 & AC-3 (UI): switching repo while draft/confirm mutation is in-flight discards stale response', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-bf-mut-race-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';`,
    ],
  });

  let resolveAlphaDraft;
  const alphaDraftPromise = new Promise((resolve) => {
    resolveAlphaDraft = resolve;
  });
  let resolveAlphaConfirm;
  const alphaConfirmPromise = new Promise((resolve) => {
    resolveAlphaConfirm = resolve;
  });

  const makeFlowItem = (id, title, status = 'draft') => ({
    flow: makeSampleFlow({ id, title, status }),
    receiptPath: '',
    receiptError: '',
    receiptEvaluation: {
      flowId: id,
      status: 'unverified',
      isStale: false,
      hasFailed: false,
      currentCommitSha: 'abcdef1',
      receiptCommitSha: null,
      counts: { verified: 0, failed: 0, stale: 0, unverified: 4, totalNodes: 4 },
      nodes: {},
      nodeList: [],
    },
    workingDiff: null,
    inFlight: {
      hasInFlight: false,
      hasConflicts: false,
      counts: { add: 0, modify: 0, remove: 0, conflict: 0 },
      nodes: {},
      edges: {},
      virtualAddedNodes: [],
      relatedItems: [],
    },
    mermaid: `flowchart TD\n  submit_cart["${title}"]`,
  });

  const callUiTool = async (name, args) => {
    if (name === 'ui_get_business_flows') {
      if (args.repo === 'acme/alpha') {
        return {
          ok: true,
          repo: 'acme/alpha',
          localPath: '/tmp/alpha',
          localPathMissing: false,
          flowsDirExists: false,
          currentCommitSha: 'aaaa111',
          flows: [],
          invalidFlows: [],
          hasConflicts: false,
        };
      }
      return {
        ok: true,
        repo: 'acme/beta',
        localPath: '/tmp/beta',
        localPathMissing: false,
        flowsDirExists: true,
        currentCommitSha: 'bbbb222',
        flows: [makeFlowItem('beta-flow', 'BETA_SAFE_FLOW', 'draft')],
        invalidFlows: [],
        hasConflicts: false,
      };
    }
    if (name === 'ui_request_business_flow_draft') {
      return alphaDraftPromise;
    }
    if (name === 'ui_confirm_business_flow') {
      return alphaConfirmPromise;
    }
    throw new Error(`Unexpected ${name}`);
  };

  const mounted = await harness.mount(
    (props) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(
          ui.TooltipProvider,
          null,
          ui.createElement(ui.BusinessFlowSheet, {
            open: true,
            onOpenChange: () => {},
            repo: props.repo,
            callUiTool,
          })
        )
      ),
    { repo: 'acme/alpha' },
    { ui }
  );
  const settleAsync = async () => {
    await new Promise((r) => setTimeout(r, 10));
    mounted.settle();
  };
  await settleAsync();

  // 1. Trigger ui_request_business_flow_draft in alpha, then switch to beta before it resolves
  const draftBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('一键创建并请 Control 起草')
  )[0];
  mounted.clickElement(draftBtn);
  mounted.update({ repo: 'acme/beta' });
  await settleAsync();

  resolveAlphaDraft({
    ok: true,
    repo: 'acme/alpha',
    localPath: '/tmp/alpha',
    localPathMissing: false,
    flowsDirExists: true,
    currentCommitSha: 'aaaa111',
    flows: [makeFlowItem('alpha-leaked', 'ALPHA_LEAKED_DRAFT', 'draft')],
    invalidFlows: [],
    hasConflicts: false,
    flowId: 'alpha-leaked',
    localDraftCreated: true,
    localDraftExisted: false,
    issueCreated: true,
    issue: { number: 999, title: 'ALPHA_LEAKED_ISSUE', htmlUrl: 'https://github.com/acme/alpha/issues/999', stage: 'stage:spec' },
  });
  await settleAsync();

  const textAfterDraftResolve = mounted.textOf();
  assert.match(textAfterDraftResolve, /BETA_SAFE_FLOW/);
  assert.equal(textAfterDraftResolve.includes('ALPHA_LEAKED_DRAFT'), false);
  assert.equal(textAfterDraftResolve.includes('ALPHA_LEAKED_ISSUE'), false);
  assert.equal(textAfterDraftResolve.includes('Issue #999'), false);

  // 2. Trigger ui_confirm_business_flow on beta, then switch to gamma while in-flight
  const confirmBetaBtn = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('确认基线')
  )[0];
  assert.ok(confirmBetaBtn);
  mounted.clickElement(confirmBetaBtn);
  mounted.update({ repo: 'acme/gamma' });
  await settleAsync();

  resolveAlphaConfirm({
    ok: true,
    repo: 'acme/beta',
    localPath: '/tmp/beta',
    localPathMissing: false,
    flowsDirExists: true,
    currentCommitSha: 'bbbb222',
    flows: [makeFlowItem('beta-flow', 'BETA_LEAKED_CONFIRM', 'confirmed')],
    invalidFlows: [],
    hasConflicts: false,
    confirmedFlowId: 'beta-flow',
  });
  await settleAsync();

  const gammaText = mounted.textOf();
  assert.equal(gammaText.includes('BETA_LEAKED_CONFIRM'), false);
  assert.equal(gammaText.includes('已确认业务线 beta-flow 基线'), false);
});

test('BusinessFlowSheet readonly=true disables 确认基线 button and blocks confirm invocation', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-bf-readonly-' });
  const ui = await harness.loadBundle({
    exports: [
      `export { ToastProvider } from '@/components/ui/toaster';`,
      `export { TooltipProvider } from '@/components/ui/tooltip';`,
      `export { BusinessFlowSheet } from '@/components/BusinessFlowSheet';`,
    ],
  });
  const wrap = (node) =>
    ui.createElement(ui.ToastProvider, null, ui.createElement(ui.TooltipProvider, null, node));

  const confirmCalls = [];
  const mounted = await harness.mount(
    (props) => wrap(ui.createElement(ui.BusinessFlowSheet, props)),
    {
      open: true,
      onOpenChange: () => {},
      repo: 'acme/alpha',
      readonly: true,
      callUiTool: async (name, args) => {
        if (name === 'ui_get_business_flows') {
          return {
            ok: true,
            repo: 'acme/alpha',
            localPath: '/tmp/alpha',
            localPathMissing: false,
            flowsDirExists: true,
            currentCommitSha: 'aaaa111',
            flows: [
              {
                flow: makeSampleFlow({ id: 'core-flow', title: 'Core Flow', status: 'draft' }),
                receiptPath: '',
                receiptError: '',
                receiptEvaluation: {
                  flowId: 'core-flow',
                  status: 'unverified',
                  isStale: false,
                  hasFailed: false,
                  currentCommitSha: 'aaaa111',
                  receiptCommitSha: null,
                  counts: { verified: 0, failed: 0, stale: 0, unverified: 4, totalNodes: 4 },
                  nodes: {},
                  nodeList: [],
                },
                workingDiff: null,
                inFlight: {
                  hasInFlight: false,
                  hasConflicts: false,
                  counts: { add: 0, modify: 0, remove: 0, conflict: 0 },
                  nodes: {},
                  edges: {},
                  virtualAddedNodes: [],
                },
                mermaid: 'flowchart TD\n  A-->B',
                gitError: '',
              },
            ],
            invalidFlows: [],
            hasConflicts: false,
          };
        }
        if (name === 'ui_confirm_business_flow') {
          confirmCalls.push(args);
          return { ok: true };
        }
        return { ok: true };
      },
    },
    { ui }
  );
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();

  const confirmBtnDisabled = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('确认基线')
  )[0];
  assert.ok(confirmBtnDisabled, 'Expected 确认基线 button to render for draft flow');
  assert.equal(
    Boolean(confirmBtnDisabled.props?.disabled),
    true,
    '确认基线 button must be disabled when readonly=true'
  );
  mounted.clickElement(confirmBtnDisabled);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(confirmCalls.length, 0, 'readonly=true must block ui_confirm_business_flow');

  mounted.update({ readonly: false });
  await new Promise((r) => setTimeout(r, 15));
  mounted.settle();
  const confirmBtnEnabled = mounted.findAll(
    (n) => n.tag === 'button' && mounted.textOf(n).includes('确认基线')
  )[0];
  assert.equal(
    Boolean(confirmBtnEnabled?.props?.disabled),
    false,
    '确认基线 button must re-enable when readonly=false'
  );
  mounted.unmount();
});
