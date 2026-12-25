import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeRepoSlug } from './config.mjs';
import { parseScopeKey, resolveScopeComponents } from './scope-key.mjs';
import { runGh as runScopedGh } from './github-sync.mjs';
import {
  BOARD_VIEW_HINT,
  DEFAULT_PROJECT_ERROR_BACKOFF_MS,
  DEFAULT_PROJECT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_PROJECT_SCOPE_BACKOFF_MS,
  FACTORY_V3_STATUS_COLUMNS,
  MISSING_PROJECT_SCOPE_HINT,
  PRIORITY_COLUMNS,
  PROJECT_SYNC_STATE_KV,
  SIMPLE_STAGE_TO_STATUS_MAP,
  SIMPLE_STATUS_COLUMNS,
  STAGE_TO_STATUS_MAP,
  buildUpdateSingleSelectFieldQuery,
  computeProjectMirrorHash,
  extractItemStage,
  extractOptionIdsMap,
  getStatusColumnsForMode,
  hasAllDesiredOptions,
  isGithubRateLimitError,
  isMissingProjectScopeError,
  normalizeProjectMode,
  parseAuthStatusOutput,
  parseJsonSafe,
  parseRetryAfterMs,
  pickProjectGhOpts,
  redactSensitiveText,
  resolveProjectGhOpts,
  resolveProjectPriorityForItem,
  resolveProjectStatusForItem,
} from './github-projects-helpers.mjs';

export {
  BOARD_VIEW_HINT,
  DEFAULT_PROJECT_ERROR_BACKOFF_MS,
  DEFAULT_PROJECT_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_PROJECT_SCOPE_BACKOFF_MS,
  FACTORY_V3_STATUS_COLUMNS,
  MISSING_PROJECT_SCOPE_HINT,
  PRIORITY_COLUMNS,
  PROJECT_SYNC_STATE_KV,
  SIMPLE_STAGE_TO_STATUS_MAP,
  SIMPLE_STATUS_COLUMNS,
  STAGE_TO_STATUS_MAP,
  computeProjectMirrorHash,
  getStatusColumnsForMode,
  isGithubRateLimitError,
  isMissingProjectScopeError,
  redactSensitiveText,
  resolveProjectPriorityForItem,
  resolveProjectStatusForItem,
};

const execFileAsync = promisify(execFile);

async function runGh(args, { execFn = execFileAsync, timeout = 25_000, ...ghOpts } = {}) {
  return runScopedGh(args, { execFn, timeout, ...pickProjectGhOpts(ghOpts) });
}

export async function checkGhProjectScope({ execFn = execFileAsync, ...ghOpts } = {}) {
  const authOpts = pickProjectGhOpts(ghOpts);
  let rawCombined = '';
  let lastError = '';
  let parsed = null;

  const tryCmd = async (args) => {
    try {
      const res = await runGh(args, { execFn, timeout: 10_000, ...authOpts });
      return { ok: true, text: `${res?.stdout || ''}\n${res?.stderr || ''}`.trim() };
    } catch (err) {
      const text = `${err?.stdout || ''}\n${err?.stderr || ''}`.trim();
      const msg = String(err?.stderr || err?.message || err || '').trim();
      return { ok: false, text, msg };
    }
  };

  const jsonAttempt = await tryCmd(['auth', 'status', '--active', '--json', 'hosts']);
  if (jsonAttempt.text) {
    rawCombined = jsonAttempt.text;
    parsed = parseAuthStatusOutput(jsonAttempt.text);
  }
  if (!jsonAttempt.ok) {
    lastError = jsonAttempt.msg;
  }

  if (!parsed || (!parsed.parsedJson && parsed.scopes.length === 0)) {
    const plainAttempt = await tryCmd(['auth', 'status']);
    if (plainAttempt.text) {
      rawCombined = plainAttempt.text;
      parsed = parseAuthStatusOutput(plainAttempt.text);
    }
    if (!plainAttempt.ok && plainAttempt.msg) {
      lastError = plainAttempt.msg;
    }
  }

  const scopes = parsed?.scopes || [];
  const hasProjectScope = scopes.some((s) => s.toLowerCase() === 'project');
  const authenticated = Boolean(parsed?.authenticated);
  const safeError = redactSensitiveText(lastError || (rawCombined && !authenticated ? rawCombined : ''));

  return {
    ok: hasProjectScope,
    hasProjectScope,
    authenticated,
    login: parsed?.login || '',
    scopes,
    hint: hasProjectScope ? '' : MISSING_PROJECT_SCOPE_HINT,
    error: hasProjectScope
      ? ''
      : safeError ||
        `当前 GitHub 登录缺少 project 权限（已授权: ${scopes.length ? scopes.join(', ') : '未知'}），请运行 ${MISSING_PROJECT_SCOPE_HINT} 后重试。`,
  };
}

async function listProjectFields(projectNumber, owner, { execFn, ...ghOpts }) {
  const { stdout } = await runGh(
    ['project', 'field-list', String(projectNumber), '--owner', owner, '--format', 'json'],
    { execFn, ...pickProjectGhOpts(ghOpts) }
  );
  const parsed = parseJsonSafe(stdout);
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.fields) ? parsed.fields : [];
}

async function ensureSingleSelectField({
  projectNumber,
  owner,
  fieldName,
  desiredColumns,
  existingField,
  execFn,
  ...ghOpts
}) {
  const authOpts = pickProjectGhOpts(ghOpts);
  if (!existingField) {
    const { stdout } = await runGh(
      [
        'project',
        'field-create',
        String(projectNumber),
        '--owner',
        owner,
        '--name',
        fieldName,
        '--data-type',
        'SINGLE_SELECT',
        '--single-select-options',
        desiredColumns.map((c) => c.name).join(','),
        '--format',
        'json',
      ],
      { execFn, ...authOpts }
    );
    const created = parseJsonSafe(stdout);
    return { mutated: true, field: created?.field || created || null };
  }

  if (hasAllDesiredOptions(existingField, desiredColumns)) {
    return { mutated: false, field: existingField };
  }

  const query = buildUpdateSingleSelectFieldQuery(desiredColumns, existingField.options);
  const { stdout } = await runGh(
    [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-f',
      `fieldId=${existingField.id}`,
      '-f',
      `name=${existingField.name || fieldName}`,
    ],
    { execFn, ...authOpts }
  );
  const updated = parseJsonSafe(stdout);
  const updatedField = updated?.data?.updateProjectV2Field?.projectV2Field || null;
  return { mutated: true, field: updatedField || existingField };
}

export async function ensureRepoGithubProject({
  repo,
  mode = 'factory-v3',
  title = '',
  existingProject = null,
  execFn = execFileAsync,
  ...ghOpts
} = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const authOpts = resolveProjectGhOpts(ghOpts, slug);
  const [owner, repoName] = slug.split('/');
  const normalizedMode = normalizeProjectMode(mode);
  const desiredStatusColumns = getStatusColumnsForMode(normalizedMode);
  const projectTitle =
    String(title || existingProject?.title || '').trim() || `${repoName} Task Dispatch`;

  const scopeCheck = await checkGhProjectScope({ execFn, ...authOpts });
  if (!scopeCheck.hasProjectScope) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing_project_scope',
      hint: MISSING_PROJECT_SCOPE_HINT,
      scopes: scopeCheck.scopes,
      error: redactSensitiveText(scopeCheck.error),
    };
  }

  try {
    const listOut = await runGh(
      ['project', 'list', '--owner', owner, '--format', 'json', '--limit', '100'],
      { execFn, ...authOpts }
    );
    const listParsed = parseJsonSafe(listOut.stdout);
    const existingList = Array.isArray(listParsed)
      ? listParsed
      : Array.isArray(listParsed?.projects)
        ? listParsed.projects
        : [];

    const existingNumber = Number(existingProject?.number || 0);
    const existingMatch = existingList.find((p) => {
      if (!p || p.closed) return false;
      if (existingNumber > 0 && Number(p.number) === existingNumber) return true;
      return String(p.title || '').trim().toLowerCase() === projectTitle.toLowerCase();
    });

    let projectMeta = existingMatch || null;
    let reused = Boolean(existingMatch);

    if (!projectMeta) {
      const createOut = await runGh(
        ['project', 'create', '--owner', owner, '--title', projectTitle, '--format', 'json'],
        { execFn, ...authOpts }
      );
      const createdParsed = parseJsonSafe(createOut.stdout);
      projectMeta = createdParsed?.project || createdParsed || null;
      reused = false;
    }

    const projectNumber = Number(projectMeta?.number || 0);
    if (!projectNumber) {
      return {
        ok: false,
        skipped: true,
        reason: 'github_project_error',
        hint: MISSING_PROJECT_SCOPE_HINT,
        error: '创建或定位 GitHub Project 失败（未返回看板编号）。',
      };
    }

    try {
      await runGh(
        ['project', 'link', String(projectNumber), '--owner', owner, '--repo', slug],
        { execFn, ...authOpts }
      );
    } catch (linkErr) {
      const msg = String(linkErr?.stderr || linkErr?.message || linkErr || '');
      if (!/already linked/i.test(msg)) {
        throw linkErr;
      }
    }

    let fields = await listProjectFields(projectNumber, owner, { execFn, ...authOpts });
    const findField = (list, name) =>
      list.find((f) => String(f?.name || '').trim().toLowerCase() === name.toLowerCase()) || null;

    const statusEnsure = await ensureSingleSelectField({
      projectNumber,
      owner,
      fieldName: 'Status',
      desiredColumns: desiredStatusColumns,
      existingField: findField(fields, 'Status'),
      execFn,
      ...authOpts,
    });

    const priorityEnsure = await ensureSingleSelectField({
      projectNumber,
      owner,
      fieldName: 'Priority',
      desiredColumns: PRIORITY_COLUMNS,
      existingField: findField(fields, 'Priority'),
      execFn,
      ...authOpts,
    });

    let statusField = statusEnsure.field;
    let priorityField = priorityEnsure.field;
    if (statusEnsure.mutated || priorityEnsure.mutated) {
      const refreshedFields = await listProjectFields(projectNumber, owner, { execFn, ...authOpts });
      const refreshedStatus = findField(refreshedFields, 'Status');
      const refreshedPriority = findField(refreshedFields, 'Priority');
      if (refreshedStatus && (!statusField?.options?.length || refreshedStatus.options?.length)) {
        statusField = refreshedStatus;
      }
      if (refreshedPriority && (!priorityField?.options?.length || refreshedPriority.options?.length)) {
        priorityField = refreshedPriority;
      }
    }

    const statusOptionIds = extractOptionIdsMap(statusField, desiredStatusColumns);
    const priorityOptionIds = extractOptionIdsMap(priorityField, PRIORITY_COLUMNS);
    const projectUrl =
      String(projectMeta?.url || '').trim() || `https://github.com/users/${owner}/projects/${projectNumber}`;

    return {
      ok: true,
      skipped: false,
      reused,
      repo: slug,
      mode: normalizedMode,
      hint: BOARD_VIEW_HINT,
      project: {
        enabled: true,
        number: projectNumber,
        projectId: String(projectMeta?.id || ''),
        url: projectUrl,
        title: String(projectMeta?.title || projectTitle),
        statusFieldId: String(statusField?.id || ''),
        priorityFieldId: String(priorityField?.id || ''),
        statusOptionIds,
        priorityOptionIds,
        mode: normalizedMode,
      },
    };
  } catch (err) {
    const rawMsg = String(err?.stderr || err?.message || err || 'GitHub Project setup failed');
    const safeMsg = redactSensitiveText(rawMsg).trim();
    const missingScope = isMissingProjectScopeError(safeMsg);
    return {
      ok: false,
      skipped: true,
      reason: missingScope ? 'missing_project_scope' : 'github_project_error',
      hint: MISSING_PROJECT_SCOPE_HINT,
      error: safeMsg,
    };
  }
}

function isProjectItemNotFoundError(message = '') {
  return /could not resolve to a node|not found|does not exist/i.test(String(message || ''));
}

async function editProjectSingleSelectField({
  projectItemId,
  projectNumber,
  owner,
  project,
  itemUrl,
  fieldName,
  fieldId,
  optionId,
  value,
  requireFieldIdForFallback = false,
  execFn,
  ...ghOpts
}) {
  const authOpts = pickProjectGhOpts(ghOpts);
  if (projectItemId && project?.projectId && fieldId && optionId) {
    await runGh(
      [
        'project',
        'item-edit',
        '--id',
        projectItemId,
        '--project-id',
        project.projectId,
        '--field-id',
        fieldId,
        '--single-select-option-id',
        optionId,
      ],
      { execFn, ...authOpts }
    );
    return;
  }
  if (requireFieldIdForFallback && !fieldId) {
    return;
  }
  if (!projectNumber) {
    throw new Error(`Missing GitHub Project number for ${fieldName} update`);
  }
  await runGh(
    [
      'project',
      'item-edit',
      String(projectNumber),
      '--owner',
      owner,
      '--url',
      itemUrl,
      '--field',
      fieldName,
      '--value',
      value,
    ],
    { execFn, ...authOpts }
  );
}

async function syncSingleProjectItem({
  slug,
  owner,
  project,
  item,
  effectiveMode,
  prevMirror = null,
  execFn = execFileAsync,
  ...ghOpts
}) {
  const authOpts = pickProjectGhOpts(ghOpts);
  const number = Number(item?.number || 0);
  const kind = item?.kind === 'pr' || item?.pull_request ? 'pr' : 'issue';
  const itemUrl =
    String(item?.html_url || '').trim() ||
    `https://github.com/${slug}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`;
  const projectNumber = Number(project?.number || 0);
  const projectId = String(project?.projectId || '').trim();
  const targetStatus = resolveProjectStatusForItem(item, effectiveMode);
  const targetPriority = resolveProjectPriorityForItem(item);

  const cachedItemId =
    prevMirror && String(prevMirror.project_id || '') === projectId
      ? String(prevMirror.project_item_id || '').trim()
      : '';

  if (
    cachedItemId &&
    String(prevMirror?.status_value || '') === targetStatus &&
    String(prevMirror?.priority_value || '') === targetPriority
  ) {
    return {
      number,
      kind,
      ok: true,
      mutated: false,
      projectItemId: cachedItemId,
      status: targetStatus,
      priority: targetPriority,
    };
  }

  const addItem = async () => {
    if (!projectNumber) {
      throw new Error('Missing GitHub Project number for item-add');
    }
    const addOut = await runGh(
      ['project', 'item-add', String(projectNumber), '--owner', owner, '--url', itemUrl, '--format', 'json'],
      { execFn, ...authOpts }
    );
    const addedParsed = parseJsonSafe(addOut.stdout);
    return String(addedParsed?.id || addedParsed?.item?.id || '').trim();
  };

  const applyFields = async (projectItemId, forceAll = false) => {
    const needStatus = Boolean(
      targetStatus && (forceAll || !prevMirror || String(prevMirror.status_value || '') !== targetStatus)
    );
    const needPriority = Boolean(
      targetPriority &&
        (forceAll || !prevMirror || String(prevMirror.priority_value || '') !== targetPriority)
    );

    if (needStatus) {
      await editProjectSingleSelectField({
        projectItemId,
        projectNumber,
        owner,
        project,
        itemUrl,
        fieldName: 'Status',
        fieldId: project?.statusFieldId,
        optionId: project?.statusOptionIds?.[targetStatus] || '',
        value: targetStatus,
        requireFieldIdForFallback: false,
        execFn,
        ...authOpts,
      });
    }

    if (needPriority) {
      await editProjectSingleSelectField({
        projectItemId,
        projectNumber,
        owner,
        project,
        itemUrl,
        fieldName: 'Priority',
        fieldId: project?.priorityFieldId,
        optionId: project?.priorityOptionIds?.[targetPriority] || '',
        value: targetPriority,
        requireFieldIdForFallback: true,
        execFn,
        ...authOpts,
      });
    }
  };

  let projectItemId = cachedItemId;
  if (!projectItemId) {
    projectItemId = await addItem();
    await applyFields(projectItemId, true);
  } else {
    try {
      await applyFields(projectItemId, false);
    } catch (err) {
      const msg = String(err?.stderr || err?.message || err || '');
      if (isMissingProjectScopeError(msg) || isGithubRateLimitError(err) || !isProjectItemNotFoundError(msg)) {
        throw err;
      }
      // Cached item was removed from the GitHub board; re-add and re-apply fields
      projectItemId = await addItem();
      await applyFields(projectItemId, true);
    }
  }

  return {
    number,
    kind,
    ok: true,
    mutated: true,
    projectItemId,
    status: targetStatus,
    priority: targetPriority,
  };
}

export async function importRepoItemsToProject({
  repo,
  project,
  items = [],
  mode = '',
  includeClosed = false,
  maxClosed = 20,
  execFn = execFileAsync,
  ...ghOpts
} = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const authOpts = resolveProjectGhOpts(ghOpts, slug);
  const projectNumber = Number(project?.number || 0);
  if (!projectNumber) {
    return {
      ok: false,
      skipped: true,
      reason: 'project_not_configured',
      repo: slug,
      total: 0,
      syncedCount: 0,
      failedCount: 0,
      results: [],
      warnings: ['尚未配置或关联 GitHub Project 看板'],
    };
  }

  const [owner] = slug.split('/');
  const effectiveMode = normalizeProjectMode(mode || project?.mode || 'factory-v3');
  const allItems = Array.isArray(items) ? items : [];
  const openItems = allItems.filter((item) => String(item?.state || 'open').toLowerCase() !== 'closed');
  const closedLimit = Math.max(0, Math.min(100, Number(maxClosed) || 20));
  const closedItems = includeClosed
    ? allItems
        .filter((item) => String(item?.state || '').toLowerCase() === 'closed')
        .sort((a, b) => Number(b?.updated_at_ms || 0) - Number(a?.updated_at_ms || 0))
        .slice(0, closedLimit)
    : [];

  const targetItems = [...openItems, ...closedItems];
  const results = [];
  const warnings = [];

  for (const item of targetItems) {
    const number = Number(item?.number || 0);
    if (!number) continue;
    const kind = item?.kind === 'pr' || item?.pull_request ? 'pr' : 'issue';

    try {
      const synced = await syncSingleProjectItem({
        slug,
        owner,
        project,
        item,
        effectiveMode,
        prevMirror: null,
        execFn,
        ...authOpts,
      });
      results.push({
        number: synced.number,
        kind: synced.kind,
        ok: true,
        projectItemId: synced.projectItemId,
        status: synced.status,
        priority: synced.priority,
      });
    } catch (err) {
      const safeErr = redactSensitiveText(
        String(err?.stderr || err?.message || err || 'item sync failed')
      ).trim();
      results.push({
        number,
        kind,
        ok: false,
        error: safeErr,
      });
      warnings.push(`#${number}: ${safeErr}`);
    }
  }

  const syncedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - syncedCount;
  return {
    ok: failedCount === 0,
    skipped: false,
    repo: slug,
    projectNumber,
    total: results.length,
    syncedCount,
    failedCount,
    results,
    warnings,
  };
}

function readAllProjectSyncStates(db) {
  if (typeof db?.getKv !== 'function') return {};
  const raw = db.getKv(PROJECT_SYNC_STATE_KV, {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function resolveProjectScopeKey(repoOrConfig) {
  if (!repoOrConfig) return '';
  if (typeof repoOrConfig === 'string') {
    if (parseScopeKey(repoOrConfig.trim())) return repoOrConfig.trim();
    return resolveScopeComponents({ repo: repoOrConfig })?.scopeKey || '';
  }
  return resolveScopeComponents(repoOrConfig)?.scopeKey || '';
}

export function getGithubProjectSyncState(db, repo) {
  const scopeKey = resolveProjectScopeKey(repo);
  if (!scopeKey) return null;
  const all = readAllProjectSyncStates(db);
  return all[scopeKey] || null;
}

export function clearGithubProjectSyncBackoff(db, repo, nowMs = Date.now()) {
  const scopeKey = resolveProjectScopeKey(repo);
  if (!scopeKey || typeof db?.setKv !== 'function') return null;
  const all = readAllProjectSyncStates(db);
  const prev = all[scopeKey];
  if (!prev) return null;
  const nextEntry = {
    ...prev,
    backoffUntil: 0,
    backoffReason: '',
    consecutiveFailures: 0,
    warnedKey: '',
    lastError: '',
    updatedAt: nowMs,
  };
  db.setKv(PROJECT_SYNC_STATE_KV, { ...all, [scopeKey]: nextEntry }, nowMs);
  return nextEntry;
}

function writeRepoProjectSyncState(db, scopeKey, nextEntry, nowMs) {
  if (typeof db?.setKv !== 'function' || !scopeKey) return;
  const all = readAllProjectSyncStates(db);
  db.setKv(PROJECT_SYNC_STATE_KV, { ...all, [scopeKey]: nextEntry }, nowMs);
}

function buildProjectSyncWarningText(slug, reason, backoffMs, safeErr) {
  if (reason === 'missing_project_scope') {
    return `[${slug}] GitHub Projects 增量同步已自动退避（缺少 project 权限，请执行 ${MISSING_PROJECT_SCOPE_HINT}）；正常任务派发与 Slack 轮询不受影响。`;
  }
  if (reason === 'rate_limit') {
    const mins = Math.max(1, Math.ceil(backoffMs / 60_000));
    return `[${slug}] GitHub Projects 增量同步触发限流（429/rate limit），已自动退避约 ${mins} 分钟后重试；正常任务派发与 Slack 轮询不受影响。`;
  }
  return `[${slug}] GitHub Projects 增量同步异常已自动退避（${safeErr || 'unknown error'}）；正常任务派发与 Slack 轮询不受影响。`;
}

/**
 * Incrementally mirror repository items (stage:* -> Status, P0-P3 -> Priority) one-way to GitHub Projects v2.
 * Deduplicates unchanged items by (repo, number) { stage, priority, state } hash (zero API calls when unchanged)
 * and backs off automatically on missing_project_scope or 429/rate limit while warning at most once per episode.
 */
export async function syncRepoGithubProject(
  db,
  repoConfig,
  {
    nowMs = Date.now(),
    execFn = execFileAsync,
    force = false,
    includeClosed = false,
    scopeBackoffMs = DEFAULT_PROJECT_SCOPE_BACKOFF_MS,
    rateLimitBackoffMs = DEFAULT_PROJECT_RATE_LIMIT_BACKOFF_MS,
    errorBackoffMs = DEFAULT_PROJECT_ERROR_BACKOFF_MS,
    onWarning = null,
    ...ghOpts
  } = {}
) {
  const scope = resolveScopeComponents(
    typeof repoConfig === 'object' ? repoConfig : { repo: repoConfig }
  );
  const slug = scope?.repo || '';
  const scopeKey = scope?.scopeKey || '';
  if (!slug || !scopeKey) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const authOpts = resolveProjectGhOpts(ghOpts, repoConfig);
  const project = repoConfig?.githubProject;
  const projectId = String(project?.projectId || '').trim();
  if (!project?.enabled || !projectId) {
    return {
      ok: true,
      skipped: true,
      reason: 'project_disabled',
      repo: slug,
      projectId: '',
      syncedCount: 0,
      skippedUnchangedCount: 0,
      failedCount: 0,
      warned: false,
      warning: '',
      results: [],
    };
  }

  const prevStateRaw = getGithubProjectSyncState(db, scopeKey);
  const prevState =
    prevStateRaw && prevStateRaw.projectId === projectId
      ? prevStateRaw
      : {
          projectId,
          backoffUntil: 0,
          backoffReason: '',
          consecutiveFailures: 0,
          warnedKey: '',
          warnedAt: 0,
          lastError: '',
          lastSyncedAt: 0,
          updatedAt: 0,
        };

  if (!force && Number(prevState.backoffUntil || 0) > nowMs) {
    return {
      ok: false,
      skipped: true,
      reason: prevState.backoffReason || 'backoff_active',
      repo: slug,
      projectId,
      backoffUntil: Number(prevState.backoffUntil),
      syncedCount: 0,
      skippedUnchangedCount: 0,
      failedCount: 0,
      warned: false,
      warning: '',
      error: prevState.lastError || '',
      results: [],
    };
  }

  const [owner] = slug.split('/');
  const effectiveMode = normalizeProjectMode(project?.mode || 'factory-v3');
  const allItems = typeof db?.listRepoItems === 'function' ? db.listRepoItems({ scopeKey, limit: 500 }) : [];
  const existingMirrors =
    typeof db?.listGithubProjectMirrors === 'function' ? db.listGithubProjectMirrors(scopeKey) : [];
  const mirrorByNumber = new Map(existingMirrors.map((m) => [Number(m.number), m]));

  const targetItems = allItems.filter((item) => {
    const num = Number(item?.number || 0);
    if (!num) return false;
    if (String(item?.state || 'open').toLowerCase() !== 'closed') return true;
    return includeClosed || mirrorByNumber.has(num);
  });

  const results = [];
  let syncedCount = 0;
  let skippedUnchangedCount = 0;
  let failedCount = 0;
  let lastTransientFailure = '';

  const emitBackoff = async (reason, backoffMs, safeErr) => {
    const nextFailures = Number(prevState.consecutiveFailures || 0) + 1;
    const backoffUntil = nowMs + Math.max(1000, backoffMs);
    const warnedKey = `${reason}:${projectId}`;
    const shouldWarn = prevState.warnedKey !== warnedKey;
    const warning = buildProjectSyncWarningText(slug, reason, backoffMs, safeErr);

    writeRepoProjectSyncState(
      db,
      scopeKey,
      {
        ...prevState,
        projectId,
        backoffUntil,
        backoffReason: reason,
        consecutiveFailures: nextFailures,
        warnedKey,
        warnedAt: shouldWarn ? nowMs : Number(prevState.warnedAt || 0),
        lastError: safeErr,
        updatedAt: nowMs,
      },
      nowMs
    );

    if (shouldWarn && typeof onWarning === 'function') {
      try {
        await onWarning({
          repo: slug,
          projectId,
          reason,
          warning,
          backoffUntil,
          error: safeErr,
        });
      } catch {
        // Alert callback failures must never abort sync/dispatch loops
      }
    }

    return {
      backoffUntil,
      shouldWarn,
      warning: shouldWarn ? warning : '',
    };
  };

  for (const item of targetItems) {
    const number = Number(item?.number || 0);
    const kind = item?.kind === 'pr' || item?.pull_request ? 'pr' : 'issue';
    const hash = computeProjectMirrorHash(item, project);
    const prevMirror = mirrorByNumber.get(number) || null;

    if (
      !force &&
      prevMirror &&
      String(prevMirror.project_id || '') === projectId &&
      String(prevMirror.mirror_hash || '') === hash
    ) {
      skippedUnchangedCount++;
      continue;
    }

    try {
      const synced = await syncSingleProjectItem({
        slug,
        owner,
        project,
        item,
        effectiveMode,
        prevMirror,
        execFn,
        ...authOpts,
      });

      if (typeof db?.upsertGithubProjectMirror === 'function') {
        db.upsertGithubProjectMirror(
          {
            scopeKey,
            gitHost: scope.gitHost,
            accountId: scope.accountId,
            repo: slug,
            number,
            project_id: projectId,
            project_item_id: synced.projectItemId,
            mirror_hash: hash,
            stage: extractItemStage(item),
            priority: synced.priority,
            state: String(item?.state || 'open').trim().toLowerCase() || 'open',
            status_value: synced.status,
            priority_value: synced.priority,
            last_synced_at: nowMs,
          },
          nowMs
        );
      }

      syncedCount++;
      results.push({
        number,
        kind,
        ok: true,
        mutated: synced.mutated,
        projectItemId: synced.projectItemId,
        status: synced.status,
        priority: synced.priority,
      });
    } catch (err) {
      const safeErr = redactSensitiveText(
        String(err?.stderr || err?.message || err || 'project sync failed')
      ).trim();
      const missingScope = isMissingProjectScopeError(safeErr);
      const rateLimited = !missingScope && (isGithubRateLimitError(err) || isGithubRateLimitError(safeErr));

      if (missingScope || rateLimited) {
        const reason = missingScope ? 'missing_project_scope' : 'rate_limit';
        const prevFailures = Number(prevState.consecutiveFailures || 0);
        const expFactor = Math.min(8, Math.pow(2, prevFailures));
        const backoffMs = missingScope
          ? Math.max(1000, Number(scopeBackoffMs) || DEFAULT_PROJECT_SCOPE_BACKOFF_MS)
          : Math.max(
              parseRetryAfterMs(err) || parseRetryAfterMs(safeErr),
              Math.min(
                60 * 60_000,
                (Math.max(1000, Number(rateLimitBackoffMs) || DEFAULT_PROJECT_RATE_LIMIT_BACKOFF_MS)) *
                  expFactor
              )
            );
        const info = await emitBackoff(reason, backoffMs, safeErr);
        results.push({ number, kind, ok: false, error: safeErr });
        failedCount++;
        return {
          ok: false,
          skipped: false,
          aborted: true,
          reason,
          repo: slug,
          projectId,
          projectNumber: Number(project?.number || 0),
          backoffUntil: info.backoffUntil,
          warned: info.shouldWarn,
          warning: info.warning,
          error: safeErr,
          syncedCount,
          skippedUnchangedCount,
          failedCount,
          results,
        };
      }

      lastTransientFailure = safeErr;
      failedCount++;
      results.push({ number, kind, ok: false, error: safeErr });
    }
  }

  if (failedCount === 0) {
    if (
      prevState.backoffUntil ||
      prevState.warnedKey ||
      prevState.consecutiveFailures ||
      syncedCount > 0
    ) {
      writeRepoProjectSyncState(
        db,
        scopeKey,
        {
          projectId,
          backoffUntil: 0,
          backoffReason: '',
          consecutiveFailures: 0,
          warnedKey: '',
          warnedAt: 0,
          lastError: '',
          lastSyncedAt: syncedCount > 0 ? nowMs : Number(prevState.lastSyncedAt || 0),
          updatedAt: nowMs,
        },
        nowMs
      );
    }
    return {
      ok: true,
      skipped: false,
      aborted: false,
      repo: slug,
      projectId,
      projectNumber: Number(project?.number || 0),
      syncedCount,
      skippedUnchangedCount,
      failedCount: 0,
      warned: false,
      warning: '',
      results,
    };
  }

  if (syncedCount === 0 && failedCount > 0) {
    const expFactor = Math.min(8, Math.pow(2, Number(prevState.consecutiveFailures || 0)));
    const backoffMs = Math.min(
      15 * 60_000,
      Math.max(1000, Number(errorBackoffMs) || DEFAULT_PROJECT_ERROR_BACKOFF_MS) * expFactor
    );
    const info = await emitBackoff('github_project_error', backoffMs, lastTransientFailure);
    return {
      ok: false,
      skipped: false,
      aborted: false,
      reason: 'github_project_error',
      repo: slug,
      projectId,
      projectNumber: Number(project?.number || 0),
      backoffUntil: info.backoffUntil,
      warned: info.shouldWarn,
      warning: info.warning,
      error: lastTransientFailure,
      syncedCount,
      skippedUnchangedCount,
      failedCount,
      results,
    };
  }

  return {
    ok: false,
    skipped: false,
    aborted: false,
    reason: 'partial_failure',
    repo: slug,
    projectId,
    projectNumber: Number(project?.number || 0),
    syncedCount,
    skippedUnchangedCount,
    failedCount,
    warned: false,
    warning: '',
    error: lastTransientFailure,
    results,
  };
}
