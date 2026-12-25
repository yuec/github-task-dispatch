import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readOutgoingFiles } from '../shared/channels/outgoing-files.mjs';
import {
  createDefaultConfig,
  loadConfig,
  normalizeGithubAccountId,
  normalizeRepoSlug,
} from '../shared/config.mjs';
import { createSanitizedGithubError, resolveScopedGithubAccountStrict } from '../shared/github-accounts.mjs';
import { postGitHubComment, runGh, syncSingleTask } from '../shared/github-sync.mjs';
import { getConfigPath } from '../shared/paths.mjs';
import { resolveScopeComponents } from '../shared/scope-key.mjs';
import { resolveConfiguredRepoScope } from '../shared/operations/repos.mjs';

const SPEC_REV_READ_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*r(\d+)\b/im;
const SPEC_REV_LINE_RE = /^(?:\*\*)?Spec-Rev(?:\*\*)?[ \t]*:[ \t]*(?:r\d+|rN|TBD|pending)?[ \t]*$/im;
const IN_FLIGHT_STAGES = new Set(['stage:work', 'stage:judge']);

function loadConfigBestEffort(configPath = '') {
  try {
    return loadConfig(configPath || getConfigPath());
  } catch {
    return createDefaultConfig();
  }
}

/**
 * Parse `Spec-Rev: rX` from an Issue body and compute the next revision (`r(X+1)` or `r1`).
 */
export function parseSpecRev(bodyText) {
  const text = String(bodyText || '');
  const match = SPEC_REV_READ_RE.exec(text);
  if (!match) {
    return {
      currentRevNum: 0,
      currentRev: null,
      nextRevNum: 1,
      nextRev: 'r1',
    };
  }
  const currentRevNum = Number(match[1]);
  const nextRevNum = currentRevNum + 1;
  return {
    currentRevNum,
    currentRev: `r${currentRevNum}`,
    nextRevNum,
    nextRev: `r${nextRevNum}`,
  };
}

/**
 * Replace an existing `Spec-Rev:` header line or prepend `Spec-Rev: <nextRev>` at line 1.
 */
export function applySpecRevToBody(bodyText, nextRev) {
  const cleanRev = String(nextRev || '').trim() || 'r1';
  const raw = String(bodyText || '');
  if (SPEC_REV_LINE_RE.test(raw)) {
    return raw.replace(SPEC_REV_LINE_RE, `Spec-Rev: ${cleanRev}`);
  }
  const trimmedLeading = raw.replace(/^\r?\n+/, '');
  return `Spec-Rev: ${cleanRev}\n\n${trimmedLeading}`;
}

/**
 * Parse `--attach <absPath>[#<alt>]` specification into file path and optional alt text.
 */
export function parseAttachSpec(rawSpec) {
  const raw = String(rawSpec || '').trim();
  if (!raw) return null;
  const hashIdx = raw.indexOf('#');
  if (hashIdx > 0 && !fs.existsSync(raw)) {
    return {
      raw,
      filePath: raw.slice(0, hashIdx).trim(),
      alt: raw.slice(hashIdx + 1).trim(),
    };
  }
  return {
    raw,
    filePath: raw,
    alt: '',
  };
}

function expandTildePath(filePath) {
  const p = String(filePath || '').trim();
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * Validate `--attach` files via the existing channel outgoing-files security gate
 * (blocking private keys, `.env`, `.ssh`, `.aws`, protected plugin data, and embedded secrets).
 */
export function validateSyncSpecAttachments(attachSpecs = [], { dataDir = '', attachmentCacheDir = '' } = {}) {
  const parsedSpecs = (Array.isArray(attachSpecs) ? attachSpecs : [attachSpecs])
    .map(parseAttachSpec)
    .filter(Boolean);
  if (parsedSpecs.length === 0) {
    return [];
  }

  const filePaths = parsedSpecs.map((spec) => spec.filePath);
  const validated = readOutgoingFiles(filePaths, { dataDir, attachmentCacheDir });

  return parsedSpecs.map((spec, idx) => {
    const absPath = expandTildePath(spec.filePath);
    const meta = validated[idx];
    const attachArg = spec.alt ? `${absPath}#${spec.alt}` : absPath;
    return {
      path: absPath,
      name: meta.name,
      alt: spec.alt,
      bytes: meta.bytes.length,
      safe: true,
      attachArg,
    };
  });
}

function extractLabelsFromIssue(rawIssue) {
  const rawLabels = Array.isArray(rawIssue?.labels) ? rawIssue.labels : [];
  return rawLabels
    .map((l) => (typeof l === 'string' ? l : String(l?.name || '')))
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractLabelsFromCachedItem(item) {
  if (Array.isArray(item?.labels)) {
    return item.labels.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof item?.labels_json === 'string' && item.labels_json.trim()) {
    try {
      const parsed = JSON.parse(item.labels_json);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s || '').trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Build the structured in-flight change alert comment for `stage:work` / `stage:judge` Issues.
 */
export function buildInFlightAlertComment({
  previousSpecRev = null,
  nextSpecRev,
  inFlightStages = [],
  reason = '',
  attachments = [],
  nowMs = Date.now(),
}) {
  const fromLabel = previousSpecRev || 'none';
  const stageText = inFlightStages.length > 0 ? inFlightStages.join(', ') : 'in-flight';
  const cleanReason = String(reason || '').trim() || '(未填写变更原因)';
  const isoTime = new Date(nowMs).toISOString();
  const lines = [
    `⚠️ **在途 Spec 变更告警**（\`Spec-Rev ${fromLabel} -> ${nextSpecRev}\`）`,
    '',
    `- **当前阶段**：\`${stageText}\``,
    `- **变更原因**：${cleanReason}`,
    `- **同步时间**：${isoTime}`,
  ];
  if (Array.isArray(attachments) && attachments.length > 0) {
    lines.push(`- **同步附件**：${attachments.map((a) => `\`${a.name}\``).join(', ')}`);
  }
  lines.push(
    '',
    `> 请在途 Worker / Judge **停止沿用旧版口径**，请基于最新 Spec-Rev 重新核对（当前版本 \`${nextSpecRev}\`）后再继续施工或验收。`
  );
  return lines.join('\n');
}

function resolveAccountForSpecSync(cfg, { repo, subscriptionId = '', memberId = '', accountId = '' }) {
  const explicitAccountId = normalizeGithubAccountId(accountId);
  if (explicitAccountId) {
    const found =
      (cfg.githubAccounts || []).find((a) => a && a.id === explicitAccountId) || null;
    if (!found) {
      throw createSanitizedGithubError(
        `配置的 GitHub 账号 "${explicitAccountId}" 不存在或已删除`,
        { code: 'github_account_auth_failed', accountId: explicitAccountId }
      );
    }
    return found;
  }
  return resolveScopedGithubAccountStrict(cfg, {
    repo,
    subscription: subscriptionId || null,
    member: memberId || null,
  });
}

function findSpecSyncScope(cfg, repoOrSlug, opts = {}) {
  const resolved = resolveConfiguredRepoScope(cfg, { repo: repoOrSlug, ...opts, allowUnconfigured: true });
  return resolved ? { ...resolved.scope, repoConfig: resolved.repoConfig } : null;
}

async function fetchTargetIssueState(db, slug, num, { dryRun, authOpts, execFn, scopeKey = '' }) {
  try {
    const { stdout } = await runGh([`api`, `/repos/${slug}/issues/${num}`], { execFn, ...authOpts });
    const raw = JSON.parse(stdout);
    const labels = extractLabelsFromIssue(raw);
    return { source: 'github', body: String(raw?.body || ''), labels, stage: labels.find((l) => l.startsWith('stage:')) || '', htmlUrl: String(raw?.html_url || '') };
  } catch (err) {
    if (dryRun && err?.code === 'ENOENT' && db) {
      const scope = scopeKey
        ? { scopeKey, repo: slug }
        : findSpecSyncScope(authOpts?.cfg, slug, { accountId: authOpts?.accountId || '' });
      const cached = db.getRepoItem(scope?.scopeKey ? scope : slug, num);
      if (cached) {
        const labels = extractLabelsFromCachedItem(cached);
        const stage = String(cached.stage || '').trim() || labels.find((l) => l.startsWith('stage:')) || '';
        if (stage && !labels.includes(stage)) labels.push(stage);
        return { source: 'cache', body: String(cached.body || ''), labels, stage, htmlUrl: String(cached.html_url || '') };
      }
    }
    throw err;
  }
}

/**
 * Sync an Issue's spec body & attachments with `Spec-Rev` bumping, credential validation,
 * scoped GitHub execution, and in-flight change alerts.
 */
export async function runTaskSyncSpec(
  db,
  {
    repo,
    scopeKey = '',
    number,
    bodyFile = '',
    body = '',
    attach = [],
    reason = '',
    dryRun = false,
    subscriptionId = '',
    memberId = '',
    accountId = '',
    cwd = process.cwd(),
    cfg = null,
    configPath = '',
    secretsPath = '',
    execFn = null,
    nowMs = Date.now(),
  } = {}
) {
  const effectiveCfg = cfg || loadConfigBestEffort(configPath);
  const resolvedScope = findSpecSyncScope(effectiveCfg, repo, { scopeKey, accountId, subscriptionId });
  const slug = resolvedScope?.repo || normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isSafeInteger(num) || num <= 0) {
    throw new Error('Valid --repo <owner/repo> and --number <N> are required');
  }

  let rawBody = String(body || '');
  if (bodyFile) {
    const absBodyFile = path.resolve(cwd, String(bodyFile));
    if (!fs.existsSync(absBodyFile) || !fs.statSync(absBodyFile).isFile()) {
      throw new Error(`Spec body file not found: ${bodyFile}`);
    }
    rawBody = fs.readFileSync(absBodyFile, 'utf8');
  }
  if (!rawBody.trim()) {
    throw new Error('--body-file <path> (with non-empty content) is required');
  }

  // Fail-closed security validation on all --attach files BEFORE any GitHub read/write
  const attachments = validateSyncSpecAttachments(attach);
  const resolvedAccount = resolveAccountForSpecSync(effectiveCfg, {
    repo: resolvedScope?.repoConfig || resolvedScope || slug,
    subscriptionId,
    memberId,
    accountId,
  });
  const authOpts = {
    cfg: effectiveCfg,
    configPath,
    secretsPath,
    ...(resolvedAccount?.id ? { accountId: resolvedAccount.id } : {}),
    ...(execFn ? { execFn } : {}),
  };
  const currentIssue = await fetchTargetIssueState(db, slug, num, {
    dryRun: Boolean(dryRun),
    authOpts,
    execFn,
    scopeKey: resolvedScope?.scopeKey || '',
  });

  const revInfo = parseSpecRev(currentIssue.body);
  const updatedBody = applySpecRevToBody(rawBody, revInfo.nextRev);
  const inFlightStages = currentIssue.labels.filter((l) => IN_FLIGHT_STAGES.has(l));
  const inFlightAlert = inFlightStages.length > 0;
  const cleanReason = String(reason || '').trim();

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      repo: slug,
      number: num,
      source: currentIssue.source,
      previousSpecRev: revInfo.currentRev,
      nextSpecRev: revInfo.nextRev,
      stage: currentIssue.stage,
      inFlightStages,
      inFlightAlert,
      reason: cleanReason,
      attachments: attachments.map(({ attachArg: _ignored, ...rest }) => rest),
      bodyLength: updatedBody.length,
      ...(resolvedAccount
        ? { accountId: resolvedAccount.id, expectedLogin: resolvedAccount.login || '' }
        : {}),
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-spec-sync-'));
  const tmpBodyPath = path.join(tmpDir, 'spec-body.md');
  let editStdout = '';
  try {
    fs.writeFileSync(tmpBodyPath, updatedBody, 'utf8');
    const editArgs = ['issue', 'edit', String(num), '--repo', slug, '--body-file', tmpBodyPath];
    for (const item of attachments) {
      editArgs.push('--attach', item.attachArg);
    }
    const editRes = await runGh(editArgs, { execFn, ...authOpts });
    editStdout = String(editRes?.stdout || '').trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  let alertComment = null;
  if (inFlightAlert) {
    const alertBody = buildInFlightAlertComment({
      previousSpecRev: revInfo.currentRev,
      nextSpecRev: revInfo.nextRev,
      inFlightStages,
      reason: cleanReason,
      attachments,
      nowMs,
    });
    const posted = await postGitHubComment(slug, num, alertBody, { execFn, ...authOpts });
    alertComment = {
      posted: true,
      id: posted?.id ?? null,
      html_url: posted?.html_url || '',
    };
  }

  const warnings = [];
  if (db) {
    try {
      const syncTarget = resolvedScope?.repoConfig || (resolvedScope?.scopeKey ? { ...resolvedScope, repo: slug } : slug);
      await syncSingleTask(db, syncTarget, num, authOpts);
    } catch (err) {
      warnings.push(`sync_after_edit_failed: ${err?.message || String(err)}`);
    }
  }

  return {
    ok: true,
    dryRun: false,
    repo: slug,
    number: num,
    previousSpecRev: revInfo.currentRev,
    nextSpecRev: revInfo.nextRev,
    stage: currentIssue.stage,
    inFlightStages,
    inFlightAlert,
    reason: cleanReason,
    issueUrl: editStdout || currentIssue.htmlUrl || `https://github.com/${slug}/issues/${num}`,
    attachments: attachments.map(({ attachArg: _ignored, ...rest }) => rest),
    alertComment,
    warnings,
    ...(resolvedAccount
      ? { accountId: resolvedAccount.id, expectedLogin: resolvedAccount.login || '' }
      : {}),
  };
}
