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
  'factory sync-playbooks',
  'factory label-workflow-template',
  'role upsert',
  'role remove',
  'task list',
  'task read',
  'task trigger',
  'task reply',
  'task sync-spec',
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
  'flow init',
  'flow validate',
  'flow diff',
  'flow render',
  'flow history',
  'db prune-orphans',
  'control init',
  'control claim',
  'control pair create',
  'control pair accept',
  'control peers list',
  'control peers revoke',
  'control daemon start',
  'control daemon stop',
  'control daemon status',
  'control scope-map list',
  'control scope-map set',
  'control scope-map remove',
  'control scope-map check',
  'merge-queue run',
  'worktree prune',
]);

export const SINGLE_LEVEL_COMMANDS = new Set(['status', 'sync']);

export const THREE_LEVEL_GROUPS = Object.freeze({
  github: new Set(['account']),
  control: new Set(['pair', 'peers', 'daemon', 'scope-map']),
});

export const BOOLEAN_FLAGS = new Set([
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
  'notify',
  'force',
  'sync-labels',
  'include-standard',
  'write-scaffold',
  'apply-subscriptions',
  'include-base64',
  'include-revoked',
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
  'no-decision',
  'apply',
  'allow-pending-inbox',
  'write-md',
  'prune-worktree',
  'delete-branches',
  'help',
]);

export const REPEATABLE_FLAGS = new Set([
  'file',
  'files',
  'attach',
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

export function tryParseBoolLiteral(val) {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return undefined;
}

export function parseBoolLiteral(val) {
  const parsed = tryParseBoolLiteral(val);
  if (parsed !== undefined) return parsed;
  throw new Error(`Invalid boolean value: ${val}`);
}

export function parseArgs(tokens) {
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

    if (rawKey.startsWith('no-') && !BOOLEAN_FLAGS.has(rawKey) && explicitVal === undefined) {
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

export function getCsvArray(flags, ...keys) {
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

export function getNumFlag(flags, ...keys) {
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

export function getStrFlag(flags, ...keys) {
  for (const key of keys) {
    if (flags[key] !== undefined) {
      return String(flags[key]);
    }
  }
  return undefined;
}
