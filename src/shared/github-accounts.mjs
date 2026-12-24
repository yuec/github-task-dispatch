import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  deleteChannelSecret,
  getChannelSecret,
  setChannelSecret,
} from './channels/secret-store.mjs';
import {
  GITHUB_ACCOUNT_SOURCES,
  normalizeGithubAccountId,
  normalizeGithubHost,
  normalizeGithubLogin,
  removeGithubAccount,
  resolveScopedGithubAccount,
  upsertGithubAccount,
} from './config.mjs';
import { resolveGhBin } from './paths.mjs';

const execFileAsync = promisify(execFile);

const GH_TOKEN_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
];

const GITHUB_SECRET_PREFIX = 'github:';
const TOKEN_VALUE_PATTERNS = [
  /\b(?:gh[opsur]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g,
  /\b(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)=[^\s'"]+/gi,
  /(Authorization\s*:\s*(?:Bearer|token)\s+)\S+/gi,
];

export function githubSecretKey(accountId) {
  const id = normalizeGithubAccountId(accountId);
  if (!id) {
    throw new Error('accountId is required for GitHub credential key');
  }
  return `${GITHUB_SECRET_PREFIX}${id}`;
}

export function redactGithubSecrets(text = '', { knownSecrets = [] } = {}) {
  let out = String(text ?? '');
  if (!out) return '';
  for (const secret of Array.isArray(knownSecrets) ? knownSecrets : []) {
    const s = String(secret || '').trim();
    if (s) {
      out = out.split(s).join('***');
    }
  }
  for (const pattern of TOKEN_VALUE_PATTERNS) {
    out = out.replace(pattern, (match, prefix) => {
      if (prefix && /Authorization/i.test(prefix)) return `${prefix}***`;
      if (prefix) return `${prefix}=***`;
      return '***';
    });
  }
  return out;
}

export function sanitizeGithubErrorMessage(errOrMsg, { knownSecrets = [] } = {}) {
  let msg = '';
  if (errOrMsg instanceof Error) {
    const rawMessage = String(errOrMsg.message || '').trim();
    const rawStderr = String(errOrMsg.stderr || '').trim();
    const parts = [rawMessage];
    if (rawStderr && !rawMessage.includes(rawStderr)) {
      parts.push(rawStderr);
    }
    msg = parts.filter(Boolean).join('\n').trim();
  } else {
    msg = String(errOrMsg || '').trim();
  }
  if (!msg) return 'GitHub authentication failed';

  msg = redactGithubSecrets(msg, { knownSecrets });

  // Strip execFile command dumps (`Command failed: /path/to/gh arg1 arg2 ...`)
  msg = msg.replace(/^Command failed:\s*[^\r\n]+/gim, '').trim();
  // Strip any residual gh CLI flag/arg fragments (e.g. --hostname ... --user ...)
  msg = msg.replace(/(?:^|\s)(?:--hostname|--user|--header|-H|-f)\s+\S+/g, ' ').trim();
  // Strip local binary paths
  msg = msg.replace(/\/[^\s:]+\/gh\b/g, 'gh');

  msg = msg.replace(/\s+/g, ' ').trim();
  return msg || 'GitHub authentication failed';
}

export function createSanitizedGithubError(
  message,
  {
    code = 'github_account_auth_failed',
    accountId = '',
    status = 0,
    knownSecrets = [],
  } = {}
) {
  const safeMsg = sanitizeGithubErrorMessage(message, { knownSecrets });
  const err = new Error(safeMsg);
  err.code = code;
  if (accountId) err.accountId = String(accountId);
  if (status > 0) err.status = Number(status);
  return err;
}

export function isGithubEnterpriseHost(host = 'github.com') {
  const cleanHost = normalizeGithubHost(host);
  if (!cleanHost) return false;
  const hostname = cleanHost.replace(/:\d+$/, '');
  if (
    hostname === 'github.com' ||
    hostname === 'github.localhost' ||
    hostname.endsWith('.ghe.com')
  ) {
    return false;
  }
  return true;
}

export function buildScopedGithubEnvVars({ token = '', host = 'github.com' } = {}) {
  const cleanToken = String(token || '').trim();
  const cleanHost = normalizeGithubHost(host);
  if (!cleanHost) {
    throw createSanitizedGithubError('Invalid GitHub host', {
      code: 'github_account_auth_failed',
      knownSecrets: cleanToken ? [cleanToken] : [],
    });
  }
  const env = {};
  if (cleanToken) {
    if (isGithubEnterpriseHost(cleanHost)) {
      env.GH_ENTERPRISE_TOKEN = cleanToken;
    } else {
      env.GH_TOKEN = cleanToken;
    }
  }
  if (cleanHost !== 'github.com') {
    env.GH_HOST = cleanHost;
  }
  return env;
}

export function extractGithubEnvCredentials(resolvedEnv, { accountId = '' } = {}) {
  if (!resolvedEnv || typeof resolvedEnv !== 'object' || Array.isArray(resolvedEnv)) {
    throw createSanitizedGithubError('Invalid resolvedEnv passed to runGh', {
      code: 'github_account_auth_failed',
      accountId,
    });
  }
  const rawHost = String(resolvedEnv.GH_HOST || '').trim();
  const host = rawHost ? normalizeGithubHost(rawHost) : 'github.com';
  if (!host) {
    throw createSanitizedGithubError(
      accountId
        ? `GitHub account "${accountId}" resolvedEnv has invalid GH_HOST`
        : 'GitHub resolvedEnv has invalid GH_HOST',
      { code: 'github_account_auth_failed', accountId }
    );
  }
  const ghToken = String(resolvedEnv.GH_TOKEN || '').trim();
  const ghesToken = String(resolvedEnv.GH_ENTERPRISE_TOKEN || '').trim();
  const knownSecrets = [...new Set([ghToken, ghesToken].filter(Boolean))];
  const isEnterprise = isGithubEnterpriseHost(host);
  const token = isEnterprise ? ghesToken || ghToken : ghToken;
  if (!token) {
    const missingKey = isEnterprise ? 'GH_ENTERPRISE_TOKEN' : 'GH_TOKEN';
    throw createSanitizedGithubError(
      accountId
        ? `GitHub account "${accountId}" resolvedEnv is missing ${missingKey}`
        : `GitHub resolvedEnv is missing ${missingKey}`,
      { code: 'github_account_auth_failed', accountId, knownSecrets }
    );
  }
  return { token, host, knownSecrets };
}

export function buildIsolatedGhEnv({
  token = '',
  host = 'github.com',
  stripTokens = false,
  baseEnv = process.env,
} = {}) {
  const childEnv = { ...(baseEnv || process.env) };
  for (const key of GH_TOKEN_ENV_KEYS) {
    delete childEnv[key];
  }
  if (!stripTokens) {
    const scopedVars = buildScopedGithubEnvVars({ token, host });
    Object.assign(childEnv, scopedVars);
  }
  return childEnv;
}

function shellQuoteSingleArg(val = '') {
  return `'${String(val || '').replace(/'/g, `'\\''`)}'`;
}

/**
 * Build an isolated subprocess environment for `git` using `GIT_CONFIG_COUNT` and
 * `gh auth git-credential` without polluting `.git/config` or persisting tokens on disk.
 */
export function buildIsolatedGitEnv({
  token = '',
  host = 'github.com',
  ghBin = resolveGhBin(),
  baseEnv = process.env,
} = {}) {
  const childEnv = buildIsolatedGhEnv({ token, host, baseEnv });
  const cleanHost = normalizeGithubHost(host) || 'github.com';
  for (const key of Object.keys(childEnv)) {
    if (
      key === 'GIT_CONFIG_COUNT' ||
      key === 'GIT_CONFIG_PARAMETERS' ||
      key.startsWith('GIT_CONFIG_KEY_') ||
      key.startsWith('GIT_CONFIG_VALUE_')
    ) {
      delete childEnv[key];
    }
  }
  const helperCmd = `!${shellQuoteSingleArg(ghBin || resolveGhBin())} auth git-credential`;
  childEnv.GIT_TERMINAL_PROMPT = '0';
  childEnv.GCM_INTERACTIVE = 'never';
  childEnv.GIT_CONFIG_COUNT = '4';
  childEnv.GIT_CONFIG_KEY_0 = 'credential.helper';
  childEnv.GIT_CONFIG_VALUE_0 = '';
  childEnv.GIT_CONFIG_KEY_1 = 'credential.helper';
  childEnv.GIT_CONFIG_VALUE_1 = helperCmd;
  childEnv.GIT_CONFIG_KEY_2 = `credential.https://${cleanHost}.helper`;
  childEnv.GIT_CONFIG_VALUE_2 = '';
  childEnv.GIT_CONFIG_KEY_3 = `credential.https://${cleanHost}.helper`;
  childEnv.GIT_CONFIG_VALUE_3 = helperCmd;
  return childEnv;
}

/**
 * Normalize scoped GitHub authentication/lookup errors into a fail-closed `github_account_auth_failed` error.
 */
export function normalizeScopedGithubAuthError(err, fallbackAccountId = '') {
  const accountId = String(err?.accountId || fallbackAccountId || '').trim();
  const message = sanitizeGithubErrorMessage(err?.message || err || 'GitHub account authentication failed');
  const normalized = createSanitizedGithubError(message, {
    code: 'github_account_auth_failed',
    accountId,
    status: Number(err?.status || 0),
  });
  if (err?.scope) normalized.scope = err.scope;
  if (err?.code) normalized.originalCode = err.code;
  return normalized;
}

/**
 * Resolve the scoped GitHub account for `{ repo, subscription, member }`,
 * mapping missing configured account IDs to `github_account_auth_failed` so callers fail closed.
 */
export function resolveScopedGithubAccountStrict(cfg, { repo = null, subscription = null, member = null } = {}) {
  try {
    return resolveScopedGithubAccount(cfg, { repo, subscription, member });
  } catch (err) {
    throw normalizeScopedGithubAuthError(err);
  }
}

function extractGhErrorDetail(err) {
  return [err?.stderr, err?.message].filter(Boolean).join('\n');
}

function classifyGhCredentialError(err, { accountId = '', knownSecrets = [] } = {}) {
  if (err?.code === 'ENOENT') {
    return createSanitizedGithubError('找不到 GitHub CLI，请先安装 gh。', {
      code: 'ENOENT',
      accountId,
      knownSecrets,
    });
  }
  const detail = extractGhErrorDetail(err);
  if (/HTTP 401|bad credentials|gh auth login|not (?:logged in|authenticated)|token.*expired|invalid.*token/i.test(detail)) {
    return createSanitizedGithubError(
      accountId
        ? `GitHub account "${accountId}" authentication failed (401); token missing, expired, or invalid`
        : 'GitHub authentication failed (401); token missing, expired, or invalid',
      {
        code: 'github_account_auth_failed',
        accountId,
        status: 401,
        knownSecrets,
      }
    );
  }
  if (/HTTP 403|forbidden/i.test(detail)) {
    return createSanitizedGithubError(
      accountId
        ? `GitHub account "${accountId}" request forbidden (403); check token scopes`
        : 'GitHub request forbidden (403); check token scopes',
      {
        code: 'github_account_auth_failed',
        accountId,
        status: 403,
        knownSecrets,
      }
    );
  }
  if (/rate limit|HTTP 429/i.test(detail)) {
    return createSanitizedGithubError('GitHub API rate limit exceeded', {
      code: 'github_rate_limited',
      accountId,
      status: 429,
      knownSecrets,
    });
  }
  return createSanitizedGithubError(
    sanitizeGithubErrorMessage(detail || 'GitHub authentication failed', { knownSecrets }),
    {
      code: 'github_account_auth_failed',
      accountId,
      knownSecrets,
    }
  );
}

export function parseGhAuthStatusOutput(rawText = '') {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/);
  const accounts = [];
  const seen = new Set();
  let currentHost = '';
  let current = null;

  const flushCurrent = () => {
    if (!current || !current.login || !current.host) return;
    const dedupKey = `${current.host}:${current.login.toLowerCase()}`;
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      accounts.push({
        host: current.host,
        login: current.login,
        active: current.active === null ? true : Boolean(current.active),
        source: 'gh-cli',
        ...(current.scopes.length > 0 ? { scopes: current.scopes } : {}),
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Non-indented host header (e.g. `github.com` or `ghe.example.com`)
    if (!/^\s/.test(rawLine) && /^[a-zA-Z0-9.-]+(?::\d+)?$/.test(trimmed)) {
      flushCurrent();
      currentHost = normalizeGithubHost(trimmed) || trimmed.toLowerCase();
      continue;
    }

    // Logged-in entry (`✓ Logged in to github.com account yuec (keyring)`)
    const loginMatch = trimmed.match(/^[✓✔*]\s+Logged in to\s+(\S+)\s+account\s+([^\s(]+)/i);
    if (loginMatch) {
      flushCurrent();
      const host = normalizeGithubHost(loginMatch[1]) || currentHost || 'github.com';
      const login = normalizeGithubLogin(loginMatch[2] || '');
      if (!login) continue;
      current = {
        host,
        login,
        active: null,
        scopes: [],
      };
      continue;
    }

    // Failed/error entry starts a failed block; reset current so its metadata doesn't bleed
    if (/^[✗×!X]\s+/i.test(trimmed) || /\bFailed to log in\b/i.test(trimmed)) {
      flushCurrent();
      continue;
    }

    if (current) {
      const activeMatch = trimmed.match(/^-\s*Active account:\s*(true|false)\b/i);
      if (activeMatch) {
        current.active = activeMatch[1].toLowerCase() === 'true';
        continue;
      }
      const scopesMatch = trimmed.match(/^-\s*Token scopes:\s*(.+)$/i);
      if (scopesMatch) {
        current.scopes = scopesMatch[1]
          .split(',')
          .map((s) => s.trim().replace(/^['"]+|['"]+$/g, ''))
          .filter(Boolean);
      }
    }
  }
  flushCurrent();
  return accounts;
}

/**
 * Discover GitHub accounts currently logged in via local `gh auth status`.
 */
export async function discoverLocalGhAccounts({
  execFn = execFileAsync,
  host = '',
  timeout = 10_000,
} = {}) {
  const ghBin = resolveGhBin();
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const cleanHost = host ? normalizeGithubHost(host) : '';
  if (host && !cleanHost) {
    throw new Error(`Invalid GitHub host: ${host}`);
  }
  const args = ['auth', 'status', ...(cleanHost ? ['--hostname', cleanHost] : [])];
  const env = buildIsolatedGhEnv({ stripTokens: true });

  let combined = '';
  try {
    const res = await runner(ghBin, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    combined = [res?.stdout, res?.stderr].filter(Boolean).join('\n');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createSanitizedGithubError('找不到 GitHub CLI，请先安装 gh。', { code: 'ENOENT' });
    }
    // `gh auth status` exits non-zero when not logged in or when one of multiple accounts failed.
    combined = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n');
    const parsedFromErr = parseGhAuthStatusOutput(combined);
    if (parsedFromErr.length > 0) {
      return parsedFromErr;
    }
    if (/not logged in|no oauth|no accounts|logged into any|failed to log in/i.test(combined)) {
      return [];
    }
    throw classifyGhCredentialError(err);
  }

  return parseGhAuthStatusOutput(combined);
}

async function resolveGhCliToken({
  host = 'github.com',
  login = '',
  execFn = execFileAsync,
  timeout = 10_000,
  accountId = '',
} = {}) {
  const ghBin = resolveGhBin();
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const cleanHost = normalizeGithubHost(host);
  if (!cleanHost) {
    throw createSanitizedGithubError(
      accountId ? `GitHub account "${accountId}" has invalid host` : 'Invalid GitHub host',
      { code: 'github_account_auth_failed', accountId }
    );
  }
  const rawLogin = String(login || '').trim().replace(/^@+/, '');
  const cleanLogin = rawLogin ? normalizeGithubLogin(rawLogin) : '';
  if (rawLogin && !cleanLogin) {
    throw createSanitizedGithubError(
      accountId ? `GitHub account "${accountId}" has invalid login` : 'Invalid GitHub login',
      { code: 'github_account_auth_failed', accountId }
    );
  }
  const args = ['auth', 'token', '--hostname', cleanHost];
  if (cleanLogin) {
    args.push('--user', cleanLogin);
  }
  const env = buildIsolatedGhEnv({ stripTokens: true });

  let stdout = '';
  try {
    const res = await runner(ghBin, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 1024 * 1024,
      env,
    });
    stdout = String(res?.stdout || '').trim();
  } catch (err) {
    throw classifyGhCredentialError(err, { accountId });
  }

  if (!stdout) {
    throw createSanitizedGithubError(
      accountId
        ? `GitHub account "${accountId}" gh-cli token is empty or unavailable`
        : 'gh-cli token is empty or unavailable',
      { code: 'github_account_auth_failed', accountId }
    );
  }
  return { token: stdout, host: cleanHost };
}

const CREDENTIAL_SOURCE_HANDLERS = {
  token: async (account, { secretsPath = '' } = {}) => {
    const secret = getChannelSecret(githubSecretKey(account.id), secretsPath);
    const token = String(secret?.token || '').trim();
    if (!token) {
      throw createSanitizedGithubError(
        `GitHub account "${account.id}" stored token is missing`,
        { code: 'github_account_auth_failed', accountId: account.id }
      );
    }
    const cleanHost = normalizeGithubHost(account.host);
    if (!cleanHost) {
      throw createSanitizedGithubError(
        `GitHub account "${account.id}" has invalid host`,
        { code: 'github_account_auth_failed', accountId: account.id, knownSecrets: [token] }
      );
    }
    return {
      token,
      host: cleanHost,
    };
  },
  'gh-cli': async (account, { execFn = execFileAsync, timeout = 10_000 } = {}) => {
    if (!String(account.login || '').trim()) {
      throw createSanitizedGithubError(
        `GitHub account "${account.id}" is missing login for gh-cli source`,
        { code: 'github_account_auth_failed', accountId: account.id }
      );
    }
    return resolveGhCliToken({
      host: account.host || 'github.com',
      login: account.login,
      execFn,
      timeout,
      accountId: account.id,
    });
  },
};

/**
 * Resolve isolated subprocess environment variables (`GH_TOKEN`, optional `GH_HOST`)
 * for a configured GitHub account. Fails closed on missing account or missing/invalid credentials.
 */
export async function resolveGithubAccountEnv(
  cfg,
  accountId,
  { secretsPath = '', execFn = execFileAsync, timeout = 10_000 } = {}
) {
  let cleanId = '';
  try { cleanId = normalizeGithubAccountId(accountId); }
  catch (err) { throw createSanitizedGithubError(err?.message || 'Invalid GitHub accountId', { code: 'github_account_auth_failed' }); }
  if (!cleanId) {
    throw createSanitizedGithubError('GitHub accountId is required', {
      code: 'github_account_auth_failed',
    });
  }
  const accounts = Array.isArray(cfg?.githubAccounts) ? cfg.githubAccounts : [];
  const account = accounts.find((a) => a && a.id === cleanId) || null;
  if (!account) {
    throw createSanitizedGithubError(
      `GitHub account "${cleanId}" does not exist in configuration`,
      { code: 'github_account_auth_failed', accountId: cleanId }
    );
  }
  const handler = CREDENTIAL_SOURCE_HANDLERS[account.source];
  if (typeof handler !== 'function') {
    throw createSanitizedGithubError(
      `Unsupported GitHub account source: ${account.source}`,
      { code: 'github_account_auth_failed', accountId: cleanId }
    );
  }

  const { token, host } = await handler(account, { secretsPath, execFn, timeout });
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    throw createSanitizedGithubError(
      `GitHub account "${cleanId}" resolved an empty token`,
      { code: 'github_account_auth_failed', accountId: cleanId }
    );
  }

  const cleanHost = normalizeGithubHost(host);
  if (!cleanHost) {
    throw createSanitizedGithubError(
      `GitHub account "${cleanId}" has invalid host`,
      { code: 'github_account_auth_failed', accountId: cleanId, knownSecrets: [cleanToken] }
    );
  }
  const env = buildScopedGithubEnvVars({ token: cleanToken, host: cleanHost });
  return { account: { ...account }, env };
}

/**
 * Verify a GitHub token against `GET /user` using an isolated child-process env.
 * Rejects spoofed `expectedLogin` values and returns authoritative `login`.
 */
export async function verifyGithubCredentials({
  token,
  host = 'github.com',
  expectedLogin = '',
  accountId = '',
  execFn = execFileAsync,
  timeout = 10_000,
} = {}) {
  const cleanAccountId = normalizeGithubAccountId(accountId);
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw createSanitizedGithubError('GitHub token cannot be empty', { code: 'github_account_auth_failed', accountId: cleanAccountId });
  const cleanHost = normalizeGithubHost(host);
  if (!cleanHost) {
    throw new Error(`Invalid GitHub host: ${host}`);
  }
  const cleanExpected = String(expectedLogin || '').trim().replace(/^@+/, '');

  const ghBin = resolveGhBin();
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const env = buildIsolatedGhEnv({ token: cleanToken, host: cleanHost });

  let stdout = '';
  try {
    const res = await runner(ghBin, ['api', 'user'], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    stdout = String(res?.stdout || '');
  } catch (err) {
    throw classifyGhCredentialError(err, { accountId: cleanAccountId, knownSecrets: [cleanToken] });
  }

  let user = null;
  try {
    user = JSON.parse(stdout);
  } catch {
    throw createSanitizedGithubError('Invalid JSON response from GitHub GET /user', {
      code: 'github_account_auth_failed',
      accountId: cleanAccountId,
      knownSecrets: [cleanToken],
    });
  }

  const authoritativeLogin = String(user?.login || '').trim();
  if (!authoritativeLogin) {
    throw createSanitizedGithubError('GitHub GET /user response did not include login', {
      code: 'github_account_auth_failed',
      accountId: cleanAccountId,
      knownSecrets: [cleanToken],
    });
  }

  if (cleanExpected && cleanExpected.toLowerCase() !== authoritativeLogin.toLowerCase()) {
    throw createSanitizedGithubError(
      `GitHub token belongs to @${authoritativeLogin}, which does not match @${cleanExpected}`,
      {
        code: 'github_account_login_mismatch',
        accountId: cleanAccountId,
        knownSecrets: [cleanToken],
      }
    );
  }

  return {
    ok: true,
    login: authoritativeLogin,
    name: String(user?.name || '').trim(),
    host: cleanHost,
  };
}

/**
 * Verify credentials via `GET /user` and register/update a GitHub account cleanly.
 * Secrets are stored exclusively in `secret-store.mjs` (`0o600`), never in config.
 */
export async function registerGithubAccount(
  cfg,
  input = {},
  { secretsPath = '', execFn = execFileAsync, timeout = 10_000 } = {}
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid GitHub account input');
  }
  const source = String(input.source || '').trim().toLowerCase();
  if (!GITHUB_ACCOUNT_SOURCES.includes(source)) {
    throw new Error(`Invalid GitHub account source: ${input.source || '(empty)'}`);
  }
  const host = normalizeGithubHost(input.host);
  if (!host) {
    throw new Error(`Invalid GitHub host: ${input.host}`);
  }
  const cleanAccountId = normalizeGithubAccountId(input.id);
  const rawLogin = String(input.login || '').trim().replace(/^@+/, '');
  const requestedLogin = rawLogin ? normalizeGithubLogin(rawLogin) : '';
  if (rawLogin && !requestedLogin) {
    throw createSanitizedGithubError('Invalid GitHub login', {
      code: 'github_account_auth_failed',
      accountId: cleanAccountId,
    });
  }

  let verified;
  let tokenToPersist = '';

  if (source === 'token') {
    tokenToPersist = String(input.token || '').trim();
    if (!tokenToPersist) {
      throw createSanitizedGithubError('GitHub PAT token is required', {
        code: 'github_account_auth_failed',
      });
    }
    verified = await verifyGithubCredentials({
      token: tokenToPersist,
      host,
      expectedLogin: requestedLogin,
      accountId: cleanAccountId,
      execFn,
      timeout,
    });
  } else {
    const cliCreds = await resolveGhCliToken({
      host,
      login: requestedLogin,
      execFn,
      timeout,
      accountId: cleanAccountId,
    });
    verified = await verifyGithubCredentials({
      token: cliCreds.token,
      host: cliCreds.host,
      expectedLogin: requestedLogin,
      accountId: cleanAccountId,
      execFn,
      timeout,
    });
  }

  const { config: nextCfg, account, created } = upsertGithubAccount(cfg, {
    id: input.id,
    label: input.label,
    login: verified.login,
    host: verified.host,
    source,
  });

  if (source === 'token') {
    setChannelSecret(githubSecretKey(account.id), { token: tokenToPersist }, secretsPath);
  } else {
    deleteChannelSecret(githubSecretKey(account.id), secretsPath);
  }

  return { config: nextCfg, account, created };
}

/**
 * Live-verify a stored GitHub account via `GET /user` and fail closed on mismatch or expiry.
 */
export async function verifyGithubAccount(
  cfg,
  accountId,
  { secretsPath = '', execFn = execFileAsync, timeout = 10_000 } = {}
) {
  const { account, env } = await resolveGithubAccountEnv(cfg, accountId, {
    secretsPath,
    execFn,
    timeout,
  });
  const { token } = extractGithubEnvCredentials(env, { accountId: account.id });
  const verified = await verifyGithubCredentials({
    token,
    host: account.host,
    expectedLogin: account.login,
    accountId: account.id,
    execFn,
    timeout,
  });
  return {
    ok: true,
    accountId: account.id,
    login: verified.login,
    name: verified.name,
    host: verified.host,
    source: account.source,
  };
}

/**
 * Remove a GitHub account from config and delete any stored secret in `secret-store.mjs`.
 */
export function unregisterGithubAccount(
  cfg,
  accountId,
  { secretsPath = '', unbind = false } = {}
) {
  const res = removeGithubAccount(cfg, accountId, { unbind });
  if (res.removed) {
    deleteChannelSecret(githubSecretKey(accountId), secretsPath);
  }
  return res;
}
