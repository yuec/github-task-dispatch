import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A real child process, using the same stdin/stdout boundary as the CLI.
function fixtureMain() {
  const fs = require('node:fs');
  const readline = require('node:readline');
  const cfg = JSON.parse(fs.readFileSync(__dirname + '/config.json', 'utf8'));
  const log = (row) => fs.appendFileSync(__dirname + '/events.jsonl', JSON.stringify(row) + '\n');
  const send = (row) => process.stdout.write(JSON.stringify(row) + '\n');
  log({
    pid: process.pid, argv: process.argv.slice(2),
    legacy: process.env.GTD_CODEX_APP_SERVER_TOKEN || process.env.GTD_CODEX_APP_SERVER_URL,
    thread: process.env.CODEX_THREAD_ID,
  });
  const mode = cfg.mode;
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    log(msg);
    const { id, method, params } = msg;
    if (!method || method === 'initialized') return;
    const ok = (result) => send({ id, result });
    const fail = (message, code = -32000) => send({ id, error: { code, message: message + ' secret-canary' } });
    const { threadId } = params;
    switch (method) {
      case 'initialize':
        if (mode === 'hang') return;
        if (mode === 'badJSON') return process.stdout.write('secret-canary\n');
        if (mode === 'auth') return fail('401 unauthorized');
        send({ method: 'remoteControl/status/changed', params: {} });
        return ok({ userAgent: 'cli-fixture' });
      case 'thread/list':
        if (mode === 'list_error') return fail('locked');
        return ok({ data: cfg.sessions, nextCursor: null });
      case 'thread/read':
        if (cfg.readNotFound || mode === 'readNotFound') return fail('thread not found', -32600);
        if (cfg.readUnsupported || mode === 'readUnsupported') return fail('method not found', -32601);
        if (cfg.readThread) return ok({ thread: cfg.readThread });
        return ok({ thread: { id: threadId, status: { type: 'idle' } } });
      case 'thread/archive':
        if (cfg.archiveUnsupported || mode === 'archiveUnsupported') return fail('method not found', -32601);
        if (cfg.archiveBusy || mode === 'archiveBusy') return fail('thread has active worker', -32600);
        if (cfg.archiveNotFound || mode === 'archiveNotFound') return fail('thread not found', -32600);
        if (cfg.archiveError || mode === 'archiveError') return fail('internal failure', -32000);
        return ok({});
      case 'thread/delete':
        if (cfg.deleteUnsupported || mode === 'deleteUnsupported') return fail('method not found', -32601);
        if (cfg.deleteBusy || mode === 'deleteBusy') return fail('thread has active worker', -32600);
        if (cfg.deleteNotFound || mode === 'deleteNotFound') return fail('thread not found', -32600);
        if (cfg.deleteError || mode === 'deleteError') return fail('internal failure', -32000);
        return ok({});
      case 'thread/start':
        return ok({ thread: { id: mode === 'badId' ? 'oops' : cfg.id } });
      case 'thread/name/set':
        return mode === 'nameFailure' ? fail('cannot rename') : ok({});
      case 'thread/resume':
        if (mode === 'wrongId') return ok({ thread: { id: cfg.id } });
        if (mode === 'otherBusy') return fail('thread ' + cfg.id + ' already has an active writer');
        if (mode === 'exitEarly') return process.exit(0);
        if (mode === 'busy') return fail('thread ' + threadId + ' already has an active writer');
        return ok({ thread: { id: threadId } });
      case 'thread/queue/list':
        if (cfg.noQueue) return fail('method not found', -32601);
        if (cfg.pagination && !params.cursor) return ok({ data: [], nextCursor: 'page2' });
        return ok({ data: cfg.queue || [], nextCursor: null });
      case 'thread/turns/list':
        if (Array.isArray(cfg.turnsPages)) {
          const idx = params.cursor ? cfg.turnsPages.findIndex((p) => p.cursor === params.cursor) : 0;
          const page = idx >= 0 ? cfg.turnsPages[idx] : { data: [], nextCursor: null };
          if (page.error) return fail(page.error);
          return ok({ data: page.data || [], nextCursor: page.nextCursor ?? null });
        }
        return ok({ data: cfg.turns || [], nextCursor: null });
      case 'thread/queue/add':
        if (cfg.queueExit) return process.exit(0);
        return ok({ queuedSubmission: { id: 'q1', clientUserMessageId: cfg.mismatch ? 'other' : params.clientUserMessageId } });
      case 'turn/start': {
        if (params.model === 'gpt-bad') return fail('429 resource_exhausted');
        if (mode === 'exitLate') return process.exit(0);
        if (mode === 'badAck') return ok({});
        if (mode === 'approval') send({ id: 501, method: 'item/commandExecution/requestApproval', params: {} });
        const turn = { id: 'turn1', status: mode === 'sync' ? 'completed' : 'inProgress' };
        ok({ turn });
        if (mode === 'sync') return;
        if (mode === 'exitAfterStart') return process.exit(0);
        const completed = (tid, id, status) => send({
          method: 'turn/completed', params: { threadId: tid, turn: { id, status } },
        });
        completed('unrelated', turn.id, 'failed');
        completed(threadId, 'unrelated', 'failed');
        setTimeout(() => completed(threadId, turn.id, cfg.terminal || 'completed'), cfg.delay || 0);
        return;
      }
      default:
        return fail('unsupported method', -32601);
    }
  });
}

export function mockCodex(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-codex-stdio-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'codex.cjs');
  const log = path.join(root, 'events.jsonl');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n(' + fixtureMain.toString() + ')();\n', { mode: 0o755 });
  const id = '01a28cfe-0000-7000-8000-000000000001';
  const configure = (cfg) => fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ id, ...cfg }));
  configure(options);
  const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return {
    env: { GITHUB_TASK_DISPATCH_CODEX_BIN: bin }, id, configure,
    get calls() { return events().filter((e) => e.argv); },
    get messages() { return events().filter((e) => !e.argv); },
    requests(method) { return events().filter((e) => e.method === method); },
  };
}
