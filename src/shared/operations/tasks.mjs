import { createDefaultConfig, loadConfig, normalizeGithubAccountId, normalizeRepoSlug } from '../config.mjs';
import { parseScopeKey, resolveScopeComponents, resolveTargetScopeFilter } from '../scope-key.mjs';
import { attachDependencyStateToTasks } from '../dag.mjs';
import { executeDispatchTarget } from '../dispatcher.mjs';
import { extractItemSignals, STAGE_LABELS } from '../factory-protocol.mjs';
import { createSanitizedGithubError, resolveScopedGithubAccountStrict } from '../github-accounts.mjs';
import { postGitHubComment, syncRepo, syncSingleTask } from '../github-sync.mjs';
import { buildLeaseTakeoverContext } from '../lease-takeover.mjs';
import { runTickOnce } from '../orchestrator.mjs';
import { getConfigPath } from '../paths.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';
import { matchesLabelCompoundRule, resetReworkCounter } from '../rule-engine.mjs';
import { classifyLeaseForSubscription } from '../stale-lease-guard.mjs';
import { getPendingRebindsMap } from '../pending-rebinds-store.mjs';
import { promoteReadyPendingRebinds } from './pending-rebinds.mjs';
import { resolveConfiguredRepoScope } from './repos.mjs';

function buildTaskTakeoverOpts(item, subscriptions = [], resolvedScopeKey = '', slug = '', nowMs = Date.now()) {
  const repoSubs = (Array.isArray(subscriptions) ? subscriptions : []).filter(
    (s) => s && (s.scopeKey && resolvedScopeKey ? s.scopeKey === resolvedScopeKey : s.repo === slug)
  );
  if (repoSubs.length === 0) return { repoSubs: [], takeoverOpts: null };
  const ctx = buildLeaseTakeoverContext({
    item,
    repoSubs,
    matchRuleFn: matchesLabelCompoundRule,
    classifyLeaseFn: classifyLeaseForSubscription,
    stageLabels: STAGE_LABELS,
    nowMs,
  });
  return { repoSubs, takeoverOpts: ctx ? { takeoverCtx: ctx } : null };
}

function loadConfigBestEffort(configPath = '') {
  try {
    return loadConfig(configPath || getConfigPath());
  } catch {
    return createDefaultConfig();
  }
}

function resolveTaskOpScope(cfg = null, { repo = '', scopeKey = '', subscriptionId = '', accountId = '' } = {}) {
  const resolved = resolveConfiguredRepoScope(cfg, {
    repo,
    scopeKey,
    accountId,
    subscriptionId,
    allowUnconfigured: true,
  });
  return resolved ? { ...resolved.scope, repoConfig: resolved.repoConfig, isConfigured: resolved.isConfigured } : null;
}

export async function performManualTrigger(
  db,
  cfg,
  {
    repo = '',
    scopeKey = '',
    number,
    subscriptionId = '',
    slot = '',
    dryRun = false,
    force = undefined,
    controlNodeId = undefined,
    env = undefined,
    hostRegistry = undefined,
  }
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
  const effectiveForce = force !== undefined ? Boolean(force) : !Boolean(dryRun);
  const { repoSubs, takeoverOpts } = buildTaskTakeoverOpts(item, cfg.subscriptions, resolvedScopeKey, slug, nowMs);
  const events = db.listRepoEvents(resolvedScopeKey, Number(number), { limit: null });
  const signals = extractItemSignals(item, events, nowMs, takeoverOpts);
  const { targets, ignoredStaleLeases } = selectDispatchTargets(db, sub, item, signals, {
    nowMs,
    slotOverride: slot,
    force: effectiveForce,
    repoSubs,
  });

  if (targets.length === 0) {
    throw new Error(`Scheduler returned no targets for ${sub.id}`);
  }

  const ignoredSummary =
    Array.isArray(ignoredStaleLeases) && ignoredStaleLeases.length > 0
      ? ignoredStaleLeases.map((l) => ({
          slot: l.slot || '',
          unit: l.unit || '',
          nonce: l.nonce || '',
          expiresAt: l.expiresAt || '',
        }))
      : null;

  const results = [];
  for (const target of targets) {
    const res = await executeDispatchTarget(db, cfg, {
      subscription: sub,
      target,
      item,
      signals,
      triggerReason: 'manual_trigger',
      ignoreCooldown: true,
      force: effectiveForce,
      dryRun,
      ...(controlNodeId !== undefined ? { controlNodeId } : {}),
      ...(env ? { env } : {}),
      ...(hostRegistry ? { hostRegistry } : {}),
      nowMs,
    });
    results.push(ignoredSummary ? { ...res, ignoredStaleLeases: ignoredSummary } : res);
  }

  return results.length === 1
    ? results[0]
    : { ...results[0], ...(ignoredSummary ? { ignoredStaleLeases: ignoredSummary } : {}), results };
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
  if (!resolvedScopeKey && slug && cfg) {
    const scoped = resolveConfiguredRepoScope(cfg, { repo: slug, allowUnconfigured: true });
    if (scoped?.isConfigured) {
      resolvedScopeKey = scoped.scopeKey || '';
    }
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
  if (slug && !resolvedScopeKey) {
    const dbScopes = Array.from(new Set(slugScopedItems.map((item) => item?.scope_key).filter(Boolean)));
    if (dbScopes.length >= 2) {
      throw new Error(
        `Ambiguous repository "${slug}" matches ${dbScopes.length} scopes in DB (${dbScopes.join(', ')}); pass --scope-key`
      );
    }
  }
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
  const events = db.listRepoEvents(resolvedScopeKey, num, { limit: null });
  const { takeoverOpts } = buildTaskTakeoverOpts(item, effectiveCfg?.subscriptions, resolvedScopeKey, slug);
  const signals = extractItemSignals(item, events, Date.now(), takeoverOpts);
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
  { repo = '', scopeKey = '', number, subscriptionId = '', slot = '', dryRun = false, force = undefined }
) {
  return performManualTrigger(db, cfg, {
    repo,
    scopeKey,
    number,
    subscriptionId: subscriptionId || '',
    slot: slot || '',
    dryRun: Boolean(dryRun),
    force: force !== undefined ? Boolean(force) : !Boolean(dryRun),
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
    configPath = '',
    hostAdapter = null,
    livenessProbe = undefined,
    livenessAvailable = undefined,
    localConversations = undefined,
    env = process.env,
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
  const resolvedScope =
    slug || explicitScopeKey || cleanSub
      ? resolveTaskOpScope(cfg, { repo: slug, scopeKey: explicitScopeKey || '', subscriptionId: cleanSub })
      : null;
  let targetScopeKey = explicitScopeKey || '';
  if (!targetScopeKey && cleanSub && resolvedScope?.scopeKey) {
    targetScopeKey = resolvedScope.scopeKey;
  } else if (!targetScopeKey && slug) {
    if (resolvedScope?.repoConfig) {
      targetScopeKey = resolvedScope.scopeKey;
    } else {
      const activeMatching = db
        .listActiveOccupancy({ number, subscriptionId: cleanSub, memberId: cleanMember, nowMs: 0 })
        .filter((o) => String(o?.repo || '').toLowerCase() === slug.toLowerCase());
      const scopeKeys = Array.from(new Set(activeMatching.map((o) => o.scope_key).filter(Boolean)));
      if (scopeKeys.length >= 2) {
        throw new Error(
          `Ambiguous repository "${slug}" has active occupancies across ${scopeKeys.length} scopes (${scopeKeys.join(', ')}); pass --scope-key`
        );
      }
      if (resetRework && scopeKeys.length === 0 && typeof db.listLabelEpochScopeKeysForRepo === 'function') {
        const epochScopeKeys = db.listLabelEpochScopeKeysForRepo(slug, hasNumber ? number : null);
        if (epochScopeKeys.length >= 2) {
          throw new Error(
            `Ambiguous repository "${slug}" has label_epochs across ${epochScopeKeys.length} scopes (${epochScopeKeys.join(', ')}); pass --scope-key`
          );
        }
        targetScopeKey = epochScopeKeys[0] || resolvedScope?.scopeKey || '';
      } else {
        targetScopeKey = scopeKeys[0] || resolvedScope?.scopeKey || '';
      }
    }
  }
  const released = db.releaseOccupancy({
    ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
    number,
    subscriptionId: cleanSub,
    memberId: cleanMember,
    slot: cleanSlot,
  });
  let promotionPromise = Promise.resolve({ promoted: [], deferred: [], healed: [], pruned: [] });
  if (typeof db?.getKv === 'function' && Object.keys(getPendingRebindsMap(db)).length > 0) {
    let effectiveConfigPath = String(configPath || '').trim();
    if (!effectiveConfigPath) {
      try {
        effectiveConfigPath = getConfigPath();
      } catch (err) {
        console.warn('[tasks] opReleaseSlot skipped auto-promotion without configPath:', err?.message || err);
        effectiveConfigPath = '';
      }
    }
    if (effectiveConfigPath || cfg) {
      const effectiveProbe = livenessProbe ?? (hostAdapter?.capabilities?.livenessProbe || 'none');
      promotionPromise = (async () => {
        let resolvedAvailable = true;
        let resolvedConversations = [];
        if (effectiveProbe === 'api') {
          if (Array.isArray(localConversations)) {
            resolvedAvailable = livenessAvailable === undefined ? true : Boolean(livenessAvailable);
            resolvedConversations = localConversations;
          } else if (livenessAvailable === false) {
            resolvedAvailable = false;
          } else if (typeof hostAdapter?.listSessions === 'function') {
            try {
              const snap = await hostAdapter.listSessions({
                background: true,
                pageSize: 100,
                env,
              });
              resolvedAvailable = snap?.available === true;
              resolvedConversations =
                resolvedAvailable && Array.isArray(snap?.sessions) ? snap.sessions : [];
            } catch (err) {
              console.warn('[tasks] opReleaseSlot listSessions failed:', err?.message || err);
              resolvedAvailable = false;
            }
          } else {
            resolvedAvailable = false;
          }
        }
        return await promoteReadyPendingRebinds({
          db,
          cfg: cfg || null,
          configPath: effectiveConfigPath,
          centerNodeId: String(db?.getClusterState?.()?.centerNodeId || '').trim(),
          centerHostId: hostAdapter?.id || '',
          livenessProbe: effectiveProbe,
          livenessAvailable: resolvedAvailable,
          localConversations: resolvedConversations,
          nowMs,
          ...(targetScopeKey ? { scopeKeys: [targetScopeKey] } : {}),
        });
      })().catch((err) => {
        console.warn('[tasks] opReleaseSlot auto-promotion failed:', err?.message || err);
        return { promoted: [], deferred: [], healed: [], pruned: [] };
      });
    }
  }
  const out = resetRework
    ? (() => {
        const resetRes = opResetRework(db, cfg, {
          repo: slug || resolvedScope?.repo || '',
          scopeKey: targetScopeKey || resolvedScope?.scopeKey || '',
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
      })()
    : { released };
  Object.defineProperty(out, 'promotionPromise', {
    value: promotionPromise,
    enumerable: false,
    configurable: true,
  });
  return out;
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
    scopeKey = '',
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
  const effectiveCfg = cfg || loadConfigBestEffort(configPath);
  const explicitAccountId = normalizeGithubAccountId(accountId);
  const scope = resolveTaskOpScope(effectiveCfg, {
    repo,
    scopeKey,
    subscriptionId,
    accountId: explicitAccountId,
  });
  const slug = scope?.repo || '';
  const resolvedScopeKey = scope?.scopeKey || '';
  const num = Number(number);
  const text = String(body || '').trim();
  if (!slug || !resolvedScopeKey || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (!text) {
    throw new Error('Comment body cannot be empty');
  }
  const repoObj =
    scope?.repoConfig ||
    (effectiveCfg.repos || []).find((r) => r.scopeKey === resolvedScopeKey) ||
    { scopeKey: resolvedScopeKey, gitHost: scope.gitHost, githubAccountId: scope.githubAccountId, repo: slug };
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
      repo: repoObj,
      subscription: subscriptionId || null,
      member: memberId || null,
    });
  }
  if (dryRun) {
    return {
      dryRun: true,
      repo: slug,
      scopeKey: resolvedScopeKey,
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
  await syncSingleTask(db, repoObj, num, authOpts);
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
  { repo = '', scopeKey = '', forceFull = false, evaluateOnly = false, secretsPath = '', execFn = null } = {}
) {
  const rawRepo = String(repo || '').trim();
  const rawScopeKey = String(scopeKey || '').trim();
  if (rawRepo || rawScopeKey) {
    const resolved = resolveConfiguredRepoScope(cfg, {
      repo: rawRepo,
      scopeKey: rawScopeKey,
      allowUnconfigured: false,
    });
    return syncRepo(db, resolved.repoConfig, {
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
