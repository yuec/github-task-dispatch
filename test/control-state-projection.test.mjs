import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createControlServer } from '../src/control/server.mjs';
import { buildSanitizedScopeProjection as eventsBuildProjection } from '../src/control/events.mjs';
import { buildSanitizedDirectoryProjection, buildSanitizedScopeProjection } from '../src/control/state-projection.mjs';
import { pinnedHttpsRequest } from '../src/control/tls-pin.mjs';
import { getAvatarCacheDir } from '../src/shared/channels/avatar-cache.mjs';
import { signEnvelope } from '../src/shared/cluster/envelope.mjs';
import { loadOrCreateNodeIdentity } from '../src/shared/cluster/identity.mjs';
import { createPairingVoucher } from '../src/shared/cluster/pairing.mjs';
import { DEFAULT_EPHEMERAL_SESSION_CLEANUP } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';

function makeTmpDir(t, prefix = 'gtd-state-proj-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function signGet(method, reqPath, sender, center) {
  return signEnvelope({
    senderNodeId: sender.nodeId,
    targetNodeId: center.nodeId,
    centerNodeId: center.nodeId,
    controlEpoch: 1,
    method,
    path: reqPath,
    rawBody: Buffer.alloc(0),
    privKeyPem: sender.privKeyPem,
  });
}

function seedPairedClusterClean(t) {
  const rootDir = makeTmpDir(t);
  const centerDir = path.join(rootDir, 'center');
  const clientDir = path.join(rootDir, 'client');
  const otherDir = path.join(rootDir, 'other');
  fs.mkdirSync(centerDir, { recursive: true });
  fs.mkdirSync(clientDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const center = loadOrCreateNodeIdentity(centerDir);
  const client = loadOrCreateNodeIdentity(clientDir);
  const other = loadOrCreateNodeIdentity(otherDir);
  const clusterId = 'cluster-state-proj-test';
  const dbPath = path.join(centerDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());

  db.initOrGetClusterState({ clusterId, centerNodeId: center.nodeId });
  for (const [idx, peer] of [client, other].entries()) {
    const nowMs = Date.now() + idx;
    const nonce = `pair-nonce-${idx}-${nowMs}`;
    const voucher = createPairingVoucher(db.conn, {
      clusterId,
      centerNodeId: center.nodeId,
      pubKeyFp: center.pubKeyFp,
      nowMs,
    });
    const payload = {
      voucherId: voucher.voucherId,
      pairingToken: voucher.pairingToken,
      nodeId: peer.nodeId,
      pubKeyPem: peer.pubKeyPem,
      displayName: idx === 0 ? 'Client Node' : 'Other Node',
      locality: 'local',
      tsMs: nowMs,
      nonce,
    };
    const sig = signEnvelope({
      senderNodeId: peer.nodeId,
      targetNodeId: center.nodeId,
      centerNodeId: center.nodeId,
      controlEpoch: 1,
      method: 'POST',
      path: '/v1/pair/accept',
      rawBody: Buffer.from(JSON.stringify(payload)),
      privKeyPem: peer.privKeyPem,
      tsMs: nowMs,
      nonce,
    });
    db.conn
      .prepare(
        `INSERT INTO trusted_peers (node_id, pub_key_pem, pub_key_fp, display_name, cluster_id, locality, paired_at)
         VALUES (?, ?, ?, ?, ?, 'local', ?)`
      )
      .run(peer.nodeId, peer.pubKeyPem, peer.pubKeyFp, payload.displayName, clusterId, nowMs);
    assert.ok(sig);
  }
  return { rootDir, centerDir, db, center, client, other, clusterId };
}

test('GET /v1/state: full sanitized directory + scoped projection, isolation, redact-after-compute, and 250+ pagination', async (t) => {
  const { rootDir, centerDir, db, center, client, other, clusterId } = seedPairedClusterClean(t);
  const prevDataDir = process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
  process.env.GITHUB_TASK_DISPATCH_DATA_DIR = centerDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.GITHUB_TASK_DISPATCH_DATA_DIR;
    else process.env.GITHUB_TASK_DISPATCH_DATA_DIR = prevDataDir;
  });

  const alphaScope = 'github.com|gh-alpha|acme/alpha';
  const betaScope = 'github.com|gh-beta|acme/beta';
  const gammaScope = 'github.com|default|acme/gamma';
  const botSecret = ['xoxb', '000000', 'alpha-secret'].join('-');
  const appSecret = ['xapp', '000000', 'app-secret'].join('-');
  const ghSecret = ['ghp', 'alphaSecretToken0000'].join('_');
  const alphaLocalPath = path.join(rootDir, 'workspaces', 'acme-alpha-secret-dir');
  const betaLocalPath = path.join(rootDir, 'workspaces', 'acme-beta-secret-dir');
  const avatarUrl = 'https://avatars.slack-edge.com/2026-01-01/alpha-avatar.png';
  const avatarDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const avatarDir = getAvatarCacheDir(centerDir);
  fs.mkdirSync(avatarDir, { recursive: true });
  const crypto = await import('node:crypto');
  const avatarHash = crypto.createHash('sha256').update(avatarUrl).digest('hex');
  fs.writeFileSync(path.join(avatarDir, `${avatarHash}.txt`), avatarDataUrl, 'utf8');

  const cfgPath = path.join(centerDir, 'config.json');
  const baseCfg = {
    version: 3,
    dispatchEnabled: true,
    pollIntervalSec: 45,
    channelPollIntervalSec: 5,
    githubAccounts: [
      { id: 'gh-alpha', label: 'Alpha GH', login: 'alpha-bot', host: 'github.com', source: 'token', token: ghSecret },
      { id: 'gh-beta', label: 'Beta GH', login: 'beta-bot', host: 'github.com', source: 'token', token: 'ghp_betaSecretToken0000' },
    ],
    channelAccounts: [
      {
        id: 'slack-shared',
        provider: 'slack',
        label: 'Shared Slack',
        workspaceId: 'T_SHARED',
        workspaceName: 'SharedWS',
        botId: 'B_SHARED',
        scopes: ['channels:read', 'chat:write'],
        avatarUrl,
        botToken: botSecret,
        appToken: appSecret,
        clientSecret: 'slack-client-secret-marker',
        userToken: 'xoxp-user-secret-marker',
        refreshToken: 'xoxe-refresh-secret-marker',
        tokenMask: 'xoxb-****cret',
      },
      {
        id: 'slack-beta-only',
        provider: 'slack',
        label: 'Beta Slack',
        botToken: 'xoxb-beta-secret-marker',
      },
    ],
    repos: [
      {
        id: `repo:${alphaScope}`,
        scopeKey: alphaScope,
        gitHost: 'github.com',
        accountId: 'gh-alpha',
        githubAccountId: 'gh-alpha',
        repo: 'acme/alpha',
        alias: 'alpha',
        localPath: alphaLocalPath,
        factoryConfigPath: path.join(alphaLocalPath, 'factory', 'config.json'),
        enabled: true,
      },
      {
        id: `repo:${betaScope}`,
        scopeKey: betaScope,
        gitHost: 'github.com',
        accountId: 'gh-beta',
        githubAccountId: 'gh-beta',
        repo: 'acme/beta',
        alias: 'beta',
        localPath: betaLocalPath,
        factoryConfigPath: path.join(betaLocalPath, 'factory', 'config.json'),
        enabled: true,
      },
    ],
    subscriptions: [
      {
        id: 'sub:alpha:control',
        scopeKey: alphaScope,
        gitHost: 'github.com',
        accountId: 'gh-alpha',
        repo: 'acme/alpha',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        nodeId: '', // historical Center-local binding
        hostId: 'antigravity',
        conversationId: 'conv-center-ctrl',
        playbookPath: '/secret/playbook/control.md',
        promptTemplate: 'secret prompt template',
        enabled: true,
        rules: { itemKinds: ['issue'], allLabels: ['stage:spec'] },
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-shared', channelId: 'C_ALPHA', channelName: 'ctrl-alpha' },
      },
      {
        id: 'sub:alpha:judge',
        scopeKey: alphaScope,
        gitHost: 'github.com',
        accountId: 'gh-alpha',
        repo: 'acme/alpha',
        unit: 'Judge',
        role: 'judge',
        routeMode: 'ephemeral',
        enabled: true,
        rules: { itemKinds: ['issue'], allLabels: ['stage:judge'] },
      },
      {
        id: 'sub:alpha:worker',
        scopeKey: alphaScope,
        gitHost: 'github.com',
        accountId: 'gh-alpha',
        repo: 'acme/alpha',
        unit: 'Worker',
        role: 'worker',
        routeMode: 'pool',
        enabled: true,
        rules: { itemKinds: ['issue'], allLabels: ['stage:work'] },
        poolMembers: [
          { memberId: 'w-client', unit: 'Worker-A', windowMode: 'bound', nodeId: client.nodeId, hostId: 'codex', conversationId: 'conv-client-w1', enabled: true },
          { memberId: 'w-other', unit: 'Worker-B', windowMode: 'bound', nodeId: other.nodeId, hostId: 'antigravity', conversationId: 'conv-remote-w2', enabled: true },
          { memberId: 'w-eph', unit: 'Worker-C', windowMode: 'ephemeral', nodeId: client.nodeId, hostId: 'codex', conversationId: '', enabled: true },
        ],
      },
      {
        id: 'sub:beta:control',
        scopeKey: betaScope,
        gitHost: 'github.com',
        accountId: 'gh-beta',
        repo: 'acme/beta',
        unit: 'Control',
        role: 'control',
        routeMode: 'per-role',
        nodeId: other.nodeId,
        hostId: 'antigravity',
        conversationId: 'conv-beta-ctrl',
        enabled: true,
        humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-beta-only', channelId: 'C_BETA' },
      },
    ],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8');

  const nowMs = Date.now();
  db.setKv('sidecar_heartbeat', {
    pid: process.pid,
    running: true,
    status: 'ok',
    lastTickAt: nowMs - 1000,
    lastError: `warn api_key=sk_live_sidecar ${alphaLocalPath}/err.log`,
    updatedAt: nowMs,
  }, nowMs);
  db.setKv('gh_auth_cache_by_account', {
    default: { ok: true, login: 'default-user', error: 'default-secret-err' },
    'gh-alpha': { ok: false, login: 'alpha-bot', error: `bad auth ${ghSecret}` },
    'gh-beta': { ok: false, login: 'beta-bot', error: 'beta auth fail' },
  }, nowMs);
  db.upsertRepoSyncState(alphaScope, {
    etag: 'W/"secret-alpha-etag"',
    last_poll_at: nowMs - 2500,
    last_error: `sync err api_key=sk_sync_secret ${alphaLocalPath}/sync`,
    last_auth_login: 'alpha-bot',
  }, nowMs);
  db.upsertRepoSyncState(betaScope, { etag: 'W/"secret-beta-etag"', last_poll_at: nowMs - 5000, last_error: 'beta err' }, nowMs);

  // Tasks: 265 open items in alpha (1 blocked, 2 cycle, rest stage:work) + 1 in beta
  db.upsertRepoItem({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 1, kind: 'issue', title: 'Blocked task', body: 'SECRET_TASK_BODY', state: 'open', labels: ['stage:work', 'P0'], stage: 'stage:work', priority: 'P0', priority_rank: 0,
  }, nowMs);
  db.upsertRepoItem({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 2, kind: 'issue', title: 'Cycle A', body: 'SECRET_TASK_BODY', state: 'open', labels: ['stage:work', 'P1'], stage: 'stage:work', priority: 'P1', priority_rank: 1,
  }, nowMs);
  db.upsertRepoItem({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 3, kind: 'issue', title: 'Cycle B', body: 'SECRET_TASK_BODY', state: 'open', labels: ['stage:work', 'P1'], stage: 'stage:work', priority: 'P1', priority_rank: 1,
  }, nowMs);
  for (let i = 4; i <= 265; i += 1) {
    const stage = i === 7 ? 'stage:human-gate' : i === 8 ? 'stage:blocked' : 'stage:work';
    const title = i === 6 ? 'Blocker api_key=sk_blocker_secret /opt/secret-alpha/file.js' : `Alpha Task ${i}`;
    db.upsertRepoItem({
      scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
      number: i, kind: 'issue', title, body: 'SECRET_TASK_BODY', state: 'open', labels: [stage, 'P2'], stage, priority: 'P2', priority_rank: 2,
    }, nowMs - i);
  }
  db.replaceIssueDependencies(alphaScope, 1, [{ blocked_by_repo: 'acme/alpha', blocked_by_number: 6, blocked_by_state: 'open', blocked_by_title: 'Blocker api_key=sk_blocker_secret /opt/secret-alpha/file.js' }], nowMs);
  db.replaceIssueDependencies(alphaScope, 4, [{ blocked_by_repo: 'acme/alpha', blocked_by_number: 6, blocked_by_state: 'open', blocked_by_title: 'Blocker api_key=sk_blocker_secret /opt/secret-alpha/file.js' }], nowMs);
  db.replaceIssueDependencies(alphaScope, 2, [{ blocked_by_repo: 'acme/alpha', blocked_by_number: 3, blocked_by_state: 'open', blocked_by_title: 'Cycle B' }], nowMs);
  db.replaceIssueDependencies(alphaScope, 3, [{ blocked_by_repo: 'acme/alpha', blocked_by_number: 2, blocked_by_state: 'open', blocked_by_title: 'Cycle A' }], nowMs);
  db.upsertRepoItem({
    scopeKey: betaScope, gitHost: 'github.com', accountId: 'gh-beta', repo: 'acme/beta',
    number: 99, kind: 'issue', title: 'Beta Secret Issue', body: 'beta body', state: 'open', stage: 'stage:judge',
  }, nowMs);

  // Occupancies
  db.acquireOccupancy({
    memberId: 'w-client', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 4, slot: 'default', unit: 'Worker-A', conversationId: 'conv-client-w1',
    targetNodeId: client.nodeId, targetHostId: 'codex', nowMs,
  });
  db.acquireOccupancy({
    memberId: 'w-other', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 5, slot: 'default', unit: 'Worker-B', conversationId: 'conv-remote-w2',
    targetNodeId: other.nodeId, targetHostId: 'antigravity', nowMs,
  });
  db.acquireOccupancy({
    memberId: '', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 10, slot: 'default', unit: 'Worker-B', conversationId: 'conv-remote-w2',
    targetNodeId: '', targetHostId: '', nowMs,
  });
  db.acquireOccupancy({
    memberId: 'beta-ctrl', subscriptionId: 'sub:beta:control', scopeKey: betaScope, gitHost: 'github.com', accountId: 'gh-beta',
    repo: 'acme/beta', number: 99, slot: 'default', unit: 'Control', conversationId: 'conv-beta-ctrl',
    targetNodeId: other.nodeId, targetHostId: 'antigravity', nowMs,
  });

  // Dispatch logs (alpha client, alpha remote, beta)
  db.claimDispatchEvent({
    eventKey: 'evt-alpha-client', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 4, unit: 'Worker-A', targetNodeId: client.nodeId, targetHostId: 'codex',
    promptPreview: `Run ${alphaLocalPath} api_key=sk_prompt_1`, nowMs,
  });
  db.updateDispatchStatus('evt-alpha-client', 'sent', {
    targetConversationId: 'conv-client-w1',
    detail: `sent ok https://files.slack.com/files-pri/T1-F1/a.png`,
  }, nowMs);
  db.claimDispatchEvent({
    eventKey: 'evt-alpha-remote', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 5, unit: 'Worker-B', targetNodeId: other.nodeId, targetHostId: 'antigravity',
    promptPreview: 'Remote prompt', nowMs,
  });
  db.updateDispatchStatus('evt-alpha-remote', 'sent', {
    targetConversationId: 'conv-remote-w2',
    detail: '{"conversationId":"conv-remote-w2","downloadUrl":"https://files.slack.com/files-pri/T1-F2/b.png"}',
  }, nowMs);
  db.claimDispatchEvent({
    eventKey: 'evt-alpha-handoff', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 4, unit: 'Worker-A', targetNodeId: client.nodeId, targetHostId: 'codex',
    ruleReason: 'session_dead_retry',
    promptPreview: 'handoff (conversation=conv-remote-w2, unit=Worker-B)', nowMs: nowMs + 1,
  });
  db.updateDispatchStatus('evt-alpha-handoff', 'sent', {
    targetConversationId: 'conv-client-w1',
    detail: 'handoff from conv-remote-w2 to conv-client-w1',
    fallbackAttempts: [
      { model: 'pro', ok: false, error: `prior session conv-remote-w2 failed api_key=sk_fa_secret ${alphaLocalPath}/fa` },
      { model: 'inherit', ok: true },
    ],
  }, nowMs + 1);
  db.claimDispatchEvent({
    eventKey: 'evt-alpha-pool-legacy', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 10, unit: 'Worker-B', targetNodeId: '', targetHostId: '',
    promptPreview: 'legacy pool prompt conv-other-wb-adhoc', nowMs: nowMs + 2,
  });
  db.updateDispatchStatus('evt-alpha-pool-legacy', 'sent', {
    targetConversationId: 'conv-other-wb-adhoc',
    detail: 'sent to conv-other-wb-adhoc',
    fallbackAttempts: [{ model: 'pro', ok: false, error: 'retry on conv-other-wb-adhoc' }],
  }, nowMs + 2);
  db.claimDispatchEvent({
    eventKey: 'evt-alpha-pool-conv-only', subscriptionId: 'sub:alpha:worker', scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha',
    repo: 'acme/alpha', number: 11, unit: '', targetNodeId: '', targetHostId: '',
    promptPreview: 'conv-only pool prompt conv-remote-w2', nowMs: nowMs + 3,
  });
  db.updateDispatchStatus('evt-alpha-pool-conv-only', 'sent', {
    targetConversationId: 'conv-remote-w2',
    detail: 'conv-only sent to conv-remote-w2',
  }, nowMs + 3);
  db.claimDispatchEvent({
    eventKey: 'evt-beta', subscriptionId: 'sub:beta:control', scopeKey: betaScope, gitHost: 'github.com', accountId: 'gh-beta',
    repo: 'acme/beta', number: 99, unit: 'Control', targetNodeId: other.nodeId, targetHostId: 'antigravity',
    promptPreview: 'Beta Secret Prompt', nowMs,
  });

  // Channel cursor, runtime status, messages, task threads, quick replies, inbox, mismatches, drift
  db.upsertChannelCursor('sub:alpha:control', 'slack', 'C_ALPHA', {
    scopeKey: alphaScope, cursor: '1700000000.000100', seededCursor: '1700000000.000050',
    threadWatermarks: { '100.1': '100.2' }, lastPollAt: nowMs - 1500, lastError: 'err api_key=sk_cursor', nowMs,
  });
  db.setKv('channel_runtime_status', {
    'slack-shared': {
      accountId: 'slack-shared', provider: 'slack', transportMode: 'polling', status: 'ok',
      lastError: `rt err ${botSecret}`, connectedAt: nowMs - 9000, lastPollAt: nowMs - 1200, lastEventAt: nowMs - 800,
      nextRetryAt: 0, retryCount: 0, subscriptionIds: ['sub:alpha:control', 'sub:beta:control'], updatedAt: nowMs,
    },
    'slack-beta-only': {
      accountId: 'slack-beta-only', provider: 'slack', transportMode: 'polling', status: 'ok',
      lastError: '', subscriptionIds: ['sub:beta:control'], updatedAt: nowMs,
    },
  }, nowMs);
  db.upsertChannelMessages('sub:alpha:control', 'slack', 'C_ALPHA', [
    {
      messageId: '200.1', threadId: '200.1', senderId: 'U_BOT', senderName: 'Control', botId: 'B_SHARED', isBot: true,
      direction: 'outbound', text: `Choose next https://files.slack.com/files-pri/T1-F3/c.png api_key=sk_msg`,
      raw: { quickReplies: ['Approve api_key=sk_opt', 'Reject'], targetIssueNumber: 4 },
      attachments: [{ id: 'F3', name: 'c.png', downloadUrl: 'https://files.slack.com/files-pri/T1-F3/c.png' }],
      createdAtMs: nowMs - 500,
    },
  ]);
  db.upsertTaskChannelThread({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 4, subscriptionId: 'sub:alpha:control', provider: 'slack', channelId: 'C_ALPHA', threadId: '200.1',
  }, nowMs);
  db.upsertTaskChannelThread({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 7, subscriptionId: 'sub:alpha:control', provider: 'slack', channelId: 'C_ALPHA', threadId: '200.1', decisionBaselineAt: nowMs - 400,
  }, nowMs);
  db.upsertTaskChannelThread({
    scopeKey: alphaScope, gitHost: 'github.com', accountId: 'gh-alpha', repo: 'acme/alpha',
    number: 8, subscriptionId: 'sub:alpha:control', provider: 'slack', channelId: 'C_ALPHA', threadId: '200.1', decisionBaselineAt: nowMs - 300,
  }, nowMs);
  db.enqueueChannelInbox({
    eventKey: 'ch:slack:C_ALPHA:200.2', subscriptionId: 'sub:alpha:control', scopeKey: alphaScope,
    provider: 'slack', channelId: 'C_ALPHA', messageId: '200.2', threadId: '200.1',
    senderId: 'U_HUMAN', senderName: 'Alice', textPreview: `Look at https://files.slack.com/files-pri/T1-F4/d.png ${alphaLocalPath}`,
    attachments: [{ id: 'F4', name: 'd.png', downloadUrl: 'https://files.slack.com/files-pri/T1-F4/d.png' }],
    prompt: 'SECRET_INBOX_PROMPT', status: 'failed', lastError: 'fail downloadUrl=https://files.slack.com/x',
  }, nowMs);
  db.setKv('github_identity_mismatches', {
    [alphaScope]: {
      '4:lease': {
        repo: 'acme/alpha', number: 4, kind: 'issue', actionType: 'factory_lease', entityUid: 'comment:1',
        accountId: 'gh-alpha', expectedLogin: 'alpha-bot', actualLogin: 'other-bot', dedupKey: '4:lease',
        message: `mismatch ${alphaLocalPath} api_key=sk_mismatch_secret`,
        secretDebugPath: '/opt/secret-debug/token',
      },
    },
    [betaScope]: { '99:lease': { repo: 'acme/beta', number: 99, message: 'Beta Secret Mismatch' } },
  }, nowMs);
  db.setKv('factory_config_sync', {
    [alphaScope]: { scopeKey: alphaScope, repo: 'acme/alpha', hasUpdate: true, latestSource: '/opt/other/factory/config.json', latestHash: 'h1' },
    [betaScope]: { scopeKey: betaScope, repo: 'acme/beta', hasUpdate: true, latestSource: `${betaLocalPath}/factory/config.json` },
  }, nowMs);

  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath });
  t.after(() => srv.close());

  // 1. Bare GET /v1/state
  const bareRes = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: '/v1/state',
    envelope: signGet('GET', '/v1/state', client, center),
  });
  assert.equal(bareRes.status, 200);
  assert.equal(bareRes.body.scope, null);
  assert.equal(bareRes.body.controlOnline, true);
  assert.match(bareRes.body.directoryHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(bareRes.body.configuredScopeKeys, [alphaScope, betaScope]);
  assert.equal(bareRes.body.repos.length, 2);
  assert.equal(bareRes.body.dispatchEnabled, true);
  assert.equal(bareRes.body.pollIntervalSec, 45);
  assert.equal(bareRes.body.channelPollIntervalSec, 5);
  assert.equal(bareRes.body.channelAccountAvatars['slack-shared'], avatarDataUrl);
  assert.ok(Array.isArray(bareRes.body.channelScopeGaps['slack-shared']?.missing));
  assert.equal('pid' in bareRes.body.sidecar, false);
  assert.equal(bareRes.body.pairedPeersCount, 2);
  assert.deepEqual(bareRes.body.auth, { ok: true, login: 'default-user', error: 'default-secret-err' });

  // 2. Scoped GET /v1/state?scopeKey=alpha as `client`
  const alphaPath = `/v1/state?scopeKey=${encodeURIComponent(alphaScope)}`;
  const scopedRes = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: alphaPath,
    envelope: signGet('GET', alphaPath, client, center),
  });
  assert.equal(scopedRes.status, 200);
  assert.equal(scopedRes.body.directoryHash, bareRes.body.directoryHash);
  assert.deepEqual(scopedRes.body.configuredScopeKeys, [alphaScope]);
  assert.equal(scopedRes.body.repos.length, 1);
  assert.equal(scopedRes.body.repos[0].scopeKey, alphaScope);
  assert.deepEqual(scopedRes.body.channelAccounts.map((a) => a.id), ['slack-shared']);
  assert.deepEqual(scopedRes.body.githubAccounts.map((g) => g.id), ['gh-alpha']);
  assert.deepEqual(Object.keys(scopedRes.body.githubAccountsAuth), ['gh-alpha']);
  assert.deepEqual(scopedRes.body.auth, { ok: false, login: '', error: '' });

  const scope = scopedRes.body.scope;
  assert.equal('items' in scope, false);
  assert.equal('occupancy' in scope, false);
  assert.equal(scope.tasks.length, 250);
  assert.equal(scope.tasksTruncated, true);
  assert.equal(scope.tasks.every((task) => task.body === ''), true);
  assert.equal(scope.stageSummary['stage:work'], 263);
  assert.equal(scope.stageSummary['stage:human-gate'], 1);
  assert.equal(scope.stageSummary['stage:blocked'], 1);
  assert.equal(scope.syncStates[alphaScope].last_poll_at, nowMs - 2500);
  assert.equal('etag' in scope.syncStates[alphaScope], false);
  assert.equal(scope.control.bound, true);
  assert.equal(scope.control.windowBound, true);
  assert.equal(scope.control.boundNodeId, center.nodeId);
  assert.deepEqual(scope.channelRuntimeStatus['slack-shared'].subscriptionIds, ['sub:alpha:control']);
  assert.equal('cursor' in scope.channelCursors[0], false);
  assert.equal('thread_watermarks_json' in scope.channelCursors[0], false);
  assert.ok(scope.channelPreview);
  assert.equal(scope.pendingQuickReplyThreads.length, 1);
  assert.equal(scope.taskChannelThreads.length, 3);
  assert.equal(scope.channelInboxItems.length, 1);
  assert.equal(scope.channelInboxSummary.failedCount, 1);
  assert.equal(scope.dependencySummary.blockedCount, 2);
  assert.equal(scope.dependencySummary.cycleCount, 2);

  // Redact-AFTER-compute assertions
  const alphaAgents = scope.agentStates[alphaScope];
  const ctrlAgent = alphaAgents.find((a) => a.role === 'control');
  assert.equal(ctrlAgent.windowBound, true);
  assert.equal(ctrlAgent.boundNodeId, center.nodeId);
  assert.equal(ctrlAgent.status, 'idle'); // NOT unbound despite remote conversationId redacted!
  assert.equal(ctrlAgent.conversationId, ''); // Center's convId must not leak to client

  const workerAgent = alphaAgents.find((a) => a.role === 'worker');
  const mClient = workerAgent.memberStates.find((m) => m.memberId === 'w-client');
  const mOther = workerAgent.memberStates.find((m) => m.memberId === 'w-other');
  const mEph = workerAgent.memberStates.find((m) => m.memberId === 'w-eph');
  assert.equal(mClient.windowBound, true);
  assert.equal(mClient.conversationId, 'conv-client-w1'); // Same node preserves own conversationId
  assert.equal(mOther.windowBound, true);
  assert.equal(mOther.conversationId, ''); // Remote node redacted
  assert.equal(mEph.windowBound, false);
  assert.equal(mEph.status, 'idle');

  const clientOcc = scope.occupancies.find((o) => o.member_id === 'w-client');
  const otherOcc = scope.occupancies.find((o) => o.member_id === 'w-other');
  assert.equal(clientOcc.conversation_id, 'conv-client-w1');
  assert.equal(otherOcc.conversation_id, '');
  const clientLog = scope.dispatchLogs.find((l) => l.event_key === 'evt-alpha-client');
  const remoteLog = scope.dispatchLogs.find((l) => l.event_key === 'evt-alpha-remote');
  const handoffLog = scope.dispatchLogs.find((l) => l.event_key === 'evt-alpha-handoff');
  assert.equal(clientLog.target_conversation_id, 'conv-client-w1');
  assert.equal(remoteLog.target_conversation_id, '');
  assert.equal(handoffLog.target_conversation_id, 'conv-client-w1');
  assert.equal(handoffLog.prompt_preview.includes('[REDACTED_CONV]'), true);
  assert.equal(handoffLog.detail.includes('[REDACTED_CONV]'), true);
  assert.equal(handoffLog.detail.includes('conv-client-w1'), true);
  assert.equal(handoffLog.fallback_attempts[0].error.includes('[REDACTED_CONV]'), true);
  assert.equal(handoffLog.fallback_attempts[0].error.includes('[REDACTED_TOKEN]'), true);
  assert.equal(handoffLog.fallback_attempts[0].error.includes('[REDACTED_PATH]'), true);
  assert.equal(handoffLog.fallback_attempts[0].error.includes('conv-remote-w2'), false);

  // Nested activeTasks[].blockedByOpen & pendingTasks[].blockedByOpen + allowlisted mismatches & drift path stripping
  const activeWithBlocker = mClient.activeTasks.find((t) => t.number === 4);
  const pendingWithBlocker = workerAgent.pendingTasks.find((t) => t.number === 1);
  assert.equal(activeWithBlocker.blockedByOpen[0].title.includes('[REDACTED_TOKEN]'), true);
  assert.equal(activeWithBlocker.blockedByOpen[0].title.includes('[REDACTED_PATH]'), true);
  assert.equal(pendingWithBlocker.blockedByOpen[0].title.includes('[REDACTED_TOKEN]'), true);
  assert.equal(pendingWithBlocker.blockedByOpen[0].title.includes('[REDACTED_PATH]'), true);
  assert.equal('secretDebugPath' in scope.identityMismatches[alphaScope]['4:lease'], false);
  assert.equal(scope.factoryConfigDrift[alphaScope].latestSource, '[REDACTED_PATH]');

  // Global serialization redaction & isolation check across BOTH bare and scoped
  for (const [label, body] of [['bare', bareRes.body], ['scoped', scopedRes.body]]) {
    const rawJson = JSON.stringify(body);
    for (const forbidden of [
      botSecret, appSecret, ghSecret, 'slack-client-secret-marker', 'xoxp-user-secret-marker',
      'xoxe-refresh-secret-marker', 'clusterSalt', 'privKeyPem', 'pubKeyPem', 'pairingToken',
      'downloadUrl', 'files.slack.com', 'downloads.slack.com', 'api_key=',
      'localPath', 'factoryConfigPath', 'avatarUrl', alphaLocalPath, betaLocalPath,
    ]) {
      assert.equal(rawJson.includes(forbidden), false, `${label} leaked "${forbidden}"`);
    }
  }
  const scopedJson = JSON.stringify(scopedRes.body);
  for (const crossRepoForbidden of [
    'acme/beta', 'Beta Secret Issue', 'slack-beta-only', 'gh-beta', 'sub:beta:control',
    'default-user', 'default-secret-err', 'conv-center-ctrl', 'conv-remote-w2', 'conv-beta-ctrl',
    'W/"secret-alpha-etag"', 'playbookPath', 'promptTemplate', 'SECRET_TASK_BODY', 'SECRET_INBOX_PROMPT',
    'sk_live_sidecar', 'sk_sync_secret', 'sk_prompt_1', 'sk_cursor', 'sk_opt',
    'sk_blocker_secret', '/opt/secret-alpha/file.js', 'sk_mismatch_secret', '/opt/secret-debug/token',
    '/opt/other/factory/config.json', 'sk_fa_secret', 'conv-other-wb-adhoc',
  ]) {
    assert.equal(scopedJson.includes(crossRepoForbidden), false, `scoped leaked "${crossRepoForbidden}"`);
  }

  // 3. Center self-query preserves Center's historical nodeId='' conversationId while redacting client's & remote pool members'
  const centerProj = buildSanitizedScopeProjection(db, cfgPath, alphaScope, nowMs, {
    senderNodeId: center.nodeId,
    centerNodeId: center.nodeId,
  });
  assert.equal(centerProj.subscriptions.find((s) => s.id === 'sub:alpha:control').conversationId, 'conv-center-ctrl');
  assert.equal(centerProj.subscriptions.find((s) => s.id === 'sub:alpha:worker').poolMembers.find((m) => m.memberId === 'w-client').conversationId, '');
  const centerLegacyPoolLog = centerProj.dispatchLogs.find((l) => l.event_key === 'evt-alpha-pool-legacy');
  const centerConvOnlyLog = centerProj.dispatchLogs.find((l) => l.event_key === 'evt-alpha-pool-conv-only');
  const centerLegacyPoolOcc = centerProj.occupancies.find((o) => o.number === 10 && o.member_id === '');
  assert.equal(centerLegacyPoolLog.target_conversation_id, '');
  assert.equal(centerLegacyPoolLog.detail.includes('[REDACTED_CONV]'), true);
  assert.equal(centerLegacyPoolLog.fallback_attempts[0].error.includes('[REDACTED_CONV]'), true);
  assert.equal(centerConvOnlyLog.target_conversation_id, '');
  assert.equal(centerLegacyPoolOcc.conversation_id, '');
  assert.equal(JSON.stringify(centerProj).includes('conv-remote-w2'), false);
  assert.equal(JSON.stringify(centerProj).includes('conv-other-wb-adhoc'), false);
  assert.equal(JSON.stringify(centerProj).includes('conv-client-w1'), false);

  // Backward-compatible 4-arg events.mjs export with raw conn (exercises getTaskChannelThread for stage:human-gate & stage:blocked)
  const compatProj = eventsBuildProjection(db.conn, cfgPath, alphaScope, nowMs);
  assert.equal(compatProj.scopeKey, alphaScope);
  assert.equal(compatProj.control.bound, true);
  assert.equal(compatProj.subscriptions.find((s) => s.id === 'sub:alpha:control').conversationId, '');
  assert.equal(compatProj.tasks.find((t) => t.number === 7)?.humanGateEnteredAt, nowMs - 400);
  assert.equal(compatProj.tasks.find((t) => t.number === 8)?.blockedEnteredAt, nowMs - 300);

  // 4. directoryHash changes when a repo is added/removed without leaking the new repo name in scoped mode
  const cfgWithGamma = {
    ...baseCfg,
    repos: [...baseCfg.repos, { id: `repo:${gammaScope}`, scopeKey: gammaScope, repo: 'acme/gamma', enabled: true }],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfgWithGamma, null, 2), 'utf8');
  const afterAddScoped = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: alphaPath,
    envelope: signGet('GET', alphaPath, client, center),
  });
  assert.equal(afterAddScoped.status, 200);
  assert.notEqual(afterAddScoped.body.directoryHash, scopedRes.body.directoryHash);
  assert.equal(JSON.stringify(afterAddScoped.body).includes('acme/gamma'), false);

  // 5. controlSub.enabled: true with empty or invalid conversationId -> bound: false, windowBound: false, status: 'unbound'
  const unboundCfg = {
    ...baseCfg,
    subscriptions: baseCfg.subscriptions.map((s) =>
      s.id === 'sub:alpha:control' ? { ...s, enabled: true, conversationId: 'invalid conv id' } : s
    ),
  };
  fs.writeFileSync(cfgPath, JSON.stringify(unboundCfg, null, 2), 'utf8');
  const unboundRes = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: alphaPath,
    envelope: signGet('GET', alphaPath, client, center),
  });
  assert.equal(unboundRes.status, 200);
  assert.equal(unboundRes.body.scope.control.bound, false);
  assert.equal(unboundRes.body.scope.control.windowBound, false);
  assert.equal(unboundRes.body.scope.agentStates[alphaScope].find((a) => a.role === 'control').status, 'unbound');

  // 6. Non-object JSON root and corrupt JSON both fail closed with 500 CONFIG_READ_ERROR on bare and scoped without leaking configPath
  for (const badBody of ['[]', '{BROKEN']) {
    fs.writeFileSync(cfgPath, badBody, 'utf8');
    for (const reqPath of ['/v1/state', alphaPath]) {
      const errRes = await pinnedHttpsRequest({
        url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET', path: reqPath,
        envelope: signGet('GET', reqPath, client, center),
      });
      assert.equal(errRes.status, 500);
      assert.equal(errRes.body?.code, 'CONFIG_READ_ERROR');
      assert.equal(JSON.stringify(errRes.body).includes(cfgPath), false);
      assert.equal(JSON.stringify(errRes.body).includes(centerDir), false);
    }
  }
});

test('target-binding & state-projection: centerHostId backfill, remote isolation, mixed pool guard, and fail-closed validation', async (t) => {
  const { resolveEffectiveBoundHostId, resolveSubscriptionBoundHostId, normalizeCenterHostId } = await import(
    '../src/shared/cluster/target-binding.mjs'
  );
  const { centerDir, db, center, client, other, clusterId } = seedPairedClusterClean(t);
  const scopeKey = 'github.com|default|acme/proj';

  // Pure helper unit cases (AC-2, AC-4, AC-5, AC-6)
  assert.equal(normalizeCenterHostId(undefined), '');
  assert.equal(normalizeCenterHostId(null), '');
  assert.equal(normalizeCenterHostId('   '), '');
  assert.equal(normalizeCenterHostId(' antigravity '), 'antigravity');
  for (const bad of ['Bad Host', 'ANTIGRAVITY', 123, {}]) {
    assert.throws(() => normalizeCenterHostId(bad), (err) => err?.code === 'INVALID_CENTER_HOST_ID');
  }

  assert.equal(
    resolveEffectiveBoundHostId({
      windowBound: false, boundNodeId: center.nodeId, subHostId: 'antigravity', centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    ''
  );
  assert.equal(
    resolveEffectiveBoundHostId({
      windowBound: true, boundNodeId: center.nodeId, subNodeId: '', subHostId: '', centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    'antigravity'
  );
  // Member on different node must NOT inherit parent subHostId nor backfill centerHostId
  assert.equal(
    resolveEffectiveBoundHostId({
      windowBound: true, boundNodeId: other.nodeId, subNodeId: center.nodeId, subHostId: 'antigravity',
      memberNodeId: other.nodeId, memberHostId: '', centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    ''
  );
  // Member on same remote node inherits subHostId
  assert.equal(
    resolveEffectiveBoundHostId({
      windowBound: true, boundNodeId: other.nodeId, subNodeId: other.nodeId, subHostId: 'codex',
      memberNodeId: other.nodeId, memberHostId: '', centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    'codex'
  );
  // Pool parent mixed vs center-only
  assert.equal(
    resolveSubscriptionBoundHostId({
      routeMode: 'pool', windowBound: true, boundNodeId: center.nodeId, subNodeId: '', subHostId: '',
      poolMembers: [{ windowBound: true, boundNodeId: center.nodeId }, { windowBound: true, boundNodeId: other.nodeId }],
      centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    ''
  );
  assert.equal(
    resolveSubscriptionBoundHostId({
      routeMode: 'pool', windowBound: true, boundNodeId: center.nodeId, subNodeId: '', subHostId: '',
      poolMembers: [{ windowBound: true, boundNodeId: center.nodeId }, { windowBound: false, boundNodeId: '' }],
      centerNodeId: center.nodeId, centerHostId: 'antigravity',
    }),
    'antigravity'
  );

  // Projection integration with Control (center node, empty nodeId/hostId), remote Judge, unbound role, mixed pool, center-only pool
  const cfgPath = path.join(centerDir, 'config.json');
  const cfg = {
    version: 3,
    repos: [{ id: `repo:${scopeKey}`, scopeKey, repo: 'acme/proj', enabled: true }],
    subscriptions: [
      {
        id: 'sub:ctrl', scopeKey, repo: 'acme/proj', unit: 'Control', role: 'control', routeMode: 'per-role',
        nodeId: '', hostId: '', conversationId: 'conv-center-ctrl', enabled: true,
      },
      {
        id: 'sub:judge', scopeKey, repo: 'acme/proj', unit: 'Judge', role: 'judge', routeMode: 'per-role',
        nodeId: client.nodeId, hostId: 'codex', conversationId: 'conv-remote-judge', enabled: true,
      },
      {
        id: 'sub:unbound', scopeKey, repo: 'acme/proj', unit: 'Planner', role: 'planner', routeMode: 'per-role',
        nodeId: '', hostId: '', conversationId: '', enabled: true,
      },
      {
        id: 'sub:pool-mixed', scopeKey, repo: 'acme/proj', unit: 'WorkerMix', role: 'worker', routeMode: 'pool', enabled: true,
        nodeId: '', hostId: '',
        poolMembers: [
          { memberId: 'm-center', unit: 'W-1', windowMode: 'bound', nodeId: '', hostId: '', conversationId: 'conv-m1', enabled: true },
          { memberId: 'm-remote', unit: 'W-2', windowMode: 'bound', nodeId: other.nodeId, hostId: '', conversationId: 'conv-m2', enabled: true },
        ],
      },
      {
        id: 'sub:pool-center', scopeKey, repo: 'acme/proj', unit: 'WorkerCenter', role: 'worker', routeMode: 'pool', enabled: true,
        nodeId: '', hostId: '',
        poolMembers: [
          { memberId: 'mc-1', unit: 'WC-1', windowMode: 'bound', nodeId: '', hostId: '', conversationId: 'conv-mc1', enabled: true },
          { memberId: 'mc-2', unit: 'WC-2', windowMode: 'bound', nodeId: '', hostId: '', conversationId: '', enabled: true },
        ],
      },
    ],
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  const nowMs = Date.now();

  assert.throws(
    () => buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs, { centerNodeId: center.nodeId, centerHostId: 'INVALID!' }),
    (err) => err?.code === 'INVALID_CENTER_HOST_ID'
  );

  const proj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs, {
    senderNodeId: client.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
  });

  // Raw nodeId/hostId never mutated; boundHostId accurately backfilled
  assert.equal(proj.control.nodeId, '');
  assert.equal(proj.control.hostId, '');
  assert.equal(proj.control.boundNodeId, center.nodeId);
  assert.equal(proj.control.boundHostId, 'antigravity');

  const ctrlSub = proj.subscriptions.find((s) => s.id === 'sub:ctrl');
  assert.equal(ctrlSub.nodeId, '');
  assert.equal(ctrlSub.hostId, '');
  assert.equal(ctrlSub.boundHostId, 'antigravity');

  const judgeSub = proj.subscriptions.find((s) => s.id === 'sub:judge');
  assert.equal(judgeSub.boundHostId, 'codex');

  const unboundSub = proj.subscriptions.find((s) => s.id === 'sub:unbound');
  assert.equal(unboundSub.windowBound, false);
  assert.equal(unboundSub.boundHostId, '');

  const mixedPool = proj.subscriptions.find((s) => s.id === 'sub:pool-mixed');
  assert.equal(mixedPool.boundHostId, '', 'mixed pool parent must keep empty boundHostId');
  assert.equal(mixedPool.poolMembers.find((m) => m.memberId === 'm-center').boundHostId, 'antigravity');
  assert.equal(mixedPool.poolMembers.find((m) => m.memberId === 'm-remote').boundHostId, '');

  const centerPool = proj.subscriptions.find((s) => s.id === 'sub:pool-center');
  assert.equal(centerPool.boundHostId, 'antigravity');

  const agents = proj.agentStates[scopeKey];
  assert.equal(agents.find((a) => a.subscriptionId === 'sub:ctrl').boundHostId, 'antigravity');
  assert.equal(agents.find((a) => a.subscriptionId === 'sub:judge').boundHostId, 'codex');
  assert.equal(agents.find((a) => a.subscriptionId === 'sub:unbound').boundHostId, '');
  assert.equal(agents.find((a) => a.subscriptionId === 'sub:pool-mixed').boundHostId, '');
  assert.equal(agents.find((a) => a.subscriptionId === 'sub:pool-center').boundHostId, 'antigravity');

  // Standalone (empty centerHostId) + GET /v1/state wire check
  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath, centerHostId: 'antigravity' });
  t.after(() => srv.close());
  const stateRes = await pinnedHttpsRequest({
    url: srv.url, expectedPubKeyFp: center.pubKeyFp, method: 'GET',
    path: `/v1/state?scopeKey=${encodeURIComponent(scopeKey)}`,
    envelope: signGet('GET', `/v1/state?scopeKey=${encodeURIComponent(scopeKey)}`, client, center),
  });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.centerHostId, 'antigravity');
  assert.equal(stateRes.body.scope.control.boundHostId, 'antigravity');
});

test('state-projection: filters localConversations by Center ownership & hostId and preserves redact-after-compute', async (t) => {
  const { centerDir, db, center, client, other } = seedPairedClusterClean(t);
  const scopeKey = 'github.com|default|acme/liveness';
  const cfgPath = path.join(centerDir, 'config.json');
  const nowMs = Date.now();

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 3,
      repos: [{ id: `repo:${scopeKey}`, scopeKey, repo: 'acme/liveness', enabled: true }],
      subscriptions: [
        {
          id: 'sub:ctrl',
          scopeKey,
          repo: 'acme/liveness',
          unit: 'Control',
          role: 'control',
          routeMode: 'per-role',
          nodeId: '',
          hostId: '',
          conversationId: 'conv-center-ctrl',
          enabled: true,
        },
        {
          id: 'sub:judge',
          scopeKey,
          repo: 'acme/liveness',
          unit: 'Judge',
          role: 'judge',
          routeMode: 'per-role',
          nodeId: other.nodeId,
          hostId: 'antigravity',
          conversationId: 'conv-remote-judge',
          enabled: true,
        },
        {
          id: 'sub:pool',
          scopeKey,
          repo: 'acme/liveness',
          unit: 'Worker',
          role: 'worker',
          routeMode: 'pool',
          nodeId: '',
          hostId: 'codex',
          enabled: true,
          poolMembers: [
            { memberId: 'm-center', unit: 'Worker-A', windowMode: 'bound', nodeId: center.nodeId, hostId: 'antigravity', conversationId: 'conv-pool-center', enabled: true },
            { memberId: 'm-inherited-codex', unit: 'Worker-B', windowMode: 'bound', nodeId: '', hostId: '', conversationId: 'conv-pool-inherited-codex', enabled: true },
          ],
        },
      ],
    }),
    'utf8'
  );

  const rawConvs = [
    { id: 'conv-center-ctrl', title: 'LEAK_TITLE', projectId: 'LEAK_PROJ', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs).toISOString() },
    { id: 'conv-remote-judge', title: 'LEAK_REMOTE', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs).toISOString() },
    { id: 'conv-pool-center', title: 'LEAK_POOL', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs).toISOString() },
    { id: 'conv-pool-inherited-codex', title: 'LEAK_INHERITED', runState: 'RUN_STATE_RUNNING', updateTime: new Date(nowMs).toISOString() },
  ];

  // Omitted / livenessProbe: 'none' ignores localConversations
  const noneProj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs, {
    senderNodeId: client.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    localConversations: rawConvs,
  });
  assert.equal(noneProj.agentStates[scopeKey].find((a) => a.subscriptionId === 'sub:ctrl').status, 'idle');

  // livenessProbe: 'api' activates Center-owned roles while excluding remote & hostId-mismatched roles
  const apiProj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs, {
    senderNodeId: client.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    livenessProbe: 'api',
    localConversations: rawConvs,
  });
  const agents = apiProj.agentStates[scopeKey];
  const ctrl = agents.find((a) => a.subscriptionId === 'sub:ctrl');
  assert.equal(ctrl.status, 'busy');
  assert.equal(ctrl.isConversationActive, true);
  assert.equal(ctrl.conversationRunState, 'RUN_STATE_RUNNING');
  assert.equal(ctrl.conversationId, '');

  const judge = agents.find((a) => a.subscriptionId === 'sub:judge');
  assert.equal(judge.status, 'idle');

  const pool = agents.find((a) => a.subscriptionId === 'sub:pool');
  assert.equal(pool.status, 'busy');
  assert.equal(pool.busyCount, 1);
  assert.equal(pool.conversationRunState, '');
  assert.equal(pool.isConversationActive, false);
  assert.equal(pool.memberStates.find((m) => m.memberId === 'm-center').status, 'busy');
  assert.equal(pool.memberStates.find((m) => m.memberId === 'm-center').conversationId, '');
  assert.equal(pool.memberStates.find((m) => m.memberId === 'm-inherited-codex').status, 'idle');

  const serialized = JSON.stringify(apiProj);
  for (const forbidden of ['LEAK_TITLE', 'LEAK_PROJ', 'LEAK_REMOTE', 'LEAK_POOL', 'LEAK_INHERITED', 'conv-center-ctrl']) {
    assert.equal(serialized.includes(forbidden), false, `projection leaked ${forbidden}`);
  }

  // Transition back to RUN_STATE_IDLE clears busy state
  const idleProj = buildSanitizedScopeProjection(db, cfgPath, scopeKey, nowMs + 1000, {
    senderNodeId: client.nodeId,
    centerNodeId: center.nodeId,
    centerHostId: 'antigravity',
    livenessProbe: 'api',
    localConversations: [{ id: 'conv-center-ctrl', runState: 'RUN_STATE_IDLE', updateTime: new Date(nowMs + 1000).toISOString() }],
  });
  const idleCtrl = idleProj.agentStates[scopeKey].find((a) => a.subscriptionId === 'sub:ctrl');
  assert.equal(idleCtrl.status, 'idle');
  assert.equal(idleCtrl.isConversationActive, false);
});

test('Issue #347: buildSanitizedDirectoryProjection and GET /v1/state project normalized ephemeralSessionCleanup and include it in directoryHash', async (t) => {
  const { centerDir, db, center, client, clusterId } = seedPairedClusterClean(t);
  const alphaScope = 'github.com|default|acme/alpha';
  const cfgPath = path.join(centerDir, 'config.json');
  const writeCfg = (cleanupVal) => {
    const obj = {
      version: 3,
      dispatchEnabled: true,
      ...(cleanupVal !== undefined ? { ephemeralSessionCleanup: cleanupVal } : {}),
      repos: [{ id: `repo:${alphaScope}`, scopeKey: alphaScope, repo: 'acme/alpha', enabled: true }],
      subscriptions: [],
    };
    fs.writeFileSync(cfgPath, JSON.stringify(obj, null, 2), 'utf8');
  };

  writeCfg(undefined);
  const dirDefault = buildSanitizedDirectoryProjection(db, cfgPath);
  assert.equal(dirDefault.ephemeralSessionCleanup, DEFAULT_EPHEMERAL_SESSION_CLEANUP);

  writeCfg(' KEEP ');
  const dirKeep = buildSanitizedDirectoryProjection(db, cfgPath);
  assert.equal(dirKeep.ephemeralSessionCleanup, 'keep');
  assert.notEqual(dirKeep.directoryHash, dirDefault.directoryHash, 'directoryHash must change when ephemeralSessionCleanup changes');

  writeCfg('delete');
  const dirDelete = buildSanitizedDirectoryProjection(db, cfgPath, { scopeKey: alphaScope });
  assert.equal(dirDelete.ephemeralSessionCleanup, 'delete');
  assert.notEqual(dirDelete.directoryHash, dirKeep.directoryHash);

  const srv = await createControlServer({ db, identity: center, clusterId, port: 0, configPath: cfgPath, centerHostId: 'antigravity' });
  t.after(() => srv.close());

  const bareRes = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: '/v1/state',
    envelope: signGet('GET', '/v1/state', client, center),
  });
  assert.equal(bareRes.status, 200);
  assert.equal(bareRes.body.ephemeralSessionCleanup, 'delete');

  const scopedPath = `/v1/state?scopeKey=${encodeURIComponent(alphaScope)}`;
  const scopedRes = await pinnedHttpsRequest({
    url: srv.url,
    expectedPubKeyFp: center.pubKeyFp,
    method: 'GET',
    path: scopedPath,
    envelope: signGet('GET', scopedPath, client, center),
  });
  assert.equal(scopedRes.status, 200);
  assert.equal(scopedRes.body.ephemeralSessionCleanup, 'delete');
  assert.equal(scopedRes.body.directoryHash, bareRes.body.directoryHash);
});
