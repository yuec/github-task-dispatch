import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isQuotaOrCapacityError } from '../cli-runtime.mjs';

export const DEFAULT_TURN_TIMEOUT_MS = 45 * 60_000;

function resolvePositiveMs(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

// One serial JSONL stream per operation. No listening socket, background server,
// polling timer or prompt in argv. The process owns a direct turn until it ends.
export async function withCodexStdio(
  { bin, env, timeoutMs = 30_000, turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS },
  run
) {
  const effectiveTurnTimeoutMs = resolvePositiveMs(turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  const childEnv = { ...env };
  delete childEnv.CODEX_THREAD_ID;
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('GTD_CODEX_APP_SERVER_')) delete childEnv[key];
  }
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stream = lines[Symbol.asyncIterator]();
  let failure;
  let sequence = 0;
  let timer;
  let watching = false;
  const stop = (error) => {
    failure = error;
    lines.close();
  };
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => stop(new Error('Codex 本机请求超时')), ms);
  };
  const close = () => {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => child.kill('SIGKILL'), 1500);
      kill.unref();
      child.once('exit', () => clearTimeout(kill));
    }
  };
  child.on('error', () => stop(new Error('无法启动 Codex CLI，请检查本机安装路径')));
  child.stdin.on('error', () => stop(new Error('Codex 输入已关闭')));
  child.stdout.on('error', () => stop(new Error('Codex 输出已关闭')));
  arm(timeoutMs);

  function write(message) {
    if (failure || !child.stdin.writable) throw failure || new Error('Codex 进程已退出');
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  async function nextMessage() {
    for (;;) {
      const { value, done } = await stream.next();
      if (failure || done) throw failure || new Error('Codex 在返回结果前退出');
      if (!value.trim()) continue;
      let message;
      try {
        message = JSON.parse(value);
      } catch {
        throw new Error('Codex 返回的 JSONL 格式无效');
      }
      if (message.method && message.id != null) {
        // Unattended runs never authorize commands, file changes or permissions.
        write({ id: message.id, error: { code: -32601, message: 'Interactive request requires the desktop' } });
        continue;
      }
      return message;
    }
  }

  async function request(method, params = {}) {
    const id = ++sequence;
    write({ id, method, params });
    for (;;) {
      const message = await nextMessage();
      if (message.id !== id) continue;
      if (message.error) {
        // Do not propagate raw server messages (may include prompts or credentials).
        const text = String(message.error.message || '');
        const rpcCode = Number(message.error.code);
        const unsupported = rpcCode === -32601;
        const notFound = !unsupported && /\b(not found|no rollout|unknown thread|does not exist)\b/i.test(text);
        const busy =
          (method === 'thread/resume' &&
            text.includes(`thread ${params.threadId} already has an active writer`)) ||
          (!notFound &&
            rpcCode === -32600 &&
            (['thread/archive', 'thread/delete'].includes(method) ||
              /\b(active|busy|running|writer|worker|subagent|loaded|in.?progress)\b/i.test(text)));
        const hint = unsupported ? '本机 Codex 不支持该接口'
          : busy
            ? method === 'thread/resume'
              ? '目标对话已由桌面端占用'
              : '目标对话或内部 worker 正在运行'
          : notFound ? '目标对话不存在'
          : isQuotaOrCapacityError(text) ? 'model quota or capacity exceeded'
          : /unauthorized|not logged in|401/i.test(text) ? '请检查 Codex 登录状态'
          : '本机调用失败';
        throw Object.assign(new Error(`Codex ${method}: ${hint}`), {
          rejected: true,
          busy,
          unsupported,
          notFound,
          ...(Number.isFinite(rpcCode) ? { rpcCode } : {}),
        });
      }
      return message.result;
    }
  }

  // Continue draining notifications after turn/start returns without blocking
  // the scheduler. Only a matching terminal event can confirm completion.
  async function waitForTurn(threadId, turnId, overrideTimeoutMs) {
    watching = true;
    arm(resolvePositiveMs(overrideTimeoutMs, effectiveTurnTimeoutMs));
    try {
      for (;;) {
        const { method, params } = await nextMessage();
        if (method === 'turn/completed' && params?.threadId === threadId && params.turn?.id === turnId) {
          return params.turn.status === 'completed' ? 'sent' : 'failed';
        }
      }
    } catch {
      return 'unconfirmed';
    } finally {
      close();
    }
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'github-task-dispatch', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    write({ method: 'initialized', params: {} });
    return await run({ request, waitForTurn });
  } finally {
    if (!watching) close();
  }
}
