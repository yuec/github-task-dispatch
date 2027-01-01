import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStateRuntime } from '../../src/server/state.mjs';
import { createDefaultConfig, normalizeConfig } from '../../src/shared/config.mjs';
import { DispatchDb } from '../../src/shared/db.mjs';

export const SCOPE_ALPHA = 'github.com|default|acme/alpha';
export const REPO_ALPHA = 'acme/alpha';
export const HEAD_SHA_1 = '1111111111111111111111111111111111111111';
export const HEAD_SHA_2 = '2222222222222222222222222222222222222222';
export const RAW_CHALLENGER_CONV = 'conv-challenger-secret-998877';
export const RAW_JUDGE_CONV = 'conv-judge-resident-112233';
export const RAW_TOKEN_SENTINEL = 'tok_dummy_secret_value_abc';
export const STATE_PROJECTION_BASELINE_LINES = 796;
export const STATE_PROJECTION_MAX_NET_GROWTH = 3;

export async function loadStateModule() {
  return import('../../src/shared/ephemeral-specialist-state.mjs');
}

export async function loadRunnerModule() {
  return import('../../src/shared/ephemeral-specialist-runner.mjs');
}

export function makeTmpDir(t, prefix = 'gtd-ephem-runner-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function makeDbEnv(t, prefix = 'gtd-ephem-runner-') {
  const dir = makeTmpDir(t, prefix);
  const dbPath = path.join(dir, 'dispatch.db');
  const cfgPath = path.join(dir, 'config.json');
  const db = new DispatchDb(dbPath);
  t.after(() => db.close());
  return { dir, dbPath, cfgPath, db };
}

export function makeResidentSubs({ centerNodeId = '', includeSixth = true, judgeModel = 'gemini-2.5-pro' } = {}) {
  const subs = [
    {
      id: 'sub:acme__alpha:control', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Control', unit: 'Control',
      role: 'control', enabled: true, routeMode: 'per-role', nodeId: centerNodeId, hostId: 'antigravity',
      model: 'pro', conversationId: 'conv-control-resident-100',
      rules: { itemKinds: ['issue'], allLabels: ['stage:spec'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:acme__alpha:planner', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Planner', unit: 'Planner',
      role: 'planner', enabled: true, routeMode: 'ephemeral', nodeId: centerNodeId, hostId: 'claude-code',
      model: 'sonnet', conversationId: '',
      rules: { itemKinds: ['issue'], allLabels: ['stage:plan'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:acme__alpha:sensor', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Sensor', unit: 'Sensor',
      role: 'sensor', enabled: true, routeMode: 'ephemeral', nodeId: centerNodeId, hostId: 'antigravity',
      model: 'pro', conversationId: '',
      rules: { itemKinds: ['issue'], allLabels: ['stage:sensor'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:acme__alpha:worker', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Worker', unit: 'Worker',
      role: 'worker', enabled: true, routeMode: 'per-role', nodeId: centerNodeId, hostId: 'codex',
      model: 'gpt-5.4', conversationId: 'conv-worker-resident-200',
      rules: { itemKinds: ['issue'], allLabels: ['stage:work'], anyLabels: [], excludeLabels: [] },
    },
    {
      id: 'sub:acme__alpha:judge', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Judge', unit: 'Judge',
      role: 'judge', enabled: true, routeMode: 'per-role', nodeId: centerNodeId, hostId: 'antigravity',
      model: judgeModel, conversationId: RAW_JUDGE_CONV,
      rules: { itemKinds: ['issue'], allLabels: ['stage:judge'], anyLabels: [], excludeLabels: [], respectLeases: false },
    },
  ];
  if (includeSixth) {
    subs.push({
      id: 'sub:acme__alpha:ops', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Ops', unit: 'Ops',
      role: 'custom', enabled: true, routeMode: 'per-role', nodeId: centerNodeId, hostId: 'antigravity',
      model: 'flash', conversationId: 'conv-ops-resident-300',
      rules: { itemKinds: ['issue'], allLabels: ['stage:ops'], anyLabels: [], excludeLabels: [] },
    });
  }
  return subs;
}

export function makeChallengerSub({
  enabled = true, cleanupPolicy = 'archive', maxRounds = 2, hostId = 'antigravity', model = 'gemini-2.5-pro', nodeId = '',
} = {}) {
  return {
    id: 'sub:acme__alpha:challenger', scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, name: 'Challenger', unit: 'Challenger',
    role: 'custom', enabled, routeMode: 'ephemeral', conversationId: '', nodeId, hostId, model,
    fallbackModels: [], poolMembers: [], lifecycle: 'ephemeral',
    specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy, maxRounds, builtinTemplate: 'challenger' },
  };
}

export function makeCfg({ centerNodeId = '', includeChallenger = true, challengerOpts = {}, includeSixth = true } = {}) {
  const cfg = createDefaultConfig();
  cfg.dispatchEnabled = true;
  cfg.repos = [{ id: `repo:${SCOPE_ALPHA}`, scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, alias: 'alpha', enabled: true }];
  cfg.subscriptions = makeResidentSubs({ centerNodeId, includeSixth });
  if (includeChallenger) {
    cfg.subscriptions.push(makeChallengerSub({ nodeId: centerNodeId, ...challengerOpts }));
  }
  return normalizeConfig(cfg);
}

export function seedIssue(db, { number = 101, state = 'open', labels = ['stage:judge'], stage = 'stage:judge', body = 'Spec-Rev: r1', updatedAtMs = 10_000 } = {}) {
  db.upsertRepoItem(
    {
      scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, number, kind: 'issue', title: `Issue #${number}`, body, state,
      is_draft: false, is_merged: false, author_login: 'alice', html_url: `https://github.com/${REPO_ALPHA}/issues/${number}`,
      labels, assignees: [], reviewers: [], stage, priority: 'P2', priority_rank: 2, track: 'track:full',
      updated_at_iso: new Date(updatedAtMs).toISOString(), updated_at_ms: updatedAtMs,
    },
    updatedAtMs
  );
}

export function seedPr(db, { number = 201, issueNumber = 101, state = 'open', body = `Closes #${issueNumber}`, updatedAtMs = 10_000 } = {}) {
  db.upsertRepoItem(
    {
      scopeKey: SCOPE_ALPHA, repo: REPO_ALPHA, number, kind: 'pr', title: `PR #${number}`, body, state,
      is_draft: false, is_merged: false, author_login: 'bob', html_url: `https://github.com/${REPO_ALPHA}/pull/${number}`,
      labels: [], assignees: [], reviewers: [], stage: '', priority: 'P2', priority_rank: 2, track: 'track:full',
      updated_at_iso: new Date(updatedAtMs).toISOString(), updated_at_ms: updatedAtMs,
    },
    updatedAtMs
  );
}

export function seedComment(db, { issueNumber = 101, eventUid = 'comment:1', body = '', author = 'challenger-bot', createdAtMs = 12_000 } = {}) {
  db.upsertRepoEvents(SCOPE_ALPHA, issueNumber, [
    { event_uid: eventUid, event_type: 'comment', author_login: author, is_bot: false, body, created_at_iso: new Date(createdAtMs).toISOString(), created_at_ms: createdAtMs },
  ]);
}

export function makeChallengerMarker({ verdict = 'pass', issue = 101, commit = HEAD_SHA_1, round = 1, maxRounds = 2, summary = 'ok' } = {}) {
  return `<!-- factory:challenger ${JSON.stringify({ verdict, issue, commit, round, maxRounds, summary })} -->`;
}

export function makeSpyAdapter({ id = 'antigravity', createSessionImpl = null, archiveSessionImpl = null, deleteSessionImpl = null } = {}) {
  const createCalls = [];
  const sendCalls = [];
  const archiveCalls = [];
  const deleteCalls = [];
  let seq = 0;
  return {
    createCalls, sendCalls, archiveCalls, deleteCalls,
    adapter: {
      id, name: 'Spy Host',
      capabilities: {
        dispatchTransport: 'cli-session', livenessProbe: 'api', uiSurface: 'native-sidebar',
        lifecycleHooks: 'native-hook', sidecarHost: 'native-sidecar', sidecarControl: 'native',
        receiptProbe: 'none', replyRelay: 'none', sessionCleanup: 'archive-and-delete',
      },
      resolveDataDir: () => '/tmp/spy-host', isOwnPluginDataDir: () => false,
      getRuntimeStatus: () => ({ id, label: 'spy', bin: '/bin/true', found: true, source: 'mock' }),
      getCliCommand: () => 'spy-cli', isActiveInEnv: () => true, detectSessionId: () => '',
      extractMetaConversationId: () => '', getUiToolMeta: () => ({}), getHandshakeFallbackHint: () => '',
      getDefaultView: () => '', getToolchainExtras: () => ({}), getConversationEnvVar: () => 'SPY_CONV',
      createSession: async (opts) => {
        createCalls.push(opts);
        if (createSessionImpl) return createSessionImpl(opts, createCalls.length);
        const sessionId = seq === 0 ? RAW_CHALLENGER_CONV : `${RAW_CHALLENGER_CONV}-${seq + 1}`;
        seq += 1;
        return { sessionId, stdout: JSON.stringify({ conversationId: sessionId }), stderr: '' };
      },
      sendMessage: async (opts) => { sendCalls.push(opts); return { stdout: 'sent', stderr: '' }; },
      listSessions: async () => ({ available: true, sessions: [] }),
      getSessionStatus: async () => ({ ok: true, status: 'idle', runState: 'IDLE', archived: false }),
      archiveSession: async (opts) => {
        archiveCalls.push(opts);
        if (archiveSessionImpl) return archiveSessionImpl(opts);
        return { ok: true, status: 'archived' };
      },
      deleteSession: async (opts) => {
        deleteCalls.push(opts);
        if (deleteSessionImpl) return deleteSessionImpl(opts);
        return { ok: true, status: 'deleted' };
      },
    },
  };
}

export function makeGhExec({
  openPrs = [], headShaByPr = {}, labelCalls = [], commentCalls = [], issueComments = [],
  onLabelPost = null, onLabelDelete = null, onCommentPost = null, pullPageCalls = [],
} = {}) {
  return async (_bin, args = []) => {
    const joined = args.join(' ');
    if (args[0] === 'auth' || joined.includes('/user')) {
      return { stdout: JSON.stringify({ login: 'octo-bot' }), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      const payload = openPrs.map((pr) => ({
        number: pr.number, state: String(pr.state || 'OPEN').toUpperCase(),
        body: pr.body || '', headRefOid: headShaByPr[pr.number] || pr.headRefOid || HEAD_SHA_1,
      }));
      return { stdout: JSON.stringify(payload), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const num = Number(args[2]);
      const found = openPrs.find((p) => Number(p.number) === num) || openPrs[0];
      if (!found) throw new Error(`PR #${num} not found`);
      return {
        stdout: JSON.stringify({
          number: found.number, state: String(found.state || 'OPEN').toUpperCase(),
          body: found.body || '', headRefOid: headShaByPr[found.number] || found.headRefOid || HEAD_SHA_1,
        }),
        stderr: '',
      };
    }
    if (args[0] === 'api' && joined.includes('/pulls?')) {
      const pageMatch = joined.match(/[?&]page=(\d+)/);
      const perPageMatch = joined.match(/[?&]per_page=(\d+)/);
      const page = pageMatch ? Number(pageMatch[1]) : 1;
      const perPage = perPageMatch ? Number(perPageMatch[1]) : 100;
      pullPageCalls.push({ page, perPage });
      const slice = pageMatch ? openPrs.slice((page - 1) * perPage, page * perPage) : openPrs;
      const payload = slice.map((pr) => ({
        number: pr.number, state: String(pr.state || 'open').toLowerCase(),
        body: pr.body || '', head: { sha: headShaByPr[pr.number] || pr.headRefOid || HEAD_SHA_1 },
      }));
      return { stdout: JSON.stringify(payload), stderr: '' };
    }
    const pullMatch = joined.match(/\/pulls\/(\d+)(?:\s|$)/);
    if (args[0] === 'api' && pullMatch) {
      const num = Number(pullMatch[1]);
      const found = openPrs.find((p) => Number(p.number) === num);
      if (!found) throw new Error(`PR #${num} not found`);
      const sha = headShaByPr[found.number] || found.headRefOid || HEAD_SHA_1;
      return { stdout: JSON.stringify({ number: found.number, state: 'open', body: found.body || '', head: { sha }, headRefOid: sha }), stderr: '' };
    }
    if (args[0] === 'api' && args.includes('POST') && joined.includes('/labels')) {
      if (onLabelPost) await onLabelPost(args, labelCalls.length);
      labelCalls.push({ method: 'POST', args: [...args] });
      return { stdout: '[]', stderr: '' };
    }
    if (args[0] === 'api' && args.includes('DELETE') && joined.includes('/labels/')) {
      if (onLabelDelete) await onLabelDelete(args, labelCalls.length);
      labelCalls.push({ method: 'DELETE', args: [...args] });
      return { stdout: '{}', stderr: '' };
    }
    if (args[0] === 'api' && args.includes('POST') && joined.includes('/comments')) {
      const bodyArg = args.find((a) => String(a).startsWith('body=')) || '';
      if (onCommentPost) await onCommentPost(args, commentCalls.length);
      commentCalls.push({ body: bodyArg.slice(5), args: [...args] });
      return { stdout: JSON.stringify({ id: 900 + commentCalls.length, body: bodyArg.slice(5) }), stderr: '' };
    }
    if (args[0] === 'api' && joined.includes('/comments')) {
      return { stdout: JSON.stringify(issueComments), stderr: '' };
    }
    return { stdout: '{}', stderr: '' };
  };
}

export function readReceipts(db) {
  const raw = db.getKv('ephemeral_specialist_receipts', null);
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    return Object.values(raw).flatMap((v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []));
  }
  return [];
}

export function readRoundEntries(db) {
  const raw = db.getKv('ephemeral_specialist_rounds', {});
  if (!raw || typeof raw !== 'object') return [];
  return Object.values(raw).filter((v) => v && typeof v === 'object' && !v.__resetWatermark);
}

export function assertSanitized(value, forbidden = [RAW_CHALLENGER_CONV, RAW_TOKEN_SENTINEL]) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of forbidden) {
    if (!secret) continue;
    assert.equal(text.includes(secret), false, `must not expose sensitive value: ${secret}`);
  }
}

export function makeFakeStateRuntime(hostAdapter) {
  const nowMs = Date.now();
  return createStateRuntime({
    hostAdapter,
    sidecarWatch: {
      health: () => ({ running: true, status: 'ok', lastTickAt: nowMs, lastError: '', updatedAt: nowMs, stale: false }),
      close: () => {},
    },
    slackOAuthManager: { getStatus: () => ({ active: false }) },
    server: {},
  });
}
