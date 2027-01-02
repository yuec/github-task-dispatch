import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOOLEAN_FLAGS, CLI_COMMANDS, parseArgs } from '../src/cli/commands.mjs';
import { COMMAND_HELP } from '../src/cli/help.mjs';
import { runMergeQueueCliCommand } from '../src/cli/merge-queue.mjs';
import { setChannelSecret } from '../src/shared/channels/secret-store.mjs';
import { createDefaultConfig, saveConfig } from '../src/shared/config.mjs';
import { DispatchDb } from '../src/shared/db.mjs';
import { buildFactoryScaffoldFiles } from '../src/shared/factory-scaffold.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(PROJECT_ROOT, 'bin', 'dispatch.mjs');

const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const STALE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SQUASH_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const REPO_SLUG = 'acme/github-task-dispatch';
const OTHER_REPO_SLUG = 'acme/other-app';
const CONTROL_SUB_ID = 'sub:acme__github-task-dispatch:control';
const JUDGE_SUB_ID = 'sub:acme__github-task-dispatch:judge';
const SLACK_CHANNEL_ID = 'C12345CTRL';
const SLACK_THREAD_TS = '1700000001.000100';

const CODEX_STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.HOME;
const [group, op, id] = process.argv.slice(2);
const source = home + '/.github-task-dispatch/installs/codex';
const cache = home + '/codex-plugin-cache';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
let result = {};
if (group === 'plugin' && op === 'add') {
  const market = read(home + '/.agents/plugins/marketplace.json');
  if (id !== 'github-task-dispatch@' + market.name) process.exit(2);
  fs.cpSync(source, cache, { recursive: true });
  result = { pluginId: id, installedPath: cache };
} else if (group === 'plugin' && op === 'remove') {
  fs.rmSync(cache, { recursive: true, force: true });
} else if (group === 'mcp' && op === 'list') {
  result = [];
  if (fs.existsSync(cache)) {
    const [name, transport] = Object.entries(read(cache + '/mcp.json').mcpServers)[0];
    transport.env.PLUGIN_ROOT = cache;
    transport.args[0] = transport.args[0].replace('$' + '{PLUGIN_ROOT}', cache);
    result.push({ name, enabled: true, transport });
  }
} else {
  process.exit(3);
}
console.log(JSON.stringify(result));
`;

const FETCH_STUB = `import fs from 'node:fs';
const logFile = process.env.FAKE_SLACK_LOG_FILE || '';
const failPost = process.env.FAKE_SLACK_FAIL_POST === '1';
const record = (entry) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  if (!url.startsWith('https://slack.com/api/')) {
    throw new Error('Blocked unexpected network request in E2E test: ' + url);
  }
  const method = url.slice('https://slack.com/api/'.length).split('?')[0];
  let body = {};
  if (typeof init.body === 'string' && init.body) {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = Object.fromEntries(new URLSearchParams(init.body).entries());
    }
  }
  record({ url, method, httpMethod: init.method || 'GET', body });
  if (method === 'chat.postMessage' && failPost) {
    return new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (method === 'chat.postMessage') {
    return new Response(
      JSON.stringify({
        ok: true,
        channel: body.channel || 'C12345CTRL',
        ts: '1700000009.000900',
        message: {
          ts: '1700000009.000900',
          thread_ts: body.thread_ts || '',
          text: body.text || '',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
`;

function runFakeGhHandler(args, state, io) {
  function pickFields(obj, rawFields) {
    if (!rawFields) return obj;
    const out = {};
    for (const field of String(rawFields).split(',').map((s) => s.trim()).filter(Boolean)) {
      out[field] = obj[field];
    }
    return out;
  }
  function emitApi(status, data, includeHeaders) {
    const body = JSON.stringify(data);
    if (includeHeaders) {
      io.writeStdout(`HTTP/2.0 ${status} Status\nContent-Type: application/json; charset=utf-8\n\n${body}`);
    } else {
      io.writeStdout(`${body}\n`);
    }
    return status >= 400 ? 1 : 0;
  }
  function flagValue(name) {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : '';
  }
  function flagValues(name) {
    const out = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]);
    }
    return out;
  }
  function toRestIssue(issue) {
    return {
      number: issue.number,
      title: issue.title || '',
      body: issue.body || '',
      state: String(issue.state || 'open').toLowerCase(),
      labels: (issue.labels || []).map((l) => (typeof l === 'string' ? { name: l } : l)),
      user: { login: issue.author?.login || 'worker-bot' },
      html_url: issue.url || (`https://github.com/${state.repo}/issues/${issue.number}`),
      sub_issues_summary: issue.sub_issues_summary || { total: (issue.sub_issues || []).length },
    };
  }
  function toGraphqlIssue(issue) {
    return {
      number: issue.number,
      title: issue.title || '',
      body: issue.body || '',
      state: String(issue.state || 'open').toUpperCase(),
      labels: (issue.labels || []).map((l) => (typeof l === 'string' ? { name: l } : l)),
      author: { login: issue.author?.login || 'worker-bot' },
      url: issue.url || (`https://github.com/${state.repo}/issues/${issue.number}`),
    };
  }
  function toRestReview(r) {
    return {
      id: r.id,
      state: r.state,
      body: r.body || '',
      commit_id: r.commit_id || r.commit?.oid || '',
      submitted_at: r.submitted_at || r.submittedAt || '2026-12-31T01:00:00Z',
      user: { login: r.user?.login || r.author?.login || 'judge-bot' },
    };
  }
  function toGraphqlPr(pr) {
    return {
      number: pr.number,
      title: pr.title || '',
      body: pr.body || '',
      state: String(pr.state || 'OPEN').toUpperCase(),
      isDraft: Boolean(pr.isDraft),
      mergeable: pr.mergeable ?? 'MERGEABLE',
      mergeStateStatus: pr.mergeStateStatus ?? 'CLEAN',
      headRefOid: pr.headRefOid,
      headRefName: pr.headRefName || (`work/pr-${pr.number}`),
      baseRefName: pr.baseRefName || 'main',
      author: { login: pr.author?.login || 'worker-bot' },
      statusCheckRollup: pr.statusCheckRollup,
      reviews: (pr.reviews || []).map((r) => ({
        id: r.id,
        state: r.state,
        body: r.body || '',
        commit: { oid: r.commit?.oid || r.commit_id || '' },
        submittedAt: r.submittedAt || r.submitted_at || '2026-12-31T01:00:00Z',
        author: { login: r.author?.login || r.user?.login || 'judge-bot' },
      })),
      files: (pr.files || []).map((f) => ({ path: f.filename || f.path || '' })),
      mergeCommit: pr.mergeCommit || null,
      url: pr.url || (`https://github.com/${state.repo}/pull/${pr.number}`),
      labels: (pr.labels || []).map((l) => (typeof l === 'string' ? { name: l } : l)),
    };
  }

  if (args[0] === '--version') {
    io.writeStdout('gh version 2.65.0\n');
    return 0;
  }
  if (args[0] === 'auth' && args[1] === 'token') {
    io.log('auth_token');
    io.writeStdout('fake-gh-cli-token-not-real\n');
    return 0;
  }
  if (args[0] === 'auth' && args[1] === 'status') {
    io.log('auth_status');
    io.writeStdout('Logged in to github.com as judge-bot\n');
    return 0;
  }
  if (args[0] === 'api') {
    const includeHeaders = args.includes('-i') || args.includes('--include');
    const method = (flagValue('-X') || flagValue('--method') || 'GET').toUpperCase();
    const endpoint = args.find((a) => a.startsWith('/repos/') || a === '/user' || a === 'user') || '';
    const urlObj = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, 'https://api.github.com');
    const pathname = urlObj.pathname;
    const page = Number(urlObj.searchParams.get('page') || '1');
    if (method !== 'GET') {
      const labelMatch = pathname.match(/\/issues\/(\d+)\/labels$/);
      if (labelMatch) {
        io.log('issue_edit', { number: Number(labelMatch[1]), method, endpoint });
        if (state.failIssueEdit) {
          io.writeStderr('simulated issue label API failure\n');
          return 1;
        }
        return emitApi(200, [], includeHeaders);
      }
      const issuePatch = pathname.match(/\/issues\/(\d+)$/);
      if (issuePatch) {
        const num = Number(issuePatch[1]);
        io.log('issue_close', { number: num, method, endpoint });
        if (state.failIssueClose) {
          io.writeStderr('simulated issue close API failure\n');
          return 1;
        }
        if (state.issues[String(num)]) state.issues[String(num)].state = 'closed';
        io.saveState();
        return emitApi(200, toRestIssue(state.issues[String(num)] || { number: num, state: 'closed' }), includeHeaders);
      }
      io.log('api_write', { method, endpoint });
      return emitApi(200, { ok: true }, includeHeaders);
    }
    io.log('api_read', { endpoint });
    if (pathname === '/user') return emitApi(200, { login: 'judge-bot' }, includeHeaders);
    const blockedMatch = pathname.match(/\/issues\/(\d+)\/dependencies\/blocked_by$/);
    if (blockedMatch) {
      const num = blockedMatch[1];
      if (state.blockedByStatus && state.blockedByStatus >= 400) {
        return emitApi(state.blockedByStatus, { message: 'Forbidden' }, includeHeaders);
      }
      const items = page === 1 ? (state.blockedByByIssue?.[num] || []) : [];
      return emitApi(200, items, includeHeaders);
    }
    const subMatch = pathname.match(/\/issues\/(\d+)\/sub_issues$/);
    if (subMatch) {
      const issue = state.issues[subMatch[1]];
      return emitApi(200, page === 1 ? (issue?.sub_issues || []) : [], includeHeaders);
    }
    const reviewsMatch = pathname.match(/\/pulls\/(\d+)\/reviews$/);
    if (reviewsMatch) {
      const pr = state.prs.find((p) => String(p.number) === reviewsMatch[1]);
      return emitApi(200, page === 1 ? (pr?.reviews || []).map(toRestReview) : [], includeHeaders);
    }
    const filesMatch = pathname.match(/\/pulls\/(\d+)\/files$/);
    if (filesMatch) {
      const pr = state.prs.find((p) => String(p.number) === filesMatch[1]);
      const files = pr?.files || [];
      if (page === 1) return emitApi(200, files, includeHeaders);
      return emitApi(200, [], includeHeaders);
    }
    const prMatch = pathname.match(/\/pulls\/(\d+)$/);
    if (prMatch) {
      const pr = state.prs.find((p) => String(p.number) === prMatch[1]);
      if (!pr) return emitApi(404, { message: 'Not Found' }, includeHeaders);
      return emitApi(200, { ...pr, user: { login: pr.author?.login || 'worker-bot' }, head: { sha: pr.headRefOid } }, includeHeaders);
    }
    if (pathname.endsWith('/pulls')) {
      const perPage = Math.max(1, Number(urlObj.searchParams.get('per_page') || '30'));
      const stateParam = String(urlObj.searchParams.get('state') || 'open').toLowerCase();
      const filtered = stateParam === 'closed'
        ? state.prs.filter((p) => ['MERGED', 'CLOSED'].includes(String(p.state || '').toUpperCase()))
        : state.prs.filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN');
      const start = (page - 1) * perPage;
      const slice = filtered.slice(start, start + perPage).map((p) => ({
        ...p,
        state: stateParam === 'closed' ? 'closed' : 'open',
        merged_at: p.merged_at || (String(p.state || '').toUpperCase() === 'MERGED' ? '2027-01-02T00:00:00Z' : null),
        merge_commit_sha: p.mergeCommit?.oid || p.merge_commit_sha || '',
        user: { login: p.author?.login || 'worker-bot' },
        head: { ref: p.headRefName || (`work/pr-${p.number}`), sha: p.headRefOid },
        base: { ref: p.baseRefName || 'main' },
        html_url: p.url || (`https://github.com/${state.repo}/pull/${p.number}`),
      }));
      return emitApi(200, slice, includeHeaders);
    }
    if (pathname.endsWith('/issues')) {
      const openIssues = Object.values(state.issues || {})
        .filter((it) => String(it?.state || 'open').toLowerCase() === 'open')
        .map(toRestIssue);
      return emitApi(200, page === 1 ? openIssues : [], includeHeaders);
    }
    const issueMatch = pathname.match(/\/issues\/(\d+)$/);
    if (issueMatch) {
      const num = issueMatch[1];
      if (state.failIssueApiNumbers?.includes(Number(num))) {
        return emitApi(500, { message: 'Simulated GitHub issue API failure' }, includeHeaders);
      }
      const issue = state.issues[num];
      if (!issue) return emitApi(404, { message: 'Not Found' }, includeHeaders);
      return emitApi(200, toRestIssue(issue), includeHeaders);
    }
    return emitApi(404, { message: `Unhandled fake gh api endpoint: ${endpoint}` }, includeHeaders);
  }
  if (args[0] === 'pr' && args[1] === 'list') {
    io.log('pr_list');
    const limit = Number(flagValue('--limit') || '30');
    const open = state.prs
      .filter((p) => String(p.state || 'OPEN').toUpperCase() === 'OPEN')
      .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 30)
      .map(toGraphqlPr);
    const fields = flagValue('--json');
    io.writeStdout(`${JSON.stringify(open.map((p) => pickFields(p, fields)))}\n`);
    return 0;
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const num = Number(args[2]);
    io.log('pr_view', { number: num });
    const basePr = state.prs.find((p) => p.number === num);
    if (!basePr) {
      io.writeStderr(`PR #${num} not found\n`);
      return 1;
    }
    const override = state.prViewOverrides?.[String(num)] || null;
    const pr = override ? { ...basePr, ...override } : basePr;
    io.writeStdout(`${JSON.stringify(pickFields(toGraphqlPr(pr), flagValue('--json')))}\n`);
    return 0;
  }
  if (args[0] === 'pr' && args[1] === 'merge') {
    const num = Number(args[2]);
    const matchSha = flagValue('--match-head-commit');
    const hasSquash = args.includes('--squash');
    io.log('pr_merge', { number: num, matchSha, hasSquash });
    const pr = state.prs.find((p) => p.number === num);
    if (!pr) return 1;
    pr.state = 'MERGED';
    pr.mergeCommit = { oid: state.mergedSha };
    if (state.dirtyRepoFileOnMerge) {
      io.appendFile(state.dirtyRepoFileOnMerge, ' ');
    }
    if (state.createUntrackedFileOnMerge) {
      io.writeFile(state.createUntrackedFileOnMerge, 'untracked note created mid-merge\n');
    }
    if (state.autoCloseOnMerge && /closes\s+#(\d+)/i.test(pr.body || '')) {
      const m = (pr.body || '').match(/closes\s+#(\d+)/i);
      const linked = state.issues[m[1]];
      if (linked) linked.state = 'closed';
    }
    io.saveState();
    return 0;
  }
  if (args[0] === 'issue' && args[1] === 'view') {
    const num = Number(args[2]);
    io.log('issue_view', { number: num });
    if (state.failIssueApiNumbers?.includes(num)) {
      io.writeStderr('Simulated GitHub issue view failure\n');
      return 1;
    }
    const issue = state.issues[String(num)];
    if (!issue) {
      io.writeStderr(`Issue #${num} not found\n`);
      return 1;
    }
    io.writeStdout(`${JSON.stringify(pickFields(toGraphqlIssue(issue), flagValue('--json')))}\n`);
    return 0;
  }
  if (args[0] === 'issue' && args[1] === 'edit') {
    const num = Number(args[2]);
    const addLabels = flagValues('--add-label').flatMap((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
    const removeLabels = flagValues('--remove-label').flatMap((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
    io.log('issue_edit', { number: num, addLabels, removeLabels });
    if (state.failIssueEdit || (Array.isArray(state.failIssueEditNumbers) && state.failIssueEditNumbers.includes(num))) {
      io.writeStderr('simulated gh issue edit failure\n');
      return 1;
    }
    const issue = state.issues[String(num)];
    if (issue) {
      const set = new Set((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
      for (const r of removeLabels) set.delete(r);
      for (const a of addLabels) set.add(a);
      issue.labels = [...set];
      io.saveState();
    }
    return 0;
  }
  if (args[0] === 'issue' && args[1] === 'close') {
    const num = Number(args[2]);
    io.log('issue_close', { number: num });
    if (state.failIssueClose) {
      io.writeStderr('simulated gh issue close failure\n');
      return 1;
    }
    const issue = state.issues[String(num)];
    if (issue) {
      issue.state = 'closed';
      io.saveState();
    }
    return 0;
  }
  if (args[0] === 'issue' && args[1] === 'comment') {
    io.log('issue_comment', { number: Number(args[2]) });
    return 0;
  }
  io.log('unhandled');
  io.writeStderr(`Unhandled fake gh args: ${JSON.stringify(args)}\n`);
  return 2;
}

const FAKE_GH_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const stateFile = process.env.FAKE_GH_STATE_FILE;
const logFile = process.env.FAKE_GH_LOG_FILE;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

${runFakeGhHandler.toString()}

const exitCode = runFakeGhHandler(args, state, {
  log: (kind, extra = {}) => fs.appendFileSync(logFile, JSON.stringify({ kind, args, ...extra }) + '\\n'),
  saveState: () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)),
  writeStdout: (s) => process.stdout.write(s),
  writeStderr: (s) => process.stderr.write(s),
  appendFile: (p, text) => fs.appendFileSync(p, text),
  writeFile: (p, text) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  },
});
process.exit(exitCode);
`;

function gitExec(cwd, args, env = process.env) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function makeGreenScenario(overrides = {}) {
  const issue10 = {
    number: 10,
    title: 'Slice 10',
    body: 'Spec-Rev: r1\n\nDetails.',
    state: 'open',
    labels: ['stage:merge-queue', 'rc:judge', 'P2'],
    author: { login: 'worker-bot' },
  };
  const parent9 = {
    number: 9,
    title: 'Parent tracking issue',
    body: 'Spec-Rev: r1\n\n> **状态：跟踪态**\n\n| 子单 | 状态 |\n| --- | --- |\n| #10 | open |\n',
    state: 'open',
    labels: ['enhancement', 'P2'],
    author: { login: 'yuec' },
  };
  const pr20 = {
    number: 20,
    title: 'feat: demo (#10)',
    body: 'Spec-Rev: r1\n\nCloses #10\n',
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    headRefOid: HEAD_SHA,
    headRefName: 'work/issue-10',
    baseRefName: 'main',
    author: { login: 'worker-bot' },
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'ci',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        startedAt: '2026-12-31T00:00:00Z',
        completedAt: '2026-12-31T00:05:00Z',
      },
    ],
    reviews: [
      {
        id: 101,
        state: 'APPROVED',
        body: `LGTM\n<!-- factory:judge {"verdict":"pass","issue":10,"commit":"${HEAD_SHA}","specRev":"r1"} -->`,
        commit_id: HEAD_SHA,
        commit: { oid: HEAD_SHA },
        submittedAt: '2026-12-31T01:00:00Z',
        submitted_at: '2026-12-31T01:00:00Z',
        author: { login: 'judge-bot' },
        user: { login: 'judge-bot' },
      },
    ],
    files: [{ filename: 'docs/note.md', status: 'modified' }],
    mergeCommit: null,
  };
  return {
    repo: REPO_SLUG,
    mergedSha: SQUASH_SHA,
    autoCloseOnMerge: false,
    blockedByStatus: 200,
    blockedByByIssue: { '10': [] },
    failIssueEdit: false,
    failIssueClose: false,
    failIssueApiNumbers: [],
    issues: { '9': parent9, '10': issue10 },
    prs: [pr20],
    ...overrides,
  };
}

const TEMPLATE_CACHE = { full: null, tiny: null };

test.after(() => {
  for (const key of ['full', 'tiny']) {
    const entry = TEMPLATE_CACHE[key];
    if (entry?.root) {
      fs.rmSync(entry.root, { recursive: true, force: true });
    }
    TEMPLATE_CACHE[key] = null;
  }
});

function ensureRepoTemplate(kind) {
  if (TEMPLATE_CACHE[kind]) return TEMPLATE_CACHE[kind];
  const tplRoot = fs.mkdtempSync(path.join(os.tmpdir(), `gtd-mq-tpl-${kind}-`));
  const originBare = path.join(tplRoot, 'origin.git');
  const primaryRepo = path.join(tplRoot, 'repo');
  const originRemoteUrl = `https://github.com/${REPO_SLUG}.git`;
  const gitEnv = {
    ...process.env,
    HOME: tplRoot,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  fs.writeFileSync(
    path.join(tplRoot, '.gitconfig'),
    `[user]\n  name = Test\n  email = test@example.com\n[url "file://${originBare}"]\n  insteadOf = ${originRemoteUrl}\n`
  );
  gitExec(tplRoot, ['init', '--bare', '-b', 'main', originBare], gitEnv);
  fs.mkdirSync(primaryRepo, { recursive: true });
  gitExec(primaryRepo, ['init', '-b', 'main'], gitEnv);

  if (kind === 'full') {
    for (const rel of ['package.json', 'package-lock.json', 'README.md', 'plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'bin', 'rules', 'skills', 'sidecars', 'adapters', 'scripts', 'src/shared', 'src/cli', 'src/control', 'src/client', 'src/sidecar', 'src/server']) {
      fs.cpSync(path.join(PROJECT_ROOT, rel), path.join(primaryRepo, rel), { recursive: true });
    }
    fs.mkdirSync(path.join(primaryRepo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(primaryRepo, 'dist', 'app.html'), '<html><body>v1</body></html>');
    fs.mkdirSync(path.join(primaryRepo, 'src', 'server'), { recursive: true });
    const smokeTools = ['open_task_dispatch', 'window_handshake', 'ui_get_state', 'ui_action', 'ui_channel_action'];
    fs.writeFileSync(
      path.join(primaryRepo, 'src', 'server', 'mcp-server.mjs'),
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const tools = ${JSON.stringify(smokeTools)}.map((name) => ({ name, inputSchema: { type: 'object' } }));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'stub', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
  }
});
`
    );
  } else {
    fs.mkdirSync(path.join(primaryRepo, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(primaryRepo, 'src', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(primaryRepo, 'package.json'), JSON.stringify({ name: 'github-task-dispatch', version: '0.0.0-test', type: 'module' }, null, 2));
    fs.writeFileSync(path.join(primaryRepo, 'plugin.json'), JSON.stringify({ name: 'github-task-dispatch', version: '0.0.0-test' }, null, 2));
    fs.writeFileSync(path.join(primaryRepo, 'README.md'), '# test\n');
    fs.writeFileSync(path.join(primaryRepo, 'scripts', 'install-local.mjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(primaryRepo, 'src', 'shared', '.gitkeep'), '');
  }

  gitExec(primaryRepo, ['add', '.'], gitEnv);
  gitExec(primaryRepo, ['commit', '-m', 'chore: seed'], gitEnv);
  gitExec(primaryRepo, ['remote', 'add', 'origin', originRemoteUrl], gitEnv);
  gitExec(primaryRepo, ['push', '-u', 'origin', 'main'], gitEnv);
  const initialHead = gitExec(primaryRepo, ['rev-parse', 'HEAD'], gitEnv);
  TEMPLATE_CACHE[kind] = { root: tplRoot, originBare, primaryRepo, initialHead };
  return TEMPLATE_CACHE[kind];
}

function createIsolatedEnv(t, { pkgName = 'github-task-dispatch', repoSlug = REPO_SLUG, slackBound = true, anchored = true, anchoredIssueNumber = 10, configureRepoLocalPath = true, failBuild = false, useFullTemplate = false, withWorktree = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mq-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const tmpHome = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const binDir = path.join(root, 'bin');
  const originBare = path.join(root, 'origin.git');
  const primaryRepo = path.join(root, 'repo');
  const worktreeDir = path.join(root, 'linked-wt');
  const seedClone = path.join(root, 'seed-clone');
  const stateFile = path.join(root, 'gh-state.json');
  const ghLogFile = path.join(root, 'gh-log.jsonl');
  const npmLogFile = path.join(root, 'npm-log.jsonl');
  const slackLogFile = path.join(root, 'slack-log.jsonl');
  const fetchStubFile = path.join(root, 'fetch-stub.mjs');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(ghLogFile, '');
  fs.writeFileSync(npmLogFile, '');
  fs.writeFileSync(slackLogFile, '');
  fs.writeFileSync(fetchStubFile, FETCH_STUB);

  // Two installed hosts + one missing host (deepseek-harness must be skipped cleanly).
  const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'github-task-dispatch');
  const codexDir = path.join(tmpHome, '.github-task-dispatch', 'installs', 'codex');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const fakeGhBin = path.join(binDir, 'gh');
  fs.writeFileSync(fakeGhBin, FAKE_GH_SCRIPT, { mode: 0o755 });
  const codexStub = path.join(binDir, 'codex-stub.cjs');
  fs.writeFileSync(codexStub, CODEX_STUB, { mode: 0o755 });
  const dshStub = path.join(binDir, 'dsh-stub.sh');
  fs.writeFileSync(dshStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const npmStub = path.join(binDir, 'npm');
  fs.writeFileSync(
    npmStub,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.FAKE_NPM_LOG_FILE) {
  fs.appendFileSync(process.env.FAKE_NPM_LOG_FILE, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
}
if (args[0] === 'run' && args[1] === 'build') {
  if (process.env.FAKE_FAIL_BUILD === '1') {
    process.stderr.write('simulated build failure\\n');
    process.exit(1);
  }
  fs.mkdirSync(path.join(process.cwd(), 'dist'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), 'dist', 'app.html'), '<html><body>built</body></html>');
  process.exit(0);
}
const nm = path.join(process.cwd(), 'node_modules');
if (!fs.existsSync(nm)) {
  fs.symlinkSync(${JSON.stringify(path.join(PROJECT_ROOT, 'node_modules'))}, nm);
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  // Copy isolated bare origin + primary main checkout from lazy template (no hardlinks) with per-instance insteadOf.
  const gitEnv = { ...process.env, HOME: tmpHome, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const originRemoteUrl = `https://github.com/${repoSlug}.git`;
  fs.writeFileSync(
    path.join(tmpHome, '.gitconfig'),
    `[user]\n  name = Test\n  email = test@example.com\n[url "file://${originBare}"]\n  insteadOf = ${originRemoteUrl}\n`
  );
  const tpl = ensureRepoTemplate(useFullTemplate ? 'full' : 'tiny');
  fs.cpSync(tpl.originBare, originBare, { recursive: true });
  fs.cpSync(tpl.primaryRepo, primaryRepo, { recursive: true });

  let initialHead = tpl.initialHead;
  if (repoSlug !== REPO_SLUG) {
    gitExec(primaryRepo, ['remote', 'set-url', 'origin', originRemoteUrl], gitEnv);
  }
  if (pkgName !== 'github-task-dispatch') {
    const repoPkg = JSON.parse(fs.readFileSync(path.join(primaryRepo, 'package.json'), 'utf8'));
    repoPkg.name = pkgName;
    fs.writeFileSync(path.join(primaryRepo, 'package.json'), JSON.stringify(repoPkg, null, 2));
    gitExec(primaryRepo, ['add', 'package.json'], gitEnv);
    gitExec(primaryRepo, ['commit', '-m', 'chore: customize pkg'], gitEnv);
    gitExec(primaryRepo, ['push', '-f', 'origin', 'main'], gitEnv);
    initialHead = gitExec(primaryRepo, ['rev-parse', 'HEAD'], gitEnv);
  }
  if (withWorktree) {
    gitExec(primaryRepo, ['worktree', 'add', '-b', 'work/issue-99', worktreeDir, 'main'], gitEnv);
  }

  // Untracked factory/ file inside primary main must be tolerated.
  fs.mkdirSync(path.join(primaryRepo, 'factory', 'playbooks'), { recursive: true });
  fs.writeFileSync(path.join(primaryRepo, 'factory', 'playbooks', 'control.md'), '# local\n');

  let advanceSeq = 0;
  const advanceOrigin = () => {
    advanceSeq += 1;
    if (!fs.existsSync(seedClone)) {
      gitExec(root, ['clone', originBare, seedClone], gitEnv);
    } else {
      gitExec(seedClone, ['pull', '--ff-only', 'origin', 'main'], gitEnv);
    }
    fs.writeFileSync(path.join(seedClone, 'README.md'), `merged update ${advanceSeq}\n`);
    gitExec(seedClone, ['add', 'README.md'], gitEnv);
    gitExec(seedClone, ['commit', '-m', `feat: squash merged ${advanceSeq}`], gitEnv);
    gitExec(seedClone, ['push', 'origin', 'main'], gitEnv);
    return gitExec(seedClone, ['rev-parse', 'HEAD'], gitEnv);
  };

  // Seed config, secrets, and DB anchor.
  const cfg = createDefaultConfig();
  cfg.githubAccounts = [
    { id: 'worker-acct', label: 'Worker', source: 'gh-cli', host: 'github.com', login: 'worker-bot', enabled: true },
    { id: 'judge-acct', label: 'Judge', source: 'gh-cli', host: 'github.com', login: 'judge-bot', enabled: true },
  ];
  const scopeKey = `github.com|default|${repoSlug}`;
  cfg.repos = [
    {
      id: `repo:${repoSlug}`,
      repo: repoSlug,
      scopeKey,
      gitHost: 'github.com',
      accountId: 'default',
      ...(configureRepoLocalPath ? { localPath: primaryRepo } : {}),
      enabled: true,
    },
  ];
  cfg.channelAccounts = slackBound ? [{ id: 'slack-acct', provider: 'slack', label: 'Test Bot', enabled: true }] : [];
  cfg.subscriptions = [
    { id: JUDGE_SUB_ID, repo: repoSlug, scopeKey, role: 'judge', name: 'Judge', githubAccountId: 'judge-acct', enabled: true },
    {
      id: CONTROL_SUB_ID,
      repo: repoSlug,
      scopeKey,
      role: 'control',
      name: 'Control',
      enabled: true,
      ...(slackBound ? { humanChannel: { enabled: true, provider: 'slack', accountId: 'slack-acct', channelId: SLACK_CHANNEL_ID } } : {}),
    },
  ];
  saveConfig(cfg, path.join(dataDir, 'config.json'));
  if (slackBound) {
    setChannelSecret('slack-acct', { botToken: 'xoxb-fake-test-token-for-e2e' }, path.join(dataDir, 'channel-secrets.json'));
  }
  const dbPath = path.join(dataDir, 'dispatch.db');
  const db = new DispatchDb(dbPath);
  try {
    if (slackBound && anchored) {
      db.upsertTaskChannelThread({ scopeKey, repo: repoSlug, number: anchoredIssueNumber, subscriptionId: CONTROL_SUB_ID, provider: 'slack', channelId: SLACK_CHANNEL_ID, threadId: SLACK_THREAD_TS });
    }
  } finally {
    db.close();
  }

  const baseEnv = {
    ...process.env,
    HOME: tmpHome,
    GITHUB_TASK_DISPATCH_HOME: tmpHome,
    GITHUB_TASK_DISPATCH_DATA_DIR: dataDir,
    GITHUB_TASK_DISPATCH_GH_BIN: fakeGhBin,
    GITHUB_TASK_DISPATCH_CODEX_BIN: codexStub,
    GITHUB_TASK_DISPATCH_DSH_BIN: dshStub,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_GH_STATE_FILE: stateFile,
    FAKE_GH_LOG_FILE: ghLogFile,
    FAKE_NPM_LOG_FILE: npmLogFile,
    FAKE_SLACK_LOG_FILE: slackLogFile,
    ...(failBuild ? { FAKE_FAIL_BUILD: '1' } : {}),
  };
  delete baseEnv.GITHUB_TASK_DISPATCH_INSTALL_DIR;
  delete baseEnv.ANTIGRAVITY_PROJECT_ID;

  const readJsonl = (file) =>
    fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

  const runMergeQueue = (cliArgs, scenario, extraEnv = {}) => {
    fs.writeFileSync(stateFile, JSON.stringify(scenario, null, 2));
    fs.writeFileSync(ghLogFile, '');
    fs.writeFileSync(npmLogFile, '');
    fs.writeFileSync(slackLogFile, '');
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        ['--import', pathToFileURL(fetchStubFile).href, BIN_PATH, ...cliArgs],
        {
          cwd: primaryRepo,
          env: { ...baseEnv, ...extraEnv },
          encoding: 'utf8',
          maxBuffer: 25 * 1024 * 1024,
        },
        (err, stdout = '', stderr = '') => {
          if (err && err.code === 'ENOENT') {
            reject(err);
            return;
          }
          let parsed = null;
          try {
            parsed = JSON.parse(String(stdout || '').trim());
          } catch {
            parsed = null;
          }
          const status = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve({
            status,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            data: parsed,
            ghLogs: readJsonl(ghLogFile),
            npmLogs: readJsonl(npmLogFile),
            slackLogs: readJsonl(slackLogFile),
          });
        }
      );
    });
  };

  const runMergeQueueInProcess = async (cliArgs, scenario) => {
    const parsed = parseArgs(cliArgs);
    assert.equal(parsed.positionals[0], 'merge-queue');
    assert.equal(parsed.positionals[1], 'run');
    assert.equal(parsed.flags.sync, false, 'runMergeQueueInProcess is strictly limited to --no-sync --no-notify');
    assert.equal(parsed.flags.notify, false, 'runMergeQueueInProcess is strictly limited to --no-sync --no-notify');

    const state = JSON.parse(JSON.stringify(scenario));
    const ghLogs = [];
    const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    saveState();

    const execFn = async (_bin, args) => {
      let stdout = '';
      let stderr = '';
      const exitCode = runFakeGhHandler(args, state, {
        log: (kind, extra = {}) => ghLogs.push({ kind, args, ...extra }),
        saveState,
        writeStdout: (s) => { stdout += s; },
        writeStderr: (s) => { stderr += s; },
        appendFile: (p, text) => fs.appendFileSync(p, text),
        writeFile: (p, text) => {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, text);
        },
      });
      if (exitCode !== 0) {
        throw Object.assign(new Error(stderr.trim() || `fake gh exited with code ${exitCode}`), {
          code: exitCode,
          status: exitCode,
          stdout,
          stderr,
        });
      }
      return { stdout, stderr };
    };

    const runDb = new DispatchDb(dbPath);
    try {
      const res = await runMergeQueueCliCommand({
        db: runDb,
        cfg,
        flags: parsed.flags,
        extraPos: parsed.positionals.slice(2),
        cwd: primaryRepo,
        env: baseEnv,
        execFn,
        secretsPath: path.join(dataDir, 'github-secrets.json'),
      });
      return {
        status: res.exitCode,
        stdout: JSON.stringify(res.data),
        stderr: '',
        data: res.data,
        ghLogs,
        npmLogs: [],
        slackLogs: [],
      };
    } finally {
      runDb.close();
    }
  };

  return { root, tmpHome, dataDir, dbPath, stateFile, agyDir, codexDir, primaryRepo, worktreeDir, initialHead, advanceOrigin, runMergeQueue, runMergeQueueInProcess, gitEnv };
}

test('CLI registration, flags, help, line budgets, and Slice 3 doc contracts are wired', () => {
  assert.equal(CLI_COMMANDS.length, 57);
  assert.equal(CLI_COMMANDS.includes('merge-queue run'), true);
  assert.equal(BOOLEAN_FLAGS.has('sync'), true);
  assert.equal(BOOLEAN_FLAGS.has('notify'), true);
  assert.equal(BOOLEAN_FLAGS.has('no-sync'), false);
  assert.equal(BOOLEAN_FLAGS.has('no-notify'), false);

  const parsedNo = parseArgs(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify', '--parent', '9']);
  assert.equal(parsedNo.flags.sync, false);
  assert.equal(parsedNo.flags.notify, false);
  assert.equal(parsedNo.flags.parent, '9');
  const parsedEq = parseArgs(['merge-queue', 'run', '--sync=false', '--notify=false']);
  assert.equal(parsedEq.flags.sync, false);
  assert.equal(parsedEq.flags.notify, false);

  assert.match(COMMAND_HELP.root, /merge-queue run/);
  assert.match(COMMAND_HELP['merge-queue'] || '', /merge-queue run/);

  const mqCliPath = path.join(PROJECT_ROOT, 'src', 'cli', 'merge-queue.mjs');
  assert.equal(fs.existsSync(mqCliPath), true, 'Expected src/cli/merge-queue.mjs to exist');
  const mqCliText = fs.readFileSync(mqCliPath, 'utf8');
  assert.ok(mqCliText.replace(/\r?\n$/, '').split(/\r?\n/).length <= 800, 'src/cli/merge-queue.mjs must be <= 800 lines');
  assert.equal(mqCliText.includes('\u00b7'), false);

  const helpText = fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'cli', 'help.mjs'), 'utf8');
  assert.ok(helpText.replace(/\r?\n$/, '').split(/\r?\n/).length <= 400, 'src/cli/help.mjs must be <= 400 lines');
  assert.equal(helpText.includes('\u00b7'), false);

  const skillText = fs.readFileSync(path.join(PROJECT_ROOT, 'skills', 'dispatch-tasks', 'SKILL.md'), 'utf8');
  assert.equal(skillText.includes('`merge-queue run`'), true);
  assert.match(skillText, /fail-closed/i);

  const rulesText = fs.readFileSync(path.join(PROJECT_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const controlMd = buildFactoryScaffoldFiles(REPO_SLUG, { authLogin: 'octo', cliCommand: 'node /opt/gtd/bin/dispatch.mjs' })
    .find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  for (const [label, text] of [['rules/AGENTS.md', rulesText], ['renderControlPlaybook', controlMd]]) {
    assert.match(text, /merge-queue run/, `${label} must mention merge-queue run`);
    assert.match(text, /factory sync-playbooks --apply/, `${label} must remind maintainers to sync playbooks`);
    assert.match(text, /control\.md/, `${label} must reference control.md`);
    assert.match(text, /judge\.md/, `${label} must reference judge.md`);
    assert.match(text, /factory:judge/, `${label} must document legacy PR factory:judge fail-closed handling`);
    assert.equal(text.includes('\u00b7'), false);
  }
});

test.describe('Merge Queue CLI E2E', { concurrency: 3 }, () => {
test('E2E positive: full merge-queue run merges, re-reads mergedSha, labels done, closes parent, syncs 2 hosts, and notifies Slack thread', async (t) => {
  const ctx = createIsolatedEnv(t, { useFullTemplate: true });
  const newOriginSha = ctx.advanceOrigin();
  const res = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9'],
    makeGreenScenario({ mergedSha: newOriginSha })
  );

  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}: ${res.stdout}\n${res.stderr}`);
  assert.equal(res.data?.ok, true);
  assert.equal(res.data?.mergedSha, newOriginSha);
  assert.notEqual(res.data?.mergedSha, HEAD_SHA);

  const mergeIdx = res.ghLogs.findIndex((e) => e.kind === 'pr_merge');
  const reReadIdx = res.ghLogs.findIndex((e, i) => i > mergeIdx && e.kind === 'pr_view');
  assert.ok(mergeIdx >= 0, 'Expected gh pr merge invocation');
  assert.equal(res.ghLogs[mergeIdx].hasSquash, true);
  assert.equal(res.ghLogs[mergeIdx].matchSha, HEAD_SHA);
  assert.ok(reReadIdx > mergeIdx, 'Expected gh pr view after merge to read real mergedSha');

  const labelEdit = res.ghLogs.find((e) => e.kind === 'issue_edit' && e.number === 10);
  assert.ok(labelEdit, 'Expected issue #10 label update');
  assert.equal(labelEdit.addLabels.includes('stage:done'), true);
  assert.equal(labelEdit.removeLabels.includes('stage:merge-queue'), true);
  assert.equal(labelEdit.removeLabels.some((l) => l.startsWith('rc:')), true);

  assert.ok(res.ghLogs.some((e) => e.kind === 'issue_close' && e.number === 9), 'Expected parent #9 close');
  assert.ok(res.npmLogs.some((e) => e.args[0] === 'run' && e.args[1] === 'build'), 'Expected npm run build');
  assert.equal(gitExec(ctx.primaryRepo, ['rev-parse', 'HEAD'], ctx.gitEnv), newOriginSha);
  assert.equal(fs.existsSync(path.join(ctx.primaryRepo, 'factory', 'playbooks', 'control.md')), true);
  assert.equal(fs.existsSync(path.join(ctx.agyDir, 'dist', 'app.html')), true);
  assert.equal(fs.existsSync(path.join(ctx.codexDir, 'dist', 'app.html')), true);
  assert.equal(fs.existsSync(path.join(ctx.tmpHome, '.github-task-dispatch', 'installs', 'deepseek-harness')), false);

  const postCall = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(postCall, 'Expected Slack chat.postMessage receipt');
  assert.equal(postCall.body.channel, SLACK_CHANNEL_ID);
  assert.equal(postCall.body.thread_ts, SLACK_THREAD_TS);
  assert.equal(postCall.body.text.includes(newOriginSha), true);
  assert.match(postCall.body.text, /antigravity/i);
  assert.match(postCall.body.text, /codex/i);
  assert.match(postCall.body.text, /重启|reload|restart/i);
  const blocks = Array.isArray(postCall.body.blocks) ? postCall.body.blocks : [];
  assert.equal(blocks.some((b) => b?.type === 'actions'), false, 'Receipt must use noDecision (no action buttons)');
});

test('E2E positive: --dry-run executes zero write ops, keeps DB KV unchanged, and --no-sync --no-notify skips sync and Slack', async (t) => {
  const ctx = createIsolatedEnv(t, { configureRepoLocalPath: false, useFullTemplate: true });
  const readAllKv = () => {
    const db = new DispatchDb(ctx.dbPath);
    try {
      return {
        rows: db.conn.prepare('SELECT key, value_json FROM kv_store ORDER BY key').all(),
        repoLocalPaths: db.getKv('repo_local_paths', null),
      };
    } finally {
      db.close();
    }
  };
  const kvBefore = readAllKv();
  assert.equal(kvBefore.repoLocalPaths, null);

  const dryRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--dry-run'],
    makeGreenScenario()
  );
  assert.equal(dryRes.status, 0, `dry-run failed: ${dryRes.stdout}\n${dryRes.stderr}`);
  assert.equal(dryRes.data?.ok, true);
  assert.equal(dryRes.data?.dryRun, true);
  assert.equal(dryRes.data?.syncPlan?.localPath, fs.realpathSync(ctx.primaryRepo));
  assert.deepEqual(readAllKv(), kvBefore, 'dry-run must not mutate local SQLite KV (including repo_local_paths)');
  assert.equal(dryRes.ghLogs.filter((e) => ['pr_merge', 'issue_edit', 'issue_close', 'issue_comment', 'api_write'].includes(e.kind)).length, 0);
  assert.equal(dryRes.npmLogs.length, 0);
  assert.equal(dryRes.slackLogs.length, 0);
  assert.equal(fs.existsSync(path.join(ctx.agyDir, 'dist', 'app.html')), false);

  const skipRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'],
    makeGreenScenario(),
    { FAKE_SLACK_FAIL_POST: '1', FAKE_FAIL_BUILD: '1' }
  );
  assert.equal(skipRes.status, 0, `no-sync no-notify failed: ${skipRes.stdout}\n${skipRes.stderr}`);
  assert.equal(skipRes.data?.ok, true);
  assert.equal(skipRes.data?.mergedSha, SQUASH_SHA);
  assert.equal(skipRes.npmLogs.length, 0);
  assert.equal(skipRes.slackLogs.length, 0);
  assert.equal(gitExec(ctx.primaryRepo, ['rev-parse', 'HEAD'], ctx.gitEnv), ctx.initialHead);
});

test('E2E negative: pre-merge gates fail closed with exact code and zero merge writes', async (t) => {
  const ctx = createIsolatedEnv(t);
  const base = makeGreenScenario;
  const cases = [
    ['no PR', 'PR_NOT_FOUND', base({ prs: [] })],
    ['multiple PRs', 'PR_AMBIGUOUS', base({ prs: [base().prs[0], { ...base().prs[0], number: 21 }] })],
    ['HEAD !== Judge SHA', 'JUDGE_COMMIT_MISMATCH', (() => { const s = base(); s.prs[0].headRefOid = STALE_SHA; return s; })()],
    ['missing factory:judge marker', 'MISSING_JUDGE_VERDICT', (() => { const s = base(); s.prs[0].reviews[0].body = 'LGTM'; return s; })()],
    ['CI failed', 'CI_CHECKS_FAILED', (() => { const s = base(); s.prs[0].statusCheckRollup[0].conclusion = 'FAILURE'; return s; })()],
    ['high-risk file', 'HIGH_RISK_FILES_DETECTED', (() => { const s = base(); s.prs[0].files = [{ filename: 'src/shared/github-accounts.mjs' }]; return s; })()],
    ['blocking label', 'ISSUE_BLOCKED_BY_LABEL', (() => { const s = base(); s.issues['10'].labels.push('stage:human-gate'); return s; })()],
    ['open blocked_by', 'ISSUE_HAS_OPEN_BLOCKERS', base({ blockedByByIssue: { '10': [{ number: 5, state: 'open', labels: [] }] } })],
    ['degraded blocked_by', 'BLOCKED_BY_DEGRADED', base({ blockedByStatus: 403 })],
    ['Spec-Rev mismatch', 'SPEC_REV_MISMATCH', (() => { const s = base(); s.prs[0].body = 'Spec-Rev: r2\n\nCloses #10\n'; return s; })()],
  ];
  for (const [label, expectedCode, scenario] of cases) {
    const res = await ctx.runMergeQueueInProcess(['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'], scenario);
    assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status} (${res.stdout})`);
    assert.equal(res.data?.ok, false, `${label}: expected ok=false`);
    assert.equal(res.data?.code, expectedCode, `${label}: expected ${expectedCode}, got ${res.data?.code}`);
    assert.equal(res.ghLogs.some((e) => e.kind === 'pr_merge'), false, `${label}: must not merge`);
  }
});

test('E2E negative: post-merge label, sync, and notify failures return partial=true with mergedSha and failedStep', async (t) => {
  const ctxLabel = createIsolatedEnv(t);
  const labelRes = await ctxLabel.runMergeQueueInProcess(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'],
    makeGreenScenario({ failIssueEdit: true })
  );
  assert.equal(labelRes.status, 1);
  assert.equal(labelRes.data?.ok, false);
  assert.equal(labelRes.data?.partial, true);
  assert.equal(labelRes.data?.mergedSha, SQUASH_SHA);
  assert.equal(labelRes.data?.failedStep, 'label');

  const ctxSync = createIsolatedEnv(t, { failBuild: true, useFullTemplate: true });
  const syncSha = ctxSync.advanceOrigin();
  const syncRes = await ctxSync.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
    makeGreenScenario({ mergedSha: syncSha })
  );
  assert.equal(syncRes.status, 1);
  assert.equal(syncRes.data?.ok, false);
  assert.equal(syncRes.data?.code, 'SYNC_INSTALL_FAILED');
  assert.equal(syncRes.data?.partial, true);
  assert.equal(syncRes.data?.mergedSha, syncSha);
  assert.equal(syncRes.data?.failedStep, 'sync');
  assert.equal(syncRes.npmLogs.some((e) => e.args[0] === 'run' && e.args[1] === 'build'), true);
  assert.match(String(syncRes.data?.error || ''), /simulated build failure/);

  const ctxNotify = createIsolatedEnv(t, { useFullTemplate: true });
  const notifySha = ctxNotify.advanceOrigin();
  const notifyRes = await ctxNotify.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    makeGreenScenario({ mergedSha: notifySha }),
    { FAKE_SLACK_FAIL_POST: '1' }
  );
  assert.equal(notifyRes.status, 1);
  assert.equal(notifyRes.data?.ok, false);
  assert.equal(notifyRes.data?.partial, true);
  assert.equal(notifyRes.data?.mergedSha, notifySha);
  assert.equal(notifyRes.data?.failedStep, 'notify');
});

test('E2E negative: non-plugin repo, linked worktree, and dirty tracked tree fail closed without installing', async (t) => {
  const nonPlugin = createIsolatedEnv(t, { pkgName: 'some-other-app', repoSlug: OTHER_REPO_SLUG });
  const npRes = await nonPlugin.runMergeQueue(
    ['merge-queue', 'run', '--repo', OTHER_REPO_SLUG, '--number', '10', '--no-notify'],
    makeGreenScenario({ repo: OTHER_REPO_SLUG })
  );
  assert.equal(npRes.status, 1);
  assert.equal(npRes.data?.ok, false);
  assert.equal(fs.existsSync(path.join(nonPlugin.agyDir, 'dist', 'app.html')), false);

  const ctxWt = createIsolatedEnv(t, { withWorktree: true });
  const wtRes = await ctxWt.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--local-path', ctxWt.worktreeDir, '--no-notify'],
    makeGreenScenario()
  );
  assert.equal(wtRes.status, 1);
  assert.equal(wtRes.data?.ok, false);
  assert.equal(wtRes.data?.code, 'LINKED_WORKTREE_FORBIDDEN');
  assert.equal(fs.existsSync(path.join(ctxWt.agyDir, 'dist', 'app.html')), false);

  const ctxDirty = createIsolatedEnv(t);
  fs.writeFileSync(path.join(ctxDirty.primaryRepo, 'README.md'), 'dirty tracked change\n');
  const dirtyRes = await ctxDirty.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-notify'],
    makeGreenScenario()
  );
  assert.equal(dirtyRes.status, 1);
  assert.equal(dirtyRes.data?.ok, false);
  assert.equal(dirtyRes.data?.code, 'DIRTY_WORKING_TREE');
  assert.equal(fs.existsSync(path.join(ctxDirty.agyDir, 'dist', 'app.html')), false);
});

test('E2E boundary: missing Slack binding/anchor sets notifySkipped and open/failing parent sets parentCloseSkipped with exit 0', async (t) => {
  const noSlack = createIsolatedEnv(t, { slackBound: false });
  const noSlackRes = await noSlack.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync'],
    makeGreenScenario()
  );
  assert.equal(noSlackRes.status, 0, noSlackRes.stdout + noSlackRes.stderr);
  assert.equal(noSlackRes.data?.ok, true);
  assert.equal(noSlackRes.data?.notifySkipped, true);
  assert.equal(noSlackRes.slackLogs.length, 0);

  const noAnchor = createIsolatedEnv(t, { slackBound: true, anchored: false });
  const noAnchorRes = await noAnchor.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync'],
    makeGreenScenario()
  );
  assert.equal(noAnchorRes.status, 0, noAnchorRes.stdout + noAnchorRes.stderr);
  assert.equal(noAnchorRes.data?.ok, true);
  assert.equal(noAnchorRes.data?.notifySkipped, true);
  assert.equal(noAnchorRes.slackLogs.length, 0);

  const openChild = makeGreenScenario();
  openChild.issues['9'].body = 'Spec-Rev: r1\n\n> **状态：跟踪态**\n\n| 子单 | 状态 |\n| --- | --- |\n| #10 | open |\n| #11 | open |\n';
  openChild.issues['11'] = { number: 11, title: 'Sibling', body: '', state: 'open', labels: ['stage:work'] };
  const openParentRes = await noSlack.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    openChild
  );
  assert.equal(openParentRes.status, 0, openParentRes.stdout + openParentRes.stderr);
  assert.equal(openParentRes.data?.ok, true);
  assert.ok(openParentRes.data?.parentCloseSkipped, 'Expected parentCloseSkipped when sibling #11 is open');
  assert.equal(openParentRes.ghLogs.some((e) => e.kind === 'issue_close' && e.number === 9), false);

  const apiFail = makeGreenScenario({ failIssueApiNumbers: [11] });
  apiFail.issues['9'].body = 'Spec-Rev: r1\n\n> **状态：跟踪态**\n\n| 子单 | 状态 |\n| --- | --- |\n| #10 | open |\n| #11 | open |\n';
  const apiFailRes = await noSlack.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    apiFail
  );
  assert.equal(apiFailRes.status, 0, apiFailRes.stdout + apiFailRes.stderr);
  assert.equal(apiFailRes.data?.ok, true);
  assert.ok(apiFailRes.data?.parentCloseSkipped, 'Expected parentCloseSkipped on child API failure');
  assert.equal(apiFailRes.ghLogs.some((e) => e.kind === 'issue_close' && e.number === 9), false);
});

test('E2E negative regression: >200 PR pagination ambiguity, non-main base branch, and PR detail issue mismatch block before merge or label', async (t) => {
  const ctx = createIsolatedEnv(t);

  // 1) 201 open PRs where #1 and #201 both link issue #10
  const basePr = makeGreenScenario().prs[0];
  const prs201 = [{ ...basePr, number: 1, title: 'feat: first (#10)', body: 'Spec-Rev: r1\n\nCloses #10\n' }];
  for (let n = 2; n <= 200; n += 1) {
    prs201.push({ ...basePr, number: n, title: `feat: filler #${n}`, body: `Spec-Rev: r1\n\nCloses #${1000 + n}\n` });
  }
  prs201.push({ ...basePr, number: 201, title: 'feat: duplicate (#10)', body: 'Spec-Rev: r1\n\nCloses #10\n' });
  const ambigRes = await ctx.runMergeQueueInProcess(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'],
    makeGreenScenario({ prs: prs201 })
  );
  assert.equal(ambigRes.status, 1);
  assert.equal(ambigRes.data?.code, 'PR_AMBIGUOUS');
  assert.equal(ambigRes.ghLogs.some((e) => ['pr_merge', 'issue_edit'].includes(e.kind)), false);

  // 2) PR targeting non-main base branch ("release")
  const nonMain = makeGreenScenario();
  nonMain.prs[0].baseRefName = 'release';
  const nonMainRes = await ctx.runMergeQueueInProcess(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'],
    nonMain
  );
  assert.equal(nonMainRes.status, 1);
  assert.equal(nonMainRes.data?.code, 'PR_BASE_NOT_MAIN');
  assert.equal(nonMainRes.ghLogs.some((e) => ['pr_merge', 'issue_edit'].includes(e.kind)), false);

  // 3) PR list says Closes #10, but PR view detail says Closes #11 (title has no issue number, same HEAD)
  const detailMismatch = makeGreenScenario({
    prViewOverrides: {
      '20': {
        title: 'feat: detail changed without issue number',
        body: 'Spec-Rev: r1\n\nCloses #11\n',
      },
    },
  });
  detailMismatch.prs[0].title = 'feat: list title';
  const mismatchRes = await ctx.runMergeQueueInProcess(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync', '--no-notify'],
    detailMismatch
  );
  assert.equal(mismatchRes.status, 1);
  assert.equal(mismatchRes.data?.code, 'PR_DETAIL_ISSUE_MISMATCH');
  assert.equal(mismatchRes.ghLogs.some((e) => ['pr_merge', 'issue_edit'].includes(e.kind)), false);
});

test('E2E negative regression: sync stops before build/install when HEAD lacks mergedSha or tracked plugin.json is dirtied during merge', async (t) => {
  // 1) origin/main did not advance yet -> pull succeeds as up-to-date, HEAD lacks mergedSha
  const ctxStale = createIsolatedEnv(t, { useFullTemplate: true });
  const staleRes = await ctxStale.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    makeGreenScenario({ mergedSha: SQUASH_SHA })
  );
  assert.equal(staleRes.status, 1);
  assert.equal(staleRes.data?.ok, false);
  assert.equal(staleRes.data?.partial, true);
  assert.equal(staleRes.data?.mergedSha, SQUASH_SHA);
  assert.equal(staleRes.data?.failedStep, 'sync');
  assert.equal(staleRes.data?.syncErrorCode, 'HEAD_MISSING_MERGED_SHA');
  assert.equal(staleRes.npmLogs.length, 0);
  assert.equal(staleRes.slackLogs.length, 0);
  assert.equal(fs.existsSync(path.join(ctxStale.agyDir, 'dist', 'app.html')), false);

  // 2) merge mutates tracked plugin.json -> pre-pull verification catches dirty working tree before build/install
  const ctxDirtyMerge = createIsolatedEnv(t, { useFullTemplate: true });
  const newOriginSha = ctxDirtyMerge.advanceOrigin();
  const dirtyPluginRes = await ctxDirtyMerge.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    makeGreenScenario({
      mergedSha: newOriginSha,
      dirtyRepoFileOnMerge: path.join(ctxDirtyMerge.primaryRepo, 'plugin.json'),
    })
  );
  assert.equal(dirtyPluginRes.status, 1);
  assert.equal(dirtyPluginRes.data?.ok, false);
  assert.equal(dirtyPluginRes.data?.partial, true);
  assert.equal(dirtyPluginRes.data?.mergedSha, newOriginSha);
  assert.equal(dirtyPluginRes.data?.failedStep, 'sync');
  assert.equal(dirtyPluginRes.data?.syncErrorCode, 'DIRTY_WORKING_TREE');
  assert.equal(dirtyPluginRes.npmLogs.length, 0);
  assert.equal(dirtyPluginRes.slackLogs.length, 0);
  assert.equal(fs.existsSync(path.join(ctxDirtyMerge.agyDir, 'dist', 'app.html')), false);
});

test('E2E boundary regression: parent close enforces child membership, parent blocking labels, close-before-label ordering, and ignores non-child tables', async (t) => {
  const ctx = createIsolatedEnv(t, { slackBound: false });

  // 1) Parent #9 only tracks closed #11 (not #10) -> must skip closing #9
  const mismatchParent = makeGreenScenario();
  mismatchParent.issues['9'].body = 'Spec-Rev: r1\n\n> **状态：跟踪态**\n\n| 子单 | 状态 |\n| --- | --- |\n| #11 | closed |\n';
  mismatchParent.issues['11'] = { number: 11, title: 'Other', body: '', state: 'closed', labels: ['stage:done'] };
  const mismatchRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    mismatchParent
  );
  assert.equal(mismatchRes.status, 0);
  assert.equal(mismatchRes.data?.parentClosed, false);
  assert.equal(mismatchRes.data?.parentCloseSkipped, true);
  assert.equal(mismatchRes.data?.parentCloseReason, 'PARENT_CHILD_MISMATCH');
  assert.equal(mismatchRes.ghLogs.some((e) => e.kind === 'issue_close' && e.number === 9), false);

  // 2) Parent #9 carries blocking labels 叫停 + stage:human-gate -> must not edit labels or close #9
  const blockedParent = makeGreenScenario();
  blockedParent.issues['9'].labels.push('叫停', 'stage:human-gate');
  const blockedRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    blockedParent
  );
  assert.equal(blockedRes.status, 0);
  assert.equal(blockedRes.data?.parentClosed, false);
  assert.equal(blockedRes.data?.parentCloseSkipped, true);
  assert.equal(blockedRes.data?.parentCloseReason, 'PARENT_BLOCKED_BY_LABEL');
  assert.equal(blockedRes.ghLogs.some((e) => (e.kind === 'issue_close' || e.kind === 'issue_edit') && e.number === 9), false);

  // 3) gh issue close #9 fails -> must not leave stage:done or strip parent labels
  const closeFailRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    makeGreenScenario({ failIssueClose: true })
  );
  assert.equal(closeFailRes.status, 0);
  assert.equal(closeFailRes.data?.parentClosed, false);
  assert.equal(closeFailRes.data?.parentCloseSkipped, true);
  assert.equal(closeFailRes.data?.parentCloseReason, 'PARENT_CLOSE_FAILED');
  assert.equal(closeFailRes.ghLogs.some((e) => e.kind === 'issue_edit' && e.number === 9), false);
  const persistedAfterFail = JSON.parse(fs.readFileSync(ctx.stateFile, 'utf8'));
  assert.equal(persistedAfterFail.issues['9'].state, 'open');
  assert.equal(persistedAfterFail.issues['9'].labels.includes('stage:done'), false);

  // 4) Unrelated "关联单" table referencing non-existent #99 must be ignored, allowing valid parent #9 close
  const unrelatedTable = makeGreenScenario({ failIssueApiNumbers: [99] });
  unrelatedTable.issues['9'].body = [
    'Spec-Rev: r1',
    '',
    '> **状态：跟踪态**',
    '',
    '| 子单 | 状态 |',
    '| --- | --- |',
    '| #10 | open |',
    '',
    '| 关联单 | 说明 |',
    '| --- | --- |',
    '| #99 | external reference |',
  ].join('\n');
  const unrelatedRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    unrelatedTable
  );
  assert.equal(unrelatedRes.status, 0, unrelatedRes.stdout + unrelatedRes.stderr);
  assert.equal(unrelatedRes.data?.parentClosed, true);
  assert.equal(unrelatedRes.data?.parentCloseSkipped, false);
  assert.equal(unrelatedRes.ghLogs.some((e) => e.kind === 'issue_close' && e.number === 9), true);
});

test('E2E boundary regression: Slack receipt ignores quoted/unrelated issue anchors and sets notifySkipped=true', async (t) => {
  const ctx = createIsolatedEnv(t, { slackBound: true, anchored: true, anchoredIssueNumber: 11 });
  const scenario = makeGreenScenario();
  scenario.prs[0].body = 'Spec-Rev: r1\n\n> Closes #11\n\nCloses #10\n';

  const res = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--no-sync'],
    scenario
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.data?.ok, true);
  assert.equal(res.data?.notifySkipped, true);
  assert.equal(res.data?.notifySkipReason, 'no_anchored_thread');
  assert.equal(res.slackLogs.length, 0);
});

test('E2E boundary regression: cross-repo sub_issues and cross-repo tracking links never close parent #9', async (t) => {
  const ctx = createIsolatedEnv(t, { slackBound: false });

  // 1) Parent #9 tracks same-repo #10 in table + external other/repo#11 (open) in sub_issues, while same-repo #11 is closed
  const mixedCrossRepo = makeGreenScenario();
  mixedCrossRepo.issues['11'] = { number: 11, title: 'Same-repo closed 11', body: '', state: 'closed', labels: ['stage:done'] };
  mixedCrossRepo.issues['9'].sub_issues_summary = { total: 1 };
  mixedCrossRepo.issues['9'].sub_issues = [
    {
      number: 11,
      state: 'open',
      repository: { full_name: 'other/repo' },
      repository_url: 'https://api.github.com/repos/other/repo',
      html_url: 'https://github.com/other/repo/issues/11',
    },
  ];
  const mixedRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    mixedCrossRepo
  );
  assert.equal(mixedRes.status, 0, mixedRes.stdout + mixedRes.stderr);
  assert.equal(mixedRes.data?.ok, true);
  assert.equal(mixedRes.data?.parentClosed, false);
  assert.equal(mixedRes.data?.parentCloseSkipped, true);
  assert.equal(mixedRes.data?.parentCloseReason, 'CROSS_REPO_CHILD_UNSUPPORTED');
  assert.equal(mixedRes.ghLogs.some((e) => (e.kind === 'issue_close' || e.kind === 'issue_edit') && e.number === 9), false);

  // 2) Parent #9 only tracks external other/repo#10 (sub_issues or cross-repo markdown link), merging same-repo #10 must not close #9
  const onlyExternalSub = makeGreenScenario();
  onlyExternalSub.issues['9'].body = 'Spec-Rev: r1\n\n> **状态：跟踪态**\n';
  onlyExternalSub.issues['9'].sub_issues_summary = { total: 1 };
  onlyExternalSub.issues['9'].sub_issues = [
    {
      number: 10,
      state: 'closed',
      repository_url: 'https://api.github.com/repos/other/repo',
      html_url: 'https://github.com/other/repo/issues/10',
    },
  ];
  const extSubRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    onlyExternalSub
  );
  assert.equal(extSubRes.status, 0, extSubRes.stdout + extSubRes.stderr);
  assert.equal(extSubRes.data?.ok, true);
  assert.equal(extSubRes.data?.parentClosed, false);
  assert.equal(extSubRes.data?.parentCloseSkipped, true);
  assert.equal(extSubRes.data?.parentCloseReason, 'CROSS_REPO_CHILD_UNSUPPORTED');
  assert.equal(extSubRes.ghLogs.some((e) => (e.kind === 'issue_close' || e.kind === 'issue_edit') && e.number === 9), false);

  const onlyExternalTable = makeGreenScenario();
  onlyExternalTable.issues['9'].body = 'Spec-Rev: r1\n\n> **状态：跟踪态**\n\n| 子单 | 状态 |\n| --- | --- |\n| [#10](https://github.com/other/repo/issues/10) | closed |\n';
  const extTableRes = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9', '--no-sync'],
    onlyExternalTable
  );
  assert.equal(extTableRes.status, 0, extTableRes.stdout + extTableRes.stderr);
  assert.equal(extTableRes.data?.ok, true);
  assert.equal(extTableRes.data?.parentClosed, false);
  assert.equal(extTableRes.data?.parentCloseSkipped, true);
  assert.equal(extTableRes.data?.parentCloseReason, 'CROSS_REPO_CHILD_UNSUPPORTED');
  assert.equal(extTableRes.ghLogs.some((e) => (e.kind === 'issue_close' || e.kind === 'issue_edit') && e.number === 9), false);
});

test('E2E negative regression: untracked files outside factory/ fail before merge or during sync without installing', async (t) => {
  // 1) Pre-existing untracked src/shared/extra-note.txt (alongside tolerated factory/) rejects before merge
  const ctxPre = createIsolatedEnv(t);
  const extraPre = path.join(ctxPre.primaryRepo, 'src', 'shared', 'extra-note.txt');
  fs.writeFileSync(extraPre, 'stray untracked note\n');
  const preRes = await ctxPre.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    makeGreenScenario()
  );
  assert.equal(preRes.status, 1);
  assert.equal(preRes.data?.ok, false);
  assert.equal(preRes.data?.code, 'DIRTY_WORKING_TREE');
  assert.equal(preRes.ghLogs.some((e) => e.kind === 'pr_merge'), false);
  assert.equal(preRes.npmLogs.length, 0);
  assert.equal(preRes.slackLogs.length, 0);
  assert.equal(fs.existsSync(path.join(ctxPre.agyDir, 'src', 'shared', 'extra-note.txt')), false);

  // 2) Untracked src/shared/extra-note.txt created mid-run during merge triggers partial sync failure with zero build/install/Slack
  const ctxMid = createIsolatedEnv(t, { useFullTemplate: true });
  const newOriginSha = ctxMid.advanceOrigin();
  const extraMid = path.join(ctxMid.primaryRepo, 'src', 'shared', 'extra-note.txt');
  const midRes = await ctxMid.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10'],
    makeGreenScenario({ mergedSha: newOriginSha, createUntrackedFileOnMerge: extraMid })
  );
  assert.equal(midRes.status, 1);
  assert.equal(midRes.data?.ok, false);
  assert.equal(midRes.data?.partial, true);
  assert.equal(midRes.data?.mergedSha, newOriginSha);
  assert.equal(midRes.data?.failedStep, 'sync');
  assert.equal(midRes.data?.syncErrorCode, 'DIRTY_WORKING_TREE');
  assert.equal(midRes.npmLogs.length, 0);
  assert.equal(midRes.slackLogs.length, 0);
  assert.equal(fs.existsSync(path.join(ctxMid.agyDir, 'src', 'shared', 'extra-note.txt')), false);
  assert.equal(fs.existsSync(path.join(ctxMid.codexDir, 'src', 'shared', 'extra-note.txt')), false);
});

test('E2E origin host regression: mismatched gitHost fails dry-run and run, while same-host SSH/HTTPS succeed', async (t) => {
  // 1) Same owner/repo on different gitHost (ghe.example.com vs github.com) must fail closed in --dry-run and normal run
  const ctxDiffHost = createIsolatedEnv(t, { useFullTemplate: true });
  gitExec(ctxDiffHost.primaryRepo, ['remote', 'set-url', 'origin', `https://ghe.example.com/${REPO_SLUG}.git`], ctxDiffHost.gitEnv);
  const dryDiffRes = await ctxDiffHost.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--local-path', ctxDiffHost.primaryRepo, '--dry-run'],
    makeGreenScenario()
  );
  assert.equal(dryDiffRes.status, 1);
  assert.equal(dryDiffRes.data?.ok, false);
  assert.equal(dryDiffRes.data?.code, 'ORIGIN_HOST_MISMATCH');
  assert.equal(dryDiffRes.ghLogs.some((e) => e.kind === 'pr_merge'), false);

  const runDiffRes = await ctxDiffHost.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--local-path', ctxDiffHost.primaryRepo],
    makeGreenScenario()
  );
  assert.equal(runDiffRes.status, 1);
  assert.equal(runDiffRes.data?.ok, false);
  assert.equal(runDiffRes.data?.code, 'ORIGIN_HOST_MISMATCH');
  assert.equal(runDiffRes.ghLogs.some((e) => e.kind === 'pr_merge'), false);

  // 2) Same-host SSH remote (git@github.com:...) passes --dry-run and full run
  const ctxSsh = createIsolatedEnv(t, { useFullTemplate: true });
  const sshUrl = `git@github.com:${REPO_SLUG}.git`;
  const originBare = path.join(ctxSsh.root, 'origin.git');
  fs.appendFileSync(path.join(ctxSsh.tmpHome, '.gitconfig'), `[url "file://${originBare}"]\n  insteadOf = ${sshUrl}\n`);
  gitExec(ctxSsh.primaryRepo, ['remote', 'set-url', 'origin', sshUrl], ctxSsh.gitEnv);
  const sshDryRes = await ctxSsh.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--local-path', ctxSsh.primaryRepo, '--dry-run'],
    makeGreenScenario()
  );
  assert.equal(sshDryRes.status, 0, sshDryRes.stdout + sshDryRes.stderr);
  assert.equal(sshDryRes.data?.syncPlan?.skipped, false);

  const newOriginSha = ctxSsh.advanceOrigin();
  const sshRunRes = await ctxSsh.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--local-path', ctxSsh.primaryRepo],
    makeGreenScenario({ mergedSha: newOriginSha })
  );
  assert.equal(sshRunRes.status, 0, sshRunRes.stdout + sshRunRes.stderr);
  assert.equal(sshRunRes.data?.ok, true);
  assert.equal(sshRunRes.data?.mergedSha, newOriginSha);
});

test('E2E boundary regression: parent close succeeded but parent label edit failed updates Slack receipt accurately', async (t) => {
  const ctx = createIsolatedEnv(t, { useFullTemplate: true });
  const newOriginSha = ctx.advanceOrigin();
  const res = await ctx.runMergeQueue(
    ['merge-queue', 'run', '--repo', REPO_SLUG, '--number', '10', '--parent', '9'],
    makeGreenScenario({ mergedSha: newOriginSha, failIssueEditNumbers: [9] })
  );

  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.data?.ok, true);
  assert.equal(res.data?.parentClosed, true);
  assert.equal(res.data?.parentLabelUpdated, false);
  assert.ok(String(res.data?.parentLabelUpdateError || '').length > 0, 'Expected parentLabelUpdateError');

  const persisted = JSON.parse(fs.readFileSync(ctx.stateFile, 'utf8'));
  assert.equal(persisted.issues['9'].state, 'closed');
  assert.equal(persisted.issues['9'].labels.includes('stage:done'), false);

  const postCall = res.slackLogs.find((e) => e.method === 'chat.postMessage');
  assert.ok(postCall, 'Expected Slack chat.postMessage receipt');
  assert.equal(postCall.body.text.includes('已汇总关闭并标记 `stage:done`'), false, 'Receipt must not falsely claim stage:done succeeded');
  assert.match(postCall.body.text, /#9/);
  assert.match(postCall.body.text, /stage:done.*失败|失败.*stage:done/);
});
});
