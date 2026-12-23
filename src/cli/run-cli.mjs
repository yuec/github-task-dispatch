import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  collectGithubAccountBindings,
  loadConfig,
  normalizeConversationId,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  saveConfig,
  withConfigLockSync,
} from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import {
  buildIsolatedGhEnv,
  buildIsolatedGitEnv,
  discoverLocalGhAccounts,
  extractGithubEnvCredentials,
  redactGithubSecrets,
  registerGithubAccount,
  resolveGithubAccountEnv,
  unregisterGithubAccount,
  verifyGithubAccount,
} from '../shared/github-accounts.mjs';
import { getConfigPath, getGhResolution, getGitResolution } from '../shared/paths.mjs';
import { syncEphemeralDeleteBaseline } from '../shared/orchestrator.mjs';
import {
  detectHostConversationFromEnv,
  ensureSubscriptionLabelsSynced,
  opApplyPreset,
  opBindConversation,
  opChannelList,
  opChannelRead,
  opChannelReadFile,
  opChannelSend,
  opCleanupSessions,
  opConnectRepo,
  opFactoryLabelWorkflowTemplate,
  opIdentifyWindow,
  opImportFactory,
  opInitFactory,
  opListRepos,
  opListTasks,
  opReadTask,
  opReleaseSlot,
  opRemoveRepo,
  opRemoveRole,
  opReplyTask,
  opStatus,
  opSyncLabels,
  opSyncNow,
  opTriggerTask,
  opUpdateConfig,
  opUpsertRepo,
  opUpsertRole,
} from '../shared/operations.mjs';

const execFileAsync = promisify(execFile);

function execWithStdinPassthrough(
  binPath,
  args,
  { cwd, env, stdinText = null, maxBuffer = 25 * 1024 * 1024 } = {}
) {
  return new Promise((resolve, reject) => {
    const usePipeStdin = stdinText !== null && stdinText !== undefined;
    const child = spawn(binPath, args, {
      cwd,
      env,
      stdio: [usePipeStdin ? 'pipe' : 'inherit', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    };
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxBuffer) {
        stdout += chunk.toString('utf8');
      } else {
        child.kill();
        fail(new Error(`stdout maxBuffer (${maxBuffer}) exceeded`));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBuffer) {
        stderr += chunk.toString('utf8');
      } else {
        child.kill();
        fail(new Error(`stderr maxBuffer (${maxBuffer}) exceeded`));
      }
    });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(stderr || `Command exited with code ${code}`);
        err.code = code ?? 1;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });
    if (usePipeStdin && child.stdin) {
      child.stdin.on('error', (err) => {
        if (err?.code !== 'EPIPE') {
          fail(err);
        }
      });
      child.stdin.end(String(stdinText));
    }
  });
}

export const CLI_COMMANDS = Object.freeze([
  'status',
  'sync',
  'config update',
  'window identify',
  'window bind',
  'sessions cleanup',
  'repo list',
  'repo connect',
  'repo add',
  'repo upsert',
  'repo remove',
  'factory import',
  'factory preset',
  'factory init',
  'factory sync-labels',
  'factory label-workflow-template',
  'role upsert',
  'role remove',
  'task list',
  'task read',
  'task trigger',
  'task reply',
  'task release-slot',
  'channel list',
  'channel read',
  'channel send',
  'channel anchor',
  'channel read-file',
  'github account list',
  'github account discover',
  'github account add',
  'github account verify',
  'github account remove',
  'github exec',
]);

const SINGLE_LEVEL_COMMANDS = new Set(['status', 'sync']);

const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'refresh',
  'overwrite',
  'force-full',
  'evaluate-only',
  'replace-existing',
  'stdin',
  'token-stdin',
  'unbind',
  'clear-github-account',
  'clear-project-id',
  'all',
  'sync',
  'force',
  'sync-labels',
  'include-standard',
  'write-scaffold',
  'apply-subscriptions',
  'include-base64',
  'enabled',
  'allow-self-wake-markers',
  'strict-priority-barrier',
  'dispatch-enabled',
  'notify-desktop',
  'match-all-open',
  'unassigned-only',
  'claim-readback',
  'reset-rework',
  'decision',
  'approval',
  'help',
]);

const REPEATABLE_FLAGS = new Set([
  'file',
  'files',
  'option',
  'issues',
  'issue-numbers',
  'labels',
  'fallback-models',
  'all-labels',
  'any-labels',
  'exclude-labels',
  'assignees',
]);

const COMMAND_HELP = {
  root: [
    'GitHub Task Dispatch CLI',
    '',
    'Usage:',
    '  dispatch <command> [subcommand] [flags]',
    '',
    'Commands:',
    '  status [--repo <owner/repo>]                 Check Sidecar, gh auth, occupancies, and channel runtime',
    '  sync [--repo <owner/repo>] [--force-full]    Pull GitHub issues/PRs and evaluate dispatch rules',
    '  config update [flags]                        Update dispatchEnabled, polling intervals, and default models',
    '  window identify [--conversation <id>]        Register current chat window (auto-reads host env)',
    '  window bind --sub <id> [--member <m>]        Bind window or switch role to --mode ephemeral',
    '  sessions cleanup [--repo <r>] [flags]        Archive or delete finished ephemeral sessions',
    '  repo list [--repo <owner/repo>]              List configured repositories and subscriptions',
    '  repo connect --repo <owner/repo>             Smart-connect repo and auto-import factory/config.json',
    '  repo add --repo <owner/repo>                 Add or update repository entry (alias of repo upsert)',
    '  repo upsert --repo <owner/repo>              Add or update repository entry',
    '  repo remove --repo <owner/repo|id>           Remove repository and cached data',
    '  factory import [--local-path <dir>]          Import Factory v3 roles and sync missing labels',
    '  factory preset --repo <r> --preset <p>       Apply zero-invasion preset (simple | factory-v3)',
    '  factory init --repo <owner/repo>             Idempotently sync 23 labels and local factory/ scaffold',
    '  factory sync-labels --repo <r> [flags]       Create missing workflow/role labels (additive only)',
    '  factory label-workflow-template [--path <p>] Render optional GitHub Actions label-sync workflow YAML',
    '  role upsert --json <json> | [flags]          Create or update a role/worker pool subscription',
    '  role remove --sub <subscriptionId>           Delete a role subscription by ID',
    '  task list [--repo <r>] [--stage <s>]         Query cached issues and PRs sorted by priority',
    '  task read --repo <r> --number <n>            Read full issue/PR body, signals, and timeline',
    '  task trigger --repo <r> --number <n>         Manually trigger or --dry-run task dispatch',
    '  task reply --repo <r> --number <n> --body    Post issue/PR comment (supports --dry-run)',
    '  task release-slot [flags]                    Release local Worker occupancy slots (or --reset-rework)',
    '  channel list [--repo <owner/repo>]           List registered channel providers, accounts, and bindings',
    '  channel read --sub <id> [flags]              Read channel or thread messages',
    '  channel send --sub <id> [flags]              Send message, thread reply, decision card, or --file attachments',
    '  channel anchor --sub <id> [flags]            Batch-anchor issues to an existing channel thread',
    '  channel read-file --sub <id> --file-id <id>  Download/read attachment and return localPath',
    '  github account list|discover|add|verify|remove  Manage scoped GitHub identities (gh-cli | token)',
    '  github exec --account <id> -- <gh|git> ...   Execute gh or git under an isolated GitHub identity',
    '',
    'Run "dispatch <command> --help" for command details.',
  ].join('\n'),
  'config': [
    'config commands:',
    '  config update --dispatch-enabled <true|false> --strict-priority-barrier <true|false> --poll-interval <sec> --channel-poll-interval <sec> --default-model <m> --fallback-models <a,b> --notify-desktop <true|false> --occupancy-ttl <min> --ephemeral-session-cleanup <archive|keep|delete>',
  ].join('\n'),
  'window': [
    'window commands:',
    '  window identify [--conversation <id>] [--nonce <token>] [--workspace <path>] [--host <adapter>]',
    '  window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--model <m>] [--fallback-models <a,b>] [--nonce <token>] [--workspace <path>] [--host <adapter>]',
  ].join('\n'),
  'sessions': [
    'sessions commands:',
    '  sessions cleanup [--repo <owner/repo>] [--mode archive|delete] [--dry-run] [--host <adapter>]',
  ].join('\n'),
  'repo': [
    'repo commands:',
    '  repo list [--repo <owner/repo>] [--workspace <path>]',
    '  repo connect --repo <owner/repo> [--local-path <dir>] [--no-sync]',
    '  repo add --repo <owner/repo> [--alias <a>] [--local-path <dir>] [--github-account <id> | --clear-github-account] [--project-id <id> | --clear-project-id]',
    '  repo upsert --repo <owner/repo> [--alias <a>] [--local-path <dir>] [--enabled true|false] [--allow-self-wake-markers true|false] [--strict-priority-barrier true|false] [--github-account <id> | --clear-github-account] [--project-id <id> | --clear-project-id]',
    '  repo remove --repo <owner/repo|id>',
  ].join('\n'),
  'factory': [
    'factory commands:',
    '  factory import [--local-path <dir>] [--repo <owner/repo>] [--no-sync-labels] [--dry-run]',
    '  factory preset --repo <owner/repo> --preset <simple|factory-v3> [--replace-existing]',
    '  factory init --repo <owner/repo> [--local-path <dir>] [--no-sync-labels] [--no-write-scaffold] [--overwrite] [--no-apply-subscriptions] [--replace-existing] [--dry-run]',
    '  factory sync-labels --repo <owner/repo> [--labels <a,b>] [--include-standard] [--dry-run]',
    '  factory label-workflow-template [--path <factory/config.json>]',
  ].join('\n'),
  'role': [
    'role commands:',
    '  role upsert (--json <json> | --stdin) [--repo <owner/repo> --unit <name> --member <id> --github-account <id> | --clear-github-account --assignees <a,b> --unassigned-only ...] [--no-sync-labels]',
    '  role remove --sub <subscriptionId>',
  ].join('\n'),
  'task': [
    'task commands:',
    '  task list [--repo <r>] [--stage <s>] [--priority P0..P3] [--state open|closed] [--kind issue|pr] [--assignee <login>] [--query <q>] [--limit <n>]',
    '  task read --repo <owner/repo> --number <n> [--refresh]',
    '  task trigger --repo <owner/repo> --number <n> [--sub <id>] [--slot <s>] [--dry-run] [--no-force]',
    '  task reply --repo <owner/repo> --number <n> (--body <text> | --body-file <path> | --stdin) [--sub <id>] [--member <m>] [--account <id>] [--dry-run]',
    '  task release-slot [--repo <r>] [--number <n>] [--sub <id>] [--member <m>] [--slot <s>] [--reset-rework]',
  ].join('\n'),
  'channel': [
    'channel commands:',
    '  channel list [--repo <owner/repo>]',
    '  channel read --sub <subscriptionId> [--channel <id>] [--thread <ts>] [--limit <n>] [--no-refresh]',
    '  channel send --sub <subscriptionId> [--text <msg> | --text-file <path> | --stdin] [--file <absPath>...] [--option <text>...] [--decision | --approval] [--channel <id>] [--thread <ts>] [--repo <r>] [--issue <n>] [--issues <n1,n2,...>] [--dry-run]',
    '  channel anchor --sub <subscriptionId> [--channel <id>] --thread <ts> [--repo <owner/repo>] --issues <n1,n2,...> [--dry-run]',
    '  channel read-file --sub <subscriptionId> --file-id <id> [--channel <id>] [--message <ts>] [--refresh] [--no-include-base64]',
  ].join('\n'),
  'github': [
    'github commands:',
    '  github account list',
    '  github account discover [--host <hostname>]',
    '  github account add [--id <id>] [--label <label>] [--source gh-cli|token] [--host <hostname>] [--login <user>] [--token-stdin]',
    '  github account verify (--id <id> | --all)',
    '  github account remove --id <id> [--unbind]',
    '  github exec --account <id> -- <gh|git> <args...>',
  ].join('\n'),
};

function tryParseBoolLiteral(val) {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return undefined;
}

function parseBoolLiteral(val) {
  const parsed = tryParseBoolLiteral(val);
  if (parsed !== undefined) return parsed;
  throw new Error(`Invalid boolean value: ${val}`);
}

function parseArgs(tokens) {
  const flags = {};
  const positionals = [];

  const pushFlag = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else {
      flags[key] = value;
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--') || tok.length <= 2) {
      positionals.push(tok);
      continue;
    }

    const eqIdx = tok.indexOf('=');
    const rawKey = eqIdx >= 0 ? tok.slice(2, eqIdx) : tok.slice(2);
    const explicitVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;

    if (rawKey.startsWith('no-') && explicitVal === undefined) {
      const baseKey = rawKey.slice(3);
      flags[baseKey] = false;
      continue;
    }

    if (BOOLEAN_FLAGS.has(rawKey)) {
      if (explicitVal !== undefined) {
        flags[rawKey] = parseBoolLiteral(explicitVal);
      } else {
        const next = tokens[i + 1];
        const parsedNext = tryParseBoolLiteral(next);
        if (parsedNext !== undefined) {
          flags[rawKey] = parsedNext;
          i += 1;
        } else {
          flags[rawKey] = true;
        }
      }
      continue;
    }

    if (explicitVal !== undefined) {
      pushFlag(rawKey, explicitVal);
    } else {
      if (i + 1 >= tokens.length) {
        throw new Error(`Missing value for --${rawKey}`);
      }
      pushFlag(rawKey, tokens[i + 1]);
      i += 1;
    }
  }

  return { flags, positionals };
}

function getCsvArray(flags, ...keys) {
  const out = [];
  let seen = false;
  for (const key of keys) {
    const v = flags[key];
    if (v === undefined) continue;
    seen = true;
    const arr = Array.isArray(v) ? v : [v];
    for (const item of arr) {
      for (const part of String(item).split(',')) {
        const trimmed = part.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return seen ? out : undefined;
}

function getNumFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined) {
      const n = Number(flags[key]);
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid number for --${key}: ${flags[key]}`);
      }
      return n;
    }
  }
  return undefined;
}

function getStrFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined) {
      return String(flags[key]);
    }
  }
  return undefined;
}

function parseIssueNumbersFlags(flags, { required = false } = {}) {
  const rawParts = [];
  if (flags.issue !== undefined || flags['issue-number'] !== undefined) {
    const single = getStrFlag(flags, 'issue', 'issue-number');
    if (single !== undefined) {
      rawParts.push(single);
    }
  }
  const csvIssues = getCsvArray(flags, 'issues', 'issue-numbers');
  if (csvIssues !== undefined) {
    if (csvIssues.length === 0) {
      throw new Error('Invalid --issues: at least one positive integer is required');
    }
    rawParts.push(...csvIssues);
  }
  const seen = new Set();
  const numbers = [];
  for (const part of rawParts) {
    const clean = String(part ?? '').trim();
    if (!/^\d+$/.test(clean)) {
      throw new Error(`Invalid issue number: ${part}`);
    }
    const num = Number(clean);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new Error(`Invalid issue number: ${part}`);
    }
    if (!seen.has(num)) {
      seen.add(num);
      numbers.push(num);
    }
  }
  if (required && numbers.length === 0) {
    throw new Error('--issues <n1,n2,...> (or --issue <n>) is required');
  }
  return numbers;
}

function getOptionalRepoFlag(flags) {
  if (flags.repo === undefined) return '';
  const raw = String(flags.repo).trim();
  if (!raw) {
    throw new Error('Invalid repository slug: (empty)');
  }
  return raw;
}

function readStdinText(providedStdin) {
  if (providedStdin !== null && providedStdin !== undefined) {
    return String(providedStdin);
  }
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function stripConfig(res) {
  if (!res || typeof res !== 'object') return res;
  const { config: _ignored, ...rest } = res;
  return rest;
}

export async function runCli(
  argv = [],
  { env = process.env, cwd = process.cwd(), stdinText = null, execFn = null, configPath = '', secretsPath = '' } = {}
) {
  const tokens = Array.isArray(argv) ? [...argv] : [];
  if (tokens.length === 0) {
    return { ok: true, exitCode: 0, text: COMMAND_HELP.root, data: null };
  }

  const parsedFirst = parseArgs(tokens);
  const p0 = parsedFirst.positionals[0] || '';
  const p1 = parsedFirst.positionals[1] || '';
  const p2 = parsedFirst.positionals[2] || '';

  if (parsedFirst.flags.help) {
    if (p0 && COMMAND_HELP[p0]) {
      return { ok: true, exitCode: 0, text: COMMAND_HELP[p0], data: null };
    }
    return { ok: true, exitCode: 0, text: COMMAND_HELP.root, data: null };
  }

  if (!p0) {
    throw new Error('No command specified. Run "dispatch --help" for usage.');
  }

  let commandKey = '';
  let restPositionalOffset = 1;
  if (SINGLE_LEVEL_COMMANDS.has(p0)) {
    commandKey = p0;
  } else {
    if (!p1) {
      if (COMMAND_HELP[p0]) {
        return { ok: true, exitCode: 0, text: COMMAND_HELP[p0], data: null };
      }
      throw new Error(`Unknown command "${p0}". Run "dispatch --help" for usage.`);
    }
    if (p0 === 'github' && p1 === 'account') {
      if (!p2) {
        return { ok: true, exitCode: 0, text: COMMAND_HELP.github, data: null };
      }
      commandKey = `${p0} ${p1} ${p2}`;
      restPositionalOffset = 3;
    } else {
      commandKey = `${p0} ${p1}`;
      restPositionalOffset = 2;
    }
  }

  if (!CLI_COMMANDS.includes(commandKey)) {
    throw new Error(`Unknown command "${commandKey}". Run "dispatch --help" for usage.`);
  }

  const { flags } = parsedFirst;
  const extraPos = parsedFirst.positionals.slice(restPositionalOffset);
  const db = getSharedDb();
  const targetConfigPath = configPath || getConfigPath();
  const cfg = loadConfig(targetConfigPath);
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;

  let data;
  switch (commandKey) {
    case 'status': {
      data = await opStatus(db, cfg, {
        currentConversationId:
          getStrFlag(flags, 'conversation', 'conversation-id') ||
          detectHostConversationFromEnv(env).conversationId ||
          '',
        workspacePath: getStrFlag(flags, 'workspace') || '',
        hostPaths: [cwd],
        repo: getOptionalRepoFlag(flags),
        secretsPath,
        ...(execFn ? { execFn } : {}),
      });
      break;
    }

    case 'sync': {
      data = await opSyncNow(db, cfg, {
        repo: getStrFlag(flags, 'repo') || extraPos[0] || '',
        forceFull: Boolean(flags['force-full']),
        evaluateOnly: Boolean(flags['evaluate-only']),
        secretsPath,
        ...(execFn ? { execFn } : {}),
      });
      break;
    }

    case 'config update': {
      const nowMs = Date.now();
      data = opUpdateConfig(cfg, {
        ...(flags['dispatch-enabled'] !== undefined ? { dispatchEnabled: Boolean(flags['dispatch-enabled']) } : {}),
        ...(flags['strict-priority-barrier'] !== undefined
          ? { strictPriorityBarrier: Boolean(flags['strict-priority-barrier']) }
          : {}),
        ...(getNumFlag(flags, 'poll-interval', 'poll-interval-sec') !== undefined
          ? { pollIntervalSec: getNumFlag(flags, 'poll-interval', 'poll-interval-sec') }
          : {}),
        ...(getNumFlag(flags, 'channel-poll-interval', 'channel-poll-interval-sec') !== undefined
          ? {
              channelPollIntervalSec: getNumFlag(
                flags,
                'channel-poll-interval',
                'channel-poll-interval-sec'
              ),
            }
          : {}),
        ...(getStrFlag(flags, 'default-model', 'model') !== undefined
          ? { defaultModel: getStrFlag(flags, 'default-model', 'model') }
          : {}),
        ...(getCsvArray(flags, 'fallback-models', 'default-fallback-models') !== undefined
          ? {
              defaultFallbackModels: getCsvArray(
                flags,
                'fallback-models',
                'default-fallback-models'
              ),
            }
          : {}),
        ...(flags['notify-desktop'] !== undefined ? { notifyDesktop: Boolean(flags['notify-desktop']) } : {}),
        ...(getNumFlag(flags, 'occupancy-ttl', 'default-occupancy-ttl-min') !== undefined
          ? {
              defaultOccupancyTtlMin: getNumFlag(
                flags,
                'occupancy-ttl',
                'default-occupancy-ttl-min'
              ),
            }
          : {}),
        ...(getStrFlag(flags, 'ephemeral-session-cleanup', 'ephemeral-cleanup') !== undefined
          ? {
              ephemeralSessionCleanup: getStrFlag(
                flags,
                'ephemeral-session-cleanup',
                'ephemeral-cleanup'
              ),
            }
          : {}),
      }, { configPath: targetConfigPath, nowMs });
      syncEphemeralDeleteBaseline(db, { ...cfg, ...data }, {
        nowMs,
        cutoffMs: data.ephemeralSessionCleanupUpdatedAt,
        includeCutoffEquality: true,
      });
      break;
    }

    case 'window identify': {
      const explicitConv = getStrFlag(flags, 'conversation', 'conversation-id');
      const detectedEnv = detectHostConversationFromEnv(env);
      let convId = '';
      if (explicitConv !== undefined) {
        convId = normalizeConversationId(explicitConv);
        if (!convId) {
          throw new Error(`Invalid conversationId: ${explicitConv}`);
        }
      } else {
        convId = detectedEnv.conversationId;
      }
      data = await opIdentifyWindow(db, {
        conversationId: convId,
        nonce: getStrFlag(flags, 'nonce') || '',
        workspacePath: getStrFlag(flags, 'workspace') || '',
        hostPaths: [cwd],
        host: getStrFlag(flags, 'host') || detectedEnv.host,
        env,
        configPath: targetConfigPath,
      });
      break;
    }

    case 'window bind': {
      const subscriptionId = getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || extraPos[0] || '';
      if (!subscriptionId) {
        throw new Error('--sub <subscriptionId> is required');
      }
      const windowMode = getStrFlag(flags, 'mode', 'window-mode') || '';
      const explicitConv = getStrFlag(flags, 'conversation', 'conversation-id');
      const detectedEnv = detectHostConversationFromEnv(env);
      let convId = '';
      if (windowMode !== 'ephemeral') {
        if (explicitConv !== undefined) {
          convId = normalizeConversationId(explicitConv);
          if (!convId) {
            throw new Error(`Invalid conversationId: ${explicitConv}`);
          }
        } else {
          convId = detectedEnv.conversationId;
        }
      }
      data = await opBindConversation(db, cfg, {
        subscriptionId,
        memberId: getStrFlag(flags, 'member', 'member-id') || '',
        conversationId: convId,
        windowMode,
        model: getStrFlag(flags, 'model'),
        fallbackModels: getCsvArray(flags, 'fallback-models'),
        nonce: getStrFlag(flags, 'nonce') || '',
        workspacePath: getStrFlag(flags, 'workspace') || '',
        hostPaths: [cwd],
        host: getStrFlag(flags, 'host') || detectedEnv.host,
        env,
        configPath: targetConfigPath,
      });
      break;
    }

    case 'sessions cleanup': {
      data = await opCleanupSessions(db, cfg, {
        repo: getOptionalRepoFlag(flags),
        mode: getStrFlag(flags, 'mode') ?? 'archive',
        dryRun: Boolean(flags['dry-run']),
        host: getStrFlag(flags, 'host') || '',
        env,
        ...(execFn ? { execFn } : {}),
      });
      break;
    }

    case 'repo list': {
      data = await opListRepos(db, cfg, {
        workspacePath: getStrFlag(flags, 'workspace') || '',
        hostPaths: [cwd],
        repo: getOptionalRepoFlag(flags),
      });
      break;
    }

    case 'repo connect': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo> is required');
      data = await opConnectRepo(db, cfg, {
        repo,
        localPath: getStrFlag(flags, 'local-path', 'path') || '',
        sync: flags.sync !== false,
      });
      break;
    }

    case 'repo add':
    case 'repo upsert': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo> is required');
      const explicitGhAcct = getStrFlag(flags, 'github-account');
      const clearGhAcct = Boolean(flags['clear-github-account']);
      if (explicitGhAcct !== undefined && clearGhAcct) {
        throw new Error('Cannot combine --github-account and --clear-github-account');
      }
      const explicitProjectId = getStrFlag(flags, 'project-id', 'host-project-id');
      const clearProjectId = Boolean(flags['clear-project-id']);
      if (explicitProjectId !== undefined && clearProjectId) {
        throw new Error('Cannot combine --project-id and --clear-project-id');
      }
      data = stripConfig(
        opUpsertRepo(
          cfg,
          {
            repo,
            ...(getStrFlag(flags, 'alias') !== undefined ? { alias: getStrFlag(flags, 'alias') } : {}),
            ...(getStrFlag(flags, 'local-path', 'path') !== undefined
              ? { localPath: getStrFlag(flags, 'local-path', 'path') }
              : {}),
            ...(flags.enabled !== undefined ? { enabled: Boolean(flags.enabled) } : {}),
            ...(flags['allow-self-wake-markers'] !== undefined
              ? { allowSelfWakeMarkers: Boolean(flags['allow-self-wake-markers']) }
              : {}),
            ...(flags['strict-priority-barrier'] !== undefined
              ? { strictPriorityBarrier: Boolean(flags['strict-priority-barrier']) }
              : {}),
            ...(clearGhAcct
              ? { githubAccountId: '' }
              : explicitGhAcct !== undefined
                ? { githubAccountId: explicitGhAcct }
                : {}),
            ...(clearProjectId
              ? { hostProjectId: '' }
              : explicitProjectId !== undefined
                ? { hostProjectId: explicitProjectId }
                : {}),
          },
          { db, configPath: targetConfigPath }
        )
      );
      break;
    }

    case 'repo remove': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo|id> is required');
      data = stripConfig(opRemoveRepo(db, cfg, { repo }));
      break;
    }

    case 'factory import': {
      data = await opImportFactory(db, cfg, {
        localPath: getStrFlag(flags, 'local-path', 'path') || '',
        repo: getStrFlag(flags, 'repo') || '',
        dryRun: Boolean(flags['dry-run']),
        syncMissingLabels: flags['sync-labels'] !== false,
        hostPaths: [cwd],
      });
      break;
    }

    case 'factory sync-labels': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo> is required');
      data = await opSyncLabels(db, cfg, {
        repo,
        labels: getCsvArray(flags, 'labels') || [],
        includeStandard: Boolean(flags['include-standard']),
        dryRun: Boolean(flags['dry-run']),
        hostPaths: [cwd],
      });
      break;
    }

    case 'factory label-workflow-template': {
      data = opFactoryLabelWorkflowTemplate({
        factoryConfigPath: getStrFlag(flags, 'path', 'factory-config') || 'factory/config.json',
      });
      break;
    }

    case 'factory preset': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      const preset = getStrFlag(flags, 'preset') || extraPos[1] || '';
      if (!repo || !preset) throw new Error('--repo <owner/repo> and --preset <simple|factory-v3> are required');
      data = stripConfig(
        await opApplyPreset(db, cfg, {
          repo,
          preset,
          replaceExisting: Boolean(flags['replace-existing']),
          hostPaths: [cwd],
        })
      );
      break;
    }

    case 'factory init': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo> is required');
      data = stripConfig(
        await opInitFactory(db, cfg, {
          repo,
          localPath: getStrFlag(flags, 'local-path', 'path') || '',
          syncLabels: flags['sync-labels'] !== false,
          writeScaffold: flags['write-scaffold'] !== false,
          overwrite: Boolean(flags.overwrite),
          applySubscriptions: flags['apply-subscriptions'] !== false,
          replaceExisting: Boolean(flags['replace-existing']),
          dryRun: Boolean(flags['dry-run']),
          hostPaths: [cwd],
        })
      );
      break;
    }

    case 'role upsert': {
      let jsonPayload = {};
      const rawJson = getStrFlag(flags, 'json');
      if (rawJson) {
        jsonPayload = JSON.parse(rawJson);
      } else if (flags.stdin) {
        const raw = readStdinText(stdinText).trim();
        if (!raw) throw new Error('--stdin specified but stdin was empty');
        jsonPayload = JSON.parse(raw);
      }
      const allLabels = getCsvArray(flags, 'all-labels');
      const anyLabels = getCsvArray(flags, 'any-labels');
      const excludeLabels = getCsvArray(flags, 'exclude-labels');
      const assignees = getCsvArray(flags, 'assignees');
      const hasRules =
        allLabels !== undefined ||
        anyLabels !== undefined ||
        excludeLabels !== undefined ||
        assignees !== undefined ||
        flags['unassigned-only'] !== undefined ||
        flags['claim-readback'] !== undefined ||
        flags['match-all-open'] !== undefined;
      const mergedRules = hasRules
        ? {
            ...(jsonPayload.rules || {}),
            ...(allLabels !== undefined ? { allLabels } : {}),
            ...(anyLabels !== undefined ? { anyLabels } : {}),
            ...(excludeLabels !== undefined ? { excludeLabels } : {}),
            ...(assignees !== undefined ? { assignees } : {}),
            ...(flags['unassigned-only'] !== undefined
              ? { unassignedOnly: Boolean(flags['unassigned-only']) }
              : {}),
            ...(flags['claim-readback'] !== undefined
              ? { claimReadback: Boolean(flags['claim-readback']) }
              : {}),
            ...(flags['match-all-open'] !== undefined
              ? { matchAllOpen: Boolean(flags['match-all-open']) }
              : {}),
          }
        : jsonPayload.rules;

      const explicitGhAcct = getStrFlag(flags, 'github-account');
      const clearGhAcct = Boolean(flags['clear-github-account']);
      if (explicitGhAcct !== undefined && clearGhAcct) {
        throw new Error('Cannot combine --github-account and --clear-github-account');
      }
      const targetMember = getStrFlag(flags, 'member', 'member-id') || '';
      const ghAcctPatchValue = clearGhAcct
        ? ''
        : explicitGhAcct !== undefined
          ? explicitGhAcct
          : undefined;

      let poolMembersPatch = jsonPayload.poolMembers;
      if (targetMember && ghAcctPatchValue !== undefined) {
        const subId = getStrFlag(flags, 'id', 'sub', 'subscription-id') || jsonPayload.id || '';
        const existingSub = subId
          ? (cfg.subscriptions || []).find((s) => s.id === String(subId).trim())
          : null;
        const baseMembers = Array.isArray(poolMembersPatch)
          ? poolMembersPatch.map((m) => ({ ...m }))
          : Array.isArray(existingSub?.poolMembers)
            ? existingSub.poolMembers.map((m) => ({ ...m }))
            : [];
        const targetLower = targetMember.toLowerCase();
        const memIdx = baseMembers.findIndex(
          (m) =>
            m &&
            (String(m.memberId || '').toLowerCase() === targetLower ||
              String(m.unit || '').toLowerCase() === targetLower)
        );
        if (memIdx < 0) {
          throw new Error(`Pool member not found: ${targetMember}`);
        }
        baseMembers[memIdx] = {
          ...baseMembers[memIdx],
          githubAccountId: ghAcctPatchValue,
        };
        poolMembersPatch = baseMembers;
      }

      const payload = {
        ...jsonPayload,
        ...(getStrFlag(flags, 'id', 'sub', 'subscription-id') !== undefined
          ? { id: getStrFlag(flags, 'id', 'sub', 'subscription-id') }
          : {}),
        ...(getStrFlag(flags, 'repo') !== undefined ? { repo: getStrFlag(flags, 'repo') } : {}),
        ...(getStrFlag(flags, 'name') !== undefined ? { name: getStrFlag(flags, 'name') } : {}),
        ...(getStrFlag(flags, 'description') !== undefined
          ? { description: getStrFlag(flags, 'description') }
          : {}),
        ...(getStrFlag(flags, 'unit') !== undefined ? { unit: getStrFlag(flags, 'unit') } : {}),
        ...(getStrFlag(flags, 'role') !== undefined ? { role: getStrFlag(flags, 'role') } : {}),
        ...(flags.enabled !== undefined ? { enabled: Boolean(flags.enabled) } : {}),
        ...(getStrFlag(flags, 'route-mode', 'mode') !== undefined
          ? { routeMode: getStrFlag(flags, 'route-mode', 'mode') }
          : {}),
        ...(getStrFlag(flags, 'conversation', 'conversation-id') !== undefined
          ? { conversationId: getStrFlag(flags, 'conversation', 'conversation-id') }
          : {}),
        ...(getNumFlag(flags, 'max-concurrent') !== undefined
          ? { maxConcurrent: getNumFlag(flags, 'max-concurrent') }
          : {}),
        ...(getStrFlag(flags, 'model') !== undefined ? { model: getStrFlag(flags, 'model') } : {}),
        ...(getCsvArray(flags, 'fallback-models') !== undefined
          ? { fallbackModels: getCsvArray(flags, 'fallback-models') }
          : {}),
        ...(getStrFlag(flags, 'playbook', 'playbook-path') !== undefined
          ? { playbookPath: getStrFlag(flags, 'playbook', 'playbook-path') }
          : {}),
        ...(getNumFlag(flags, 'cooldown', 'cooldown-sec') !== undefined
          ? { cooldownSec: getNumFlag(flags, 'cooldown', 'cooldown-sec') }
          : {}),
        ...(!targetMember && ghAcctPatchValue !== undefined ? { githubAccountId: ghAcctPatchValue } : {}),
        ...(poolMembersPatch !== undefined ? { poolMembers: poolMembersPatch } : {}),
        ...(mergedRules !== undefined ? { rules: mergedRules } : {}),
      };
      const upsertRes = opUpsertRole(cfg, payload, { configPath: targetConfigPath });
      data = stripConfig(upsertRes);
      if (flags['sync-labels'] !== false && (flags['sync-labels'] === true || mergedRules !== undefined)) {
        try {
          const syncRes = await ensureSubscriptionLabelsSynced(
            upsertRes.subscription.repo,
            upsertRes.subscription,
            { cfg: upsertRes.config, secretsPath, ...(execFn ? { execFn } : {}) }
          );
          if (!syncRes?.skipped) {
            data.labelSyncResult = syncRes;
          }
        } catch (err) {
          data.labelSyncWarning = String(
            err?.stderr || err?.message || err || 'Auto-sync labels failed'
          ).trim();
        }
      }
      break;
    }

    case 'role remove': {
      const subscriptionId =
        getStrFlag(flags, 'sub', 'subscription', 'subscription-id', 'id') || extraPos[0] || '';
      data = stripConfig(opRemoveRole(db, cfg, { subscriptionId, configPath: targetConfigPath }));
      break;
    }

    case 'task list': {
      data = opListTasks(db, {
        repo: getStrFlag(flags, 'repo') || '',
        stage: getStrFlag(flags, 'stage') || '',
        priority: getStrFlag(flags, 'priority') || '',
        state: getStrFlag(flags, 'state') || 'open',
        kind: getStrFlag(flags, 'kind') || '',
        assignee: getStrFlag(flags, 'assignee') || '',
        query: getStrFlag(flags, 'query') || '',
        limit: getNumFlag(flags, 'limit') || 100,
      });
      break;
    }

    case 'task read': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      const number = getNumFlag(flags, 'number') ?? (extraPos[1] ? Number(extraPos[1]) : undefined);
      data = await opReadTask(db, {
        repo,
        number,
        refresh: Boolean(flags.refresh),
        cfg,
        configPath: targetConfigPath,
        secretsPath,
        ...(execFn ? { execFn } : {}),
      });
      break;
    }

    case 'task trigger': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      const number = getNumFlag(flags, 'number') ?? (extraPos[1] ? Number(extraPos[1]) : undefined);
      if (!repo || !Number.isFinite(number) || number <= 0) {
        throw new Error('--repo <owner/repo> and --number <n> are required');
      }
      data = await opTriggerTask(db, cfg, {
        repo,
        number,
        subscriptionId: getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || '',
        slot: getStrFlag(flags, 'slot') || '',
        dryRun: Boolean(flags['dry-run']),
        force: flags.force !== false,
      });
      break;
    }

    case 'task reply': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      const number = getNumFlag(flags, 'number') ?? (extraPos[1] ? Number(extraPos[1]) : undefined);
      const bodyFile = getStrFlag(flags, 'body-file');
      let body = getStrFlag(flags, 'body') || '';
      if (bodyFile) {
        body = fs.readFileSync(path.resolve(cwd, bodyFile), 'utf8');
      } else if (flags.stdin) {
        body = readStdinText(stdinText);
      }
      data = await opReplyTask(db, {
        repo,
        number,
        body,
        dryRun: Boolean(flags['dry-run']),
        subscriptionId: getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || '',
        memberId: getStrFlag(flags, 'member', 'member-id') || '',
        accountId: getStrFlag(flags, 'account', 'gh-account') || '',
        cfg,
        configPath: targetConfigPath,
        secretsPath,
        ...(execFn ? { execFn } : {}),
      });
      break;
    }

    case 'task release-slot': {
      data = opReleaseSlot(db, {
        repo: getStrFlag(flags, 'repo') || '',
        number: getNumFlag(flags, 'number'),
        subscriptionId: getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || '',
        memberId: getStrFlag(flags, 'member', 'member-id') || '',
        slot: getStrFlag(flags, 'slot') || '',
        resetRework: Boolean(flags['reset-rework']),
        cfg,
      });
      break;
    }

    case 'channel list': {
      data = opChannelList(db, cfg, {
        repo: getOptionalRepoFlag(flags),
      });
      break;
    }

    case 'channel read': {
      const subscriptionId =
        getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || extraPos[0] || '';
      data = await opChannelRead(db, cfg, {
        subscriptionId,
        repo: getOptionalRepoFlag(flags),
        channelId: getStrFlag(flags, 'channel', 'channel-id') || '',
        threadId: getStrFlag(flags, 'thread', 'thread-id') || '',
        limit: getNumFlag(flags, 'limit') || 30,
        refresh: flags.refresh !== false,
      });
      break;
    }

    case 'channel send': {
      const subscriptionId =
        getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || extraPos[0] || '';
      const textFile = getStrFlag(flags, 'text-file');
      let text = getStrFlag(flags, 'text') || '';
      if (textFile) {
        text = fs.readFileSync(path.resolve(cwd, textFile), 'utf8');
      } else if (flags.stdin) {
        text = readStdinText(stdinText);
      }
      const singleFiles = Array.isArray(flags.file) ? flags.file.map(String) : [];
      const csvFiles = getCsvArray(flags, 'files') || [];
      const filePaths = [...singleFiles, ...csvFiles];
      const options = Array.isArray(flags.option) ? flags.option.map(String) : [];
      const explicitRepo = getOptionalRepoFlag(flags);
      const hasIssuesFlag = flags.issues !== undefined || flags['issue-numbers'] !== undefined;
      const issueNumbers = parseIssueNumbersFlags(flags, { required: false });
      const primaryIssue = issueNumbers[0] ?? null;
      const dryRun = Boolean(flags['dry-run']);

      data = await opChannelSend(db, cfg, {
        subscriptionId,
        text,
        filePaths,
        options,
        channelId: getStrFlag(flags, 'channel', 'channel-id') || '',
        threadId: getStrFlag(flags, 'thread', 'thread-id') || '',
        repo: explicitRepo,
        issueNumber: primaryIssue,
        decisionRequest: Boolean(flags.decision || flags.approval),
        dryRun,
      });

      if (issueNumbers.length > 0) {
        if (!dryRun && data?.ok && issueNumbers.length > 1) {
          const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId || '').trim());
          const resolvedRepo =
            data.repo ||
            normalizeRepoSlug(explicitRepo || sub?.repo || '') ||
            String(explicitRepo || sub?.repo || '').trim();
          const anchorThreadId = String(
            data.anchoredThreadId || data.threadId || data.messageId || ''
          ).trim();
          const extraIssues = issueNumbers.slice(1);
          if (resolvedRepo && anchorThreadId && data.channelId && sub) {
            for (const num of extraIssues) {
              db.upsertTaskChannelThread({
                repo: resolvedRepo,
                number: num,
                subscriptionId: sub.id,
                provider: data.provider,
                channelId: data.channelId,
                threadId: anchorThreadId,
              });
            }
          } else if (
            data.pending &&
            !anchorThreadId &&
            resolvedRepo &&
            data.channelId &&
            sub
          ) {
            const fileIds = (Array.isArray(data.attachments) ? data.attachments : [])
              .map((a) => String(a?.id || '').trim())
              .filter(Boolean);
            if (fileIds.length > 0) {
              const existingPending = db.getKv('pending_thread_anchors', []);
              const list = Array.isArray(existingPending) ? [...existingPending] : [];
              for (const num of extraIssues) {
                list.push({
                  repo: resolvedRepo,
                  number: num,
                  subscriptionId: sub.id,
                  provider: data.provider,
                  channelId: data.channelId,
                  fileIds,
                  createdAt: Date.now(),
                });
              }
              db.setKv('pending_thread_anchors', list.slice(-100));
            }
          }
        }
        if (hasIssuesFlag || issueNumbers.length > 1) {
          data = {
            ...data,
            anchoredIssues: issueNumbers,
          };
        }
      }
      break;
    }

    case 'channel anchor': {
      const subscriptionId =
        getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || extraPos[0] || '';
      if (!subscriptionId) {
        throw new Error('--sub <subscriptionId> is required');
      }
      const sub = (cfg?.subscriptions || []).find((s) => s.id === String(subscriptionId).trim());
      if (!sub) {
        throw new Error(`Subscription not found: ${subscriptionId}`);
      }
      const ch = sub.humanChannel;
      if (!ch?.enabled || !ch.provider) {
        throw new Error(`Role "${sub.name}" has no enabled human communication channel`);
      }
      const channelId = String(getStrFlag(flags, 'channel', 'channel-id') || ch.channelId || '').trim();
      if (!channelId) {
        throw new Error('Target channelId is required (--channel <id> or configured on subscription)');
      }
      const threadId = String(getStrFlag(flags, 'thread', 'thread-id') || '').trim();
      if (!threadId) {
        throw new Error('--thread <ts> is required');
      }
      const explicitRepo = getOptionalRepoFlag(flags);
      const subRepo = normalizeRepoSlug(sub.repo || '') || String(sub.repo || '').trim();
      let resolvedRepo = subRepo;
      if (explicitRepo) {
        const normalizedExplicit = normalizeRepoSlug(explicitRepo);
        if (!normalizedExplicit) {
          throw new Error(`Invalid repository slug: ${explicitRepo}`);
        }
        if (subRepo && normalizedExplicit.toLowerCase() !== subRepo.toLowerCase()) {
          throw new Error(
            `Repository mismatch: --repo "${normalizedExplicit}" conflicts with subscription "${sub.id}" repo "${subRepo}"`
          );
        }
        resolvedRepo = subRepo || normalizedExplicit;
      }
      if (!resolvedRepo) {
        throw new Error('--repo <owner/repo> is required');
      }
      const issueNumbers = parseIssueNumbersFlags(flags, { required: true });
      const dryRun = Boolean(flags['dry-run']);
      if (dryRun) {
        data = {
          ok: true,
          dryRun: true,
          subscriptionId: sub.id,
          provider: ch.provider,
          repo: resolvedRepo,
          channelId,
          threadId,
          issues: issueNumbers,
          anchored: [],
        };
        break;
      }
      const anchored = [];
      for (const num of issueNumbers) {
        const row = db.upsertTaskChannelThread({
          repo: resolvedRepo,
          number: num,
          subscriptionId: sub.id,
          provider: ch.provider,
          channelId,
          threadId,
        });
        anchored.push({
          number: num,
          channelId: row.channel_id,
          threadId: row.thread_id,
        });
      }
      data = {
        ok: true,
        subscriptionId: sub.id,
        provider: ch.provider,
        repo: resolvedRepo,
        channelId,
        threadId,
        issues: issueNumbers,
        anchoredCount: anchored.length,
        anchored,
      };
      break;
    }

    case 'channel read-file': {
      const subscriptionId =
        getStrFlag(flags, 'sub', 'subscription', 'subscription-id') || extraPos[0] || '';
      const fileId = getStrFlag(flags, 'file-id', 'fileId') || extraPos[1] || '';
      const res = await opChannelReadFile(db, cfg, {
        subscriptionId,
        fileId,
        repo: getOptionalRepoFlag(flags),
        channelId: getStrFlag(flags, 'channel', 'channel-id') || '',
        messageId: getStrFlag(flags, 'message', 'message-id') || '',
        refresh: Boolean(flags.refresh),
        includeBase64: flags['include-base64'] !== false,
      });
      data = res.structured;
      break;
    }

    case 'github account list': {
      const accounts = (cfg.githubAccounts || []).map((acct) => ({
        ...acct,
        bindings: collectGithubAccountBindings(cfg, acct.id),
      }));
      data = { count: accounts.length, accounts };
      break;
    }

    case 'github account discover': {
      const host = getStrFlag(flags, 'host') || '';
      const accounts = await discoverLocalGhAccounts({
        host,
        execFn: runner,
      });
      data = { count: accounts.length, accounts };
      break;
    }

    case 'github account add': {
      const rawTokenFromStdin = flags['token-stdin'] ? readStdinText(stdinText).trim() : '';
      const rawTokenFromFlag = getStrFlag(flags, 'token') || '';
      const token = rawTokenFromStdin || rawTokenFromFlag;
      const explicitSource = getStrFlag(flags, 'source');
      const source = explicitSource
        ? String(explicitSource).trim().toLowerCase()
        : token
          ? 'token'
          : 'gh-cli';
      if (flags['token-stdin'] && !token) {
        throw new Error('--token-stdin specified but stdin was empty');
      }
      const input = {
        ...(getStrFlag(flags, 'id', 'account') !== undefined
          ? { id: getStrFlag(flags, 'id', 'account') }
          : {}),
        ...(getStrFlag(flags, 'label') !== undefined ? { label: getStrFlag(flags, 'label') } : {}),
        ...(getStrFlag(flags, 'login') !== undefined ? { login: getStrFlag(flags, 'login') } : {}),
        host: getStrFlag(flags, 'host') || 'github.com',
        source,
        ...(token ? { token } : {}),
      };
      const knownSecrets = token ? [token] : [];
      try {
        const verified = await registerGithubAccount(cfg, input, {
          secretsPath,
          execFn: runner,
        });
        const saved = withConfigLockSync(
          () => {
            const latestCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
            const existingIdx = (latestCfg.githubAccounts || []).findIndex(
              (a) => a && a.id === verified.account.id
            );
            const nextAccounts = [...(latestCfg.githubAccounts || [])];
            if (existingIdx >= 0) {
              nextAccounts[existingIdx] = verified.account;
            } else {
              nextAccounts.push(verified.account);
            }
            return saveConfig({ ...latestCfg, githubAccounts: nextAccounts }, targetConfigPath);
          },
          { configPath: targetConfigPath }
        );
        const savedAcct =
          saved.githubAccounts.find((a) => a.id === verified.account.id) || verified.account;
        data = { ok: true, created: verified.created, account: savedAcct };
      } catch (err) {
        throw new Error(redactGithubSecrets(err?.message || String(err), { knownSecrets }));
      }
      break;
    }

    case 'github account verify': {
      const verifyAll = Boolean(flags.all);
      const accountId = normalizeGithubAccountId(
        getStrFlag(flags, 'id', 'account', 'gh-account') || extraPos[0] || ''
      );
      if (verifyAll) {
        const results = [];
        for (const acct of cfg.githubAccounts || []) {
          try {
            const res = await verifyGithubAccount(cfg, acct.id, { secretsPath, execFn: runner });
            results.push(res);
          } catch (err) {
            results.push({
              ok: false,
              accountId: acct.id,
              login: acct.login || '',
              host: acct.host || 'github.com',
              code: err?.code || 'github_account_auth_failed',
              error: redactGithubSecrets(err?.message || String(err)),
            });
          }
        }
        const allOk = results.every((r) => r.ok);
        return {
          ok: allOk,
          exitCode: allOk ? 0 : 1,
          data: { ok: allOk, count: results.length, results },
          text: '',
        };
      }
      if (!accountId) {
        throw new Error('--id <accountId> (or --all) is required');
      }
      data = await verifyGithubAccount(cfg, accountId, { secretsPath, execFn: runner });
      break;
    }

    case 'github account remove': {
      const accountId = normalizeGithubAccountId(
        getStrFlag(flags, 'id', 'account', 'gh-account') || extraPos[0] || ''
      );
      if (!accountId) {
        throw new Error('--id <accountId> is required');
      }
      const unbind = Boolean(flags.unbind);
      data = withConfigLockSync(
        () => {
          const currentCfg = fs.existsSync(targetConfigPath) ? loadConfig(targetConfigPath) : cfg;
          const res = unregisterGithubAccount(currentCfg, accountId, { secretsPath, unbind });
          if (res.removed) {
            saveConfig(res.config, targetConfigPath);
          }
          return {
            removed: res.removed,
            accountId,
            bindings: res.bindings,
          };
        },
        { configPath: targetConfigPath }
      );
      break;
    }

    case 'github exec': {
      const accountId = normalizeGithubAccountId(
        getStrFlag(flags, 'account', 'id', 'gh-account') || ''
      );
      if (!accountId) {
        throw new Error('--account <accountId> is required');
      }
      const targetCmd = String(extraPos[0] || '').trim();
      const targetArgs = extraPos.slice(1);
      if (targetCmd !== 'gh' && targetCmd !== 'git') {
        throw new Error('github exec requires "-- <gh|git> <args...>"');
      }
      const resolved = await resolveGithubAccountEnv(cfg, accountId, {
        secretsPath,
        execFn: runner,
      });
      const { token, host, knownSecrets } = extractGithubEnvCredentials(resolved.env, {
        accountId: resolved.account.id,
      });
      const ghResolution = getGhResolution({ env });
      const gitResolution = getGitResolution({ env });
      const binPath = targetCmd === 'gh' ? ghResolution.bin : gitResolution.bin;
      const childEnv =
        targetCmd === 'gh'
          ? buildIsolatedGhEnv({ token, host, baseEnv: env })
          : buildIsolatedGitEnv({ token, host, ghBin: ghResolution.bin, baseEnv: env });

      try {
        const res =
          typeof execFn === 'function'
            ? await runner(binPath, targetArgs, {
                cwd,
                env: childEnv,
                encoding: 'utf8',
                maxBuffer: 25 * 1024 * 1024,
                ...(stdinText !== null && stdinText !== undefined ? { input: String(stdinText) } : {}),
              })
            : await execWithStdinPassthrough(binPath, targetArgs, {
                cwd,
                env: childEnv,
                stdinText,
                maxBuffer: 25 * 1024 * 1024,
              });
        const safeStdout = redactGithubSecrets(res?.stdout || '', { knownSecrets });
        const safeStderr = redactGithubSecrets(res?.stderr || '', { knownSecrets });
        return {
          ok: true,
          exitCode: 0,
          rawPassthrough: true,
          stdout: safeStdout,
          stderr: safeStderr,
          text: safeStdout,
          data: {
            ok: true,
            accountId: resolved.account.id,
            login: resolved.account.login || '',
            bin: targetCmd,
            args: targetArgs,
            exitCode: 0,
          },
        };
      } catch (err) {
        const exitCode = Number.isInteger(err?.code) ? err.code : Number(err?.status) || 1;
        const safeStdout = redactGithubSecrets(err?.stdout || '', { knownSecrets });
        const safeStderr = redactGithubSecrets(
          err?.stderr || err?.message || `Command exited with code ${exitCode}`,
          { knownSecrets }
        );
        return {
          ok: false,
          exitCode,
          rawPassthrough: true,
          stdout: safeStdout,
          stderr: safeStderr,
          text: safeStdout,
          data: {
            ok: false,
            accountId: resolved.account.id,
            login: resolved.account.login || '',
            bin: targetCmd,
            args: targetArgs,
            exitCode,
            stdout: safeStdout,
            stderr: safeStderr,
          },
        };
      }
    }
  }

  return { ok: true, exitCode: 0, data, text: '' };
}
