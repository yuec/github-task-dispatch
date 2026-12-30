import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIDDLE_DOT,
  bundleUiModule,
  makeSub,
  readSrc,
  srcExists,
} from './helpers/host-target-ui-harness.mjs';
import {
  FAKE_FP,
  FAKE_PAIR_CODE,
  findButtonByAriaLabel,
  findButtonByText,
  loadTabUi,
  mountTab,
} from './helpers/control-connection-ui-helpers.mjs';
import { bundleThinClientUiHarness } from './helpers/thin-client-ui-harness.mjs';

const LOCAL_NODE_ID = 'node:peer111122223333';
const OTHER_NODE_ID = 'node:other999988887777';
const CENTER_NODE_ID = 'node:center444455556666';
const SECRET_CONV_A = 'conv-secret-judge-9001';
const SECRET_CONV_B = 'conv-secret-worker-9002';
const SECRET_SALT = 'cluster-salt-secret-deadbeef';

function countLines(relPath) {
  const raw = readSrc(relPath);
  return raw ? raw.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
}

function toolJson(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function makeRepo(repo, scopeKey) {
  return {
    id: `repo:${repo}`,
    scopeKey,
    gitHost: 'github.com',
    accountId: 'default',
    repo,
    alias: repo.split('/')[1] || repo,
    localPath: `/tmp/${repo.replace('/', '-')}`,
    enabled: true,
    factoryConfigPath: 'factory/config.json',
    allowSelfWakeMarkers: true,
    githubAccountId: '',
  };
}

function makeBoundRoleFixtures() {
  return [
    makeSub({
      id: 'sub:alpha:judge',
      repo: 'acme/alpha',
      unit: 'Judge',
      role: 'judge',
      routeMode: 'per-role',
      conversationId: SECRET_CONV_A,
      windowBound: true,
      boundNodeId: LOCAL_NODE_ID,
      nodeId: LOCAL_NODE_ID,
      hostId: 'codex',
    }),
    makeSub({
      id: 'sub:beta:worker',
      repo: 'acme/beta',
      unit: 'Worker',
      role: 'worker',
      routeMode: 'pool',
      poolMembers: [
        {
          memberId: 'w-a',
          unit: 'Worker-A',
          windowMode: 'bound',
          conversationId: SECRET_CONV_B,
          windowBound: true,
          boundNodeId: LOCAL_NODE_ID,
          nodeId: LOCAL_NODE_ID,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'w-eph',
          unit: 'Worker-Eph',
          windowMode: 'ephemeral',
          conversationId: 'conv-eph-should-ignore',
          windowBound: true,
          boundNodeId: LOCAL_NODE_ID,
          nodeId: LOCAL_NODE_ID,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
        {
          memberId: 'w-other',
          unit: 'Worker-Other',
          windowMode: 'bound',
          conversationId: 'conv-other-should-ignore',
          windowBound: true,
          boundNodeId: OTHER_NODE_ID,
          nodeId: OTHER_NODE_ID,
          hostId: 'codex',
          model: 'inherit',
          fallbackModels: [],
          modelFamily: '',
          capabilities: [],
          maxConcurrent: 1,
          enabled: true,
        },
      ],
    }),
    makeSub({
      id: 'sub:gamma:eph',
      repo: 'acme/gamma',
      unit: 'Planner',
      role: 'planner',
      routeMode: 'ephemeral',
      conversationId: 'conv-gamma-ignore',
      windowBound: true,
      boundNodeId: LOCAL_NODE_ID,
      nodeId: LOCAL_NODE_ID,
    }),
  ];
}

function makeThinClientAppState(overrides = {}) {
  const alphaScope = 'github.com|default|acme/alpha';
  const alphaRepo = makeRepo('acme/alpha', alphaScope);
  const subs = overrides.subscriptions ?? [
    {
      ...makeSub({
        id: 'sub:alpha:judge',
        repo: 'acme/alpha',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'per-role',
        conversationId: SECRET_CONV_A,
        windowBound: true,
        boundNodeId: LOCAL_NODE_ID,
        nodeId: LOCAL_NODE_ID,
        hostId: 'antigravity',
      }),
      scopeKey: alphaScope,
    },
  ];
  return {
    version: '1.0.0',
    config: {
      version: 2,
      dispatchEnabled: false,
      pollIntervalSec: 30,
      channelPollIntervalSec: 3,
      defaultModel: 'inherit',
      defaultFallbackModels: [],
      notifyDesktop: false,
      defaultOccupancyTtlMin: 30,
      repos: overrides.repos ?? [alphaRepo],
      subscriptions: subs,
      controlClient: {
        discoveryMode: 'lan',
        manualUrl: 'https://192.168.1.10:49889',
        expectedPubKeyFp: FAKE_FP,
        registryUrl: 'https://registry.example.com',
        ...(overrides.controlClient || {}),
      },
    },
    currentConversationId: 'conv-ui-session',
    workspaceContext: null,
    controlMode: overrides.controlMode ?? 'thin-client',
    connectionState: overrides.connectionState ?? 'online',
    readonlySnapshot: overrides.readonlySnapshot ?? false,
    controlOnline: overrides.controlOnline ?? true,
    offlineReason: overrides.offlineReason ?? '',
    localNodeId: overrides.localNodeId ?? LOCAL_NODE_ID,
    centerNodeId: overrides.centerNodeId ?? CENTER_NODE_ID,
    activeScopeKey: overrides.activeScopeKey ?? alphaScope,
    sessionRepo: overrides.sessionRepo ?? 'acme/alpha',
    sessionScopeKey: overrides.sessionScopeKey ?? overrides.activeScopeKey ?? alphaScope,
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
      },
    },
    sidecar: {
      running: true,
      status: 'running',
      lastTickAt: Date.now(),
      lastError: '',
      updatedAt: Date.now(),
      stale: false,
    },
    auth: { ok: true, login: 'tester', error: '' },
    toolchain: {
      gh: { bin: 'gh', found: true },
      git: { bin: 'git', found: true },
      agentapi: { bin: 'agentapi', found: true },
    },
    syncStates: {},
    tasks: [],
    occupancies: [],
    dispatchLogs: [],
  };
}

function makeStandaloneAppState(overrides = {}) {
  return makeThinClientAppState({
    controlMode: 'control',
    connectionState: 'online',
    readonlySnapshot: false,
    controlOnline: true,
    offlineReason: '',
    centerNodeId: '',
    activeScopeKey: '',
    sessionRepo: '',
    sessionScopeKey: '',
    repos: [],
    subscriptions: [],
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: '',
      registryUrl: 'https://registry.example.com',
    },
    ...overrides,
  });
}

async function waitForAppText(mounted, pattern, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    mounted.settle();
    const txt = mounted.textOf();
    if (typeof pattern === 'string' ? txt.includes(pattern) : pattern.test(txt)) return txt;
    await new Promise((r) => setTimeout(r, 15));
  }
  mounted.settle();
  return mounted.textOf();
}

async function flushUiTicks(mounted, ms = 25) {
  await new Promise((r) => setTimeout(r, ms));
  mounted.settle();
}

function isDestructiveToastRendered(mounted) {
  const liveRegions = mounted.findAll((n) => n.tag === 'div' && n.props?.['aria-live'] === 'polite');
  const cards = liveRegions.flatMap((lr) => lr.children || []).filter((n) => n && typeof n === 'object');
  return cards.some((card) => String(card.props?.className || '').includes('border-destructive'));
}

test('Slice C structural: extracted modules, shadcn/ui reuse, prop forwarding, line ratchets, and middle-dot hygiene', () => {
  const requiredNewFiles = [
    'src/ui/components/settings/affected-roles.ts',
    'src/ui/components/settings/ThinClientDisconnectDialog.tsx',
    'src/ui/components/settings/control-connection-helpers.ts',
    'src/ui/components/DisconnectNoticeBanner.tsx',
  ];
  for (const relPath of requiredNewFiles) {
    assert.equal(srcExists(relPath), true, `Expected Slice C module to exist: ${relPath}`);
    const content = readSrc(relPath);
    assert.equal(content.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
    assert.ok(countLines(relPath) <= 800, `${relPath} must stay <= 800 lines`);
  }

  // ControlCenterCard reuses extracted affected-roles module
  const centerCardSrc = readSrc('src/ui/components/settings/ControlCenterCard.tsx');
  assert.match(centerCardSrc, /from '\.\/affected-roles'/);
  assert.ok(countLines('src/ui/components/settings/ControlCenterCard.tsx') <= 800);

  // ThinClientDisconnectDialog reuses AlertDialog and Alert
  const dialogSrc = readSrc('src/ui/components/settings/ThinClientDisconnectDialog.tsx');
  assert.match(dialogSrc, /AlertDialog/);
  assert.match(dialogSrc, /AlertDescription|Alert\b/);

  // ControlConnectionTab reuses control-connection-helpers, stays < 800 lines, and has no fallback disconnect lifecycle
  const tabSrc = readSrc('src/ui/components/settings/ControlConnectionTab.tsx');
  assert.match(tabSrc, /from '\.\/control-connection-helpers'/);
  assert.match(tabSrc, /localNodeId/);
  assert.match(tabSrc, /onDisconnectNotice/);
  assert.equal(/useThinClientDisconnect\s*\(/.test(tabSrc), false, 'ControlConnectionTab must not instantiate useThinClientDisconnect');
  assert.equal(/fallbackStateRef/.test(tabSrc), false, 'ControlConnectionTab must not build incomplete fallbackStateRef');
  assert.ok(
    countLines('src/ui/components/settings/ControlConnectionTab.tsx') < 800,
    `ControlConnectionTab.tsx must stay strictly < 800 lines (got ${countLines('src/ui/components/settings/ControlConnectionTab.tsx')})`
  );

  // ThinClientPairCard calls ui_control_self_revoke via App's controller, never ui_save_config or fallback lifecycle
  const pairCardSrc = readSrc('src/ui/components/settings/ThinClientPairCard.tsx');
  assert.match(pairCardSrc, /ThinClientDisconnectDialog/);
  assert.match(pairCardSrc, /ui_control_self_revoke/);
  assert.match(pairCardSrc, /localNodeId/);
  assert.match(pairCardSrc, /onDisconnectNotice/);
  assert.equal(/useThinClientDisconnect\s*\(/.test(pairCardSrc), false, 'ThinClientPairCard must not instantiate useThinClientDisconnect');
  assert.equal(/fallbackStateRef/.test(pairCardSrc), false, 'ThinClientPairCard must not build incomplete fallbackStateRef');
  assert.ok(countLines('src/ui/components/settings/ThinClientPairCard.tsx') <= 800);

  // DisconnectNoticeBanner reuses shadcn/ui Alert and Button
  const bannerSrc = readSrc('src/ui/components/DisconnectNoticeBanner.tsx');
  assert.match(bannerSrc, /from '@\/components\/ui\/alert'/);
  assert.match(bannerSrc, /from '@\/components\/ui\/button'/);

  // SettingsDialog & types declare and forward localNodeId and onDisconnectNotice
  const typesSrc = readSrc('src/ui/components/settings/types.ts');
  assert.match(typesSrc, /localNodeId\?:/);
  assert.match(typesSrc, /onDisconnectNotice:/);
  assert.match(typesSrc, /onDisconnectThinClient:/);
  assert.match(typesSrc, /onPairingCompleted:/);
  const settingsSrc = readSrc('src/ui/components/settings/SettingsDialog.tsx');
  assert.match(settingsSrc, /localNodeId/);
  assert.match(settingsSrc, /onDisconnectNotice/);

  // App.tsx stays <= 1223 lines and renders DisconnectNoticeBanner below ControlStatusBanner, outside showRepoWorkspace
  const appSrc = readSrc('src/ui/App.tsx');
  assert.ok(
    countLines('src/ui/App.tsx') <= 1223,
    `src/ui/App.tsx must stay <= 1223 lines (got ${countLines('src/ui/App.tsx')})`
  );
  const statusBannerIdx = appSrc.indexOf('<ControlStatusBanner');
  const disconnectBannerIdx = appSrc.indexOf('<DisconnectNoticeBanner');
  const mainIdx = appSrc.indexOf('<main');
  assert.ok(statusBannerIdx !== -1, 'App.tsx must render <ControlStatusBanner />');
  assert.ok(disconnectBannerIdx !== -1, 'App.tsx must render <DisconnectNoticeBanner />');
  assert.ok(
    disconnectBannerIdx > statusBannerIdx && disconnectBannerIdx < mainIdx,
    'DisconnectNoticeBanner must be placed below ControlStatusBanner and before <main> (outside showRepoWorkspace)'
  );
  assert.match(appSrc, /onPairSuccess|controlMode === 'thin-client' && .*connectionState === 'online'/);
  assert.match(appSrc, /useThinClientDisconnect\(/);
  assert.match(appSrc, /onDisconnectThinClient=/);
  assert.match(appSrc, /onPairingCompleted=/);
  assert.equal(/useThinClientDisconnect\s*\(/.test(settingsSrc), false, 'SettingsDialog must not instantiate useThinClientDisconnect');
});

test('Slice C unit: affected-roles helper filters bound roles cleanly and sanitizes conversationId', async (t) => {
  assert.equal(
    srcExists('src/ui/components/settings/affected-roles.ts'),
    true,
    'Expected src/ui/components/settings/affected-roles.ts'
  );
  const mod = await bundleUiModule(
    t,
    `export { collectAffectedRolesForNode, formatAffectedRolesSummary } from '@/components/settings/affected-roles';`
  );

  const subs = makeBoundRoleFixtures();
  assert.deepEqual(mod.collectAffectedRolesForNode(subs, ''), []);
  assert.deepEqual(mod.collectAffectedRolesForNode([], LOCAL_NODE_ID), []);

  const affected = mod.collectAffectedRolesForNode(subs, LOCAL_NODE_ID);
  assert.equal(affected.length, 2, 'Only bound non-ephemeral roles matching targetNodeId should be collected');
  assert.deepEqual(affected, [
    { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
    { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
  ]);
  const serialized = JSON.stringify(affected);
  assert.equal(serialized.includes(SECRET_CONV_A), false);
  assert.equal(serialized.includes(SECRET_CONV_B), false);

  const summary = mod.formatAffectedRolesSummary(affected, 6);
  assert.match(summary, /acme\/alpha \/ Judge/);
  assert.match(summary, /acme\/beta \/ Worker-A/);
  assert.match(summary, /等共 6 项/);
  assert.equal(summary.includes(SECRET_CONV_A), false);
  assert.equal(summary.includes(SECRET_CONV_B), false);

  const fiveRoles = [
    { repo: 'acme/r1', unit: 'U1', role: 'worker' },
    { repo: 'acme/r2', unit: 'U2', role: 'worker' },
    { repo: 'acme/r3', unit: 'U3', role: 'worker' },
    { repo: 'acme/r4', unit: 'U4', role: 'worker' },
    { repo: 'acme/r5', unit: 'U5', role: 'worker' },
  ];
  const capped = mod.formatAffectedRolesSummary(fiveRoles);
  assert.match(capped, /acme\/r4 \/ U4/);
  assert.equal(capped.includes('acme/r5'), false);
  assert.match(capped, /等共 5 项/);
});

test('Slice C unit: control-connection-helpers exports extracted pure helpers', async (t) => {
  assert.equal(
    srcExists('src/ui/components/settings/control-connection-helpers.ts'),
    true,
    'Expected src/ui/components/settings/control-connection-helpers.ts'
  );
  const mod = await bundleUiModule(
    t,
    `export {
       DIAGNOSTIC_GUIDANCE_MAP,
       validateControlServerDraft,
       validateControlConnectionDraft,
       sanitizeMessageSecret,
       formatControlFailureMessage,
     } from '@/components/settings/control-connection-helpers';`
  );

  assert.equal(typeof mod.DIAGNOSTIC_GUIDANCE_MAP.EPERM, 'string');
  assert.equal(mod.validateControlServerDraft({ host: '', port: '9443', displayName: 'Center' }).ok, true);
  assert.equal(
    mod.validateControlConnectionDraft({
      discoveryMode: 'lan',
      manualUrl: '',
      expectedPubKeyFp: '',
      registryUrl: 'https://registry.example.com/',
    }).ok,
    true
  );
  assert.equal(
    mod.sanitizeMessageSecret(`bad code ${FAKE_PAIR_CODE}`, FAKE_PAIR_CODE).includes(FAKE_PAIR_CODE),
    false
  );
  assert.match(
    mod.formatControlFailureMessage({ code: 'PAIRING_CHANGED_CONCURRENTLY', error: 'Conflict' }, 'fallback'),
    /Conflict|PAIRING_CHANGED_CONCURRENTLY/
  );
});

test('Slice C dialog copy & preview boundary: online, strict PEER_REVOKED, non-PEER_REVOKED offline, and current-repo preview limits', async (t) => {
  const ui = await loadTabUi(t);
  const subs = makeBoundRoleFixtures();

  const makeProps = (overrides = {}) => ({
    open: true,
    controlMode: 'thin-client',
    connectionState: 'online',
    readonlySnapshot: false,
    offlineReason: '',
    centerNodeId: CENTER_NODE_ID,
    localNodeId: LOCAL_NODE_ID,
    subscriptions: subs,
    controlClient: {
      discoveryMode: 'lan',
      manualUrl: 'https://192.168.1.10:49889',
      expectedPubKeyFp: FAKE_FP,
      registryUrl: 'https://registry.example.com',
    },
    callUiTool: async () => ({ ok: true }),
    onStateUpdated: () => {},
    onDisconnectNotice: () => {},
    ...overrides,
  });

  // 1. Online disconnect dialog: sync revoke + salt rotation + new pairing code + preserve LAN & Registry + current-repo preview
  const online = mountTab(ui, makeProps());
  t.after(() => online.unmount());
  online.clickElement(findButtonByAriaLabel(online, '断开 Thin Client'));
  const onlineText = online.textOf();
  assert.match(
    onlineText,
    /断开后将同步从 Center 撤销本设备信任并轮换集群盐值（下次接入需在 Center 重新生成配对码）；保留局域网自动发现模式与已保存的 Registry 地址。/
  );
  assert.match(onlineText, /当前仓库/);
  assert.match(onlineText, /2 个/);
  assert.match(onlineText, /acme\/alpha \/ Judge/);
  assert.match(onlineText, /acme\/beta \/ Worker-A/);
  assert.match(onlineText, /不会自动解绑/);
  assert.equal(onlineText.includes(SECRET_CONV_A), false);
  assert.equal(onlineText.includes(SECRET_CONV_B), false);
  assert.equal(onlineText.includes(SECRET_SALT), false);
  online.clickElement(findButtonByText(online, /^取消$/));

  // 2. Offline strict PEER_REVOKED (case/whitespace tolerant): revoked copy AND re-pair form remains auto-expanded
  online.update(
    makeProps({
      connectionState: 'control_offline',
      readonlySnapshot: true,
      offlineReason: '  peer_revoked  ',
    })
  );
  assert.equal(
    online.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length,
    1,
    'PEER_REVOKED must keep pairing form auto-expanded'
  );
  online.clickElement(findButtonByText(online, /断开并返回单机/));
  const revokedText = online.textOf();
  assert.match(revokedText, /该设备已在 Center 被撤销，确认后将清除本地连接配置并返回单机模式。/);
  online.clickElement(findButtonByText(online, /^取消$/));

  // 3. Offline non-PEER_REVOKED codes: generic offline copy, NEVER claim "已被撤销" / "已在 Center 被撤销",
  //    while SALT_EPOCH_MISMATCH / FORBIDDEN / NODE_NOT_PAIRED still auto-expand pairing form
  const nonRevokedCases = [
    { reason: 'SALT_EPOCH_MISMATCH', expectPairForm: true },
    { reason: 'FORBIDDEN', expectPairForm: true },
    { reason: 'NODE_NOT_PAIRED', expectPairForm: true },
    { reason: 'CONTROL_FENCED', expectPairForm: false },
    { reason: 'NETWORK_ERROR', expectPairForm: false },
    { reason: '', expectPairForm: false },
  ];
  for (const tc of nonRevokedCases) {
    online.update(
      makeProps({
        connectionState: 'control_offline',
        readonlySnapshot: true,
        offlineReason: tc.reason,
      })
    );
    const pwCount = online.findAll((n) => n.tag === 'input' && n.props?.type === 'password').length;
    assert.equal(
      pwCount,
      tc.expectPairForm ? 1 : 0,
      `Existing ThinClientPairCard form expansion for "${tc.reason}" must be preserved`
    );
    if (tc.expectPairForm) {
      online.clickElement(findButtonByText(online, /断开并返回单机/));
    } else {
      online.clickElement(findButtonByAriaLabel(online, '断开 Thin Client'));
    }
    const dialogTxt = online.textOf();
    assert.match(
      dialogTxt,
      /Center 当前离线，本次仅在本地断开；请在 Center 恢复后手动撤销本设备。/,
      `offlineReason="${tc.reason}" must show generic offline copy`
    );
    assert.equal(
      /已被撤销|已在 Center 被撤销/.test(dialogTxt),
      false,
      `offlineReason="${tc.reason}" must NOT claim device was revoked on Center`
    );
    online.clickElement(findButtonByText(online, /^取消$/));
  }

  // 4. Boundary: empty subscriptions and empty localNodeId must NEVER claim zero affected roles
  for (const previewOverride of [
    { subscriptions: [], localNodeId: LOCAL_NODE_ID },
    { subscriptions: subs, localNodeId: '' },
    { subscriptions: [], localNodeId: '' },
  ]) {
    online.update(makeProps(previewOverride));
    online.clickElement(findButtonByAriaLabel(online, '断开 Thin Client'));
    const txt = online.textOf();
    assert.equal(
      /无受影响角色|没有受影响|0 个受影响|全集群无受影响/.test(txt),
      false,
      `Dialog must NOT claim zero affected roles when preview inputs are incomplete (${JSON.stringify(previewOverride.localNodeId)})`
    );
    online.clickElement(findButtonByText(online, /^取消$/));
  }
});

test('Slice C action & toast: calls ui_control_self_revoke (0 ui_save_config), exact toast variants, and PAIRING_CHANGED_CONCURRENTLY safety', async (t) => {
  const ui = await loadTabUi(t);

  const runDisconnectScenario = async ({ response, initialOverrides = {} }) => {
    const calls = [];
    const notices = [];
    const states = [];

    const m = mountTab(ui, {
      open: true,
      controlMode: 'thin-client',
      connectionState: 'online',
      readonlySnapshot: false,
      centerNodeId: CENTER_NODE_ID,
      localNodeId: LOCAL_NODE_ID,
      subscriptions: makeBoundRoleFixtures(),
      controlClient: {
        discoveryMode: 'lan',
        manualUrl: 'https://192.168.1.10:49889',
        expectedPubKeyFp: FAKE_FP,
        registryUrl: 'https://registry.example.com',
      },
      callUiTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'ui_control_self_revoke') return response;
        return { ok: true };
      },
      onStateUpdated: (next) => states.push(next),
      onDisconnectNotice: (notice) => notices.push(notice),
      ...initialOverrides,
    });
    t.after(() => m.unmount());

    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    await flushUiTicks(m);
    return { m, calls, notices, states };
  };

  // 1. Online revoke succeeded (centerRevoked=true, alreadyRevoked=false, affectedBoundCount=2)
  const s1 = await runDisconnectScenario({
    response: {
      ok: true,
      centerRevoked: true,
      alreadyRevoked: false,
      selfRevoke: {
        status: 'revoked',
        nodeId: LOCAL_NODE_ID,
        revokedAt: Date.now(),
        saltEpoch: 9,
        reconciledDispatchCount: 0,
        promotedRebindCount: 0,
        affectedBoundCount: 2,
        affectedRoles: [
          { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
          { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
        ],
      },
      state: makeStandaloneAppState(),
    },
  });
  assert.equal(s1.calls.filter((c) => c.name === 'ui_control_self_revoke').length, 1);
  assert.deepEqual(s1.calls.find((c) => c.name === 'ui_control_self_revoke').args, {});
  assert.equal(s1.calls.filter((c) => c.name === 'ui_save_config').length, 0);
  assert.match(s1.m.textOf(), /已断开 Thin Client 并从 Center 撤销/);
  assert.equal(isDestructiveToastRendered(s1.m), false, 'Online revoke success must use default toast');
  assert.equal(s1.notices.length, 1, 'Authoritative affectedBoundCount > 0 must emit disconnect notice');
  assert.equal(s1.states.length, 1);

  // 2. Center already revoked (centerRevoked=true, alreadyRevoked=true)
  const s2 = await runDisconnectScenario({
    response: {
      ok: true,
      centerRevoked: true,
      alreadyRevoked: true,
      state: makeStandaloneAppState(),
    },
  });
  assert.equal(s2.calls.filter((c) => c.name === 'ui_control_self_revoke').length, 1);
  assert.equal(s2.calls.filter((c) => c.name === 'ui_save_config').length, 0);
  assert.match(s2.m.textOf(), /已断开 Thin Client（Center 侧此前已撤销）/);
  assert.equal(isDestructiveToastRendered(s2.m), false);

  // 3. Honest degrade (centerRevoked=false) -> destructive toast + emits disconnect notice
  const s3 = await runDisconnectScenario({
    response: {
      ok: true,
      centerRevoked: false,
      alreadyRevoked: false,
      revokeErrorCode: 'CONTROL_OFFLINE',
      warning: '无法连接 Center，已仅在本地断开。',
      state: makeStandaloneAppState(),
    },
  });
  assert.equal(s3.calls.filter((c) => c.name === 'ui_control_self_revoke').length, 1);
  assert.equal(s3.calls.filter((c) => c.name === 'ui_save_config').length, 0);
  assert.match(s3.m.textOf(), /已仅在本地断开，请前往 Center 手动撤销本设备/);
  assert.equal(isDestructiveToastRendered(s3.m), true, 'centerRevoked=false must use destructive toast');
  assert.equal(s3.notices.length, 1, 'centerRevoked=false must emit disconnect notice');

  // 4. Concurrent re-pairing conflict (ok:false, PAIRING_CHANGED_CONCURRENTLY)
  const newPairingState = makeThinClientAppState({
    centerNodeId: 'node:newcenter99990000',
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.99:49889',
      expectedPubKeyFp: 'f'.repeat(64),
      registryUrl: '',
    },
  });
  const s4 = await runDisconnectScenario({
    response: {
      ok: false,
      code: 'PAIRING_CHANGED_CONCURRENTLY',
      error: '配对配置在断开期间已并发变更，已保留新配置。',
      state: newPairingState,
    },
  });
  assert.equal(s4.calls.filter((c) => c.name === 'ui_control_self_revoke').length, 1);
  assert.equal(s4.calls.filter((c) => c.name === 'ui_save_config').length, 0);
  assert.equal(
    /已断开 Thin Client|已仅在本地断开/.test(s4.m.textOf()),
    false,
    'PAIRING_CHANGED_CONCURRENTLY must NOT show disconnect success toast'
  );
  assert.match(s4.m.textOf(), /配对配置在断开期间已并发变更|PAIRING_CHANGED_CONCURRENTLY/);
  assert.equal(s4.notices.length, 0, 'PAIRING_CHANGED_CONCURRENTLY must NOT emit disconnect notice');
  assert.equal(s4.states.length, 1, 'PAIRING_CHANGED_CONCURRENTLY must still sync res.state');
  assert.equal(s4.states[0].centerNodeId, 'node:newcenter99990000');

  // 5. Malformed / incomplete receipts must NEVER claim Center revoke or salt rotation; conflict code takes priority
  for (const [label, malformedRes, expectedPattern] of [
    ['missing centerRevoked', { ok: true, state: makeStandaloneAppState() }, /断开结果未确认/],
    ['string "false" centerRevoked', { ok: true, centerRevoked: 'false', state: makeStandaloneAppState() }, /断开结果未确认/],
    ['string "true" centerRevoked', { ok: true, centerRevoked: 'true', state: makeStandaloneAppState() }, /断开结果未确认/],
    ['conflict without ok field', { code: 'PAIRING_CHANGED_CONCURRENTLY', state: newPairingState }, /PAIRING_CHANGED_CONCURRENTLY/],
    ['conflict even with ok:true', { ok: true, code: 'PAIRING_CHANGED_CONCURRENTLY', state: newPairingState }, /PAIRING_CHANGED_CONCURRENTLY/],
  ]) {
    const sBad = await runDisconnectScenario({ response: malformedRes });
    const txt = sBad.m.textOf();
    assert.equal(
      /已断开 Thin Client|已仅在本地断开|Center 侧此前已撤销|集群盐值已轮换/.test(txt),
      false,
      `${label} must NEVER show revoke success, local-only disconnect, or salt rotation`
    );
    assert.match(txt, expectedPattern, `${label} must show expected unconfirmed or conflict feedback`);
    assert.equal(isDestructiveToastRendered(sBad.m), true, `${label} must render destructive toast`);
    assert.equal(sBad.notices.length, 0, `${label} must NOT emit disconnect notice`);
  }
});

test('Slice C App e2e: DisconnectNoticeBanner survives closeSettings() with 0 repos, warns on degrade, sanitizes secrets, and auto-clears on dismiss / re-pair / online refresh', async (t) => {
  const ui = await bundleThinClientUiHarness(t);

  const openConnectionTab = async (mounted) => {
    const settingsBtn = mounted.findAll(
      (n) => n.tag === 'button' && n.props?.['aria-label'] === '设置'
    )[0];
    assert.ok(settingsBtn, 'Expected Settings button in AppHeader');
    mounted.clickElement(settingsBtn);
    await waitForAppText(mounted, /连接与诊断/);
    const connTab = findButtonByText(mounted, /连接与诊断/);
    assert.ok(connTab, 'Expected 连接与诊断 tab trigger');
    mounted.clickElement(connTab);
    await flushUiTicks(mounted);
  };

  // Scenario A: authoritative cross-repo affected roles survive closeSettings() + 0 local repos, and dismiss button clears it
  let stateA = makeThinClientAppState();
  const callsA = [];
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return toolJson(stateA);
    if (name === 'ui_action') {
      callsA.push({ action: args?.action, params: args?.params });
      if (args?.action === 'ui_control_self_revoke') {
        stateA = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
        return toolJson({
          ok: true,
          centerRevoked: true,
          alreadyRevoked: false,
          selfRevoke: {
            status: 'revoked',
            nodeId: LOCAL_NODE_ID,
            revokedAt: Date.now(),
            saltEpoch: 7,
            reconciledDispatchCount: 0,
            promotedRebindCount: 0,
            affectedBoundCount: 2,
            affectedRoles: [
              { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
              { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
            ],
          },
          state: stateA,
        });
      }
      if (args?.action === 'ui_control_pair_accept') {
        stateA = makeThinClientAppState({
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
          activeScopeKey: 'github.com|default|acme/alpha',
        });
        return toolJson({
          ok: true,
          url: 'https://192.168.1.10:49889',
          pubKeyFp: FAKE_FP,
          state: stateA,
        });
      }
    }
    return toolJson({ ok: true });
  };

  const mA = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => mA.unmount());

  await waitForAppText(mA, /acme\/alpha/);
  await openConnectionTab(mA);
  mA.clickElement(findButtonByAriaLabel(mA, '断开 Thin Client'));
  await waitForAppText(mA, /当前仓库/);
  mA.clickElement(findButtonByText(mA, /^确认断开$/));
  await waitForAppText(mA, /acme\/beta \/ Worker-A/);

  assert.equal(callsA.filter((c) => c.action === 'ui_control_self_revoke').length, 1);
  assert.equal(callsA.filter((c) => c.action === 'ui_save_config').length, 0);
  // SettingsDialog closed after scope switched to '' (0 repos), yet banner persists outside showRepoWorkspace
  assert.equal(/设置中心/.test(mA.textOf()), false, 'SettingsDialog should close on activeScopeGuard change');
  const bannerTextA = mA.textOf();
  assert.match(bannerTextA, /acme\/alpha \/ Judge/);
  assert.match(bannerTextA, /acme\/beta \/ Worker-A/);
  assert.match(bannerTextA, /工位详情|解绑/);
  assert.equal(bannerTextA.includes(SECRET_CONV_A), false);
  assert.equal(bannerTextA.includes(SECRET_CONV_B), false);
  assert.equal(bannerTextA.includes(SECRET_SALT), false);

  // User dismisses banner
  const dismissBtn = mA.findAll(
    (n) =>
      n.tag === 'button' &&
      /关闭|知道了|忽略/.test(String(n.props?.['aria-label'] || '') + mA.textOf(n)) &&
      n.props?.['aria-label'] !== '关闭通知'
  )[0];
  assert.ok(dismissBtn, 'Expected dismiss button on DisconnectNoticeBanner');
  mA.clickElement(dismissBtn);
  await flushUiTicks(mA);
  assert.equal(/acme\/beta \/ Worker-A/.test(mA.textOf()), false, 'Dismissing banner must clear it');

  // Scenario B: centerRevoked=false warning banner persists after closeSettings() and auto-clears on re-pair (onPairSuccess)
  let stateB = makeThinClientAppState();
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return toolJson(stateB);
    if (name === 'ui_action') {
      if (args?.action === 'ui_control_self_revoke') {
        stateB = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
        return toolJson({
          ok: true,
          centerRevoked: false,
          alreadyRevoked: false,
          revokeErrorCode: 'CONTROL_FENCED',
          warning: '已断开本地连接，但 Center 当前处于护栏隔离只读状态。',
          state: stateB,
        });
      }
      if (args?.action === 'ui_control_pair_accept') {
        stateB = makeThinClientAppState({
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
        });
        return toolJson({
          ok: true,
          url: 'https://192.168.1.10:49889',
          pubKeyFp: FAKE_FP,
          state: stateB,
        });
      }
      if (args?.action === 'ui_check_health') {
        stateB = makeThinClientAppState({
          controlMode: 'thin-client',
          connectionState: 'online',
          readonlySnapshot: false,
        });
        return toolJson({
          ok: true,
          connectionState: 'online',
          readonlySnapshot: false,
          offlineReason: '',
          state: stateB,
        });
      }
    }
    return toolJson({ ok: true });
  };

  const mB = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => mB.unmount());

  await waitForAppText(mB, /acme\/alpha/);
  await openConnectionTab(mB);
  mB.clickElement(findButtonByAriaLabel(mB, '断开 Thin Client'));
  mB.clickElement(findButtonByText(mB, /^确认断开$/));
  const degradeText = await waitForAppText(mB, /CONTROL_FENCED/);
  assert.match(degradeText, /手动撤销/);
  assert.equal(/设置中心/.test(degradeText), false);

  // Re-pair via ThinClientPairCard clears DisconnectNoticeBanner automatically
  await openConnectionTab(mB);
  const pairInput = mB.findAll((n) => n.tag === 'input' && n.props?.type === 'password')[0];
  assert.ok(pairInput, 'Expected pairing code input after disconnecting to standalone');
  mB.changeValue(pairInput, FAKE_PAIR_CODE);
  const pairForm =
    mB.findAll((n) => n.tag === 'form').find((f) => /-pairing-code/.test(JSON.stringify(f))) ||
    mB.findAll((n) => n.tag === 'form')[0];
  mB.submitForm(pairForm);
  await flushUiTicks(mB, 40);
  assert.equal(
    /CONTROL_FENCED/.test(mB.textOf()),
    false,
    'Successful re-pair must auto-clear DisconnectNoticeBanner'
  );

  // Scenario C: external refresh bringing state to thin-client + online auto-clears DisconnectNoticeBanner
  stateB = makeThinClientAppState();
  const mC = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => mC.unmount());

  await waitForAppText(mC, /acme\/alpha/);
  await openConnectionTab(mC);
  mC.clickElement(findButtonByAriaLabel(mC, '断开 Thin Client'));
  mC.clickElement(findButtonByText(mC, /^确认断开$/));
  await waitForAppText(mC, /CONTROL_FENCED/);

  // Re-open settings connection tab and trigger ui_check_health returning thin-client + online
  await openConnectionTab(mC);
  mC.clickElement(findButtonByText(mC, /重新检测/));
  await flushUiTicks(mC, 40);
  assert.equal(
    /CONTROL_FENCED/.test(mC.textOf()),
    false,
    'External state refresh to thin-client online must auto-clear DisconnectNoticeBanner'
  );
});

test('Slice C unit: classifySelfRevokeResponse prioritizes conflict codes and rejects incomplete receipts', async (t) => {
  const mod = await bundleUiModule(
    t,
    `export { classifySelfRevokeResponse } from '@/hooks/useThinClientDisconnect';`
  );

  assert.equal(mod.classifySelfRevokeResponse({ code: 'PAIRING_CHANGED_CONCURRENTLY', state: {} }).kind, 'conflict');
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, code: 'PAIRING_CHANGED_CONCURRENTLY', state: {} }).kind, 'conflict');
  const postRevokeConflict = mod.classifySelfRevokeResponse({
    ok: false,
    code: 'PAIRING_CHANGED_CONCURRENTLY',
    centerRevoked: true,
    alreadyRevoked: false,
    selfRevoke: {
      affectedBoundCount: 2,
      affectedRoles: [
        { repo: 'acme/alpha', unit: 'Judge', role: 'judge', conversationId: SECRET_CONV_A },
        { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
      ],
    },
    state: {},
  });
  assert.equal(postRevokeConflict.kind, 'conflict');
  assert.equal(postRevokeConflict.centerRevoked, true);
  assert.equal(postRevokeConflict.alreadyRevoked, false);
  assert.equal(postRevokeConflict.affectedBoundCount, 2);
  assert.equal(JSON.stringify(postRevokeConflict.affectedRoles).includes(SECRET_CONV_A), false);
  assert.equal(
    mod.classifySelfRevokeResponse({
      ok: false,
      code: 'PAIRING_CHANGED_CONCURRENTLY',
      centerRevoked: 'true',
      state: {},
    }).centerRevoked,
    false
  );
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, state: {} }).kind, 'unconfirmed');
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, centerRevoked: 'false', state: {} }).kind, 'unconfirmed');
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, centerRevoked: 'true', state: {} }).kind, 'unconfirmed');
  assert.equal(mod.classifySelfRevokeResponse({ state: {} }).kind, 'unconfirmed');
  assert.equal(mod.classifySelfRevokeResponse({ ok: false, error: 'boom' }).kind, 'error');
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, centerRevoked: false, revokeErrorCode: 'CONTROL_OFFLINE' }).kind, 'local_only');
  assert.equal(mod.classifySelfRevokeResponse({ ok: true, centerRevoked: true, alreadyRevoked: false }).kind, 'revoked');
});

test('Slice C rework regression: async disconnect survives poll/close/tab-switch, prevents double-submit, preserves newer pairing, and surfaces cross-repo conflict outside dialog', async (t) => {
  const ui = await bundleThinClientUiHarness(t);

  const openConnectionTab = async (mounted) => {
    const settingsBtn = mounted.findAll(
      (n) => n.tag === 'button' && n.props?.['aria-label'] === '设置'
    )[0];
    assert.ok(settingsBtn, 'Expected Settings button');
    mounted.clickElement(settingsBtn);
    await waitForAppText(mounted, /连接与诊断/);
    const connTab = findButtonByText(mounted, /连接与诊断/);
    assert.ok(connTab, 'Expected 连接与诊断 tab trigger');
    mounted.clickElement(connTab);
    await flushUiTicks(mounted);
  };

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // Intercept 4s workspace poll interval so tests can deterministically trigger a poll winning the race
  const realSetInterval = globalThis.setInterval;
  let pollCallbacks = [];
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 4000) {
      pollCallbacks.push(fn);
    }
    return realSetInterval(fn, ms, ...rest);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
  });

  // 1. Poll beats pending disconnect (standalone 0-repo state arrives first, closing SettingsDialog) ->
  //    late centerRevoked=false & late affectedBoundCount=2 responses MUST STILL surface banner & toast
  for (const raceCase of [
    {
      name: 'offline degrade after poll closed Settings',
      response: (standalone) => ({
        ok: true,
        centerRevoked: false,
        alreadyRevoked: false,
        revokeErrorCode: 'CONTROL_OFFLINE',
        warning: '无法连接 Center，已仅在本地断开。',
        state: standalone,
      }),
      expectPattern: /CONTROL_OFFLINE/,
      expectToastPattern: /已仅在本地断开，请前往 Center 手动撤销本设备/,
      expectDestructive: true,
    },
    {
      name: 'authoritative 2 roles after poll closed Settings',
      response: (standalone) => ({
        ok: true,
        centerRevoked: true,
        alreadyRevoked: false,
        selfRevoke: {
          status: 'revoked',
          nodeId: LOCAL_NODE_ID,
          revokedAt: Date.now(),
          saltEpoch: 11,
          reconciledDispatchCount: 0,
          promotedRebindCount: 0,
          affectedBoundCount: 2,
          affectedRoles: [
            { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
            { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
          ],
        },
        state: standalone,
      }),
      expectPattern: /acme\/beta \/ Worker-A/,
      expectToastPattern: /已断开 Thin Client 并从 Center 撤销/,
      expectDestructive: false,
    },
  ]) {
    pollCallbacks = [];
    let currentState = makeThinClientAppState();
    const standalone = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
    const pendingRevoke = deferred();
    let selfRevokeCalls = 0;

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(currentState);
      if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
        selfRevokeCalls += 1;
        return toolJson(await pendingRevoke.promise);
      }
      return toolJson({ ok: true });
    };

    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());

    await waitForAppText(m, /acme\/alpha/);
    await openConnectionTab(m);
    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    await flushUiTicks(m);
    assert.equal(selfRevokeCalls, 1, `${raceCase.name}: expected 1 in-flight self-revoke call`);

    // Simulate 4s poll winning before ui_control_self_revoke resolves -> switches to standalone 0-repo & closes Settings
    currentState = standalone;
    assert.ok(pollCallbacks.length > 0, `${raceCase.name}: expected 4s poll callback`);
    await pollCallbacks[pollCallbacks.length - 1]();
    await flushUiTicks(m);
    assert.equal(/设置中心/.test(m.textOf()), false, `${raceCase.name}: Settings must auto-close on scope change`);

    // Now resolve the pending disconnect -> banner + toast must still appear
    pendingRevoke.resolve(raceCase.response(standalone));
    const afterText = await waitForAppText(m, raceCase.expectPattern);
    assert.match(afterText, raceCase.expectPattern, `${raceCase.name}: banner must appear`);
    assert.match(afterText, raceCase.expectToastPattern, `${raceCase.name}: toast must appear`);
    assert.equal(isDestructiveToastRendered(m), raceCase.expectDestructive);
    m.unmount();
  }

  // 2. Esc/close + reopen double-submit mutex & tab switch unmount survival (consumed exactly once)
  {
    let currentState = makeThinClientAppState();
    const standalone = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
    const pendingRevoke = deferred();
    let selfRevokeCalls = 0;

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(currentState);
      if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
        selfRevokeCalls += 1;
        return toolJson(await pendingRevoke.promise);
      }
      return toolJson({ ok: true });
    };

    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());

    await waitForAppText(m, /acme\/alpha/);
    await openConnectionTab(m);
    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    await flushUiTicks(m);
    assert.equal(selfRevokeCalls, 1);

    // Switch to another tab inside SettingsDialog (unmounts ControlConnectionTab)
    m.clickElement(findButtonByText(m, /常规与仓库/));
    await flushUiTicks(m);
    // Switch back -> disconnect button must stay disabled with spinner, preventing duplicate submit
    m.clickElement(findButtonByText(m, /连接与诊断/));
    await flushUiTicks(m);
    const disBtnWhileInFlight = findButtonByAriaLabel(m, '断开 Thin Client');
    assert.equal(Boolean(disBtnWhileInFlight?.props?.disabled), true, 'Reopened tab must keep disconnect disabled while in-flight');
    m.clickElement(disBtnWhileInFlight);
    await flushUiTicks(m);
    assert.equal(selfRevokeCalls, 1, 'Duplicate click while in-flight must not invoke a second self-revoke');

    // Close SettingsDialog (simulate Esc/close button via Dialog Close -> onOpenChange(false))
    const closeDialogBtn = m.findAll(
      (n) => n.tag === 'button' && n.props?.['data-stub-close'] === '1'
    )[0];
    assert.ok(closeDialogBtn, 'Expected SettingsDialog Close button');
    m.clickElement(closeDialogBtn);
    await flushUiTicks(m);
    assert.equal(/设置中心/.test(m.textOf()), false, 'SettingsDialog must close on Close/Esc');

    // Reopen SettingsDialog while still in-flight -> still locked
    await openConnectionTab(m);
    assert.equal(Boolean(findButtonByAriaLabel(m, '断开 Thin Client')?.props?.disabled), true);

    // Switch tab again so ControlConnectionTab is unmounted when response finally resolves
    m.clickElement(findButtonByText(m, /常规与仓库/));
    await flushUiTicks(m);
    currentState = standalone;
    pendingRevoke.resolve({
      ok: true,
      centerRevoked: true,
      alreadyRevoked: false,
      selfRevoke: {
        status: 'revoked',
        nodeId: LOCAL_NODE_ID,
        revokedAt: Date.now(),
        saltEpoch: 12,
        reconciledDispatchCount: 0,
        promotedRebindCount: 0,
        affectedBoundCount: 2,
        affectedRoles: [
          { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
          { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
        ],
      },
      state: standalone,
    });
    const resolvedTxt = await waitForAppText(m, /acme\/beta \/ Worker-A/);
    assert.match(resolvedTxt, /已断开 Thin Client 并从 Center 撤销/);
    assert.equal(selfRevokeCalls, 1, 'Result must be consumed once from single request');
    m.unmount();
  }

  // 3. Stale disconnect response MUST NOT overwrite a subsequent new pairing
  {
    pollCallbacks = [];
    const betaScope = 'github.com|default|acme/beta';
    const newCenterState = makeThinClientAppState({
      centerNodeId: 'node:newcenter88887777',
      activeScopeKey: betaScope,
      sessionRepo: 'acme/beta',
      sessionScopeKey: betaScope,
      repos: [makeRepo('acme/beta', betaScope)],
      subscriptions: [
        {
          ...makeSub({
            id: 'sub:beta:worker',
            repo: 'acme/beta',
            unit: 'Worker-A',
            role: 'worker',
            routeMode: 'per-role',
            boundNodeId: LOCAL_NODE_ID,
            nodeId: LOCAL_NODE_ID,
          }),
          scopeKey: betaScope,
        },
      ],
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://192.168.1.99:49889',
        expectedPubKeyFp: 'e'.repeat(64),
        registryUrl: '',
      },
    });
    let currentState = makeThinClientAppState();
    const standalone = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
    const pendingRevoke = deferred();

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(currentState);
      if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
        return toolJson(await pendingRevoke.promise);
      }
      return toolJson({ ok: true });
    };

    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());

    await waitForAppText(m, /acme\/alpha/);
    await openConnectionTab(m);
    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    await flushUiTicks(m);

    // Poll delivers a newer active thin-client pairing (Repo B / Center B) while disconnect is still in-flight
    currentState = newCenterState;
    assert.ok(pollCallbacks.length > 0);
    await pollCallbacks[pollCallbacks.length - 1]();
    await waitForAppText(m, /acme\/beta/);

    // Now the stale self-revoke resolves with standalone -> MUST NOT overwrite Center B or show disconnect toast/banner
    pendingRevoke.resolve({
      ok: true,
      centerRevoked: true,
      alreadyRevoked: false,
      selfRevoke: {
        status: 'revoked',
        nodeId: LOCAL_NODE_ID,
        revokedAt: Date.now(),
        saltEpoch: 14,
        affectedBoundCount: 1,
        affectedRoles: [{ repo: 'acme/alpha', unit: 'Judge', role: 'judge' }],
      },
      state: standalone,
    });
    await flushUiTicks(m, 40);
    const txt = m.textOf();
    assert.match(txt, /acme\/beta/, 'Stale disconnect response must not overwrite newer Repo B pairing');
    assert.equal(/已断开 Thin Client|Center 侧仍有/.test(txt), false, 'Stale disconnect must not emit toast or banner over new pairing');
    m.unmount();
  }

  // 4. Cross-repo PAIRING_CHANGED_CONCURRENTLY (A -> B scope switch closes Settings) keeps B AND shows visible error + code outside dialog
  {
    const betaScope = 'github.com|default|acme/beta';
    let currentState = makeThinClientAppState();
    const repoBState = makeThinClientAppState({
      centerNodeId: 'node:newcenter99990000',
      activeScopeKey: betaScope,
      sessionRepo: 'acme/beta',
      sessionScopeKey: betaScope,
      repos: [makeRepo('acme/beta', betaScope)],
      subscriptions: [
        {
          ...makeSub({
            id: 'sub:beta:worker',
            repo: 'acme/beta',
            unit: 'Worker-A',
            role: 'worker',
            routeMode: 'per-role',
            boundNodeId: LOCAL_NODE_ID,
            nodeId: LOCAL_NODE_ID,
          }),
          scopeKey: betaScope,
        },
      ],
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://192.168.1.99:49889',
        expectedPubKeyFp: 'f'.repeat(64),
        registryUrl: '',
      },
    });

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(currentState);
      if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
        currentState = repoBState;
        return toolJson({
          ok: false,
          code: 'PAIRING_CHANGED_CONCURRENTLY',
          error: '配对配置在断开期间已并发变更，已保留新配置。',
          state: repoBState,
        });
      }
      return toolJson({ ok: true });
    };

    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());

    await waitForAppText(m, /acme\/alpha/);
    await openConnectionTab(m);
    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    const afterConflictTxt = await waitForAppText(m, /PAIRING_CHANGED_CONCURRENTLY/);

    assert.equal(/设置中心/.test(afterConflictTxt), false, 'Scope change A -> B closes SettingsDialog');
    assert.match(afterConflictTxt, /acme\/beta/, 'Repo B must be preserved');
    assert.match(afterConflictTxt, /配对配置在断开期间已并发变更/, 'Conflict error text must be visible outside closed dialog');
    assert.match(afterConflictTxt, /PAIRING_CHANGED_CONCURRENTLY/, 'Conflict error code must be visible outside closed dialog');
    assert.equal(/已断开 Thin Client|已仅在本地断开/.test(afterConflictTxt), false);
    assert.equal(isDestructiveToastRendered(m), true, 'Conflict error must render destructive toast outside dialog');
    assert.equal(/Center 侧仍有|原 Center/.test(afterConflictTxt), false, 'Pre-revoke conflict must not render disconnect notice banner');
    m.unmount();
  }
});

test('Slice C Judge Round 2 regression: intercepts stale receipts over offline Center B (while consuming same-pairing offline) and surfaces post-revoke PAIRING_CHANGED_CONCURRENTLY old-center roles', async (t) => {
  const ui = await bundleThinClientUiHarness(t);

  const openConnectionTab = async (mounted) => {
    const settingsBtn = mounted.findAll(
      (n) => n.tag === 'button' && n.props?.['aria-label'] === '设置'
    )[0];
    assert.ok(settingsBtn, 'Expected Settings button');
    mounted.clickElement(settingsBtn);
    await waitForAppText(mounted, /连接与诊断/);
    const connTab = findButtonByText(mounted, /连接与诊断/);
    assert.ok(connTab, 'Expected 连接与诊断 tab trigger');
    mounted.clickElement(connTab);
    await flushUiTicks(mounted);
  };

  function deferred() {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const realSetInterval = globalThis.setInterval;
  let pollCallbacks = [];
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 4000) pollCallbacks.push(fn);
    return realSetInterval(fn, ms, ...rest);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
  });

  const betaScope = 'github.com|default|acme/beta';
  const makeCenterBState = (overrides = {}) =>
    makeThinClientAppState({
      centerNodeId: 'node:newcenter88887777',
      activeScopeKey: betaScope,
      sessionRepo: 'acme/beta',
      sessionScopeKey: betaScope,
      repos: [makeRepo('acme/beta', betaScope)],
      subscriptions: [
        {
          ...makeSub({
            id: 'sub:beta:worker',
            repo: 'acme/beta',
            unit: 'Worker-A',
            role: 'worker',
            routeMode: 'per-role',
            boundNodeId: LOCAL_NODE_ID,
            nodeId: LOCAL_NODE_ID,
          }),
          scopeKey: betaScope,
        },
      ],
      controlClient: {
        discoveryMode: 'manual',
        manualUrl: 'https://192.168.1.99:49889',
        expectedPubKeyFp: 'e'.repeat(64),
        registryUrl: '',
      },
      ...overrides,
    });

  // Part 1: Three-way matrix (B online vs B offline vs same pairing A offline) x (late centerRevoked=false vs late centerRevoked=true)
  const lateReceipts = [
    {
      label: 'late local-only (centerRevoked=false)',
      buildRes: (standalone) => ({
        ok: true,
        centerRevoked: false,
        alreadyRevoked: false,
        revokeErrorCode: 'CONTROL_OFFLINE',
        warning: '无法连接 Center A',
        state: standalone,
      }),
      expectConsumedPattern: /CONTROL_OFFLINE/,
    },
    {
      label: 'late center-revoked (centerRevoked=true)',
      buildRes: (standalone) => ({
        ok: true,
        centerRevoked: true,
        alreadyRevoked: false,
        selfRevoke: {
          status: 'revoked',
          nodeId: LOCAL_NODE_ID,
          revokedAt: Date.now(),
          saltEpoch: 15,
          affectedBoundCount: 1,
          affectedRoles: [{ repo: 'acme/alpha', unit: 'Judge', role: 'judge' }],
        },
        state: standalone,
      }),
      expectConsumedPattern: /已断开 Thin Client 并从 Center 撤销/,
    },
  ];

  const matrixControls = [
    {
      name: 'Center B online',
      nextPollState: () => makeCenterBState({ connectionState: 'online', readonlySnapshot: false, controlOnline: true }),
      expectIntercepted: true,
      expectPollPattern: /acme\/beta/,
    },
    {
      name: 'Center B offline (control_offline with centerNodeId)',
      nextPollState: () =>
        makeCenterBState({
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
        }),
      expectIntercepted: true,
      expectPollPattern: /acme\/beta/,
    },
    {
      name: 'Center B offline (control_offline without centerNodeId)',
      nextPollState: () =>
        makeCenterBState({
          centerNodeId: '',
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
        }),
      expectIntercepted: true,
      expectPollPattern: /acme\/beta/,
    },
    {
      name: 'Same pairing A offline (control_offline, empty centerNodeId)',
      nextPollState: () =>
        makeThinClientAppState({
          centerNodeId: '',
          connectionState: 'control_offline',
          readonlySnapshot: true,
          controlOnline: false,
          offlineReason: 'CONTROL_UNREACHABLE',
        }),
      expectIntercepted: false,
      expectPollPattern: /CONTROL_UNREACHABLE|只读/,
    },
  ];

  for (const ctrl of matrixControls) {
    for (const receipt of lateReceipts) {
      pollCallbacks = [];
      let currentState = makeThinClientAppState();
      const standalone = makeStandaloneAppState({ repos: [], subscriptions: [], activeScopeKey: '' });
      const pendingRevoke = deferred();

      ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
        if (name === 'ui_get_state') return toolJson(currentState);
        if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
          return toolJson(await pendingRevoke.promise);
        }
        return toolJson({ ok: true });
      };

      const m = ui.__mount(
        () =>
          ui.createElement(
            ui.ToastProvider,
            null,
            ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
          ),
        {}
      );
      t.after(() => m.unmount());

      await waitForAppText(m, /acme\/alpha/);
      await openConnectionTab(m);
      m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
      m.clickElement(findButtonByText(m, /^确认断开$/));
      await flushUiTicks(m);

      // Poll delivers control snapshot before A's disconnect response arrives
      currentState = ctrl.nextPollState();
      assert.ok(pollCallbacks.length > 0);
      await pollCallbacks[pollCallbacks.length - 1]();
      await waitForAppText(m, ctrl.expectPollPattern);

      // Late A response arrives with standalone state
      pendingRevoke.resolve(receipt.buildRes(standalone));
      await flushUiTicks(m, 40);
      const txt = m.textOf();

      if (ctrl.expectIntercepted) {
        assert.match(txt, /acme\/beta/, `${ctrl.name} + ${receipt.label}: must preserve Center B`);
        assert.equal(
          /连接或初始化第一个仓库/.test(txt),
          false,
          `${ctrl.name} + ${receipt.label}: must not revert to standalone onboarding`
        );
        assert.equal(
          /已断开 Thin Client|已仅在本地断开|Center 侧仍有|原 Center/.test(txt),
          false,
          `${ctrl.name} + ${receipt.label}: must not emit stale A toast or banner`
        );
      } else {
        assert.match(
          txt,
          receipt.expectConsumedPattern,
          `${ctrl.name} + ${receipt.label}: same pairing offline must consume A receipt normally`
        );
      }
      m.unmount();
    }
  }

  // Part 2: Post-revoke PAIRING_CHANGED_CONCURRENTLY (centerRevoked=true) preserves Center B,
  // stays visible outside Settings even while B is thin-client + online, surfaces old-center roles,
  // and avoids ordinary disconnect success or "未执行断开"
  for (const scenario of [
    {
      name: 'direct post-revoke conflict (!superseded, alreadyRevoked=false, B online)',
      prePollB: false,
      alreadyRevoked: false,
      expectBannerCopy: /原 Center（node:cen\.\.\.556666）已撤销本设备信任/,
      expectToastCopy: /配对已并发变更：旧中心已撤销，新配对已保留/,
    },
    {
      name: 'superseded post-revoke conflict (poll switched to B offline first, alreadyRevoked=true)',
      prePollB: true,
      alreadyRevoked: true,
      expectBannerCopy: /原 Center（node:cen\.\.\.556666）此前已撤销本设备/,
      expectToastCopy: /配对已并发变更：旧中心此前已撤销，新配对已保留/,
    },
  ]) {
    pollCallbacks = [];
    let currentState = makeThinClientAppState();
    const repoBState = makeCenterBState({
      connectionState: scenario.prePollB ? 'control_offline' : 'online',
      readonlySnapshot: scenario.prePollB,
      controlOnline: !scenario.prePollB,
      offlineReason: scenario.prePollB ? 'CONTROL_UNREACHABLE' : '',
    });
    const pendingRevoke = deferred();

    ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
      if (name === 'ui_get_state') return toolJson(currentState);
      if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
        if (!scenario.prePollB) {
          currentState = repoBState;
        }
        return toolJson(await pendingRevoke.promise);
      }
      return toolJson({ ok: true });
    };

    const m = ui.__mount(
      () =>
        ui.createElement(
          ui.ToastProvider,
          null,
          ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
        ),
      {}
    );
    t.after(() => m.unmount());

    await waitForAppText(m, /acme\/alpha/);
    await openConnectionTab(m);
    m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
    m.clickElement(findButtonByText(m, /^确认断开$/));
    await flushUiTicks(m);

    if (scenario.prePollB) {
      currentState = repoBState;
      await pollCallbacks[pollCallbacks.length - 1]();
      await waitForAppText(m, /acme\/beta/);
    }

    pendingRevoke.resolve({
      ok: false,
      code: 'PAIRING_CHANGED_CONCURRENTLY',
      errorCode: 'PAIRING_CHANGED_CONCURRENTLY',
      error: '配对配置在断开期间已并发变更，已保留新配置。',
      centerRevoked: true,
      alreadyRevoked: scenario.alreadyRevoked,
      selfRevoke: {
        status: 'revoked',
        nodeId: LOCAL_NODE_ID,
        revokedAt: Date.now(),
        saltEpoch: 19,
        affectedBoundCount: 2,
        affectedRoles: [
          { repo: 'acme/alpha', unit: 'Judge', role: 'judge', conversationId: SECRET_CONV_A },
          { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a', conversationId: SECRET_CONV_B },
        ],
      },
      state: repoBState,
    });

    const outTxt = await waitForAppText(m, /原 Center 侧仍有 2 个固定绑窗角色受影响/);
    assert.equal(/设置中心/.test(outTxt), false, `${scenario.name}: Settings must be closed`);
    assert.match(outTxt, /acme\/beta/, `${scenario.name}: Center B must be preserved`);
    assert.match(outTxt, scenario.expectBannerCopy, `${scenario.name}: old-center banner copy`);
    assert.match(outTxt, /acme\/alpha \/ Judge/, `${scenario.name}: first affected role visible`);
    assert.match(outTxt, /acme\/beta \/ Worker-A/, `${scenario.name}: second affected role visible`);
    assert.match(outTxt, /PAIRING_CHANGED_CONCURRENTLY/, `${scenario.name}: conflict code visible`);
    assert.match(outTxt, scenario.expectToastCopy, `${scenario.name}: conflict toast visible`);
    assert.equal(isDestructiveToastRendered(m), true, `${scenario.name}: must render destructive toast`);
    assert.equal(/未执行断开/.test(outTxt), false, `${scenario.name}: must NOT say 未执行断开 when old center was revoked`);
    assert.equal(/已断开 Thin Client/.test(outTxt), false, `${scenario.name}: must NOT show ordinary disconnect success`);
    assert.equal(outTxt.includes(SECRET_CONV_A), false);
    assert.equal(outTxt.includes(SECRET_CONV_B), false);

    // Subsequent poll tick while B is thin-client + online MUST NOT clear old-center conflict banner
    if (!scenario.prePollB && pollCallbacks.length > 0) {
      await pollCallbacks[pollCallbacks.length - 1]();
      await flushUiTicks(m, 30);
      assert.match(m.textOf(), /原 Center 侧仍有 2 个固定绑窗角色受影响/);
    }

    // Subsequent re-open of Settings on B must NOT attach A's conflict error inside B's pairing card
    if (scenario.prePollB) {
      await openConnectionTab(m);
      const settingsDialog = m.findAll((n) => n.tag === 'div' && /设置中心/.test(m.textOf(n)))[0];
      assert.ok(settingsDialog, 'Expected reopened SettingsDialog');
      assert.equal(/配对配置在断开期间已并发变更/.test(m.textOf(settingsDialog)), false);
    }
    m.unmount();
  }
});

test('Slice C Judge Round 3 regression: SheetContent close focus restoration suppresses Settings tooltip popup and preserves one-click banner dismiss & keyboard navigation', async (t) => {
  // 1. Verify SheetContent + TooltipTrigger + TooltipContent + TooltipProvider contract
  const sheetSrc = readSrc('src/ui/components/ui/sheet.tsx');
  assert.match(sheetSrc, /data-suppress-tooltip-focus/);
  const tooltipSrc = readSrc('src/ui/components/ui/tooltip.tsx');
  assert.match(tooltipSrc, /data-suppress-tooltip-focus/);
  assert.match(tooltipSrc, /disableHoverableContent\s*=\s*true/);
  assert.match(tooltipSrc, /pointer-events-none/);

  const uiMods = await bundleUiModule(
    t,
    `export { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
     export { Sheet, SheetContent } from '@/components/ui/sheet';
     export { __mount, createElement } from 'react';`
  );

  // Verify TooltipProvider defaults disableHoverableContent=true and TooltipContent carries pointer-events-none
  const providerTree = uiMods.TooltipProvider({ children: uiMods.createElement('span', null, 'child') });
  assert.equal(providerTree.props.disableHoverableContent, true);
  const contentEl = uiMods.TooltipContent({ children: '设置' });
  assert.match(String(contentEl.props?.children?.props?.className || ''), /pointer-events-none/);

  // Verify TooltipTrigger suppresses tooltip on focus ONLY when data-suppress-tooltip-focus is present
  let userFocusCalls = 0;
  const triggerNode = uiMods.TooltipTrigger({
    asChild: true,
    onFocus: () => {
      userFocusCalls += 1;
    },
    children: uiMods.createElement('button', { type: 'button', 'aria-label': '设置' }),
  });
  const suppressedEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    currentTarget: {
      hasAttribute: (name) => name === 'data-suppress-tooltip-focus',
    },
  };
  triggerNode.props.onFocus(suppressedEvent);
  assert.equal(userFocusCalls, 1);
  assert.equal(suppressedEvent.defaultPrevented, true, 'Dialog-close focus restoration must suppress tooltip open');

  const normalTabEvent = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    currentTarget: {
      hasAttribute: () => false,
    },
  };
  triggerNode.props.onFocus(normalTabEvent);
  assert.equal(userFocusCalls, 2);
  assert.equal(normalTabEvent.defaultPrevented, false, 'Normal keyboard Tab focus must preserve tooltip open');

  // Verify TooltipTrigger renders inside TooltipProvider and preserves Tab focus while suppressing dialog-close focus
  const prevDoc = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  class FakeHTMLElement {}
  const attrs = new Map([['data-suppress-tooltip-focus', '1']]);
  const fakeButton = {
    tagName: 'BUTTON',
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
  };
  Object.setPrototypeOf(fakeButton, FakeHTMLElement.prototype);
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.document = { activeElement: fakeButton, body: {} };
  try {
    const mountedTooltip = uiMods.__mount(
      () =>
        uiMods.createElement(
          uiMods.TooltipProvider,
          null,
          uiMods.createElement(
            uiMods.Tooltip,
            null,
            uiMods.createElement(
              uiMods.TooltipTrigger,
              { asChild: true },
              uiMods.createElement('button', { type: 'button', 'aria-label': '设置' })
            ),
            uiMods.createElement(uiMods.TooltipContent, null, '设置')
          )
        ),
      {}
    );
    t.after(() => mountedTooltip.unmount());
    const btn = mountedTooltip.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0];
    assert.ok(btn, 'Expected Settings TooltipTrigger button');
    assert.equal(typeof btn.props?.onFocus, 'function');
    const suppressedEv = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      currentTarget: fakeButton,
    };
    btn.props.onFocus(suppressedEv);
    assert.equal(suppressedEv.defaultPrevented, true);
    attrs.delete('data-suppress-tooltip-focus');
    const tabEv = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      currentTarget: fakeButton,
    };
    btn.props.onFocus(tabEv);
    assert.equal(tabEv.defaultPrevented, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.HTMLElement = prevHTMLElement;
  }

  // 2. Verify App post-revoke PAIRING_CHANGED_CONCURRENTLY dismiss button works cleanly in one click while preserving Center B
  const ui = await bundleThinClientUiHarness(t);
  const betaScope = 'github.com|default|acme/beta';
  const repoBState = makeThinClientAppState({
    centerNodeId: 'node:newcenter88887777',
    activeScopeKey: betaScope,
    sessionRepo: 'acme/beta',
    sessionScopeKey: betaScope,
    repos: [makeRepo('acme/beta', betaScope)],
    subscriptions: [
      {
        ...makeSub({
          id: 'sub:beta:worker',
          repo: 'acme/beta',
          unit: 'Worker-B',
          role: 'worker',
          routeMode: 'per-role',
          boundNodeId: LOCAL_NODE_ID,
          nodeId: LOCAL_NODE_ID,
        }),
        scopeKey: betaScope,
      },
    ],
    controlClient: {
      discoveryMode: 'manual',
      manualUrl: 'https://192.168.1.99:49889',
      expectedPubKeyFp: 'e'.repeat(64),
      registryUrl: '',
    },
  });
  let currentState = makeThinClientAppState();
  ui.__mockAppControl.toolHandler = async ({ name, arguments: args }) => {
    if (name === 'ui_get_state') return toolJson(currentState);
    if (name === 'ui_action' && args?.action === 'ui_control_self_revoke') {
      currentState = repoBState;
      return toolJson({
        ok: false,
        code: 'PAIRING_CHANGED_CONCURRENTLY',
        centerRevoked: true,
        alreadyRevoked: false,
        error: '配对配置在断开期间已并发变更，已保留新配置。',
        selfRevoke: {
          status: 'revoked',
          nodeId: LOCAL_NODE_ID,
          revokedAt: Date.now(),
          saltEpoch: 21,
          affectedBoundCount: 2,
          affectedRoles: [
            { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
            { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
          ],
        },
        state: repoBState,
      });
    }
    return toolJson({ ok: true });
  };

  const m = ui.__mount(
    () =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.TooltipProvider, null, ui.createElement(ui.App, null))
      ),
    {}
  );
  t.after(() => m.unmount());

  await waitForAppText(m, /acme\/alpha/);
  m.clickElement(m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === '设置')[0]);
  await waitForAppText(m, /连接与诊断/);
  m.clickElement(findButtonByText(m, /连接与诊断/));
  await flushUiTicks(m);
  m.clickElement(findButtonByAriaLabel(m, '断开 Thin Client'));
  m.clickElement(findButtonByText(m, /^确认断开$/));
  await waitForAppText(m, /原 Center 侧仍有 2 个固定绑窗角色受影响/);

  const dismissBtn = findButtonByAriaLabel(m, '关闭断开提示');
  assert.ok(dismissBtn, 'Expected dismiss button on DisconnectNoticeBanner');
  m.clickElement(dismissBtn);
  await flushUiTicks(m);
  assert.equal(findButtonByAriaLabel(m, '关闭断开提示'), undefined, 'Single click on dismiss button must remove DisconnectNoticeBanner');
  assert.match(m.textOf(), /acme\/beta/, 'Center B must remain preserved after dismissing banner');
});

test('Issue #368: ThinClientDisconnectDialog & alert-dialog layout invariants place Alert outside AlertDialogHeader with shrink-0 and wrap guards', async (t) => {
  const alertDialogSrc = readSrc('src/ui/components/ui/alert-dialog.tsx');
  const extractAlertDialogBlock = (exportDecl) => {
    const start = alertDialogSrc.indexOf(exportDecl);
    assert.notEqual(start, -1, `Missing ${exportDecl} in alert-dialog.tsx`);
    const nextExport = alertDialogSrc.indexOf('\nexport ', start + exportDecl.length);
    return nextExport === -1 ? alertDialogSrc.slice(start) : alertDialogSrc.slice(start, nextExport);
  };
  const headerSrc = extractAlertDialogBlock('export function AlertDialogHeader');
  const footerSrc = extractAlertDialogBlock('export function AlertDialogFooter');
  const titleSrc = extractAlertDialogBlock('export const AlertDialogTitle');
  const descSrc = extractAlertDialogBlock('export const AlertDialogDescription');
  assert.match(headerSrc, /\bshrink-0\b/);
  assert.match(footerSrc, /\bshrink-0\b/);
  assert.match(titleSrc, /\bshrink-0\b/);
  assert.match(titleSrc, /\[overflow-wrap:anywhere\]/);
  assert.match(descSrc, /\bshrink-0\b/);
  assert.match(descSrc, /\[overflow-wrap:anywhere\]/);

  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ThinClientDisconnectDialog } from '@/components/settings/ThinClientDisconnectDialog';`
  );

  const affectedRoles = [
    { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
    { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
  ];

  const m = ui.__mount(
    (p) => ui.createElement(ui.ThinClientDisconnectDialog, p),
    {
      open: true,
      onOpenChange: () => {},
      isOffline: false,
      offlineReason: '',
      previewAffectedRoles: affectedRoles,
      onConfirmDisconnect: () => {},
    }
  );
  t.after(() => m.unmount());

  const content = m.findAll((n) => n.tag === 'div' && n.props?.['data-stub-content'] === '1')[0];
  assert.ok(content, 'Expected AlertDialogContent');
  const directChildren = (content.children || []).filter((c) => c && typeof c === 'object');
  assert.equal(directChildren.length, 3, 'AlertDialogContent must have Header, Alert, and Footer as direct children');

  const [headerNode, bodyAlertNode, footerNode] = directChildren;
  assert.match(String(headerNode.props?.className || ''), /\bshrink-0\b/);
  const headerChildren = (headerNode.children || []).filter((c) => c && typeof c === 'object');
  assert.equal(
    headerChildren.map((c) => c.tag).join(','),
    'h2,p',
    'AlertDialogHeader must contain only Title (h2) and Description (p)'
  );
  const [titleNode, descNode] = headerChildren;
  assert.match(String(titleNode.props?.className || ''), /\bshrink-0\b/);
  assert.match(String(titleNode.props?.className || ''), /\[overflow-wrap:anywhere\]/);
  assert.match(String(descNode.props?.className || ''), /\bshrink-0\b/);
  assert.match(String(descNode.props?.className || ''), /\[overflow-wrap:anywhere\]/);
  assert.equal(
    m.findAll((n) => n === bodyAlertNode || (n.props?.role === 'alert' && headerNode.children?.includes(n))).length > 0 &&
      headerNode.children?.includes(bodyAlertNode),
    false,
    'Alert must NOT be nested inside AlertDialogHeader'
  );
  assert.equal(bodyAlertNode.props?.role, 'alert');
  assert.match(String(bodyAlertNode.props?.className || ''), /\bshrink-0\b/);
  assert.equal(/\bmt-2\b/.test(String(bodyAlertNode.props?.className || '')), false, 'Direct-child Alert must rely on content gap-3 instead of mt-2');
  assert.match(String(footerNode.props?.className || ''), /\bshrink-0\b/);
  assert.match(m.textOf(footerNode), /确认断开/);

  // Boundary: empty previewAffectedRoles renders fallback notice as direct child outside AlertDialogHeader (without Alert or mt-1)
  m.update({
    open: true,
    onOpenChange: () => {},
    isOffline: false,
    offlineReason: '',
    previewAffectedRoles: [],
    onConfirmDisconnect: () => {},
  });
  const contentEmpty = m.findAll((n) => n.tag === 'div' && n.props?.['data-stub-content'] === '1')[0];
  const emptyChildren = (contentEmpty.children || []).filter((c) => c && typeof c === 'object');
  assert.equal(emptyChildren.length, 3, 'Empty-roles dialog must keep Header, fallback div, and Footer as direct children');
  assert.equal(m.findAll((n) => n.props?.role === 'alert').length, 0);
  const [emptyHeader, fallbackNode, emptyFooter] = emptyChildren;
  assert.equal(
    (emptyHeader.children || []).filter((c) => c && typeof c === 'object').map((c) => c.tag).join(','),
    'h2,p'
  );
  assert.equal(fallbackNode.tag, 'div');
  assert.match(String(fallbackNode.props?.className || ''), /\bshrink-0\b/);
  assert.match(String(fallbackNode.props?.className || ''), /\[overflow-wrap:anywhere\]/);
  assert.equal(/\bmt-1\b/.test(String(fallbackNode.props?.className || '')), false);
  assert.match(m.textOf(fallbackNode), /断开不会自动解绑角色/);
  assert.match(m.textOf(emptyFooter), /确认断开/);
});

const LOCAL_DISPATCH_DISABLED_HINT = '已同步关闭本机遗留的自动派发开关，如需独立运行可重新开启';
const LOCAL_DISPATCH_DISABLED_PREFIX = '已同步关闭本机遗留的自动派发开关';

test('Issue #369 AC-4/AC-5 unit: classifySelfRevokeResponse strictly projects localDispatchDisabled only on revoked/local_only', async (t) => {
  const mod = await bundleUiModule(
    t,
    `export { classifySelfRevokeResponse } from '@/hooks/useThinClientDisconnect';`
  );

  for (const [label, res, expectedKind] of [
    ['revoked true', { ok: true, centerRevoked: true, alreadyRevoked: false, localDispatchDisabled: true }, 'revoked'],
    ['alreadyRevoked true', { ok: true, centerRevoked: true, alreadyRevoked: true, localDispatchDisabled: true }, 'revoked'],
    ['local_only true', { ok: true, centerRevoked: false, revokeErrorCode: 'CONTROL_OFFLINE', localDispatchDisabled: true }, 'local_only'],
  ]) {
    const out = mod.classifySelfRevokeResponse(res);
    assert.equal(out.kind, expectedKind, `${label}: kind mismatch`);
    assert.equal(out.localDispatchDisabled, true, `${label}: must strictly project localDispatchDisabled=true`);
  }

  for (const [label, res, expectedKind] of [
    ['revoked false', { ok: true, centerRevoked: true, alreadyRevoked: false, localDispatchDisabled: false }, 'revoked'],
    ['revoked omitted', { ok: true, centerRevoked: true, alreadyRevoked: false }, 'revoked'],
    ['revoked string "true"', { ok: true, centerRevoked: true, alreadyRevoked: false, localDispatchDisabled: 'true' }, 'revoked'],
    ['revoked number 1', { ok: true, centerRevoked: true, alreadyRevoked: false, localDispatchDisabled: 1 }, 'revoked'],
    ['local_only false', { ok: true, centerRevoked: false, localDispatchDisabled: false }, 'local_only'],
    ['local_only omitted', { ok: true, centerRevoked: false }, 'local_only'],
    ['local_only string "true"', { ok: true, centerRevoked: false, localDispatchDisabled: 'true' }, 'local_only'],
    ['local_only number 1', { ok: true, centerRevoked: false, localDispatchDisabled: 1 }, 'local_only'],
  ]) {
    const out = mod.classifySelfRevokeResponse(res);
    assert.equal(out.kind, expectedKind, `${label}: kind mismatch`);
    assert.equal(out.localDispatchDisabled, false, `${label}: must strictly coerce non-true to false`);
  }

  for (const [label, res, expectedKind] of [
    ['pre-revoke conflict', { ok: false, code: 'PAIRING_CHANGED_CONCURRENTLY', localDispatchDisabled: true, state: {} }, 'conflict'],
    ['post-revoke conflict', { ok: false, code: 'PAIRING_CHANGED_CONCURRENTLY', centerRevoked: true, localDispatchDisabled: true, state: {} }, 'conflict'],
    ['error', { ok: false, error: 'boom', localDispatchDisabled: true }, 'error'],
    ['unconfirmed missing centerRevoked', { ok: true, localDispatchDisabled: true, state: {} }, 'unconfirmed'],
    ['unconfirmed string centerRevoked', { ok: true, centerRevoked: 'true', localDispatchDisabled: true, state: {} }, 'unconfirmed'],
  ]) {
    const out = mod.classifySelfRevokeResponse(res);
    assert.equal(out.kind, expectedKind, `${label}: kind mismatch`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(out, 'localDispatchDisabled'),
      false,
      `${label}: non-completion classification must not expose localDispatchDisabled`
    );
  }
});

test('Issue #369 AC-4/AC-5 toast: appends honest localDispatchDisabled hint without duplicate punctuation and suppresses on false/missing/non-success', async (t) => {
  const ui = await bundleUiModule(
    t,
    `export { __mount, createElement, useRef } from 'react';
     export { useThinClientDisconnect } from '@/hooks/useThinClientDisconnect';`
  );

  const runHookScenario = async (response) => {
    const toasts = [];
    let api = null;
    function Harness() {
      const stateRef = ui.useRef(makeThinClientAppState());
      api = ui.useThinClientDisconnect({
        stateRef,
        callUiTool: async (name) => {
          if (name === 'ui_control_self_revoke') return response;
          return { ok: true };
        },
        onStateUpdated: (next) => {
          stateRef.current = next;
        },
        onDisconnectNotice: () => {},
        toast: (opts) => toasts.push(opts),
      });
      return null;
    }
    const m = ui.__mount(() => ui.createElement(Harness, null), {});
    t.after(() => m.unmount());
    const outcome = await api.executeDisconnect();
    m.settle();
    m.unmount();
    assert.equal(toasts.length, 1, 'expected exactly one toast');
    return { outcome, toast: toasts[0] };
  };

  // Positive cases: localDispatchDisabled === true
  const sRevokedNoRoles = await runHookScenario({
    ok: true,
    centerRevoked: true,
    alreadyRevoked: false,
    localDispatchDisabled: true,
    selfRevoke: { saltEpoch: 5, affectedBoundCount: 0, affectedRoles: [] },
    state: makeStandaloneAppState(),
  });
  assert.equal(sRevokedNoRoles.outcome, 'revoked');
  assert.equal(sRevokedNoRoles.toast.title, '已断开 Thin Client 并从 Center 撤销');
  assert.equal(
    sRevokedNoRoles.toast.description,
    `集群盐值已轮换至 saltEpoch 5；${LOCAL_DISPATCH_DISABLED_HINT}`
  );

  const sRevokedWithRoles = await runHookScenario({
    ok: true,
    centerRevoked: true,
    alreadyRevoked: false,
    localDispatchDisabled: true,
    selfRevoke: {
      saltEpoch: 5,
      affectedBoundCount: 2,
      affectedRoles: [
        { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
        { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
      ],
    },
    state: makeStandaloneAppState(),
  });
  assert.equal(sRevokedWithRoles.outcome, 'revoked');
  assert.equal(sRevokedWithRoles.toast.title, '已断开 Thin Client 并从 Center 撤销');
  assert.equal(
    sRevokedWithRoles.toast.description,
    `集群盐值已轮换至 saltEpoch 5；仍有 2 个固定绑窗角色受影响，请前往工位详情二次确认解绑；${LOCAL_DISPATCH_DISABLED_HINT}`
  );

  const sAlreadyNoRoles = await runHookScenario({
    ok: true,
    centerRevoked: true,
    alreadyRevoked: true,
    localDispatchDisabled: true,
    state: makeStandaloneAppState(),
  });
  assert.equal(sAlreadyNoRoles.outcome, 'revoked');
  assert.equal(sAlreadyNoRoles.toast.title, '已断开 Thin Client（Center 侧此前已撤销）');
  assert.equal(sAlreadyNoRoles.toast.description, LOCAL_DISPATCH_DISABLED_HINT);

  const sAlreadyWithRoles = await runHookScenario({
    ok: true,
    centerRevoked: true,
    alreadyRevoked: true,
    localDispatchDisabled: true,
    selfRevoke: {
      affectedBoundCount: 2,
      affectedRoles: [
        { repo: 'acme/alpha', unit: 'Judge', role: 'judge' },
        { repo: 'acme/beta', unit: 'Worker-A', role: 'worker', memberId: 'w-a' },
      ],
    },
    state: makeStandaloneAppState(),
  });
  assert.equal(sAlreadyWithRoles.outcome, 'revoked');
  assert.equal(sAlreadyWithRoles.toast.title, '已断开 Thin Client（Center 侧此前已撤销）');
  assert.equal(
    sAlreadyWithRoles.toast.description,
    `仍有 2 个固定绑窗角色受影响，请前往工位详情二次确认解绑；${LOCAL_DISPATCH_DISABLED_HINT}`
  );
  assert.equal(/。；|；；/.test(sAlreadyWithRoles.toast.description), false, 'alreadyRevoked must not emit duplicate punctuation');

  const sLocalWarn = await runHookScenario({
    ok: true,
    centerRevoked: false,
    alreadyRevoked: false,
    revokeErrorCode: 'CONTROL_OFFLINE',
    warning: '无法连接 Center，已仅在本地断开。',
    localDispatchDisabled: true,
    state: makeStandaloneAppState(),
  });
  assert.equal(sLocalWarn.outcome, 'local_only');
  assert.equal(sLocalWarn.toast.variant, 'destructive');
  assert.equal(sLocalWarn.toast.title, '已仅在本地断开，请前往 Center 手动撤销本设备');
  assert.equal(
    sLocalWarn.toast.description,
    `无法连接 Center，已仅在本地断开；${LOCAL_DISPATCH_DISABLED_HINT}`
  );
  assert.equal(/。；|；；/.test(sLocalWarn.toast.description), false, 'local_only must not emit duplicate punctuation');

  const sLocalEmpty = await runHookScenario({
    ok: true,
    centerRevoked: false,
    alreadyRevoked: false,
    localDispatchDisabled: true,
    state: makeStandaloneAppState(),
  });
  assert.equal(sLocalEmpty.outcome, 'local_only');
  assert.equal(sLocalEmpty.toast.title, '已仅在本地断开，请前往 Center 手动撤销本设备');
  assert.equal(sLocalEmpty.toast.description, LOCAL_DISPATCH_DISABLED_HINT);

  // Unchanged copy when localDispatchDisabled is false, omitted, or non-boolean
  for (const flag of [false, undefined, 'true']) {
    const extra = flag === undefined ? {} : { localDispatchDisabled: flag };

    const r1 = await runHookScenario({
      ok: true,
      centerRevoked: true,
      alreadyRevoked: false,
      selfRevoke: { saltEpoch: 5 },
      state: makeStandaloneAppState(),
      ...extra,
    });
    assert.equal(r1.toast.description, '集群盐值已轮换至 saltEpoch 5');

    const r2 = await runHookScenario({
      ok: true,
      centerRevoked: true,
      alreadyRevoked: true,
      state: makeStandaloneAppState(),
      ...extra,
    });
    assert.equal(r2.toast.description, undefined);

    const r3 = await runHookScenario({
      ok: true,
      centerRevoked: true,
      alreadyRevoked: true,
      selfRevoke: { affectedBoundCount: 2, affectedRoles: [{ repo: 'acme/alpha', unit: 'Judge', role: 'judge' }] },
      state: makeStandaloneAppState(),
      ...extra,
    });
    assert.equal(r3.toast.description, '仍有 2 个固定绑窗角色受影响，请前往工位详情二次确认解绑。');

    const r4 = await runHookScenario({
      ok: true,
      centerRevoked: false,
      revokeErrorCode: 'CONTROL_OFFLINE',
      warning: '无法连接 Center，已仅在本地断开。',
      state: makeStandaloneAppState(),
      ...extra,
    });
    assert.equal(r4.toast.description, '无法连接 Center，已仅在本地断开');
  }

  // Non-completion outcomes must NEVER show hint even if spoofed with localDispatchDisabled: true
  for (const [label, res, expectedOutcome] of [
    ['pre-revoke conflict', { ok: false, code: 'PAIRING_CHANGED_CONCURRENTLY', localDispatchDisabled: true, state: makeThinClientAppState() }, 'conflict'],
    [
      'post-revoke conflict',
      {
        ok: false,
        code: 'PAIRING_CHANGED_CONCURRENTLY',
        centerRevoked: true,
        alreadyRevoked: false,
        localDispatchDisabled: true,
        error: '配对配置在断开期间已并发变更，已保留新配置。',
        state: makeThinClientAppState(),
      },
      'conflict',
    ],
    ['unconfirmed', { ok: true, localDispatchDisabled: true, state: makeStandaloneAppState() }, 'unconfirmed'],
    ['error', { ok: false, error: 'boom', localDispatchDisabled: true }, 'error'],
  ]) {
    const out = await runHookScenario(res);
    assert.equal(out.outcome, expectedOutcome, `${label}: outcome mismatch`);
    assert.equal(
      String(out.toast.description || '').includes(LOCAL_DISPATCH_DISABLED_PREFIX),
      false,
      `${label}: must NEVER show localDispatchDisabled hint`
    );
  }
});
