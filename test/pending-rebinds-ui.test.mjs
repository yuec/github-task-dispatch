import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const SCOPE_A = 'github.com|acct-a|acme/app';
const SCOPE_B = 'github.com|acct-b|acme/app';
const SCOPE_C = 'github.com|default|acme/other';
const NODE_CENTER = 'node:center-299';
const NODE_PEER_A = 'node:peer-299-a';
const NODE_PEER_B = 'node:peer-299-b';
const MIDDLE_DOT = '\u00b7';
const PROBE_NONE_HINT = '当前宿主无实时运行探针，依赖任务占用释放或过期后自动切换';

function makePending(overrides = {}) {
  return {
    subscriptionId: 'sub:a:control',
    memberId: '',
    scopeKey: SCOPE_A,
    targetNodeId: NODE_PEER_A,
    targetHostId: 'codex',
    targetConversationId: '',
    windowMode: 'bound',
    requestedByNodeId: NODE_CENTER,
    requestedByHostId: 'antigravity',
    requestedAtMs: 1_700_000_010_000,
    revision: 1,
    reason: 'busy',
    ...overrides,
  };
}

function makeSub(overrides = {}) {
  return {
    id: 'sub:a:control',
    scopeKey: SCOPE_A,
    gitHost: 'github.com',
    accountId: 'acct-a',
    repo: 'acme/app',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    enabled: true,
    routeMode: 'per-role',
    conversationId: 'conv-ctrl-a',
    windowBound: true,
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
    model: 'inherit',
    fallbackModels: [],
    maxConcurrent: 1,
    poolMembers: [],
    rules: {
      itemKinds: ['issue'],
      allLabels: [],
      anyLabels: [],
      excludeLabels: [],
      wakeAgentIds: [],
      watchMentions: [],
      allowSelfWakeMarkers: true,
      respectLeases: true,
      bestOf2Enabled: false,
      bestOf2Slots: [],
    },
    ...overrides,
  };
}

function makeAgent(sub, overrides = {}) {
  const isPool = sub.routeMode === 'pool';
  return {
    subscriptionId: sub.id,
    repo: sub.repo,
    unit: sub.unit,
    name: sub.name,
    role: sub.role,
    routeMode: sub.routeMode,
    enabled: sub.enabled !== false,
    model: sub.model || 'inherit',
    conversationId: sub.conversationId || '',
    windowBound: Boolean(sub.windowBound),
    boundNodeId: sub.boundNodeId || '',
    boundHostId: sub.boundHostId || '',
    maxConcurrent: sub.maxConcurrent || 1,
    status: sub.enabled === false ? 'disabled' : isPool || sub.routeMode !== 'per-role' || sub.windowBound ? 'idle' : 'unbound',
    busyCount: 0,
    idleCount: 1,
    readyCount: 1,
    totalMembers: isPool ? (sub.poolMembers || []).length : 1,
    memberStates: isPool
      ? (sub.poolMembers || []).map((m) => ({
          memberId: m.memberId,
          unit: m.unit,
          windowMode: m.windowMode || 'bound',
          conversationId: m.conversationId || '',
          windowBound: Boolean(m.windowBound),
          boundNodeId: m.boundNodeId || '',
          boundHostId: m.boundHostId || '',
          model: m.model || 'inherit',
          modelFamily: '',
          capabilities: [],
          maxConcurrent: m.maxConcurrent || 1,
          enabled: m.enabled !== false,
          status: m.enabled === false ? 'disabled' : m.windowBound || m.windowMode === 'ephemeral' ? 'idle' : 'unbound',
          activeTasks: [],
        }))
      : [],
    activeTasks: [],
    pendingTasks: [],
    pendingInboxCount: 0,
    pendingCount: 0,
    ...overrides,
  };
}

function makeBaseAppState({
  repos,
  subscriptions,
  agentStates,
  pendingRebinds = [],
  hostInfo = {
    id: 'antigravity',
    name: 'Antigravity',
    capabilities: {
      dispatchTransport: 'cli-session',
      livenessProbe: 'api',
      uiSurface: 'mcp-apps-sidebar',
      lifecycleHooks: 'native-hook',
      sidecarHost: 'native-sidecar',
      sidecarControl: 'native',
      receiptProbe: 'api',
      replyRelay: 'bridge-event',
    },
  },
  hostRuntimes = [
    {
      nodeId: NODE_CENTER,
      hostId: 'antigravity',
      online: true,
      status: 'online',
      capabilities: { dispatchTransport: 'cli-session', livenessProbe: 'api' },
    },
    {
      nodeId: NODE_PEER_A,
      hostId: 'codex',
      online: true,
      status: 'online',
      capabilities: { dispatchTransport: 'pull-only', livenessProbe: 'none' },
    },
    {
      nodeId: NODE_PEER_B,
      hostId: 'deepseek-harness',
      online: true,
      status: 'online',
      capabilities: { dispatchTransport: 'pull-only', livenessProbe: 'none' },
    },
  ],
  currentConversationId = 'conv-ctrl-a',
  activeScopeKey = SCOPE_A,
  activeRepo = 'acme/app',
  connectionState = 'online',
  readonlySnapshot = false,
  controlOnline = true,
} = {}) {
  return {
    version: '1.0.0',
    config: {
      repos,
      subscriptions,
      githubAccounts: [],
      channelAccounts: [],
      dispatchEnabled: true,
      channelPollIntervalSec: 3,
    },
    configuredScopeKeys: repos.map((r) => r.scopeKey),
    currentConversationId,
    workspaceContext: {
      scopeKey: activeScopeKey,
      repo: activeRepo,
      localPath: '',
    },
    initialFocus: {
      scopeKey: activeScopeKey,
      repo: activeRepo,
    },
    conversationTitles: {
      'conv-ctrl-a': 'Control Main',
      'conv-plan-a': 'Planner Main',
      'conv-judge-a': 'Judge Main',
      'conv-w1': 'Worker 1 Window',
      'conv-w2': 'Worker 2 Window',
    },
    lastBindEvent: null,
    channelProviders: [],
    channelAccountAvatars: {},
    channelCursors: [],
    channelRuntimeStatus: {},
    channelInboxSummary: { items: [], counts: {} },
    channelInboxItems: [],
    channelPreview: null,
    channelScopeGaps: {},
    taskChannelThreads: [],
    pendingQuickReplyThreads: [],
    sidecar: { running: true, pid: 1234, lastTickAt: Date.now(), lastError: '' },
    auth: { ok: true, login: 'octocat', error: '' },
    githubAccountsAuth: {},
    identityMismatches: {},
    hostInfo,
    toolchain: {
      gh: { bin: 'gh', found: true },
      git: { bin: 'git', found: true },
      agentapi: { bin: 'agentapi', found: true },
    },
    syncStates: {},
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
    agentStates,
    syncSummary: {},
    pendingRebinds,
    controlMode: 'center',
    connectionState,
    readonlySnapshot,
    controlOnline,
    localNodeId: NODE_CENTER,
    centerNodeId: NODE_CENTER,
    controlNodeId: NODE_CENTER,
    centerHostId: hostInfo.id,
    activeScopeKey,
    scopeKey: activeScopeKey,
    scope: { scopeKey: activeScopeKey },
    hostRuntimes,
    availableHostAdapters: [hostInfo],
    networkDiagnostics: [],
    discoveryDiagnostics: [],
  };
}

function wrapProviders(ui, child) {
  return ui.createElement(
    ui.ToastProvider,
    null,
    ui.createElement(ui.TooltipProvider, null, child)
  );
}

async function flushUi(mounted, rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    mounted.settle();
  }
}

async function waitFor(pred, mounted, maxRounds = 25) {
  for (let i = 0; i < maxRounds; i += 1) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
    mounted.settle();
  }
  return Boolean(pred());
}

function findAncestorWithClass(el) {
  const classes = [];
  let cur = el;
  while (cur) {
    if (cur.props?.className) classes.push(String(cur.props.className));
    cur = cur.parent;
  }
  return classes.join(' ');
}

function collectBadgeNodesContaining(mounted, text, scopeNode = undefined) {
  return mounted.findAll(
    (n) => {
      if (!n || typeof n !== 'object') return false;
      const t = mounted.textOf(n);
      if (!t.includes(text)) return false;
      const childHasExact = (n.children || []).some(
        (c) => c && typeof c === 'object' && mounted.textOf(c).includes(text)
      );
      return !childHasExact;
    },
    scopeNode
  );
}

function findButtonByText(mounted, label, scopeNode = undefined) {
  const buttons = mounted.findAll((n) => n.tag === 'button', scopeNode);
  return buttons.find((b) => mounted.textOf(b).trim() === label) || null;
}

function findButtonIncludingText(mounted, fragment, scopeNode = undefined) {
  const buttons = mounted.findAll((n) => n.tag === 'button', scopeNode);
  return buttons.find((b) => mounted.textOf(b).includes(fragment)) || null;
}

function readSummaryLabel(res) {
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object' && typeof res.label === 'string') return res.label;
  return '';
}

function extractToastText(call) {
  if (typeof call === 'string') return call;
  if (!call || typeof call !== 'object') return '';
  return [call.title || '', call.description || ''].filter(Boolean).join(' | ');
}

test('AC-1 contract: types-cluster.ts exports PendingRebindRecord, types.ts re-exports it and declares AppState.pendingRebinds within file-size limits', () => {
  const typesClusterPath = path.join(PROJECT_ROOT, 'src', 'ui', 'types-cluster.ts');
  const typesPath = path.join(PROJECT_ROOT, 'src', 'ui', 'types.ts');
  const handshakePath = path.join(PROJECT_ROOT, 'src', 'ui', 'hooks', 'useWindowHandshake.ts');
  const teamOfficePath = path.join(PROJECT_ROOT, 'src', 'ui', 'components', 'TeamOffice.tsx');
  const appPath = path.join(PROJECT_ROOT, 'src', 'ui', 'App.tsx');

  const typesClusterSrc = fs.readFileSync(typesClusterPath, 'utf8');
  const typesSrc = fs.readFileSync(typesPath, 'utf8');
  const handshakeSrc = fs.readFileSync(handshakePath, 'utf8');
  const teamOfficeSrc = fs.readFileSync(teamOfficePath, 'utf8');
  const appSrc = fs.readFileSync(appPath, 'utf8');

  assert.match(typesClusterSrc, /export\s+interface\s+PendingRebindRecord\b/);
  for (const field of [
    'subscriptionId',
    'memberId',
    'scopeKey',
    'targetNodeId',
    'targetHostId',
    'targetConversationId',
    'windowMode',
    'requestedAtMs',
    'revision',
    'reason',
  ]) {
    assert.match(
      typesClusterSrc,
      new RegExp(`\\b${field}\\??\\s*:`),
      `PendingRebindRecord must declare field ${field}`
    );
  }

  assert.match(
    typesSrc,
    /export\s+type\s*\{[^}]*\bPendingRebindRecord\b[^}]*\}\s*from\s*['"]\.\/types-cluster['"]/,
    'src/ui/types.ts must re-export PendingRebindRecord from ./types-cluster'
  );
  assert.match(
    typesSrc,
    /\bpendingRebinds\?\s*:\s*PendingRebindRecord\[\]/,
    'AppState in src/ui/types.ts must declare pendingRebinds?: PendingRebindRecord[]'
  );

  assert.ok(countFileLines(typesSrc) <= 1000, `src/ui/types.ts must stay <= 1000 lines (got ${countFileLines(typesSrc)})`);
  assert.ok(countFileLines(handshakeSrc) <= 800, `src/ui/hooks/useWindowHandshake.ts must stay <= 800 lines (got ${countFileLines(handshakeSrc)})`);
  assert.ok(countFileLines(teamOfficeSrc) <= 800, `src/ui/components/TeamOffice.tsx must stay <= 800 lines (got ${countFileLines(teamOfficeSrc)})`);
  assert.ok(countFileLines(appSrc) <= 1223, `src/ui/App.tsx must stay <= 1223 lines (got ${countFileLines(appSrc)})`);
});

test('AC-1 unit: binding-status helpers lookup, list, format, and summarize pendingRebinds without U+00B7; getRoleReadiness & computeSetupProgress remain safe', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-helpers-' });
  const ui = await harness.loadBundle({
    entryCode: `export * as bindingStatus from '@/lib/binding-status';`,
  });
  const bs = ui.bindingStatus;

  assert.equal(typeof bs.findPendingRebind, 'function', 'binding-status.ts must export findPendingRebind');
  assert.equal(typeof bs.listPendingRebindsForSub, 'function', 'binding-status.ts must export listPendingRebindsForSub');
  assert.equal(typeof bs.formatPendingRebindLabel, 'function', 'binding-status.ts must export formatPendingRebindLabel');
  assert.equal(typeof bs.summarizePendingRebindsForRole, 'function', 'binding-status.ts must export summarizePendingRebindsForRole');

  const recEphemeral = makePending({ subscriptionId: 'sub:a:plan', windowMode: 'ephemeral', targetHostId: 'codex', revision: 1 });
  const recUnbind = makePending({ subscriptionId: 'sub:a:judge', windowMode: 'unbind', targetHostId: 'codex', revision: 2 });
  const recBoundHost = makePending({ subscriptionId: 'sub:a:control', windowMode: 'bound', targetHostId: 'codex', targetNodeId: NODE_PEER_A, revision: 3 });
  const recBoundNodeOnly = makePending({ subscriptionId: 'sub:a:worker', memberId: 'w-1', windowMode: 'bound', targetHostId: '', targetNodeId: NODE_PEER_A, revision: 4 });
  const recWorker2 = makePending({ subscriptionId: 'sub:a:worker', memberId: 'w-2', windowMode: 'ephemeral', targetHostId: '', targetNodeId: '', revision: 5 });
  const recOtherSub = makePending({ subscriptionId: 'sub:a:other', windowMode: 'unbind', revision: 6 });
  const recBoundEmptyTarget = makePending({ subscriptionId: 'sub:a:empty', windowMode: 'bound', targetHostId: '', targetNodeId: '', revision: 7 });

  const all = [recEphemeral, recUnbind, recBoundHost, recBoundNodeOnly, recWorker2, recOtherSub];

  // formatPendingRebindLabel
  assert.equal(bs.formatPendingRebindLabel(recEphemeral), '待生效 -> 自动新开');
  assert.equal(bs.formatPendingRebindLabel(recUnbind), '待生效 -> 解绑');
  assert.equal(bs.formatPendingRebindLabel(recBoundHost), '待生效 -> codex');
  assert.equal(bs.formatPendingRebindLabel(recBoundNodeOnly), `待生效 -> ${NODE_PEER_A}`);
  assert.equal(bs.formatPendingRebindLabel(null), '');
  assert.equal(bs.formatPendingRebindLabel(undefined), '');
  const emptyTargetLabel = bs.formatPendingRebindLabel(recBoundEmptyTarget);
  assert.ok(emptyTargetLabel.startsWith('待生效 -> '), `Empty bound target label must still start with "待生效 -> ", got "${emptyTargetLabel}"`);
  for (const label of [
    bs.formatPendingRebindLabel(recEphemeral),
    bs.formatPendingRebindLabel(recUnbind),
    bs.formatPendingRebindLabel(recBoundHost),
    bs.formatPendingRebindLabel(recBoundNodeOnly),
    emptyTargetLabel,
  ]) {
    assert.equal(label.includes(MIDDLE_DOT), false, `Label must not contain U+00B7: ${label}`);
  }

  // findPendingRebind
  assert.equal(bs.findPendingRebind(all, 'sub:a:control', '')?.revision, 3);
  assert.equal(bs.findPendingRebind(all, 'sub:a:control')?.revision, 3);
  assert.equal(bs.findPendingRebind(all, 'sub:a:worker', 'w-1')?.revision, 4);
  assert.equal(bs.findPendingRebind(all, 'sub:a:worker', 'w-2')?.revision, 5);
  assert.ok(!bs.findPendingRebind(all, 'sub:a:worker', ''), 'Pool role-level lookup must not match member w-1');
  assert.ok(!bs.findPendingRebind(all, 'sub:a:control', 'w-1'), 'Member lookup must not match role-level pending');
  assert.ok(!bs.findPendingRebind(undefined, 'sub:a:control', ''));
  assert.ok(!bs.findPendingRebind([], 'sub:a:control', ''));

  // listPendingRebindsForSub
  assert.deepEqual(
    bs.listPendingRebindsForSub(all, 'sub:a:worker').map((r) => r.memberId),
    ['w-1', 'w-2']
  );
  assert.deepEqual(
    bs.listPendingRebindsForSub(all, 'sub:a:control').map((r) => r.revision),
    [3]
  );
  assert.deepEqual(bs.listPendingRebindsForSub(all, 'sub:missing'), []);
  assert.deepEqual(bs.listPendingRebindsForSub(undefined, 'sub:a:control'), []);

  // summarizePendingRebindsForRole (0 -> empty, 1 -> exact label, >1 -> 待生效 N)
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole(all, 'sub:missing')), '');
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole(all, 'sub:a:plan')), '待生效 -> 自动新开');
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole(all, 'sub:a:judge')), '待生效 -> 解绑');
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole(all, 'sub:a:control')), '待生效 -> codex');
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole([recBoundNodeOnly], 'sub:a:worker')), `待生效 -> ${NODE_PEER_A}`);
  assert.equal(readSummaryLabel(bs.summarizePendingRebindsForRole(all, 'sub:a:worker')), '待生效 2');
  assert.equal(
    readSummaryLabel(
      bs.summarizePendingRebindsForRole(
        [
          recBoundNodeOnly,
          recWorker2,
          makePending({ subscriptionId: 'sub:a:worker', memberId: 'w-3', windowMode: 'unbind', revision: 8 }),
        ],
        'sub:a:worker'
      )
    ),
    '待生效 3'
  );

  // getRoleReadiness & computeSetupProgress remain safe for unbound role with pendingRebind
  const unboundRole = makeSub({
    id: 'sub:a:unbound',
    role: 'judge',
    unit: 'Judge',
    name: 'Judge',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
  });
  const unboundPool = makeSub({
    id: 'sub:a:unbound-pool',
    role: 'worker',
    unit: 'Worker',
    name: 'Worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    poolMembers: [
      {
        memberId: 'w-1',
        unit: 'Worker-A',
        windowMode: 'bound',
        conversationId: '',
        windowBound: false,
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });
  assert.equal(bs.getRoleReadiness(unboundRole, null).state, 'needs_bind');
  assert.equal(bs.getRoleReadiness(unboundPool, null).state, 'needs_bind');
  const progress = bs.computeSetupProgress([unboundRole, unboundPool], true, null);
  assert.equal(progress.isComplete, false);
  assert.equal(progress.remainingCount, 2);
});

test('AC-1 unit: deriveScopedWorkspaceSlice isolates activePendingRebinds strictly by effectiveScopeKey across same-slug repos', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-scope-' });
  const ui = await harness.loadBundle({
    entryCode: `export { deriveScopedWorkspaceSlice } from '@/lib/scope';`,
  });

  const pendingA = makePending({ subscriptionId: 'sub:a:ctrl', scopeKey: SCOPE_A, targetHostId: 'host-a' });
  const pendingB = makePending({ subscriptionId: 'sub:b:ctrl', scopeKey: SCOPE_B, targetHostId: 'host-b' });
  const pendingC = makePending({ subscriptionId: 'sub:c:ctrl', scopeKey: SCOPE_C, targetHostId: 'host-c' });

  const state = makeBaseAppState({
    repos: [
      { id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true },
      { id: 'r-b', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'acct-b', repo: 'acme/app', enabled: true },
      { id: 'r-d', scopeKey: 'github.com|default|acme/empty', gitHost: 'github.com', accountId: 'default', repo: 'acme/empty', enabled: true },
    ],
    subscriptions: [],
    agentStates: {},
    pendingRebinds: [pendingA, pendingB, pendingC],
  });

  const sliceA = ui.deriveScopedWorkspaceSlice(state, SCOPE_A, 'acme/app');
  const sliceB = ui.deriveScopedWorkspaceSlice(state, SCOPE_B, 'acme/app');
  const sliceEmpty = ui.deriveScopedWorkspaceSlice(state, 'github.com|default|acme/empty', 'acme/empty');
  const sliceMissing = ui.deriveScopedWorkspaceSlice({ ...state, pendingRebinds: undefined }, SCOPE_A, 'acme/app');

  assert.deepEqual(sliceA.activePendingRebinds, [pendingA], 'Repo A must only receive Scope A pendingRebinds');
  assert.deepEqual(sliceB.activePendingRebinds, [pendingB], 'Repo B (same slug, different account) must only receive Scope B pendingRebinds');
  assert.deepEqual(sliceEmpty.activePendingRebinds, [], 'Empty repo must receive []');
  assert.deepEqual(sliceMissing.activePendingRebinds, [], 'Missing state.pendingRebinds must default to []');
});

test('AC-2 unit: matchBindingFromState detects matching pendingRebind from state without leaking target conversationId', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-match-' });
  const ui = await harness.loadBundle({
    entryCode: `export { matchBindingFromState } from '@/hooks/handshakeWaitHelpers';`,
  });

  const startedAt = 1_700_000_020_000;
  const sub = makeSub({ id: 'sub:a:control', conversationId: 'conv-old' });
  const wait = {
    subscriptionId: 'sub:a:control',
    memberId: '',
    prevConvId: 'conv-old',
    startedAt,
  };
  const pendingRec = makePending({
    subscriptionId: 'sub:a:control',
    memberId: '',
    targetConversationId: 'conv-remote-do-not-expose',
    requestedAtMs: startedAt + 50,
    revision: 9,
  });

  const stateWithPending = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }],
    subscriptions: [sub],
    agentStates: {},
    pendingRebinds: [pendingRec],
  });

  const matched = ui.matchBindingFromState(stateWithPending, wait);
  assert.equal(matched.matched, true, 'Matching pendingRebind must end handshake wait');
  assert.equal(matched.pending, true, 'Matching pendingRebind must set pending: true');
  assert.equal(matched.pendingRebind?.revision, 9);
  assert.equal(matched.conversationId, '', 'Pending match must never leak targetConversationId as completed binding');

  // Stale pendingRebind before wait.startedAt must NOT match
  const stateWithStale = {
    ...stateWithPending,
    pendingRebinds: [{ ...pendingRec, requestedAtMs: startedAt - 10 }],
  };
  const staleRes = ui.matchBindingFromState(stateWithStale, wait);
  assert.equal(staleRes.matched, false);

  // Different memberId must NOT match
  const stateWrongMember = {
    ...stateWithPending,
    pendingRebinds: [{ ...pendingRec, memberId: 'w-1' }],
  };
  const wrongMemberRes = ui.matchBindingFromState(stateWrongMember, wait);
  assert.equal(wrongMemberRes.matched, false);

  // Normal completed bind still matches without pending
  const stateCompleted = {
    ...stateWithPending,
    pendingRebinds: [],
    config: {
      ...stateWithPending.config,
      subscriptions: [{ ...sub, conversationId: 'conv-new' }],
    },
  };
  const completedRes = ui.matchBindingFromState(stateCompleted, wait);
  assert.equal(completedRes.matched, true);
  assert.equal(Boolean(completedRes.pending), false);
  assert.equal(completedRes.conversationId, 'conv-new');
});

test('AC-2 hook: useWindowHandshake handles pending:true and noop:true for ui_wait_handshake, handleSwitchWindowMode, and handleUnbind without polluting verifiedConvIdRef', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-hook-' });
  const ui = await harness.loadBundle({
    entryCode: `export { useWindowHandshake } from '@/hooks/useWindowHandshake';`,
  });

  const baseState = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }],
    subscriptions: [makeSub({ id: 'sub:a:control', conversationId: 'conv-old' })],
    agentStates: {},
    pendingRebinds: [],
  });

  const toasts = [];
  const appliedStates = [];
  let identifiedUpdates = 0;
  let waitHandler = async () => ({ timedOut: true, matched: false, state: baseState });
  let bindHandler = async () => ({ ok: true, state: baseState });
  let latestApi = null;

  const verifiedConvIdRef = { current: '' };
  const paneIdentifiedConvRef = { current: null };
  const paneNonceRef = { current: 'nonce-299' };
  const appRef = {
    current: {
      sendMessage: async () => ({ isError: false }),
    },
  };

  const mounted = await harness.mount(
    () => {
      latestApi = ui.useWindowHandshake({
        state: baseState,
        activeScopeKey: SCOPE_A,
        activeRepo: 'acme/app',
        thisWindow: { convId: '', source: '', identifiedAt: 0 },
        appRef,
        paneNonceRef,
        paneIdentifiedConvRef,
        verifiedConvIdRef,
        setPaneIdentifiedConv: (val) => {
          identifiedUpdates += 1;
          paneIdentifiedConvRef.current = val;
        },
        setErrorMsg: () => {},
        setChangingRepo: () => {},
        onOpenRoleDetailById: () => {},
        onCloseActivitySheet: () => {},
        beginBusy: () => 1,
        endBusy: () => {},
        callUiTool: async (name, args) => {
          if (name === 'ui_wait_handshake') return waitHandler(args);
          if (name === 'ui_bind_conversation') return bindHandler(args);
          if (name === 'ui_get_state') return baseState;
          return { ok: true };
        },
        applyNextState: (next) => {
          appliedStates.push(next);
        },
        toast: (opts) => {
          toasts.push(opts);
        },
      });
      return null;
    },
    {},
    { ui }
  );

  const target = {
    subscriptionId: 'sub:a:control',
    memberId: '',
    label: 'Control',
    model: 'inherit',
    fallbackModels: [],
    currentMode: 'bound',
    currentConvId: 'conv-old',
    windowBound: true,
  };

  // 1. ui_wait_handshake -> matched: true, pending: true (bound -> codex) with remote targetConversationId
  const pendingBound = makePending({
    subscriptionId: 'sub:a:control',
    windowMode: 'bound',
    targetHostId: 'codex',
    targetNodeId: NODE_PEER_A,
    targetConversationId: 'conv-remote-hidden',
    revision: 2,
    requestedAtMs: Date.now() + 1000,
  });
  waitHandler = async () => ({
    matched: true,
    pending: true,
    pendingRebind: pendingBound,
    conversationId: 'conv-remote-hidden',
    state: { ...baseState, pendingRebinds: [pendingBound] },
  });
  await latestApi.startBindCurrentHandshake(target);
  mounted.settle();
  assert.ok(await waitFor(() => latestApi.bindingWait === null, mounted), 'pending:true must clear bindingWait');
  const pendingToastTexts = toasts.map(extractToastText);
  assert.ok(
    pendingToastTexts.some((txt) => txt.includes('「待生效 -> codex」已进入待生效队列，空闲后自动切换')),
    `Expected queued toast for bound pending rebind, got: ${JSON.stringify(pendingToastTexts)}`
  );
  assert.equal(
    pendingToastTexts.some((txt) => txt.includes('窗口绑定成功')),
    false,
    'pending:true must NOT toast 窗口绑定成功'
  );
  assert.equal(verifiedConvIdRef.current, '', 'pending:true must NOT write verifiedConvIdRef');
  assert.equal(paneIdentifiedConvRef.current, null, 'pending:true must NOT write paneIdentifiedConvRef');
  assert.equal(identifiedUpdates, 0, 'pending:true must NOT call setPaneIdentifiedConv');

  // 2. ui_wait_handshake -> matched: true, pending: true (ephemeral)
  toasts.length = 0;
  const pendingEphem = makePending({
    subscriptionId: 'sub:a:control',
    windowMode: 'ephemeral',
    targetHostId: '',
    targetNodeId: NODE_CENTER,
    revision: 3,
    requestedAtMs: Date.now() + 2000,
  });
  waitHandler = async () => ({
    matched: true,
    pending: true,
    pendingRebind: pendingEphem,
    conversationId: '',
    state: { ...baseState, pendingRebinds: [pendingEphem] },
  });
  await latestApi.startBindCurrentHandshake(target);
  mounted.settle();
  assert.ok(await waitFor(() => latestApi.bindingWait === null, mounted));
  assert.ok(
    toasts.map(extractToastText).some((txt) => txt.includes('「待生效 -> 自动新开」已进入待生效队列，空闲后自动切换')),
    `Expected queued toast for ephemeral pending rebind, got: ${JSON.stringify(toasts.map(extractToastText))}`
  );
  assert.equal(verifiedConvIdRef.current, '');

  // 3. ui_wait_handshake -> matched: true, noop: true
  toasts.length = 0;
  waitHandler = async () => ({
    matched: true,
    pending: false,
    noop: true,
    conversationId: 'conv-old',
    state: baseState,
  });
  await latestApi.startBindCurrentHandshake(target);
  mounted.settle();
  assert.ok(await waitFor(() => latestApi.bindingWait === null, mounted));
  const noopToastTexts = toasts.map(extractToastText);
  assert.ok(
    noopToastTexts.some((txt) => txt.includes('目标绑定未变化，已清除待生效切换')),
    `Expected noop toast from ui_wait_handshake, got: ${JSON.stringify(noopToastTexts)}`
  );
  assert.equal(noopToastTexts.some((txt) => txt.includes('窗口绑定成功')), false);
  assert.equal(verifiedConvIdRef.current, '', 'noop:true must NOT pollute verifiedConvIdRef');

  // 4. handleSwitchWindowMode -> pending: true & noop: true
  toasts.length = 0;
  bindHandler = async () => ({
    ok: true,
    pending: true,
    noop: false,
    pendingRebind: pendingBound,
    boundConversationId: '',
    state: { ...baseState, pendingRebinds: [pendingBound] },
  });
  await latestApi.handleSwitchWindowMode(target, 'bound', 'conv-new', 'New Window');
  const directPendingToasts = toasts.map(extractToastText);
  assert.ok(
    directPendingToasts.some((txt) => txt.includes('「待生效 -> codex」已进入待生效队列，空闲后自动切换')),
    `handleSwitchWindowMode pending:true must toast queued message, got: ${JSON.stringify(directPendingToasts)}`
  );
  assert.equal(directPendingToasts.some((txt) => txt.includes('已绑定到窗口')), false);

  toasts.length = 0;
  bindHandler = async () => ({
    ok: true,
    pending: false,
    noop: true,
    pendingRebind: null,
    boundConversationId: 'conv-old',
    state: baseState,
  });
  await latestApi.handleSwitchWindowMode(target, 'bound', 'conv-old', 'Old Window');
  assert.ok(
    toasts.map(extractToastText).some((txt) => txt.includes('目标绑定未变化，已清除待生效切换')),
    `handleSwitchWindowMode noop:true must toast noop message, got: ${JSON.stringify(toasts.map(extractToastText))}`
  );

  // 5. handleUnbind -> pending: true & noop: true
  toasts.length = 0;
  const pendingUnbind = makePending({ subscriptionId: 'sub:a:control', windowMode: 'unbind', revision: 4 });
  bindHandler = async () => ({
    ok: true,
    pending: true,
    noop: false,
    pendingRebind: pendingUnbind,
    state: { ...baseState, pendingRebinds: [pendingUnbind] },
  });
  await latestApi.handleUnbind(target);
  const unbindPendingToasts = toasts.map(extractToastText);
  assert.ok(
    unbindPendingToasts.some(
      (txt) => txt.includes('已加入待解绑队列') && txt.includes('已加入待解绑队列，空闲后自动解除')
    ),
    `handleUnbind pending:true must toast unbind-specific queued message, got: ${JSON.stringify(unbindPendingToasts)}`
  );
  assert.equal(unbindPendingToasts.some((txt) => txt.includes('已解除')), false);
  assert.equal(unbindPendingToasts.some((txt) => txt.includes('空闲后自动切换')), false);

  toasts.length = 0;
  bindHandler = async () => ({
    ok: true,
    pending: false,
    noop: true,
    pendingRebind: null,
    state: baseState,
  });
  await latestApi.handleUnbind(target);
  assert.ok(
    toasts.map(extractToastText).some((txt) => txt.includes('目标绑定未变化，已清除待生效切换')),
    `handleUnbind noop:true must toast noop message, got: ${JSON.stringify(toasts.map(extractToastText))}`
  );
  assert.ok(appliedStates.length >= 4);
});

test('AC-2 hook: useWindowHandshake.handleResolvePendingRebind invokes ui_pending_rebind for apply/cancel and surfaces activeOccupancyCount warning', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-resolve-' });
  const ui = await harness.loadBundle({
    entryCode: `export { useWindowHandshake } from '@/hooks/useWindowHandshake';`,
  });

  const baseState = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, repo: 'acme/app', enabled: true }],
    subscriptions: [makeSub({ id: 'sub:a:control', conversationId: 'conv-old' })],
    agentStates: {},
    pendingRebinds: [],
  });

  const calls = [];
  const toasts = [];
  const appliedStates = [];
  let resolveHandler = async () => ({ ok: true, applied: true, activeOccupancyCount: 0, state: baseState });
  let latestApi = null;

  await harness.mount(
    () => {
      latestApi = ui.useWindowHandshake({
        state: baseState,
        activeScopeKey: SCOPE_A,
        activeRepo: 'acme/app',
        thisWindow: { convId: 'conv-old', source: 'host', identifiedAt: 0 },
        appRef: { current: null },
        paneNonceRef: { current: '' },
        paneIdentifiedConvRef: { current: null },
        verifiedConvIdRef: { current: 'conv-old' },
        setPaneIdentifiedConv: () => {},
        setErrorMsg: () => {},
        setChangingRepo: () => {},
        onOpenRoleDetailById: () => {},
        onCloseActivitySheet: () => {},
        beginBusy: () => 1,
        endBusy: () => {},
        callUiTool: async (name, args) => {
          calls.push({ name, args });
          if (name === 'ui_pending_rebind') return resolveHandler(args);
          return { ok: true };
        },
        applyNextState: (next) => appliedStates.push(next),
        toast: (opts) => toasts.push(opts),
      });
      return null;
    },
    {},
    { ui }
  );

  assert.equal(typeof latestApi.handleResolvePendingRebind, 'function', 'useWindowHandshake must expose handleResolvePendingRebind');

  const record = makePending({
    subscriptionId: 'sub:a:worker',
    memberId: 'w-1',
    revision: 4,
    windowMode: 'bound',
    targetHostId: 'codex',
  });

  // 1. apply with activeOccupancyCount = 2 -> non-blocking warning toast
  resolveHandler = async () => ({
    ok: true,
    applied: true,
    activeOccupancyCount: 2,
    pendingRebind: null,
    state: baseState,
  });
  await latestApi.handleResolvePendingRebind(record, 'apply');
  assert.equal(calls.at(-1)?.name, 'ui_pending_rebind');
  assert.equal(calls.at(-1)?.args?.subscriptionId, 'sub:a:worker');
  assert.equal(calls.at(-1)?.args?.memberId, 'w-1');
  assert.equal(calls.at(-1)?.args?.action, 'apply');
  assert.equal(calls.at(-1)?.args?.expectedRevision, 4);
  assert.notEqual(toasts.at(-1)?.variant, 'destructive', 'activeOccupancyCount toast must be non-blocking');
  assert.ok(
    extractToastText(toasts.at(-1)).includes('已立即生效；旧端仍有 2 个活跃占用，未强杀旧会话'),
    `Expected active occupancy toast, got: ${JSON.stringify(toasts.at(-1))}`
  );

  // 2. apply with activeOccupancyCount = 0 -> clean success toast (no occupancy warning)
  toasts.length = 0;
  resolveHandler = async () => ({
    ok: true,
    applied: true,
    activeOccupancyCount: 0,
    pendingRebind: null,
    state: baseState,
  });
  await latestApi.handleResolvePendingRebind(record, 'apply');
  assert.notEqual(toasts.at(-1)?.variant, 'destructive');
  assert.equal(extractToastText(toasts.at(-1)).includes('活跃占用'), false);

  // 3. cancel
  toasts.length = 0;
  resolveHandler = async () => ({
    ok: true,
    cancelled: true,
    pendingRebind: null,
    state: baseState,
  });
  await latestApi.handleResolvePendingRebind(record, 'cancel');
  assert.equal(calls.at(-1)?.name, 'ui_pending_rebind');
  assert.equal(calls.at(-1)?.args?.action, 'cancel');
  assert.equal(calls.at(-1)?.args?.expectedRevision, 4);
  assert.notEqual(toasts.at(-1)?.variant, 'destructive');
  assert.equal(appliedStates.length, 3);

  // 4. control offline / readonly write rejection
  toasts.length = 0;
  resolveHandler = async () => ({ pending: true, controlOffline: true });
  await latestApi.handleResolvePendingRebind(record, 'apply');
  assert.ok(
    extractToastText(toasts.at(-1)).includes('当前为只读投影'),
    `Readonly pending response must toast read-only notice, got: ${JSON.stringify(toasts.at(-1))}`
  );
});

test('AC-1 App E2E: TeamOffice renders all 3 pendingRebind labels safely (truncate, pool member isolation, reserveHostSlot placeholder, scope isolation)', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-office-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ToastProvider } from '@/components/ui/toaster';
      export { App } from '@/App';
    `,
  });

  const longHost = 'codex-very-long-remote-host-name-for-truncation-check';
  const ctrlSub = makeSub({
    id: 'sub:a:control',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    conversationId: 'conv-ctrl-a',
  });
  const planSub = makeSub({
    id: 'sub:a:plan',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    conversationId: 'conv-plan-a',
  });
  const judgeSub = makeSub({
    id: 'sub:a:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    conversationId: 'conv-judge-a',
  });
  const workerSub = makeSub({
    id: 'sub:a:worker',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    nodeId: '',
    hostId: '',
    boundNodeId: '',
    boundHostId: '',
    poolMembers: [
      {
        memberId: 'w-1',
        unit: 'Worker-A',
        windowMode: 'bound',
        conversationId: 'conv-w1',
        windowBound: true,
        boundNodeId: NODE_CENTER,
        boundHostId: 'antigravity',
        nodeId: NODE_CENTER,
        hostId: 'antigravity',
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
      {
        memberId: 'w-2',
        unit: 'Worker-B',
        windowMode: 'bound',
        conversationId: 'conv-w2',
        windowBound: true,
        boundNodeId: NODE_CENTER,
        boundHostId: 'antigravity',
        nodeId: NODE_CENTER,
        hostId: 'antigravity',
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });
  const sensorSub = makeSub({
    id: 'sub:a:sensor',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: '',
    hostId: '',
  });
  const repoBSub = makeSub({
    id: 'sub:b:control',
    scopeKey: SCOPE_B,
    accountId: 'acct-b',
    name: 'Control-B',
    unit: 'Control-B',
    conversationId: 'conv-ctrl-b',
  });

  const subsA = [ctrlSub, planSub, judgeSub, workerSub, sensorSub];
  const appState = makeBaseAppState({
    repos: [
      { id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true },
      { id: 'r-b', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'acct-b', repo: 'acme/app', enabled: true },
    ],
    subscriptions: [...subsA, repoBSub],
    agentStates: {
      [SCOPE_A]: subsA.map((s) => makeAgent(s)),
      [SCOPE_B]: [makeAgent(repoBSub)],
    },
    pendingRebinds: [
      makePending({ subscriptionId: 'sub:a:control', windowMode: 'bound', targetHostId: longHost, revision: 1 }),
      makePending({ subscriptionId: 'sub:a:plan', windowMode: 'ephemeral', targetHostId: '', revision: 2 }),
      makePending({ subscriptionId: 'sub:a:judge', windowMode: 'unbind', targetHostId: '', revision: 3 }),
      makePending({ subscriptionId: 'sub:a:worker', memberId: 'w-1', windowMode: 'bound', targetHostId: '', targetNodeId: NODE_PEER_A, revision: 4 }),
      makePending({ subscriptionId: 'sub:b:control', scopeKey: SCOPE_B, windowMode: 'bound', targetHostId: 'leak-sentinel-host', revision: 5 }),
    ],
  });

  ui.__mockAppControl.hostContext = { conversationId: 'conv-ctrl-a', theme: 'light' };
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(appState) }] };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted);

  const findStation = (deskId) => {
    const deskBtn = mounted.findAll((n) => n.props?.['data-desk'] === deskId)[0];
    assert.ok(deskBtn, `Desk button ${deskId} should be rendered`);
    return deskBtn.parent?.parent || deskBtn;
  };

  const ctrlStation = findStation('sub:a:control');
  const planStation = findStation('sub:a:plan');
  const judgeStation = findStation('sub:a:judge');
  const w1Station = findStation('w-1');
  const w2Station = findStation('w-2');
  const sensorStation = findStation('sub:a:sensor');

  assert.ok(mounted.textOf(ctrlStation).includes(`待生效 -> ${longHost}`), 'Control desk must show bound host pending badge');
  assert.ok(mounted.textOf(planStation).includes('待生效 -> 自动新开'), 'Planner desk must show ephemeral pending badge');
  assert.ok(mounted.textOf(judgeStation).includes('待生效 -> 解绑'), 'Judge desk must show unbind pending badge');
  assert.ok(mounted.textOf(w1Station).includes(`待生效 -> ${NODE_PEER_A}`), 'Worker-A desk must show nodeId fallback pending badge');
  assert.equal(mounted.textOf(w2Station).includes('待生效'), false, 'Worker-B desk must NOT show Worker-A pending badge');
  assert.equal(mounted.textOf().includes('leak-sentinel-host'), false, 'Repo B pendingRebind must NOT leak into Repo A TeamOffice');
  assert.equal(mounted.textOf().includes(MIDDLE_DOT), false, 'Rendered UI must contain zero U+00B7 characters');

  const ctrlPendingNodes = collectBadgeNodesContaining(mounted, `待生效 -> ${longHost}`, ctrlStation);
  assert.ok(ctrlPendingNodes.length >= 1);
  const badgeClasses = findAncestorWithClass(ctrlPendingNodes[0]);
  assert.match(badgeClasses, /\bmax-w-full\b/, 'TeamOffice pending badge must constrain max-w-full');
  assert.match(badgeClasses, /\btruncate\b/, 'TeamOffice pending badge must truncate long host names');

  const sensorPlaceholders = mounted.findAll((n) => n.props?.['data-host-slot'] === 'placeholder', sensorStation);
  assert.equal(sensorPlaceholders.length, 1, 'TeamOffice must preserve reserveHostSlot placeholder alignment');
});

test('AC-1 App E2E: TeamSheet shows exact label for single pendingRebind and 待生效 N for multi-member pool roles', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-teamsheet-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ToastProvider } from '@/components/ui/toaster';
      export { App } from '@/App';
    `,
  });

  const ctrlSub = makeSub({ id: 'sub:a:control', name: 'Control', unit: 'Control', role: 'control' });
  const planSub = makeSub({ id: 'sub:a:plan', name: 'Planner', unit: 'Planner', role: 'planner', conversationId: 'conv-plan-a' });
  const unboundJudge = makeSub({
    id: 'sub:a:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
  });
  const poolSingle = makeSub({
    id: 'sub:a:pool-single',
    name: 'WorkerSingle',
    unit: 'WorkerSingle',
    role: 'worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    poolMembers: [
      { memberId: 'ws-1', unit: 'WS-1', windowMode: 'bound', conversationId: 'conv-w1', windowBound: true, model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'ws-2', unit: 'WS-2', windowMode: 'bound', conversationId: 'conv-w2', windowBound: true, model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  const poolMulti = makeSub({
    id: 'sub:a:pool-multi',
    name: 'WorkerMulti',
    unit: 'WorkerMulti',
    role: 'worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    poolMembers: [
      { memberId: 'wm-1', unit: 'WM-1', windowMode: 'bound', conversationId: 'conv-w1', windowBound: true, model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'wm-2', unit: 'WM-2', windowMode: 'bound', conversationId: 'conv-w2', windowBound: true, model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });
  const repoBSub = makeSub({
    id: 'sub:b:control',
    scopeKey: SCOPE_B,
    accountId: 'acct-b',
    name: 'Control-B',
    unit: 'Control-B',
  });

  const subsA = [ctrlSub, planSub, unboundJudge, poolSingle, poolMulti];
  const appState = makeBaseAppState({
    repos: [
      { id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true },
      { id: 'r-b', scopeKey: SCOPE_B, gitHost: 'github.com', accountId: 'acct-b', repo: 'acme/app', enabled: true },
    ],
    subscriptions: [...subsA, repoBSub],
    agentStates: {
      [SCOPE_A]: subsA.map((s) => makeAgent(s)),
      [SCOPE_B]: [makeAgent(repoBSub)],
    },
    pendingRebinds: [
      makePending({ subscriptionId: 'sub:a:control', windowMode: 'unbind', revision: 1 }),
      makePending({ subscriptionId: 'sub:a:plan', windowMode: 'ephemeral', revision: 2 }),
      makePending({ subscriptionId: 'sub:a:judge', windowMode: 'bound', targetHostId: '', targetNodeId: NODE_PEER_A, revision: 3 }),
      makePending({ subscriptionId: 'sub:a:pool-single', memberId: 'ws-1', windowMode: 'bound', targetHostId: 'codex', revision: 4 }),
      makePending({ subscriptionId: 'sub:a:pool-multi', memberId: 'wm-1', windowMode: 'bound', targetHostId: 'codex', revision: 5 }),
      makePending({ subscriptionId: 'sub:a:pool-multi', memberId: 'wm-2', windowMode: 'ephemeral', revision: 6 }),
      makePending({ subscriptionId: 'sub:b:control', scopeKey: SCOPE_B, windowMode: 'bound', targetHostId: 'leak-sentinel-host', revision: 7 }),
    ],
  });

  ui.__mockAppControl.hostContext = { conversationId: 'conv-ctrl-a', theme: 'light' };
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(appState) }] };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted);

  const openTeamBtn = findButtonIncludingText(mounted, '管理团队');
  assert.ok(openTeamBtn, '管理团队 button must exist');
  mounted.clickElement(openTeamBtn);
  await flushUi(mounted);

  const fullText = mounted.textOf();
  assert.ok(fullText.includes('团队成员'), 'TeamSheet should be open');
  assert.ok(fullText.includes('待生效 -> 解绑'), 'TeamSheet must show unbind pending label');
  assert.ok(fullText.includes('待生效 -> 自动新开'), 'TeamSheet must show ephemeral pending label');
  assert.ok(fullText.includes(`待生效 -> ${NODE_PEER_A}`), 'TeamSheet must show unbound role pending label without crashing');
  assert.ok(fullText.includes('待绑定'), 'Unbound role with pendingRebind must still display 待绑定');
  assert.ok(fullText.includes('待生效 -> codex'), 'Single-member pool pending must show exact label');
  assert.ok(fullText.includes('待生效 2'), 'Multi-member pool pending must summarize as 待生效 2');
  assert.equal(fullText.includes('leak-sentinel-host'), false, 'Repo B pendingRebind must NOT leak into TeamSheet');
  assert.equal(fullText.includes(MIDDLE_DOT), false, 'TeamSheet must contain zero U+00B7 characters');
});

test('AC-2 & AC-3 App E2E: RoleDetailSheet renders badge, livenessProbe=none hint, single-click apply/cancel without confirm dialog, occupancy warning, and disables actions on control_offline', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-detail-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ToastProvider } from '@/components/ui/toaster';
      export { App } from '@/App';
    `,
  });

  const codexOldSub = makeSub({
    id: 'sub:a:codex-role',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    conversationId: 'conv-plan-a',
    boundNodeId: NODE_PEER_A,
    boundHostId: 'codex',
    nodeId: NODE_PEER_A,
    hostId: 'codex',
  });
  const apiOldSub = makeSub({
    id: 'sub:a:api-role',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    conversationId: 'conv-judge-a',
    boundNodeId: NODE_CENTER,
    boundHostId: 'antigravity',
    nodeId: NODE_CENTER,
    hostId: 'antigravity',
  });
  const poolSub = makeSub({
    id: 'sub:a:pool',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    nodeId: '',
    hostId: '',
    boundNodeId: '',
    boundHostId: '',
    poolMembers: [
      { memberId: 'w-1', unit: 'Worker-A', windowMode: 'bound', conversationId: 'conv-w1', windowBound: true, boundNodeId: NODE_PEER_B, boundHostId: 'deepseek-harness', nodeId: NODE_PEER_B, hostId: 'deepseek-harness', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
      { memberId: 'w-2', unit: 'Worker-B', windowMode: 'bound', conversationId: 'conv-w2', windowBound: true, boundNodeId: NODE_CENTER, boundHostId: 'antigravity', nodeId: NODE_CENTER, hostId: 'antigravity', model: 'inherit', fallbackModels: [], modelFamily: '', capabilities: [], maxConcurrent: 1, enabled: true },
    ],
  });

  const subs = [codexOldSub, apiOldSub, poolSub];
  const initialPendings = [
    makePending({ subscriptionId: 'sub:a:codex-role', windowMode: 'bound', targetHostId: 'antigravity', targetNodeId: NODE_CENTER, revision: 7 }),
    makePending({ subscriptionId: 'sub:a:api-role', windowMode: 'unbind', revision: 5 }),
    makePending({ subscriptionId: 'sub:a:pool', memberId: 'w-1', windowMode: 'ephemeral', revision: 9 }),
  ];

  const makeLiveState = (overrides = {}) =>
    makeBaseAppState({
      repos: [{ id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true }],
      subscriptions: subs,
      agentStates: { [SCOPE_A]: subs.map((s) => makeAgent(s)) },
      pendingRebinds: initialPendings,
      currentConversationId: 'conv-ctrl-a',
      ...overrides,
    });

  let activeState = makeLiveState();
  const toolCalls = [];
  ui.__mockAppControl.hostContext = { conversationId: 'conv-ctrl-a', theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'ui_get_state') {
      return { content: [{ type: 'text', text: JSON.stringify(activeState) }] };
    }
    if (name === 'ui_action' && args?.action === 'ui_pending_rebind') {
      const params = args.params || {};
      if (params.action === 'apply') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                applied: true,
                activeOccupancyCount: 3,
                pendingRebind: null,
                state: {
                  ...activeState,
                  pendingRebinds: activeState.pendingRebinds.filter(
                    (p) => !(p.subscriptionId === params.subscriptionId && (p.memberId || '') === (params.memberId || ''))
                  ),
                },
              }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              cancelled: true,
              pendingRebind: null,
              state: {
                ...activeState,
                pendingRebinds: activeState.pendingRebinds.filter(
                  (p) => !(p.subscriptionId === params.subscriptionId && (p.memberId || '') === (params.memberId || ''))
                ),
              },
            }),
          },
        ],
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  // Subcase 1: Online, old host is codex (livenessProbe: 'none') while viewer hostInfo is antigravity (livenessProbe: 'api')
  const mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted);

  const planDesk = mounted.findAll((n) => n.props?.['data-desk'] === 'sub:a:codex-role')[0];
  assert.ok(planDesk, 'Planner desk must exist');
  mounted.clickElement(planDesk);
  await flushUi(mounted);

  let text = mounted.textOf();
  assert.ok(text.includes('待生效 -> antigravity'), 'RoleDetailSheet must show pending badge');
  assert.ok(text.includes(PROBE_NONE_HINT), 'RoleDetailSheet must show honest probe hint when old host has livenessProbe === none');
  const applyBtn = findButtonByText(mounted, '立即生效');
  const cancelBtn = findButtonByText(mounted, '取消');
  assert.ok(applyBtn, 'RoleDetailSheet must render 立即生效 button');
  assert.ok(cancelBtn, 'RoleDetailSheet must render 取消 button');
  assert.equal(Boolean(applyBtn.props?.disabled), false, '立即生效 must be enabled online');
  assert.equal(Boolean(cancelBtn.props?.disabled), false, '取消 must be enabled online');

  // Single click apply -> NO confirmation dialog, direct ui_pending_rebind call, occupancy warning toast
  mounted.clickElement(applyBtn);
  await flushUi(mounted);
  const applyCall = toolCalls.find((c) => c.name === 'ui_action' && c.args?.action === 'ui_pending_rebind');
  assert.ok(applyCall, 'Clicking 立即生效 must immediately call ui_pending_rebind without confirmation modal');
  assert.equal(applyCall.args?.params?.subscriptionId, 'sub:a:codex-role');
  assert.equal(applyCall.args?.params?.action, 'apply');
  assert.equal(applyCall.args?.params?.expectedRevision, 7);
  assert.ok(mounted.textOf().includes('已立即生效；旧端仍有 3 个活跃占用，未强杀旧会话'));
  assert.equal(mounted.textOf().includes('确认生效'), false, 'Must not pop extra confirm dialog');
  mounted.unmount();

  // Subcase 2: Online, old host is antigravity (livenessProbe: 'api') -> must NOT show none-probe hint; single-click cancel
  toolCalls.length = 0;
  activeState = makeLiveState();
  const mountedApi = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mountedApi);
  mountedApi.clickElement(mountedApi.findAll((n) => n.props?.['data-desk'] === 'sub:a:api-role')[0]);
  await flushUi(mountedApi);
  text = mountedApi.textOf();
  assert.ok(text.includes('待生效 -> 解绑'));
  assert.equal(text.includes(PROBE_NONE_HINT), false, 'livenessProbe === api old host must NOT show none-probe hint');
  const cancelBtnApi = findButtonByText(mountedApi, '取消');
  assert.ok(cancelBtnApi);
  mountedApi.clickElement(cancelBtnApi);
  await flushUi(mountedApi);
  const cancelCall = toolCalls.find((c) => c.name === 'ui_action' && c.args?.action === 'ui_pending_rebind');
  assert.ok(cancelCall, 'Clicking 取消 must immediately call ui_pending_rebind without confirmation modal');
  assert.equal(cancelCall.args?.params?.subscriptionId, 'sub:a:api-role');
  assert.equal(cancelCall.args?.params?.action, 'cancel');
  assert.equal(cancelCall.args?.params?.expectedRevision, 5);
  mountedApi.unmount();

  // Subcase 3: Pool member pending inside RoleDetailSheet (w-1 has deepseek-harness livenessProbe: 'none', w-2 has none)
  toolCalls.length = 0;
  activeState = makeLiveState();
  const mountedPool = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mountedPool);
  mountedPool.clickElement(mountedPool.findAll((n) => n.props?.['data-desk'] === 'w-1')[0]);
  await flushUi(mountedPool);
  text = mountedPool.textOf();
  assert.ok(text.includes('待生效 -> 自动新开'));
  assert.ok(text.includes(PROBE_NONE_HINT), 'Pool member with deepseek-harness livenessProbe === none must show probe hint');
  const poolApplyButtons = mountedPool.findAll((n) => n.tag === 'button' && mountedPool.textOf(n).trim() === '立即生效');
  assert.equal(poolApplyButtons.length, 1, 'Only w-1 (not w-2) should render 立即生效 button');
  mountedPool.clickElement(poolApplyButtons[0]);
  await flushUi(mountedPool);
  const poolApplyCall = toolCalls.find((c) => c.name === 'ui_action' && c.args?.action === 'ui_pending_rebind');
  assert.equal(poolApplyCall?.args?.params?.subscriptionId, 'sub:a:pool');
  assert.equal(poolApplyCall?.args?.params?.memberId, 'w-1');
  assert.equal(poolApplyCall?.args?.params?.expectedRevision, 9);
  mountedPool.unmount();

  // Subcase 4: local hostInfo fallback livenessProbe === 'none' when hostRuntimes has no matching entry
  const localDshSub = makeSub({
    id: 'sub:a:dsh-local',
    name: 'Sensor',
    unit: 'Sensor',
    role: 'sensor',
    conversationId: 'conv-sensor-a',
    boundNodeId: NODE_CENTER,
    boundHostId: 'deepseek-harness',
    nodeId: NODE_CENTER,
    hostId: 'deepseek-harness',
  });
  activeState = makeLiveState({
    subscriptions: [...subs, localDshSub],
    agentStates: { [SCOPE_A]: [...subs, localDshSub].map((s) => makeAgent(s)) },
    pendingRebinds: [
      ...initialPendings,
      makePending({ subscriptionId: 'sub:a:dsh-local', windowMode: 'unbind', revision: 11 }),
    ],
    hostInfo: {
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      capabilities: {
        dispatchTransport: 'pull-only',
        livenessProbe: 'none',
        uiSurface: 'native-sidebar',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'panel-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
      },
    },
    hostRuntimes: [],
  });
  const mountedFallback = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mountedFallback);
  mountedFallback.clickElement(mountedFallback.findAll((n) => n.props?.['data-desk'] === 'sub:a:dsh-local')[0]);
  await flushUi(mountedFallback);
  assert.ok(
    mountedFallback.textOf().includes(PROBE_NONE_HINT),
    'When hostRuntimes lacks entry for local host, RoleDetailSheet must fall back to hostInfo.capabilities.livenessProbe'
  );
  mountedFallback.unmount();

  // Subcase 5: control_offline (readonly === true) strictly disables 立即生效 and 取消
  toolCalls.length = 0;
  activeState = makeLiveState({
    connectionState: 'control_offline',
    readonlySnapshot: true,
    controlOnline: false,
  });
  const mountedOffline = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mountedOffline);
  mountedOffline.clickElement(mountedOffline.findAll((n) => n.props?.['data-desk'] === 'sub:a:codex-role')[0]);
  await flushUi(mountedOffline);
  const offlineApply = findButtonByText(mountedOffline, '立即生效');
  const offlineCancel = findButtonByText(mountedOffline, '取消');
  assert.ok(offlineApply, 'Offline RoleDetailSheet should still show 立即生效 (disabled)');
  assert.ok(offlineCancel, 'Offline RoleDetailSheet should still show 取消 (disabled)');
  assert.equal(Boolean(offlineApply.props?.disabled), true, '立即生效 must be strictly disabled when control_offline');
  assert.equal(Boolean(offlineCancel.props?.disabled), true, '取消 must be strictly disabled when control_offline');
  assert.equal(
    toolCalls.filter((c) => c.name === 'ui_action' && c.args?.action === 'ui_pending_rebind').length,
    0,
    'Offline RoleDetailSheet must NOT dispatch ui_pending_rebind on mount'
  );
});

test('AC-3 regression: resolveOldHostLivenessProbe & RoleDetailSheet isolate requestedBy* and member/sub layers across ephemeral and pool roles', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-pending-rebind-probe-regression-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export * as bindingStatus from '@/lib/binding-status';
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ToastProvider } from '@/components/ui/toaster';
      export { App } from '@/App';
    `,
  });
  const { resolveOldHostLivenessProbe } = ui.bindingStatus;
  assert.equal(typeof resolveOldHostLivenessProbe, 'function');

  const runtimesApiCenter = [
    { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', capabilities: { livenessProbe: 'api' } },
    { nodeId: NODE_PEER_A, hostId: 'codex', online: true, status: 'online', capabilities: { livenessProbe: 'none' } },
  ];
  const runtimesNoneCenter = [
    { nodeId: NODE_CENTER, hostId: 'deepseek-harness', online: true, status: 'online', capabilities: { livenessProbe: 'none' } },
    { nodeId: NODE_PEER_A, hostId: 'antigravity', online: true, status: 'online', capabilities: { livenessProbe: 'api' } },
  ];

  // 1. Unpinned ephemeral on Center (antigravity, api) with requestedByHostId = 'codex' -> 'api'
  const ephemApiSub = makeSub({
    id: 'sub:a:ephem-api',
    name: 'Planner',
    unit: 'Planner',
    role: 'planner',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: '',
    hostId: '',
  });
  const ephemApiPending = makePending({
    subscriptionId: 'sub:a:ephem-api',
    windowMode: 'bound',
    targetNodeId: NODE_PEER_A,
    targetHostId: 'codex',
    requestedByNodeId: NODE_PEER_A,
    requestedByHostId: 'codex',
    revision: 12,
  });
  assert.equal(
    resolveOldHostLivenessProbe({
      sub: ephemApiSub,
      pendingRebind: ephemApiPending,
      hostRuntimes: runtimesApiCenter,
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
      hostInfo: { id: 'codex', name: 'Codex', capabilities: { livenessProbe: 'none' } },
    }),
    'api',
    'Unpinned ephemeral on Center(api) with requestedByHostId=codex must resolve to api'
  );

  // 2. Unpinned ephemeral on Center (deepseek-harness, none) with requestedByHostId = 'antigravity' -> 'none'
  const ephemNoneSub = makeSub({
    id: 'sub:a:ephem-none',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: '',
    hostId: '',
  });
  const ephemNonePending = makePending({
    subscriptionId: 'sub:a:ephem-none',
    windowMode: 'bound',
    targetNodeId: NODE_PEER_A,
    targetHostId: 'antigravity',
    requestedByNodeId: NODE_PEER_A,
    requestedByHostId: 'antigravity',
    revision: 13,
  });
  assert.equal(
    resolveOldHostLivenessProbe({
      sub: ephemNoneSub,
      pendingRebind: ephemNonePending,
      hostRuntimes: runtimesNoneCenter,
      centerNodeId: NODE_CENTER,
      centerHostId: 'deepseek-harness',
      hostInfo: { id: 'antigravity', name: 'Antigravity', capabilities: { livenessProbe: 'api' } },
    }),
    'none',
    'Unpinned ephemeral on Center(none) with requestedByHostId=antigravity must resolve to none'
  );

  // 3. Pool member boundHostId='codex', member.boundNodeId='', member.nodeId='', while sub.boundNodeId=NODE_CENTER('api') -> 'none'
  const crossLayerPoolSub = makeSub({
    id: 'sub:a:pool-cross',
    name: 'Worker',
    unit: 'Worker',
    role: 'worker',
    routeMode: 'pool',
    conversationId: '',
    windowBound: false,
    boundNodeId: NODE_CENTER,
    boundHostId: '',
    nodeId: '',
    hostId: '',
    poolMembers: [
      {
        memberId: 'w-codex',
        unit: 'Worker-Codex',
        windowMode: 'bound',
        conversationId: 'conv-w-codex',
        windowBound: true,
        boundNodeId: '',
        boundHostId: 'codex',
        nodeId: '',
        hostId: '',
        model: 'inherit',
        fallbackModels: [],
        modelFamily: '',
        capabilities: [],
        maxConcurrent: 1,
        enabled: true,
      },
    ],
  });
  const poolCrossPending = makePending({
    subscriptionId: 'sub:a:pool-cross',
    memberId: 'w-codex',
    windowMode: 'ephemeral',
    targetNodeId: NODE_CENTER,
    targetHostId: 'antigravity',
    requestedByNodeId: NODE_CENTER,
    requestedByHostId: 'antigravity',
    revision: 14,
  });
  assert.equal(
    resolveOldHostLivenessProbe({
      sub: crossLayerPoolSub,
      member: crossLayerPoolSub.poolMembers[0],
      pendingRebind: poolCrossPending,
      hostRuntimes: runtimesApiCenter,
      centerNodeId: NODE_CENTER,
      centerHostId: 'antigravity',
    }),
    'none',
    'Pool member with boundHostId=codex and empty nodeId must NOT inherit sub.boundNodeId=NODE_CENTER(api)'
  );

  // E2E check in RoleDetailSheet for all 3 scenarios
  const e2eStateApi = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true }],
    subscriptions: [ephemApiSub, crossLayerPoolSub],
    agentStates: { [SCOPE_A]: [makeAgent(ephemApiSub), makeAgent(crossLayerPoolSub)] },
    pendingRebinds: [ephemApiPending, poolCrossPending],
    hostRuntimes: runtimesApiCenter,
  });
  let currentState = e2eStateApi;
  ui.__mockAppControl.hostContext = { conversationId: 'conv-ctrl-a', theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(currentState) }] };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mounted1 = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted1);
  mounted1.clickElement(mounted1.findAll((n) => n.props?.['data-desk'] === 'sub:a:ephem-api')[0]);
  await flushUi(mounted1);
  assert.equal(
    mounted1.textOf().includes(PROBE_NONE_HINT),
    false,
    'RoleDetailSheet must NOT show none-probe hint for unpinned ephemeral on Center(api) requested by codex'
  );
  const headerBadges = mounted1.findAll((n) => n.props?.['data-pending-rebind'] === '待生效 -> codex');
  assert.ok(headerBadges.length >= 1, 'RoleDetailSheet header badge should expose data-pending-rebind');
  assert.equal(headerBadges[0].props?.title, '待生效 -> codex');
  mounted1.unmount();

  const mounted3 = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted3);
  mounted3.clickElement(mounted3.findAll((n) => n.props?.['data-desk'] === 'w-codex')[0]);
  await flushUi(mounted3);
  assert.ok(
    mounted3.textOf().includes(PROBE_NONE_HINT),
    'RoleDetailSheet must show none-probe hint for pool member boundHostId=codex even when sub.boundNodeId=NODE_CENTER'
  );
  mounted3.unmount();

  currentState = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true }],
    subscriptions: [ephemNoneSub],
    agentStates: { [SCOPE_A]: [makeAgent(ephemNoneSub)] },
    pendingRebinds: [ephemNonePending],
    hostRuntimes: runtimesNoneCenter,
    hostInfo: {
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      capabilities: {
        dispatchTransport: 'pull-only',
        livenessProbe: 'none',
        uiSurface: 'native-sidebar',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'panel-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
      },
    },
  });
  const mounted2 = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted2);
  mounted2.clickElement(mounted2.findAll((n) => n.props?.['data-desk'] === 'sub:a:ephem-none')[0]);
  await flushUi(mounted2);
  assert.ok(
    mounted2.textOf().includes(PROBE_NONE_HINT),
    'RoleDetailSheet must show none-probe hint for unpinned ephemeral on Center(none) requested by antigravity'
  );
  mounted2.unmount();
});

test('Issue #348 App E2E: non-Control unbind dialog, toast degradation, post-unbind ephemeral workstation states, and Thin Client isolation', async (t) => {
  const harness = createUiTestHarness(t, { prefix: 'gtd-issue-348-app-e2e-' });
  const ui = await harness.loadBundle({
    entryCode: `
      export { TooltipProvider } from '@/components/ui/tooltip';
      export { ToastProvider } from '@/components/ui/toaster';
      export { App } from '@/App';
    `,
  });

  const CLEANUP_NONE_WARNING = '当前宿主不支持自动归档或删除旧对话，需手动清理';
  const CLEANUP_ARCHIVE_ONLY_DELETE_WARNING = '当前宿主仅支持归档，不会自动删除旧对话';

  const makePoolBound = () =>
    makeSub({
      id: 'sub:a:worker',
      name: 'Worker',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      conversationId: '',
      windowBound: false,
      nodeId: '',
      hostId: '',
      boundNodeId: '',
      boundHostId: '',
      poolMembers: [
        {
          memberId: 'w-1',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: 'conv-w1',
          windowBound: true,
          boundNodeId: NODE_PEER_A,
          boundHostId: 'codex',
          nodeId: NODE_PEER_A,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    });

  // Scenario 1: archive-only Center with delete policy -> TeamOffice menu unbind -> dialog -> toast -> post-unbind ephemeral state
  const ctrlSub = makeSub({
    id: 'sub:a:control',
    name: 'Control',
    unit: 'Control',
    role: 'control',
    conversationId: 'conv-ctrl-a',
  });
  const judgeBound = makeSub({
    id: 'sub:a:judge',
    name: 'Judge',
    unit: 'Judge',
    role: 'judge',
    routeMode: 'per-role',
    conversationId: '',
    windowBound: true,
    boundNodeId: NODE_PEER_A,
    boundHostId: 'codex',
    nodeId: NODE_PEER_A,
    hostId: 'codex',
  });
  const judgeReset = makeSub({
    ...judgeBound,
    routeMode: 'ephemeral',
    conversationId: '',
    windowBound: false,
    boundNodeId: '',
    boundHostId: '',
    nodeId: NODE_CENTER,
    hostId: 'codex',
  });
  const workerBound = makePoolBound();
  const workerReset = {
    ...workerBound,
    poolMembers: [
      {
        ...workerBound.poolMembers[0],
        windowMode: 'ephemeral',
        conversationId: '',
        windowBound: false,
        boundNodeId: '',
        boundHostId: '',
        nodeId: NODE_CENTER,
        hostId: 'codex',
      },
    ],
  };

  const baseArchiveOnly = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true }],
    subscriptions: [ctrlSub, judgeBound, workerBound],
    agentStates: { [SCOPE_A]: [makeAgent(ctrlSub), makeAgent(judgeBound), makeAgent(workerBound)] },
    hostInfo: {
      id: 'antigravity',
      name: 'Antigravity',
      capabilities: {
        dispatchTransport: 'cli-session',
        livenessProbe: 'api',
        uiSurface: 'mcp-apps-sidebar',
        lifecycleHooks: 'native-hook',
        sidecarHost: 'native-sidecar',
        sidecarControl: 'native',
        receiptProbe: 'api',
        replyRelay: 'bridge-event',
        sessionCleanup: 'archive-and-delete',
      },
    },
    hostRuntimes: [
      { nodeId: NODE_CENTER, hostId: 'codex', online: true, status: 'online', capabilities: { sessionCleanup: 'archive-only', livenessProbe: 'none' } },
      { nodeId: NODE_PEER_A, hostId: 'antigravity', online: true, status: 'online', capabilities: { sessionCleanup: 'archive-and-delete', livenessProbe: 'api' } },
    ],
  });
  const stateArchiveOnly = {
    ...baseArchiveOnly,
    controlMode: 'thin-client',
    localNodeId: NODE_PEER_A,
    centerHostId: 'codex',
    config: { ...baseArchiveOnly.config, ephemeralSessionCleanup: 'delete' },
  };
  const stateAfterJudgeUnbind = {
    ...stateArchiveOnly,
    config: { ...stateArchiveOnly.config, subscriptions: [ctrlSub, judgeReset, workerReset] },
    agentStates: { [SCOPE_A]: [makeAgent(ctrlSub), makeAgent(judgeReset), makeAgent(workerReset)] },
  };

  ui.__mockAppControl.hostContext = { conversationId: 'conv-ctrl-a', theme: 'dark' };
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(stateArchiveOnly) }] };
    if (name === 'ui_action' && args?.action === 'ui_bind_conversation' && args?.params?.windowMode === 'unbind') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, state: stateAfterJudgeUnbind }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };

  const mounted = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mounted);

  const judgeDeskBtn = mounted.findAll((n) => n.props?.['data-desk'] === 'sub:a:judge')[0];
  assert.ok(judgeDeskBtn, 'Judge desk must exist');
  const judgeStation = judgeDeskBtn.parent?.parent || judgeDeskBtn;
  const unbindItem = findButtonByText(mounted, '解除绑定', judgeStation);
  assert.ok(unbindItem, 'Judge desk menu must expose 解除绑定');
  mounted.clickElement(unbindItem);
  await flushUi(mounted);

  const dialog = mounted.findAll(
    (n) =>
      n.props?.['data-stub-content'] === '1' &&
      /目标角色/.test(mounted.textOf(n)) &&
      /解除.*绑定？/.test(mounted.textOf(n))
  )[0];
  assert.ok(dialog, 'Clicking 解除绑定 must open AlertDialog');
  const dialogText = mounted.textOf(dialog);
  assert.match(dialogText, /codex/);
  assert.match(dialogText, /自动新开窗口/);
  assert.match(dialogText, /清理策略/);
  assert.match(dialogText, /删除/);
  assert.equal(dialogText.includes('旧对话清理'), false);
  assert.equal(dialogText.includes('解绑后将自动'), false);
  assert.ok(dialogText.includes(CLEANUP_ARCHIVE_ONLY_DELETE_WARNING), `Expected archive-only warning in App dialog, got: ${dialogText}`);
  const confirmBtn = findButtonByText(mounted, '确认解绑', dialog);
  assert.ok(confirmBtn, 'Judge unbind dialog must keep 确认解绑');
  mounted.clickElement(confirmBtn);
  await flushUi(mounted);

  // Toast shows 已解除 + 自动新开窗口 + degradation warning
  const afterText = mounted.textOf();
  assert.match(afterText, /已解除/);
  assert.match(afterText, /自动新开窗口/);
  assert.ok(afterText.includes(CLEANUP_ARCHIVE_ONLY_DELETE_WARNING), 'Expected archive-only warning in completion toast');
  assert.equal(afterText.includes('还差 '), false, 'Post-unbind ephemeral non-Control & pool must not show setup yellow banner');
  assert.equal(afterText.includes(MIDDLE_DOT), false);

  // TeamOffice shows 空闲 + Center host codex, not 待绑定
  const postJudgeBtn = mounted.findAll((n) => n.props?.['data-desk'] === 'sub:a:judge')[0];
  const postJudgeStation = postJudgeBtn.parent?.parent || postJudgeBtn;
  assert.equal(postJudgeBtn.props?.['data-status'], 'idle');
  assert.ok(mounted.textOf(postJudgeStation).includes('空闲'));
  assert.ok(mounted.textOf(postJudgeStation).includes('codex'));
  assert.equal(mounted.textOf(postJudgeStation).includes('待绑定'), false);

  // RoleDetailSheet shows 自动新开窗口（免绑定） and keeps 更换 button enabled
  mounted.clickElement(postJudgeBtn);
  await flushUi(mounted);
  const detailText = mounted.textOf();
  assert.ok(detailText.includes('自动新开窗口（免绑定）'));
  const replaceBtn = findButtonByText(mounted, '更换');
  assert.ok(replaceBtn && !replaceBtn.props?.disabled, 'Post-unbind ephemeral role must retain enabled 更换 entry');

  // TeamSheet shows 自动新开窗口 without 待绑定
  mounted.clickElement(findButtonIncludingText(mounted, '管理团队'));
  await flushUi(mounted);
  assert.ok(mounted.textOf().includes('自动新开窗口'));
  assert.equal(mounted.textOf().includes('待绑定'), false);
  mounted.unmount();

  // Scenario 2: Thin Client (deepseek-harness, none) viewing healthy antigravity Center (archive-and-delete) must NOT show none warning
  const baseHealthyCenter = makeBaseAppState({
    repos: [{ id: 'r-a', scopeKey: SCOPE_A, gitHost: 'github.com', accountId: 'acct-a', repo: 'acme/app', enabled: true }],
    subscriptions: [ctrlSub, judgeBound],
    agentStates: { [SCOPE_A]: [makeAgent(ctrlSub), makeAgent(judgeBound)] },
    hostInfo: {
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      capabilities: {
        dispatchTransport: 'pull-only',
        livenessProbe: 'none',
        uiSurface: 'native-sidebar',
        lifecycleHooks: 'none',
        sidecarHost: 'managed-child',
        sidecarControl: 'panel-managed',
        receiptProbe: 'none',
        replyRelay: 'none',
        sessionCleanup: 'none',
      },
    },
    hostRuntimes: [
      { nodeId: NODE_CENTER, hostId: 'antigravity', online: true, status: 'online', capabilities: { sessionCleanup: 'archive-and-delete', livenessProbe: 'api' } },
      { nodeId: NODE_PEER_B, hostId: 'deepseek-harness', online: true, status: 'online', capabilities: { sessionCleanup: 'none', livenessProbe: 'none' } },
    ],
  });
  const tcState = {
    ...baseHealthyCenter,
    controlMode: 'thin-client',
    localNodeId: NODE_PEER_B,
    centerHostId: 'antigravity',
    config: { ...baseHealthyCenter.config, ephemeralSessionCleanup: 'delete' },
  };
  ui.__mockAppControl.toolHandler = async ({ name }) => {
    if (name === 'ui_get_state') return { content: [{ type: 'text', text: JSON.stringify(tcState) }] };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  };
  const mountedTc = await harness.mount(() => wrapProviders(ui, ui.createElement(ui.App, null)), {}, { ui });
  await flushUi(mountedTc);
  const tcJudgeBtn = mountedTc.findAll((n) => n.props?.['data-desk'] === 'sub:a:judge')[0];
  mountedTc.clickElement(findButtonByText(mountedTc, '解除绑定', tcJudgeBtn.parent?.parent || tcJudgeBtn));
  await flushUi(mountedTc);
  const tcDialog = mountedTc.findAll(
    (n) =>
      n.props?.['data-stub-content'] === '1' &&
      /目标角色/.test(mountedTc.textOf(n)) &&
      /解除.*绑定？/.test(mountedTc.textOf(n))
  )[0];
  const tcDialogText = mountedTc.textOf(tcDialog);
  assert.match(tcDialogText, /antigravity/);
  assert.match(tcDialogText, /清理策略/);
  assert.match(tcDialogText, /后续任务完成后自动删除/);
  assert.equal(tcDialogText.includes('旧对话清理'), false);
  assert.equal(tcDialogText.includes('解绑后将自动'), false);
  assert.equal(tcDialogText.includes(CLEANUP_NONE_WARNING), false, 'Thin Client must not borrow local deepseek-harness none warning');
  mountedTc.unmount();
});
