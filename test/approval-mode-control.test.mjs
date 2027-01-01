import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  buildSanitizedDirectoryProjection,
  buildSanitizedScopeProjection,
} from '../src/control/state-projection.mjs';
import { registerRepoActions } from '../src/server/actions/repo.mjs';
import { buildClientUiState } from '../src/server/client-state.mjs';
import { createStateRuntime } from '../src/server/state.mjs';
import { projectRepoApprovalStatesMap } from '../src/shared/approval-mode.mjs';
import { createDefaultConfig, loadConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb, closeSharedDb } from '../src/shared/db.mjs';
import {
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
} from '../src/shared/factory-scaffold.mjs';
import { opUpsertRepo } from '../src/shared/operations/repos.mjs';
import { buildDispatchPrompt } from '../src/shared/prompt-builder.mjs';
import { parseControlChannelRef } from '../src/shared/channels/control-contract.mjs';
import { countFileLines, runStaticHygiene } from '../scripts/static-hygiene.mjs';
import { installHostEnvIsolationHooks } from './helpers/env-isolation.mjs';

installHostEnvIsolationHooks(test);

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), '..');
const MIDDLE_DOT = '\u00b7';
const FAKE_SECRET_SENTINEL = 'fake-sentinel-secret-do-not-leak';
const DOWNLOAD_URL_SENTINEL = 'https://files.slack.com/files-pri/T1-F1/download/secret.txt';
const EXPECTED_VIEW_KEYS = [
  'allowSingleAccount',
  'approvalMode',
  'hardFloorItems',
  'isSingleAccountRepo',
  'singleAccountReason',
];

function makeTempEnv(t, prefix = 'gtd-amode-ctrl-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgPath = path.join(dir, 'config.json');
  const dbPath = path.join(dir, 'dispatch.db');
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = dir;
  t.after(() => {
    closeSharedDb();
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, cfgPath, dbPath };
}

function makeTestStateRuntime() {
  return createStateRuntime({
    hostAdapter: {
      id: 'antigravity',
      capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session', uiSurface: 'webview' },
      parseConversationId: (v) => String(v || ''),
    },
    sidecarWatch: {
      health: () => ({
        running: true,
        status: 'running',
        lastTickAt: Date.now() - 1_000,
        lastError: '',
        updatedAt: Date.now(),
        stale: false,
      }),
    },
    slackOAuthManager: { getStatus: () => ({ status: 'idle' }) },
    server: null,
  });
}

function makeZodRepoActionHarness() {
  const entries = new Map();
  const runtime = makeTestStateRuntime();
  registerRepoActions(
    (name, def, handler) => {
      entries.set(name, {
        schema: z.object(def?.inputSchema || {}),
        handler,
      });
    },
    {
      hostAdapter: {
        id: 'antigravity',
        capabilities: { livenessProbe: 'none', dispatchTransport: 'cli-session' },
        parseConversationId: (v) => String(v || ''),
      },
      stateRuntime: runtime,
    }
  );
  return {
    runtime,
    async call(name, rawArgs, extra = {}) {
      const entry = entries.get(name);
      assert.ok(entry, `Action "${name}" must be registered`);
      const parsed = entry.schema.parse(rawArgs);
      const res = await entry.handler(parsed, extra);
      return JSON.parse(res.content[0].text);
    },
  };
}

function stripUnbacktickedCheck(markdown, literal) {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '').replace(/~~~[\s\S]*?~~~/g, '');
  const withoutInlineCode = withoutFences.replace(/`[^`\n]*`/g, '');
  return withoutInlineCode.includes(literal);
}

function splitPromptParts(prompt) {
  const closeIdx = prompt.indexOf('\n---\n');
  assert.ok(closeIdx > 0, 'prompt must contain YAML frontmatter closing delimiter');
  return {
    header: prompt.slice(0, closeIdx),
    body: prompt.slice(closeIdx + '\n---\n'.length),
  };
}

test('opUpsertRepo: confirmFullAuto guard, INVALID_APPROVAL_MODE rejection, strip, and lookup parity', (t) => {
  const { dir, cfgPath } = makeTempEnv(t);
  const localDir = path.join(dir, 'repo-auto');
  fs.mkdirSync(localDir, { recursive: true });

  // 1. Brand-new repo switching directly into full-auto without confirmFullAuto fails closed before creating config file
  const baseCfg = createDefaultConfig();
  assert.throws(
    () => opUpsertRepo(baseCfg, { repo: 'acme/brand-new', approvalMode: 'full-auto' }, { configPath: cfgPath }),
    (err) => err?.code === 'FULL_AUTO_CONFIRM_REQUIRED'
  );
  assert.equal(fs.existsSync(cfgPath), false, 'failed create must not write config.json');

  // 2. Brand-new repo with confirmFullAuto: true persists full-auto and strips confirmFullAuto
  const created = opUpsertRepo(
    baseCfg,
    {
      repo: 'acme/brand-new',
      approvalMode: 'full-auto',
      autoMergeAllowSingleAccount: true,
      confirmFullAuto: true,
    },
    { configPath: cfgPath }
  );
  assert.equal(created.repo.approvalMode, 'full-auto');
  assert.equal(created.repo.autoMergeAllowSingleAccount, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);

  // 3. Seed multi-repo config covering strict, balanced, risk-only, non-default full-auto, custom id, and dual-scope repo
  const seed = createDefaultConfig();
  seed.githubAccounts = [
    { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
    { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'alice-b' },
  ];
  seed.repos = [
    { id: 'repo:github.com|default|acme/strict', repo: 'acme/strict', approvalMode: 'strict', enabled: true },
    { id: 'repo:github.com|default|acme/balanced', repo: 'acme/balanced', approvalMode: 'balanced', enabled: true },
    { id: 'repo:github.com|default|acme/risk', repo: 'acme/risk', approvalMode: 'risk-only', enabled: true },
    {
      id: 'custom-auto-id',
      scopeKey: 'github.com|acct_a|acme/auto',
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/auto',
      approvalMode: 'full-auto',
      enabled: true,
    },
    {
      id: 'repo:github.com|acct_a|acme/dual',
      scopeKey: 'github.com|acct_a|acme/dual',
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/dual',
      approvalMode: 'full-auto',
      enabled: true,
    },
    {
      id: 'repo:github.com|acct_b|acme/dual',
      scopeKey: 'github.com|acct_b|acme/dual',
      gitHost: 'github.com',
      accountId: 'acct_b',
      githubAccountId: 'acct_b',
      repo: 'acme/dual',
      approvalMode: 'risk-only',
      enabled: true,
    },
  ];
  saveConfig(seed, cfgPath);
  const snapshotBefore = fs.readFileSync(cfgPath, 'utf8');

  // 4. Negative: transitioning strict / balanced / risk-only -> full-auto without confirmFullAuto: true fails closed
  for (const slug of ['acme/strict', 'acme/balanced', 'acme/risk']) {
    for (const badConfirm of [undefined, false, 'true', 1]) {
      assert.throws(
        () =>
          opUpsertRepo(
            seed,
            {
              repo: slug,
              approvalMode: 'full-auto',
              ...(badConfirm !== undefined ? { confirmFullAuto: badConfirm } : {}),
            },
            { configPath: cfgPath }
          ),
        (err) => err?.code === 'FULL_AUTO_CONFIRM_REQUIRED',
        `${slug} -> full-auto with confirmFullAuto=${JSON.stringify(badConfirm)} must fail`
      );
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), snapshotBefore, 'failed transition must not touch config.json');
    }
  }

  // 5. Negative: invalid approvalMode throws INVALID_APPROVAL_MODE without overwriting existing strict
  for (const badMode of ['yolo', '', null, 123]) {
    assert.throws(
      () =>
        opUpsertRepo(
          seed,
          { repo: 'acme/strict', approvalMode: badMode },
          { configPath: cfgPath }
        ),
      (err) => err?.code === 'INVALID_APPROVAL_MODE',
      `invalid approvalMode=${JSON.stringify(badMode)} must reject with INVALID_APPROVAL_MODE`
    );
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), snapshotBefore);
    assert.equal(loadConfig(cfgPath).repos.find((r) => r.repo === 'acme/strict').approvalMode, 'strict');
  }

  // 6. Negative: ambiguous dual-scope repo without scopeKey fails without modifying config
  assert.throws(
    () => opUpsertRepo(seed, { repo: 'acme/dual', alias: 'oops' }, { configPath: cfgPath }),
    /Ambiguous repository/i
  );
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), snapshotBefore);

  // 7. Boundary: existing full-auto repo with non-default scopeKey updated WITHOUT scopeKey must NOT false-trigger FULL_AUTO_CONFIRM_REQUIRED
  for (const patch of [
    { repo: 'acme/auto', alias: 'auto-renamed' },
    { repo: 'acme/auto', localPath: localDir },
    { repo: 'acme/auto', autoMergeAllowSingleAccount: true },
    { repo: 'acme/auto', approvalMode: 'full-auto' },
    { repo: 'acme/auto', id: 'custom-auto-id', alias: 'auto-by-id' },
  ]) {
    const res = opUpsertRepo(loadConfig(cfgPath), patch, { configPath: cfgPath });
    assert.equal(res.repo.approvalMode, 'full-auto');
    assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);
  }

  // 8. Boundary: existing full-auto repo rescoping via id/scopeKey + githubAccountId keeps full-auto without confirmFullAuto
  const rescoped = opUpsertRepo(
    loadConfig(cfgPath),
    { id: 'custom-auto-id', repo: 'acme/auto', githubAccountId: 'acct_b', alias: 'auto-acct-b' },
    { configPath: cfgPath }
  );
  assert.equal(rescoped.repo.scopeKey, 'github.com|acct_b|acme/auto');
  assert.equal(rescoped.repo.approvalMode, 'full-auto');
  assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);

  // 9. Positive: switching risk-only -> full-auto with confirmFullAuto: true succeeds and strips confirmFullAuto
  const upgraded = opUpsertRepo(
    loadConfig(cfgPath),
    { repo: 'acme/risk', approvalMode: 'full-auto', confirmFullAuto: true },
    { configPath: cfgPath }
  );
  assert.equal(upgraded.repo.approvalMode, 'full-auto');
  assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);

  // 10. Positive: downgrade full-auto -> balanced and toggle autoMergeAllowSingleAccount false without confirmFullAuto
  const downgraded = opUpsertRepo(
    loadConfig(cfgPath),
    { repo: 'acme/auto', scopeKey: 'github.com|acct_b|acme/auto', approvalMode: 'balanced', autoMergeAllowSingleAccount: false },
    { configPath: cfgPath }
  );
  assert.equal(downgraded.repo.approvalMode, 'balanced');
  assert.notEqual(downgraded.repo.autoMergeAllowSingleAccount, true);
});

test('ui_save_repo (Zod schema): confirmFullAuto guard, invalid enum rejection, autoMergeQueue strip, and isRescoping', async (t) => {
  const { dir, cfgPath, dbPath } = makeTempEnv(t);
  const localDir = path.join(dir, 'ui-auto');
  fs.mkdirSync(localDir, { recursive: true });

  const cfg = createDefaultConfig();
  cfg.githubAccounts = [
    { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
    { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'alice-b' },
  ];
  cfg.repos = [
    { id: 'repo:github.com|default|acme/strict', repo: 'acme/strict', approvalMode: 'strict', enabled: true },
    { id: 'repo:github.com|default|acme/balanced', repo: 'acme/balanced', approvalMode: 'balanced', enabled: true },
    {
      id: 'repo:github.com|acct_a|acme/risk',
      scopeKey: 'github.com|acct_a|acme/risk',
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/risk',
      approvalMode: 'risk-only',
      enabled: true,
    },
    {
      id: 'repo:github.com|acct_a|acme/auto',
      scopeKey: 'github.com|acct_a|acme/auto',
      gitHost: 'github.com',
      accountId: 'acct_a',
      githubAccountId: 'acct_a',
      repo: 'acme/auto',
      approvalMode: 'full-auto',
      enabled: true,
    },
  ];
  saveConfig(cfg, cfgPath);
  const db = new DispatchDb(dbPath, { configPath: cfgPath });
  t.after(() => db.close());

  const harness = makeZodRepoActionHarness();
  const snapshotBefore = fs.readFileSync(cfgPath, 'utf8');

  // 1. Negative: strict / balanced / risk-only -> full-auto without confirmFullAuto: true throws and leaves config unchanged
  for (const args of [
    { repo: 'acme/strict', approvalMode: 'full-auto' },
    { repo: 'acme/balanced', approvalMode: 'full-auto', confirmFullAuto: false },
    { repo: 'acme/risk', scopeKey: 'github.com|acct_a|acme/risk', approvalMode: 'full-auto' },
    { repo: 'acme/risk', scopeKey: 'github.com|acct_a|acme/risk', githubAccountId: 'acct_b', approvalMode: 'full-auto' },
  ]) {
    await assert.rejects(
      () => harness.call('ui_save_repo', args),
      (err) => err?.code === 'FULL_AUTO_CONFIRM_REQUIRED',
      `ui_save_repo must reject ${JSON.stringify(args)}`
    );
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), snapshotBefore);
  }

  // 2. Negative: invalid approvalMode enum rejected by Zod without touching strict repo
  await assert.rejects(
    () => harness.call('ui_save_repo', { repo: 'acme/strict', approvalMode: 'yolo' }),
    (err) => err?.name === 'ZodError' || err?.code === 'INVALID_APPROVAL_MODE'
  );
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), snapshotBefore);

  // 3. Positive: legacy autoMergeQueue is stripped by Zod and never written back
  const stripRes = await harness.call('ui_save_repo', {
    repo: 'acme/strict',
    approvalMode: 'balanced',
    confirmFullAuto: true,
    autoMergeQueue: { enabled: true },
  });
  const savedAfterStrip = fs.readFileSync(cfgPath, 'utf8');
  assert.equal(savedAfterStrip.includes('autoMergeQueue'), false);
  assert.equal(savedAfterStrip.includes('confirmFullAuto'), false);
  assert.equal(stripRes.state.config.repos.find((r) => r.repo === 'acme/strict').approvalMode, 'balanced');

  // 4. Positive: risk-only -> full-auto with confirmFullAuto: true succeeds and strips confirmFullAuto
  const upRes = await harness.call('ui_save_repo', {
    repo: 'acme/risk',
    scopeKey: 'github.com|acct_a|acme/risk',
    approvalMode: 'full-auto',
    autoMergeAllowSingleAccount: true,
    confirmFullAuto: true,
  });
  const riskEntry = upRes.state.config.repos.find((r) => r.repo === 'acme/risk');
  assert.equal(riskEntry.approvalMode, 'full-auto');
  assert.equal(riskEntry.autoMergeAllowSingleAccount, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);

  // 5. Boundary: existing full-auto repo updated WITHOUT scopeKey must NOT false-trigger FULL_AUTO_CONFIRM_REQUIRED
  for (const patch of [
    { repo: 'acme/auto', alias: 'auto-ui-alias' },
    { repo: 'acme/auto', localPath: localDir },
    { repo: 'acme/auto', autoMergeAllowSingleAccount: true },
    { repo: 'acme/auto', approvalMode: 'full-auto' },
  ]) {
    const res = await harness.call('ui_save_repo', patch);
    assert.equal(res.state.config.repos.find((r) => r.repo === 'acme/auto').approvalMode, 'full-auto');
    assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);
  }

  // 6. Boundary: existing full-auto repo under isRescoping (old scopeKey + new githubAccountId) succeeds without confirmFullAuto
  const rescopeRes = await harness.call('ui_save_repo', {
    repo: 'acme/auto',
    scopeKey: 'github.com|acct_a|acme/auto',
    githubAccountId: 'acct_b',
    alias: 'auto-rescoped',
  });
  const autoAfterRescope = rescopeRes.state.config.repos.find((r) => r.repo === 'acme/auto');
  assert.equal(autoAfterRescope.scopeKey, 'github.com|acct_b|acme/auto');
  assert.equal(autoAfterRescope.approvalMode, 'full-auto');
  assert.equal(fs.readFileSync(cfgPath, 'utf8').includes('confirmFullAuto'), false);
});

test('dual-end isomorphic repoApprovalStates projection (directory, scope, local host, thin client) with zero secret leaks', (t) => {
  const { dir, cfgPath, dbPath } = makeTempEnv(t);
  const alphaPath = path.join(dir, 'secret-local-alpha');
  const betaPath = path.join(dir, 'secret-local-beta');
  fs.mkdirSync(alphaPath, { recursive: true });
  fs.mkdirSync(betaPath, { recursive: true });

  const alphaScope = 'github.com|acct_a|acme/alpha';
  const betaScope = 'github.com|acct_b|acme/beta';
  const gammaScope = 'github.com|default|acme/gamma';

  const cfg = createDefaultConfig();
  cfg.githubAccounts = [
    { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
    { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'bob-b' },
  ];
  cfg.channelAccounts = [
    {
      id: 'slack-a',
      provider: 'slack',
      label: 'Slack',
      tokenMask: `xoxb-${FAKE_SECRET_SENTINEL}`,
      workspaceName: 'WS',
      scopes: ['chat:write'],
    },
  ];
  cfg.repos = [
    { id: `repo:${alphaScope}`, scopeKey: alphaScope, gitHost: 'github.com', accountId: 'acct_a', githubAccountId: 'acct_a', repo: 'acme/alpha', localPath: alphaPath, approvalMode: 'full-auto', autoMergeAllowSingleAccount: true, enabled: true },
    { id: `repo:${betaScope}`, scopeKey: betaScope, gitHost: 'github.com', accountId: 'acct_b', githubAccountId: 'acct_b', repo: 'acme/beta', localPath: betaPath, approvalMode: 'strict', enabled: true },
    { id: `repo:${gammaScope}`, scopeKey: gammaScope, gitHost: 'github.com', accountId: 'default', repo: 'acme/gamma', enabled: true },
  ];
  cfg.subscriptions = [
    { id: 'sub:alpha:worker', scopeKey: alphaScope, repo: 'acme/alpha', unit: 'Worker', role: 'worker', githubAccountId: 'acct_a', enabled: true },
    { id: 'sub:alpha:judge', scopeKey: alphaScope, repo: 'acme/alpha', unit: 'Judge', role: 'judge', githubAccountId: 'acct_a', enabled: true },
    { id: 'sub:beta:worker', scopeKey: betaScope, repo: 'acme/beta', unit: 'Worker', role: 'worker', githubAccountId: 'acct_a', enabled: true },
    { id: 'sub:beta:judge', scopeKey: betaScope, repo: 'acme/beta', unit: 'Judge', role: 'judge', githubAccountId: 'acct_b', enabled: true },
  ];
  saveConfig(cfg, cfgPath);

  const db = new DispatchDb(dbPath, { configPath: cfgPath });
  t.after(() => db.close());

  const rawCfgWithSecrets = structuredClone(loadConfig(cfgPath));
  rawCfgWithSecrets.repos[2].approvalMode = 'invalid-raw-mode';
  rawCfgWithSecrets.repos[0].downloadUrl = DOWNLOAD_URL_SENTINEL;
  rawCfgWithSecrets.repos[0].botToken = FAKE_SECRET_SENTINEL;

  const dirBase = buildSanitizedDirectoryProjection(db, cfgPath, { rawCfg: rawCfgWithSecrets });
  const dirAlpha = dirBase.repos.find((r) => r.scopeKey === alphaScope);
  const dirBeta = dirBase.repos.find((r) => r.scopeKey === betaScope);
  const dirGamma = dirBase.repos.find((r) => r.scopeKey === gammaScope);

  assert.equal(dirAlpha.approvalMode, 'full-auto');
  assert.equal(dirAlpha.autoMergeAllowSingleAccount, true);
  assert.equal(dirBeta.approvalMode, 'strict');
  assert.equal(Object.prototype.hasOwnProperty.call(dirBeta, 'autoMergeAllowSingleAccount'), false);
  assert.equal(dirGamma.approvalMode, 'risk-only');
  assert.equal(Object.prototype.hasOwnProperty.call(dirGamma, 'autoMergeAllowSingleAccount'), false);

  // directoryHash changes when approvalMode or autoMergeAllowSingleAccount changes
  const modeChangedCfg = structuredClone(rawCfgWithSecrets);
  modeChangedCfg.repos[1].approvalMode = 'balanced';
  assert.notEqual(
    buildSanitizedDirectoryProjection(db, cfgPath, { rawCfg: modeChangedCfg }).directoryHash,
    dirBase.directoryHash,
    'directoryHash must change when approvalMode changes'
  );
  const singleAcctChangedCfg = structuredClone(rawCfgWithSecrets);
  singleAcctChangedCfg.repos[1].autoMergeAllowSingleAccount = true;
  assert.notEqual(
    buildSanitizedDirectoryProjection(db, cfgPath, { rawCfg: singleAcctChangedCfg }).directoryHash,
    dirBase.directoryHash,
    'directoryHash must change when autoMergeAllowSingleAccount changes'
  );

  // Scope projection contains strictly the requested scopeKey
  const expectedAll = projectRepoApprovalStatesMap(rawCfgWithSecrets);
  const expectedAlphaOnly = projectRepoApprovalStatesMap(rawCfgWithSecrets, alphaScope);
  const scopeProj = buildSanitizedScopeProjection(db, cfgPath, alphaScope, Date.now(), {
    rawCfg: rawCfgWithSecrets,
  });
  assert.deepEqual(Object.keys(scopeProj.repoApprovalStates || {}), [alphaScope]);
  assert.deepEqual(scopeProj.repoApprovalStates, expectedAlphaOnly);
  assert.equal(scopeProj.repoApprovalStates[alphaScope].isSingleAccountRepo, true);
  assert.equal(scopeProj.repoApprovalStates[alphaScope].singleAccountReason, 'shared_worker_judge_account');
  assert.equal(scopeProj.repoApprovalStates[alphaScope].allowSingleAccount, true);
  assert.ok(Array.isArray(scopeProj.repoApprovalStates[alphaScope].hardFloorItems));
  assert.ok(scopeProj.repoApprovalStates[alphaScope].hardFloorItems.length > 0);
  assert.deepEqual(Object.keys(scopeProj.repoApprovalStates[alphaScope]).sort(), EXPECTED_VIEW_KEYS);

  // Local host buildUiState covers all configured scopes with identical shape
  const runtime = makeTestStateRuntime();
  const localState = runtime.buildUiState(db, rawCfgWithSecrets, {});
  assert.deepEqual(Object.keys(localState.repoApprovalStates || {}).sort(), [alphaScope, betaScope, gammaScope].sort());
  assert.deepEqual(localState.repoApprovalStates, expectedAll);
  assert.deepEqual(localState.repoApprovalStates[alphaScope], scopeProj.repoApprovalStates[alphaScope]);
  assert.equal(localState.repoApprovalStates[betaScope].isSingleAccountRepo, false);
  assert.equal(localState.repoApprovalStates[gammaScope].singleAccountReason, 'no_judge_account');

  // Thin Client buildClientUiState passes through repoApprovalStates with precedence scope > cs > snapshot > {}
  const clientFromScope = buildClientUiState({
    clientState: {
      connectionState: 'online',
      directory: dirBase,
      scope: scopeProj,
      repoApprovalStates: { stale: { approvalMode: 'strict' } },
      snapshot: { repoApprovalStates: { snap: { approvalMode: 'balanced' } } },
    },
    cfg: { controlClient: { remoteDispatchEnabled: true } },
  });
  assert.deepEqual(clientFromScope.repoApprovalStates, expectedAlphaOnly);
  assert.deepEqual(clientFromScope.repoApprovalStates[alphaScope], localState.repoApprovalStates[alphaScope]);

  const csOnlyMap = { [betaScope]: expectedAll[betaScope] };
  assert.deepEqual(
    buildClientUiState({
      clientState: {
        connectionState: 'online',
        scope: {},
        repoApprovalStates: csOnlyMap,
        snapshot: { repoApprovalStates: { snap: { approvalMode: 'balanced' } } },
      },
      cfg: {},
    }).repoApprovalStates,
    csOnlyMap
  );
  const snapOnlyMap = { [gammaScope]: expectedAll[gammaScope] };
  assert.deepEqual(
    buildClientUiState({
      clientState: { connectionState: 'online', scope: {}, snapshot: { repoApprovalStates: snapOnlyMap } },
      cfg: {},
    }).repoApprovalStates,
    snapOnlyMap
  );
  assert.deepEqual(
    buildClientUiState({ clientState: { connectionState: 'online', scope: {} }, cfg: {} }).repoApprovalStates,
    {}
  );

  // Negative: Thin Client strips extra/secret keys & validates types across scope, clientState, and snapshot
  const polluted = {
    [alphaScope]: { approvalMode: 'strict', allowSingleAccount: false, isSingleAccountRepo: true, singleAccountReason: 'no_judge_account', hardFloorItems: ['safe-item', 42, { botToken: FAKE_SECRET_SENTINEL }], localPath: alphaPath, botToken: FAKE_SECRET_SENTINEL, downloadUrl: DOWNLOAD_URL_SENTINEL },
    [betaScope]: { approvalMode: 123, allowSingleAccount: 'true', isSingleAccountRepo: 'false', singleAccountReason: { leaked: FAKE_SECRET_SENTINEL }, hardFloorItems: 'not-an-array', localPath: betaPath, botToken: FAKE_SECRET_SENTINEL, downloadUrl: DOWNLOAD_URL_SENTINEL },
  };
  for (const [srcLabel, clientStateInput] of [
    ['scope', { connectionState: 'online', scope: { scopeKey: alphaScope, repoApprovalStates: polluted }, repoApprovalStates: { stale: expectedAll[betaScope] }, snapshot: { repoApprovalStates: { snap: expectedAll[gammaScope] } } }],
    ['clientState', { connectionState: 'online', scope: {}, repoApprovalStates: polluted, snapshot: { repoApprovalStates: { snap: expectedAll[gammaScope] } } }],
    ['snapshot', { connectionState: 'control_offline', scope: {}, snapshot: { repoApprovalStates: polluted } }],
  ]) {
    const out = buildClientUiState({ clientState: clientStateInput, cfg: {} }).repoApprovalStates;
    assert.deepEqual(Object.keys(out).sort(), [alphaScope, betaScope].sort(), `${srcLabel}: must select only active source`);
    assert.deepEqual(Object.keys(out[alphaScope]).sort(), EXPECTED_VIEW_KEYS, `${srcLabel}: alpha must expose only 5 keys`);
    assert.deepEqual(Object.keys(out[betaScope]).sort(), EXPECTED_VIEW_KEYS, `${srcLabel}: beta must expose only 5 keys`);
    assert.deepEqual(out[alphaScope].hardFloorItems, ['safe-item']);
    assert.equal(out[betaScope].approvalMode, 'risk-only');
    assert.equal(out[betaScope].allowSingleAccount, false);
    assert.equal(out[betaScope].isSingleAccountRepo, false);
    assert.equal(out[betaScope].singleAccountReason, '');
    assert.deepEqual(out[betaScope].hardFloorItems, []);
    const s = JSON.stringify(out);
    for (const bad of ['localPath', 'botToken', 'downloadUrl', alphaPath, betaPath, FAKE_SECRET_SENTINEL, DOWNLOAD_URL_SENTINEL]) {
      assert.equal(s.includes(bad), false, `${srcLabel}: must strip ${bad}`);
    }
  }

  // Zero sensitive data in repoApprovalStates on all 3 projections
  for (const [label, map] of [
    ['state-projection', scopeProj.repoApprovalStates],
    ['server/state', localState.repoApprovalStates],
    ['client-state', clientFromScope.repoApprovalStates],
  ]) {
    const serialized = JSON.stringify(map);
    for (const forbidden of [
      alphaPath,
      betaPath,
      FAKE_SECRET_SENTINEL,
      DOWNLOAD_URL_SENTINEL,
      'downloadUrl',
      'botToken',
      'appToken',
      'tokenMask',
      'api_key',
      'private_key',
      'xoxb-',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `${label}.repoApprovalStates must not leak ${forbidden}`);
    }
  }
});

test('Center vs Local parity on implicit subscription scopeKey, execution override, and same-slug isolation', (t) => {
  const { cfgPath, dbPath } = makeTempEnv(t, 'gtd-amode-parity-');
  const scopeAlpha = 'github.com|acct_a|acme/alpha';
  const scopeSame = 'github.com|acct_a|acme/same';
  const scopeSharedA = 'github.com|acct_a|acme/shared';
  const scopeSharedB = 'github.com|acct_b|acme/shared';
  fs.writeFileSync(cfgPath, JSON.stringify({
    version: 1,
    githubAccounts: [
      { id: 'acct_a', label: 'A', source: 'gh-cli', host: 'github.com', login: 'alice-a' },
      { id: 'acct_b', label: 'B', source: 'gh-cli', host: 'github.com', login: 'bob-b' },
    ],
    repos: [
      { repo: 'acme/alpha', githubAccountId: 'acct_a', approvalMode: 'risk-only', enabled: true },
      { repo: 'acme/same', githubAccountId: 'acct_a', approvalMode: 'risk-only', enabled: true },
      { repo: 'acme/shared', githubAccountId: 'acct_a', approvalMode: 'risk-only', enabled: true },
      { repo: 'acme/shared', githubAccountId: 'acct_b', approvalMode: 'risk-only', enabled: true },
    ],
    subscriptions: [
      { id: 'sub:alpha:judge', repo: 'acme/alpha', unit: 'Judge', role: 'judge', githubAccountId: 'acct_a', enabled: true },
      { id: 'sub:alpha:worker', scopeKey: scopeAlpha, repo: 'acme/alpha', unit: 'Worker', role: 'worker', githubAccountId: 'acct_b', enabled: true },
      { id: 'sub:same:judge', repo: 'acme/same', unit: 'Judge', role: 'judge', githubAccountId: 'acct_a', enabled: true },
      { id: 'sub:same:worker', repo: 'acme/same', unit: 'Worker', role: 'worker', githubAccountId: 'acct_a', enabled: true },
      { id: 'sub:shared-a:worker', repo: 'acme/shared', unit: 'Worker', role: 'worker', githubAccountId: 'acct_a', enabled: true },
      { id: 'sub:shared-b:judge', repo: 'acme/shared', unit: 'Judge', role: 'judge', githubAccountId: 'acct_b', enabled: true },
    ],
  }, null, 2));
  const db = new DispatchDb(dbPath, { configPath: cfgPath });
  t.after(() => db.close());
  const localStates = makeTestStateRuntime().buildUiState(db, loadConfig(cfgPath), {}).repoApprovalStates;
  for (const [scopeKey, expectedSingle, expectedReason] of [
    [scopeAlpha, false, ''],
    [scopeSame, true, 'shared_worker_judge_account'],
    [scopeSharedA, true, 'no_judge_account'],
    [scopeSharedB, false, ''],
  ]) {
    const scopeProj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, Date.now());
    const clientStates = buildClientUiState({ clientState: { connectionState: 'online', scope: scopeProj }, cfg: {} }).repoApprovalStates;
    assert.deepEqual(clientStates[scopeKey], localStates[scopeKey], `${scopeKey}: Thin Client must match Local`);
    assert.equal(clientStates[scopeKey].isSingleAccountRepo, expectedSingle, `${scopeKey}: isSingleAccountRepo`);
    assert.equal(clientStates[scopeKey].singleAccountReason, expectedReason, `${scopeKey}: singleAccountReason`);
  }
  const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  for (const roleVal of [undefined, 'custom']) {
    const tag = roleVal || 'omitted';
    const rField = roleVal ? { role: roleVal } : {};
    for (const [label, expectedSingle, expectedReason, subs] of [
      [`judge ${tag}`, false, '', [
        { id: 's:w', scopeKey: scopeSharedA, repo: 'acme/shared', unit: 'Worker', role: 'worker', githubAccountId: 'acct_b', enabled: true },
        { id: 's:j', scopeKey: scopeSharedA, repo: 'acme/shared', unit: 'Judge', ...rField, rules: { allLabels: ['stage:judge'] }, enabled: true },
      ]],
      [`worker ${tag}`, true, 'shared_worker_judge_account', [
        { id: 's:j', scopeKey: scopeSharedA, repo: 'acme/shared', unit: 'Judge', role: 'judge', enabled: true },
        { id: 's:w', scopeKey: scopeSharedA, repo: 'acme/shared', unit: 'Worker', ...rField, rules: { anyLabels: ['stage:work'] }, githubAccountId: 'acct_a', enabled: true },
        { id: 's:b:j', scopeKey: scopeSharedB, repo: 'acme/shared', unit: 'Judge', role: 'judge', enabled: true },
      ]],
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ ...baseCfg, subscriptions: subs }, null, 2));
      const localView = makeTestStateRuntime().buildUiState(db, loadConfig(cfgPath), {}).repoApprovalStates[scopeSharedA];
      const scopeProj = buildSanitizedScopeProjection(db, cfgPath, scopeSharedA, Date.now());
      const clientView = buildClientUiState({ clientState: { connectionState: 'online', scope: scopeProj }, cfg: {} }).repoApprovalStates[scopeSharedA];
      assert.deepEqual(Object.keys(clientView).sort(), EXPECTED_VIEW_KEYS);
      assert.deepEqual(scopeProj.repoApprovalStates[scopeSharedA], localView, `${label}: Center must match Local`);
      assert.deepEqual(clientView, localView, `${label}: Thin Client must match Local`);
      assert.equal(clientView.isSingleAccountRepo, expectedSingle, `${label}: isSingleAccountRepo`);
      assert.equal(clientView.singleAccountReason, expectedReason, `${label}: singleAccountReason`);
    }
  }
});

test('buildDispatchPrompt: optional approvalMode hint and template variable preserve zero regression', () => {
  const baseInput = {
    subscription: {
      id: 'sub:worker',
      unit: 'Worker',
      role: 'worker',
      playbookPath: 'factory/playbooks/worker.md',
      rules: { respectLeases: true },
    },
    item: {
      repo: 'acme/app',
      number: 42,
      kind: 'issue',
      title: 'Polish approval card',
      html_url: 'https://github.com/acme/app/issues/42',
    },
    signals: { stage: 'stage:work', priority: 'P2', track: 'track:full' },
    slot: 'default',
    unit: 'Worker-A',
    triggerReason: 'stage_enter',
    eventKey: 'evt-amode',
  };

  const baseline = buildDispatchPrompt(baseInput);
  const baselineParts = splitPromptParts(baseline);

  // Omitted or invalid approvalMode keeps output byte-for-byte identical
  for (const mode of [undefined, '', null, 'yolo']) {
    const rendered = buildDispatchPrompt({ ...baseInput, approvalMode: mode });
    assert.equal(rendered, baseline, `approvalMode=${JSON.stringify(mode)} must not alter baseline output`);
  }

  // balanced / risk-only / full-auto inject exactly 1 concise line about not attaching stage:human-gate
  for (const mode of ['balanced', 'risk-only', 'full-auto']) {
    const rendered = buildDispatchPrompt({ ...baseInput, approvalMode: mode });
    const parts = splitPromptParts(rendered);
    assert.equal(parts.header, baselineParts.header, `${mode} must keep YAML frontmatter unchanged`);
    const baseLines = baselineParts.body.split('\n');
    const nextLines = parts.body.split('\n');
    assert.equal(nextLines.length, baseLines.length + 1, `${mode} must inject exactly 1 hint line`);
    const added = nextLines.filter((line) => !baseLines.includes(line));
    assert.equal(added.length, 1, `${mode} must have exactly 1 added line`);
    assert.match(added[0], /(?:不|免|无需|禁).{0,16}stage:human-gate|stage:human-gate.{0,12}(?:不|免)/i);
    assert.match(added[0], /UI|文档|测试/i);
    assert.equal(added[0].includes(MIDDLE_DOT), false);
  }

  // strict injects exactly 1 concise line referencing <!-- gtd:approved -->
  const strictRendered = buildDispatchPrompt({ ...baseInput, approvalMode: 'strict' });
  const strictParts = splitPromptParts(strictRendered);
  assert.equal(strictParts.header, baselineParts.header);
  const strictAdded = strictParts.body.split('\n').filter((line) => !baselineParts.body.split('\n').includes(line));
  assert.equal(strictParts.body.split('\n').length, baselineParts.body.split('\n').length + 1);
  assert.equal(strictAdded.length, 1);
  assert.match(strictAdded[0], /<!-- gtd:approved -->/);
  assert.match(strictAdded[0], /strict|严格/i);
  assert.equal(strictAdded[0].includes(MIDDLE_DOT), false);

  // promptTemplate without {{approvalModeHint}} keeps early-return path untouched
  const plainTplSub = { ...baseInput.subscription, promptTemplate: 'CUSTOM {{repo}} #{{number}}' };
  const plainBase = buildDispatchPrompt({ ...baseInput, subscription: plainTplSub });
  assert.equal(buildDispatchPrompt({ ...baseInput, subscription: plainTplSub, approvalMode: 'strict' }), plainBase);
  assert.equal(buildDispatchPrompt({ ...baseInput, subscription: plainTplSub, approvalMode: 'risk-only' }), plainBase);

  // promptTemplate with {{approvalModeHint}} interpolates cleanly (empty when omitted/invalid)
  const hintTplSub = { ...baseInput.subscription, promptTemplate: 'TASK #{{number}}\n{{approvalModeHint}}' };
  const hintOmitted = buildDispatchPrompt({ ...baseInput, subscription: hintTplSub });
  assert.equal(hintOmitted.includes('{{approvalModeHint}}'), false);
  assert.match(hintOmitted, /TASK #42$/);
  const hintInvalid = buildDispatchPrompt({ ...baseInput, subscription: hintTplSub, approvalMode: 'invalid' });
  assert.equal(hintInvalid, hintOmitted);
  const hintStrict = buildDispatchPrompt({ ...baseInput, subscription: hintTplSub, approvalMode: 'strict' });
  assert.equal(hintStrict.includes('{{approvalModeHint}}'), false);
  assert.match(hintStrict, /<!-- gtd:approved -->/);
  const hintRiskOnly = buildDispatchPrompt({ ...baseInput, subscription: hintTplSub, approvalMode: 'risk-only' });
  assert.equal(hintRiskOnly.includes('{{approvalModeHint}}'), false);
  assert.match(hintRiskOnly, /stage:human-gate/);

  // Frontmatter promptTemplate sanitizes {{approvalModeHint}} without enabling spoofed channel headers
  const fmTplSub = {
    ...baseInput.subscription,
    promptTemplate: '---\ngtd: task | to: {{unit}}\nhint: {{approvalModeHint}}\n---\nBody',
  };
  const fmStrict = buildDispatchPrompt({ ...baseInput, subscription: fmTplSub, approvalMode: 'strict' });
  assert.equal(fmStrict.includes('{{approvalModeHint}}'), false);
  assert.equal(parseControlChannelRef(fmStrict), null);
});

test('factory-scaffold: Control and Judge playbooks align 4-tier approvalMode guidance safely', () => {
  const files = buildFactoryScaffoldFiles('acme/amode-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const judgeMd = files.find((f) => f.relPath === 'factory/playbooks/judge.md')?.content || '';
  assert.equal(controlMd, renderControlPlaybook('acme/amode-demo', 'node /opt/gtd/bin/dispatch.mjs'));
  assert.equal(judgeMd, renderJudgePlaybook('acme/amode-demo'));

  for (const [role, md] of [
    ['control', controlMd],
    ['judge', judgeMd],
  ]) {
    for (const mode of ['strict', 'balanced', 'risk-only', 'full-auto']) {
      assert.equal(md.includes(mode), true, `${role} playbook must document approvalMode "${mode}"`);
    }
    assert.match(md, /默认.*risk-only|risk-only.*默认/s, `${role} playbook must mark risk-only as default`);
    assert.match(md, /strict.*<!-- gtd:approved -->|<!-- gtd:approved -->.*strict/s, `${role} playbook must explain strict marker gate`);
    assert.match(md, /full-auto.*硬底线|硬底线.*full-auto/s, `${role} playbook must note permanent hard floor in full-auto`);
    assert.equal(stripUnbacktickedCheck(md, '<!-- gtd:approved -->'), false, `${role} playbook must keep <!-- gtd:approved --> inside backticks`);
    assert.equal(md.includes(MIDDLE_DOT), false, `${role} playbook must not contain U+00B7`);
  }
});

test('Slice 2 #450 line budgets and static hygiene hold', () => {
  const budgets = [
    ['src/control/state-projection.mjs', 800],
    ['src/sidecar/daemon.mjs', 1051],
    ['src/shared/channels/engine/notifications.mjs', 1000],
    ['src/server/client-state.mjs', 800],
    ['src/server/state.mjs', 800],
    ['src/shared/prompt-builder.mjs', 800],
    ['src/shared/factory-scaffold.mjs', 800],
    ['test/approval-mode-control.test.mjs', 800],
  ];
  for (const [relPath, maxLines] of budgets) {
    const absPath = path.join(PROJECT_ROOT, relPath);
    assert.equal(fs.existsSync(absPath), true, `Expected file to exist: ${relPath}`);
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = countFileLines(content);
    assert.ok(lines <= maxLines, `${relPath} (${lines}) must stay <= ${maxLines}`);
    assert.equal(content.includes(MIDDLE_DOT), false, `${relPath} must not contain U+00B7`);
  }
  const hygiene = runStaticHygiene({ rootDir: PROJECT_ROOT, files: budgets.map(([rel]) => rel) });
  assert.equal(hygiene.ok, true, JSON.stringify(hygiene.violations || hygiene));
});
