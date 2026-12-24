import { createDefaultConfig, loadConfig, normalizeGithubAccountId, normalizeRepoSlug } from '../config.mjs';
import { parseScopeKey, resolveScopeComponents, resolveTargetScopeFilter } from '../scope-key.mjs';
import { attachDependencyStateToTasks } from '../dag.mjs';
import { executeDispatchTarget } from '../dispatcher.mjs';
import { extractItemSignals } from '../factory-protocol.mjs';
import { createSanitizedGithubError, resolveScopedGithubAccountStrict } from '../github-accounts.mjs';
import { postGitHubComment, syncRepo, syncSingleTask } from '../github-sync.mjs';
import { runTickOnce } from '../orchestrator.mjs';
import { getConfigPath } from '../paths.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';
import { resetReworkCounter } from '../rule-engine.mjs';

function loadConfigBestEffort(configPath = '') {
  try {
    return loadConfig(configPath || getConfigPath());
  } catch {
    return createDefaultConfig();
  }
}

function resolveTaskOpScope(cfg = null, { repo = '', scopeKey = '', subscriptionId = '' } = {}) {
  const cleanSubId = String(subscriptionId || '').trim();
  if (cleanSubId && cfg?.subscriptions) {
    const sub = (cfg.subscriptions || []).find((s) => s.id === cleanSubId);
    if (sub) return resolveScopeComponents(sub);
  }
  const explicitKey = String(scopeKey || '').trim();
  if (explicitKey) {
    return resolveScopeComponents({ scopeKey: explicitKey, ...(repo ? { repo } : {}) });
  }
  const rawRepo = String(repo || '').trim();
  if (rawRepo && parseScopeKey(rawRepo)) {
    return resolveScopeComponents({ scopeKey: rawRepo });
  }
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (!slug) return null;
  const matched = (cfg?.repos || []).filter((r) => r.repo.toLowerCase() === slug.toLowerCase());
  if (matched.length === 1) return resolveScopeComponents(matched[0]);
  return resolveScopeComponents({ repo: slug });
}

export async function performManualTrigger(
  db,
  cfg,
  { repo = '', scopeKey = '', number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  const sub =
    (subscriptionId
      ? cfg.subscriptions.find((s) => s.id === subscriptionId)
      : (() => {
          const sc = resolveTaskOpScope(cfg, { repo, scopeKey });
          return cfg.subscriptions.find(
            (s) => s.enabled && (sc?.scopeKey && s.scopeKey ? s.scopeKey === sc.scopeKey : s.repo === sc?.repo)
          );
        })()) || null;
  const scope = resolveTaskOpScope(cfg, { repo: repo || sub?.repo || '', scopeKey: scopeKey || sub?.scopeKey || '', subscriptionId });
  const slug = scope?.repo || normalizeRepoSlug(repo);
  const resolvedScopeKey = scope?.scopeKey || '';
  const item = resolvedScopeKey ? db.getRepoItem(resolvedScopeKey, Number(number)) : null;
  if (!item) {
    throw new Error(
      `Task not cached locally yet: ${slug}#${number}. Run "dispatch task read --repo ${slug} --number ${number} --refresh" first.`
    );
  }
  if (!sub) {
    throw new Error(
      `No matching subscription found for ${slug} (subscriptionId=${subscriptionId || 'auto'})`
    );
  }

  const nowMs = Date.now();
  const events = db.listRepoEvents(resolvedScopeKey, Number(number));
  const signals = extractItemSignals(item, events, nowMs);
  const { targets } = selectDispatchTargets(db, sub, item, signals, {
    nowMs,
    slotOverride: slot,
    force,
  });

  if (targets.length === 0) {
    throw new Error(`Scheduler returned no targets for ${sub.id}`);
  }

  const results = [];
  for (const target of targets) {
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals,
      triggerReason: 'manual_trigger',
      ignoreCooldown: true,
      force,
      dryRun,
      nowMs,
    });
    results.push(res);
  }

  return results.length === 1 ? results[0] : { ...results[0], results };
}

export function opListTasks(
  db,
  { repo = '', scopeKey = '', cfg = null, stage = '', priority = '', state = 'open', kind = '', query = '', assignee = '', limit = 100 } = {}
) {
  const explicitScopeKey = resolveTargetScopeFilter({ repo, scopeKey });
  const slug = explicitScopeKey
    ? parseScopeKey(explicitScopeKey)?.repo || ''
    : repo
      ? normalizeRepoSlug(repo)
      : '';
  if (repo && !slug && !explicitScopeKey) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  let resolvedScopeKey = explicitScopeKey || '';
  if (!resolvedScopeKey && slug && cfg?.repos) {
    const matched = (cfg.repos || []).filter((r) => r.repo.toLowerCase() === slug.toLowerCase());
    if (matched.length === 1) resolvedScopeKey = matched[0].scopeKey;
  }
  const cleanAssignee = String(assignee || '').trim().replace(/^@+/, '').toLowerCase();
  const requestedLimit = Number(limit) || 100;
  const needPostFilter = cleanAssignee || (slug && !resolvedScopeKey);
  const rawItems = db.listRepoItems({
    ...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
    stage: stage || '',
    priority: priority || '',
    state: state || 'open',
    kind: kind || '',
    query: query || '',
    assignee: cleanAssignee,
    limit: needPostFilter ? Math.max(500, requestedLimit) : requestedLimit,
  });
  const slugScopedItems =
    slug && !resolvedScopeKey
      ? rawItems.filter((item) => String(item?.repo || '').toLowerCase() === slug.toLowerCase())
      : rawItems;
  let items = attachDependencyStateToTasks(db, slugScopedItems).map((item) => ({
    ...item,
    assignees: Array.isArray(item.assignees) ? item.assignees : [],
  }));
  if (cleanAssignee) {
    items = items
      .filter((item) =>
        item.assignees.some(
          (a) => String(a || '').trim().replace(/^@+/, '').toLowerCase() === cleanAssignee
        )
      )
      .slice(0, requestedLimit);
  } else if (slug && !resolvedScopeKey) {
    items = items.slice(0, requestedLimit);
  }
  return { count: items.length, tasks: items };
}

export async function opReadTask(
  db,
  { repo = '', scopeKey = '', number, refresh = false, cfg = null, configPath = '', secretsPath = '', execFn = null } = {}
) {
  const effectiveCfg = cfg || (configPath ? loadConfigBestEffort(configPath) : null);
  const scope = resolveTaskOpScope(effectiveCfg, { repo, scopeKey });
  const slug = scope?.repo || '';
  const resolvedScopeKey = scope?.scopeKey || '';
  const num = Number(number);
  if (!slug || !resolvedScopeKey || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (refresh) {
    const syncCfg = effectiveCfg || loadConfigBestEffort(configPath);
    const repoObj =
      (syncCfg?.repos || []).find((r) => r.scopeKey === resolvedScopeKey) ||
      { scopeKey: resolvedScopeKey, gitHost: scope.gitHost, githubAccountId: scope.githubAccountId, repo: slug };
    const scoped = resolveScopedGithubAccountStrict(syncCfg, { repo: repoObj });
    await syncSingleTask(db, repoObj, num, {
      cfg: syncCfg,
      configPath,
      secretsPath,
      ...(scoped?.id ? { accountId: scoped.id } : {}),
      ...(execFn ? { execFn } : {}),
    });
  }
  const rawItem = db.getRepoItem(resolvedScopeKey, num);
  if (!rawItem) {
    throw new Error(`Task not found: ${slug}#${num}. Pass --refresh to fetch from GitHub.`);
  }
  const item = attachDependencyStateToTasks(db, [rawItem])[0] || rawItem;
  const events = db.listRepoEvents(resolvedScopeKey, num);
  const signals = extractItemSignals(item, events);
  const dispatchLogs = db.listDispatchLogs({ scopeKey: resolvedScopeKey, number: num, limit: 20 });
  return {
    item,
    signals,
    dependencyState: item.dependencyState || 'ready',
    blockedByOpen: item.blockedByOpen || [],
    events,
    dispatchLogs,
  };
}

export async function opTriggerTask(
  db,
  cfg,
  { repo = '', scopeKey = '', number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  return performManualTrigger(db, cfg, {
    repo,
    scopeKey,
    number,
    subscriptionId: subscriptionId || '',
    slot: slot || '',
    dryRun: Boolean(dryRun),
    force: force !== false,
  });
}

export function opReleaseSlot(
  db,
  {
    repo = '',
    scopeKey = '',
    number,
    subscriptionId = '',
    memberId = '',
    slot = '',
    resetRework = false,
    cfg = null,
    nowMs = Date.now(),
  } = {}
) {
  const explicitScopeKey = resolveTargetScopeFilter({ repo, scopeKey });
  const slug = explicitScopeKey
    ? parseScopeKey(explicitScopeKey)?.repo || ''
    : repo
      ? normalizeRepoSlug(repo)
      : '';
  if (repo && !slug && !explicitScopeKey) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const cleanSub = String(subscriptionId || '').trim();
  const cleanMember = String(memberId || '').trim();
  const cleanSlot = String(slot || '').trim();
  const hasNumber = number !== undefined && number !== null && Number.isFinite(Number(number));
  if (!slug && !explicitScopeKey && !hasNumber && !cleanSub && !cleanMember && !cleanSlot) {
    throw new Error(
      'At least one filter (--repo, --number, --sub, --member, or --slot) is required to release slots'
    );
  }
  const resolvedScope = resolveTaskOpScope(cfg, { repo: slug, scopeKey: explicitScopeKey || '', subscriptionId: cleanSub });
  let released = 0;
  if (explicitScopeKey || !slug) {
    released = db.releaseOccupancy({
      ...(resolvedScope?.scopeKey ? { scopeKey: resolvedScope.scopeKey } : {}),
      number,
      subscriptionId: cleanSub,
      memberId: cleanMember,
      slot: cleanSlot,
    });
  } else {
    const activeMatching = db
      .listActiveOccupancy({ number, subscriptionId: cleanSub, memberId: cleanMember, nowMs: 0 })
      .filter((o) => String(o?.repo || '').toLowerCase() === slug.toLowerCase());
    const scopeKeys = Array.from(new Set(activeMatching.map((o) => o.scope_key).filter(Boolean)));
    if (scopeKeys.length === 0 && resolvedScope?.scopeKey) {
      scopeKeys.push(resolvedScope.scopeKey);
    }
    for (const sk of scopeKeys) {
      released += db.releaseOccupancy({
        scopeKey: sk,
        number,
        subscriptionId: cleanSub,
        memberId: cleanMember,
        slot: cleanSlot,
      });
    }
  }
  if (resetRework) {
    const resetRes = opResetRework(db, cfg, {
      repo: slug || resolvedScope?.repo || '',
      scopeKey: resolvedScope?.scopeKey || '',
      number,
      subscriptionId: cleanSub,
      nowMs,
    });
    return {
      ok: true,
      released,
      resetRework: true,
      repo: resetRes.repo,
      number: resetRes.number,
      resetSubscriptions: resetRes.resetSubscriptions,
    };
  }
  return { released };
}

export function opResetRework(
  db,
  cfg,
  { repo = '', scopeKey = '', number, subscriptionId = '', nowMs = Date.now() } = {}
) {
  const scope = resolveTaskOpScope(cfg, { repo, scopeKey, subscriptionId });
  const slug = scope?.repo || '';
  const resolvedScopeKey = scope?.scopeKey || '';
  const num = Number(number);
  if (!slug || !resolvedScopeKey || !Number.isInteger(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  const cleanSub = String(subscriptionId || '').trim();
  const targetSubIds = new Set();
  if (cleanSub) {
    targetSubIds.add(cleanSub);
  } else {
    for (const s of cfg?.subscriptions || []) {
      if (s && (s.scopeKey ? s.scopeKey === resolvedScopeKey : s.repo === slug) && String(s.role || '').toLowerCase() !== 'control') {
        targetSubIds.add(s.id);
      }
    }
    const epochSubs =
      typeof db?.listLabelEpochSubscriptions === 'function'
        ? db.listLabelEpochSubscriptions(resolvedScopeKey, num)
        : [];
    for (const subId of epochSubs) {
      if (subId) {
        const subObj = (cfg?.subscriptions || []).find((s) => s && s.id === subId);
        if (!subObj || String(subObj.role || '').toLowerCase() !== 'control') {
          targetSubIds.add(subId);
        }
      }
    }
  }

  const resetSubscriptions = [];
  for (const subId of targetSubIds) {
    resetSubscriptions.push(
      resetReworkCounter(db, {
        subscriptionId: subId,
        scopeKey: resolvedScopeKey,
        repo: slug,
        number: num,
        nowMs,
      })
    );
    db.upsertSubscriptionItem(
      subId,
      resolvedScopeKey,
      num,
      {
        pending_dispatch: 0,
        last_dispatch_action: 'rework_counter_reset',
      },
      nowMs
    );
  }

  return {
    ok: true,
    repo: slug,
    number: num,
    resetSubscriptions,
  };
}

export async function opReplyTask(
  db,
  {
    repo,
    number,
    body,
    dryRun = false,
    subscriptionId = '',
    memberId = '',
    accountId = '',
    cfg = null,
    configPath = '',
    secretsPath = '',
    execFn = null,
  }
) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  const text = String(body || '').trim();
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (!text) {
    throw new Error('Comment body cannot be empty');
  }
  const effectiveCfg = cfg || loadConfigBestEffort(configPath);
  const explicitAccountId = normalizeGithubAccountId(accountId);
  let resolvedAccount = null;
  if (explicitAccountId) {
    resolvedAccount =
      (effectiveCfg.githubAccounts || []).find((a) => a && a.id === explicitAccountId) || null;
    if (!resolvedAccount) {
      throw createSanitizedGithubError(
        `配置的 GitHub 账号 "${explicitAccountId}" 不存在或已删除`,
        { code: 'github_account_auth_failed', accountId: explicitAccountId }
      );
    }
  } else {
    resolvedAccount = resolveScopedGithubAccountStrict(effectiveCfg, {
      repo: slug,
      subscription: subscriptionId || null,
      member: memberId || null,
    });
  }
  if (dryRun) {
    return {
      dryRun: true,
      repo: slug,
      number: num,
      body: text,
      ...(resolvedAccount
        ? { accountId: resolvedAccount.id, expectedLogin: resolvedAccount.login || '' }
        : {}),
    };
  }
  const authOpts = {
    cfg: effectiveCfg,
    configPath,
    secretsPath,
    ...(resolvedAccount?.id ? { accountId: resolvedAccount.id } : {}),
    ...(execFn ? { execFn } : {}),
  };
  const comment = await postGitHubComment(slug, num, text, authOpts);
  const actualAuthor = String(comment?.user?.login || '').trim().replace(/^@+/, '');
  const expectedLogin = String(resolvedAccount?.login || '').trim().replace(/^@+/, '');
  if (expectedLogin && actualAuthor && actualAuthor.toLowerCase() !== expectedLogin.toLowerCase()) {
    throw createSanitizedGithubError(
      `github_identity_mismatch: task reply author @${actualAuthor} != expected @${expectedLogin}`,
      { code: 'github_identity_mismatch', accountId: resolvedAccount?.id || '' }
    );
  }
  await syncSingleTask(db, slug, num, authOpts);
  return {
    posted: true,
    id: comment.id,
    html_url: comment.html_url,
    ...(resolvedAccount ? { accountId: resolvedAccount.id, authorLogin: actualAuthor || expectedLogin } : {}),
  };
}

export async function opSyncNow(
  db,
  cfg,
  { repo = '', forceFull = false, evaluateOnly = false, secretsPath = '', execFn = null } = {}
) {
  const rawRepo = String(repo || '').trim();
  if (rawRepo) {
    const slug = normalizeRepoSlug(rawRepo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${repo}`);
    }
    const targetRepo = cfg.repos.find((r) => r.repo === slug);
    if (!targetRepo) throw new Error(`Repo not configured: ${slug}`);
    return syncRepo(db, targetRepo, {
      forceFull: Boolean(forceFull),
      cfg,
      secretsPath,
      ...(execFn ? { execFn } : {}),
    });
  }
  if (evaluateOnly) {
    return runTickOnce(db, cfg, { skipSync: true, secretsPath, ...(execFn ? { execFn } : {}) });
  }
  return runTickOnce(db, cfg, { secretsPath, ...(execFn ? { execFn } : {}) });
}
