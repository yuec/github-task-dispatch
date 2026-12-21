import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, normalizeConversationId, normalizeRepoSlug } from '../shared/config.mjs';
import { getSharedDb } from '../shared/db.mjs';
import {
  detectHostConversationFromEnv,
  ensureSubscriptionLabelsSynced,
  opApplyPreset,
  opBindConversation,
  opChannelList,
  opChannelRead,
  opChannelReadFile,
  opChannelSend,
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

export const CLI_COMMANDS = Object.freeze([
  'status',
  'sync',
  'config update',
  'window identify',
  'window bind',
  'repo list',
  'repo connect',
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
  'help',
]);

const REPEATABLE_FLAGS = new Set([
  'file',
  'files',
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
    '  repo list [--repo <owner/repo>]              List configured repositories and subscriptions',
    '  repo connect --repo <owner/repo>             Smart-connect repo and auto-import factory/config.json',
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
    '  task release-slot [flags]                    Release local Worker occupancy slots',
    '  channel list [--repo <owner/repo>]           List registered channel providers, accounts, and bindings',
    '  channel read --sub <id> [flags]              Read channel or thread messages',
    '  channel send --sub <id> [flags]              Send message, thread reply, decision card, or --file attachments',
    '  channel anchor --sub <id> [flags]            Batch-anchor issues to an existing channel thread',
    '  channel read-file --sub <id> --file-id <id>  Download/read attachment and return localPath',
    '',
    'Run "dispatch <command> --help" for command details.',
  ].join('\n'),
  'config': [
    'config commands:',
    '  config update --dispatch-enabled <true|false> --strict-priority-barrier <true|false> --poll-interval <sec> --channel-poll-interval <sec> --default-model <m> --fallback-models <a,b> --notify-desktop <true|false> --occupancy-ttl <min>',
  ].join('\n'),
  'window': [
    'window commands:',
    '  window identify [--conversation <id>] [--nonce <token>] [--workspace <path>] [--host <adapter>]',
    '  window bind --sub <subscriptionId> [--member <memberId>] [--conversation <id>] [--mode bound|ephemeral] [--model <m>] [--fallback-models <a,b>] [--nonce <token>] [--workspace <path>] [--host <adapter>]',
  ].join('\n'),
  'repo': [
    'repo commands:',
    '  repo list [--repo <owner/repo>] [--workspace <path>]',
    '  repo connect --repo <owner/repo> [--local-path <dir>] [--no-sync]',
    '  repo upsert --repo <owner/repo> [--alias <a>] [--local-path <dir>] [--enabled true|false] [--allow-self-wake-markers true|false] [--strict-priority-barrier true|false]',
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
    '  role upsert (--json <json> | --stdin) [--repo <owner/repo> --unit <name> --assignees <a,b> --unassigned-only ...] [--no-sync-labels]',
    '  role remove --sub <subscriptionId>',
  ].join('\n'),
  'task': [
    'task commands:',
    '  task list [--repo <r>] [--stage <s>] [--priority P0..P3] [--state open|closed] [--kind issue|pr] [--assignee <login>] [--query <q>] [--limit <n>]',
    '  task read --repo <owner/repo> --number <n> [--refresh]',
    '  task trigger --repo <owner/repo> --number <n> [--sub <id>] [--slot <s>] [--dry-run] [--no-force]',
    '  task reply --repo <owner/repo> --number <n> (--body <text> | --body-file <path> | --stdin) [--dry-run]',
    '  task release-slot [--repo <r>] [--number <n>] [--sub <id>] [--member <m>] [--slot <s>]',
  ].join('\n'),
  'channel': [
    'channel commands:',
    '  channel list [--repo <owner/repo>]',
    '  channel read --sub <subscriptionId> [--channel <id>] [--thread <ts>] [--limit <n>] [--no-refresh]',
    '  channel send --sub <subscriptionId> [--text <msg> | --text-file <path> | --stdin] [--file <absPath>...] [--channel <id>] [--thread <ts>] [--repo <r>] [--issue <n>] [--issues <n1,n2,...>] [--dry-run]',
    '  channel anchor --sub <subscriptionId> [--channel <id>] --thread <ts> [--repo <owner/repo>] --issues <n1,n2,...> [--dry-run]',
    '  channel read-file --sub <subscriptionId> --file-id <id> [--channel <id>] [--message <ts>] [--refresh] [--no-include-base64]',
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
  { env = process.env, cwd = process.cwd(), stdinText = null } = {}
) {
  const tokens = Array.isArray(argv) ? [...argv] : [];
  if (tokens.length === 0) {
    return { ok: true, exitCode: 0, text: COMMAND_HELP.root, data: null };
  }

  const parsedFirst = parseArgs(tokens);
  const p0 = parsedFirst.positionals[0] || '';
  const p1 = parsedFirst.positionals[1] || '';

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
    commandKey = `${p0} ${p1}`;
    restPositionalOffset = 2;
  }

  if (!CLI_COMMANDS.includes(commandKey)) {
    throw new Error(`Unknown command "${commandKey}". Run "dispatch --help" for usage.`);
  }

  const { flags } = parsedFirst;
  const extraPos = parsedFirst.positionals.slice(restPositionalOffset);
  const db = getSharedDb();
  const cfg = loadConfig();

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
      });
      break;
    }

    case 'sync': {
      data = await opSyncNow(db, cfg, {
        repo: getStrFlag(flags, 'repo') || extraPos[0] || '',
        forceFull: Boolean(flags['force-full']),
        evaluateOnly: Boolean(flags['evaluate-only']),
      });
      break;
    }

    case 'config update': {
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

    case 'repo upsert': {
      const repo = getStrFlag(flags, 'repo') || extraPos[0] || '';
      if (!repo) throw new Error('--repo <owner/repo> is required');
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
          },
          { db }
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
        ...(mergedRules !== undefined ? { rules: mergedRules } : {}),
      };
      const upsertRes = opUpsertRole(cfg, payload);
      data = stripConfig(upsertRes);
      if (flags['sync-labels'] !== false && (flags['sync-labels'] === true || mergedRules !== undefined)) {
        try {
          const syncRes = await ensureSubscriptionLabelsSynced(
            upsertRes.subscription.repo,
            upsertRes.subscription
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
      data = stripConfig(opRemoveRole(db, cfg, { subscriptionId }));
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
      const explicitRepo = getOptionalRepoFlag(flags);
      const hasIssuesFlag = flags.issues !== undefined || flags['issue-numbers'] !== undefined;
      const issueNumbers = parseIssueNumbersFlags(flags, { required: false });
      const primaryIssue = issueNumbers[0] ?? null;
      const dryRun = Boolean(flags['dry-run']);

      data = await opChannelSend(db, cfg, {
        subscriptionId,
        text,
        filePaths,
        channelId: getStrFlag(flags, 'channel', 'channel-id') || '',
        threadId: getStrFlag(flags, 'thread', 'thread-id') || '',
        repo: explicitRepo,
        issueNumber: primaryIssue,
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
  }

  return { ok: true, exitCode: 0, data, text: '' };
}
