import { createDefaultConfig, loadConfig, normalizeGithubAccountId, normalizeRepoSlug } from '../config.mjs';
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

export async function performManualTrigger(
  db,
  cfg,
  { repo, number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  const slug = normalizeRepoSlug(repo);
  const item = db.getRepoItem(slug, Number(number));
  if (!item) {
    throw new Error(
      `Task not cached locally yet: ${slug}#${number}. Run "dispatch task read --repo ${slug} --number ${number} --refresh" first.`
    );
  }
  const sub =
    (subscriptionId
      ? cfg.subscriptions.find((s) => s.id === subscriptionId)
      : cfg.subscriptions.find((s) => s.repo === slug && s.enabled)) || null;
  if (!sub) {
    throw new Error(
      `No matching subscription found for ${slug} (subscriptionId=${subscriptionId || 'auto'})`
    );
  }

  const nowMs = Date.now();
  const events = db.listRepoEvents(slug, Number(number));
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
  { repo = '', stage = '', priority = '', state = 'open', kind = '', query = '', assignee = '', limit = 100 } = {}
) {
  const rawRepo = String(repo || '').trim();
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const cleanAssignee = String(assignee || '').trim().replace(/^@+/, '').toLowerCase();
  const rawItems = db.listRepoItems({
    repo: slug,
    stage: stage || '',
    priority: priority || '',
    state: state || 'open',
    kind: kind || '',
    query: query || '',
    assignee: cleanAssignee,
    limit: cleanAssignee ? Math.max(500, limit || 100) : limit || 100,
  });
  let items = attachDependencyStateToTasks(db, rawItems).map((item) => ({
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
      .slice(0, limit || 100);
  }
  return { count: items.length, tasks: items };
}

export async function opReadTask(
  db,
  { repo, number, refresh = false, cfg = null, configPath = '', secretsPath = '', execFn = null } = {}
) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (refresh) {
    const effectiveCfg = cfg || loadConfigBestEffort(configPath);
    const scoped = resolveScopedGithubAccountStrict(effectiveCfg, { repo: slug });
    await syncSingleTask(db, slug, num, {
      cfg: effectiveCfg,
      configPath,
      secretsPath,
      ...(scoped?.id ? { accountId: scoped.id } : {}),
      ...(execFn ? { execFn } : {}),
    });
  }
  const rawItem = db.getRepoItem(slug, num);
  if (!rawItem) {
    throw new Error(`Task not found: ${slug}#${num}. Pass --refresh to fetch from GitHub.`);
  }
  const item = attachDependencyStateToTasks(db, [rawItem])[0] || rawItem;
  const events = db.listRepoEvents(slug, num);
  const signals = extractItemSignals(item, events);
  const dispatchLogs = db.listDispatchLogs({ repo: slug, number: num, limit: 20 });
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
  { repo, number, subscriptionId = '', slot = '', dryRun = false, force = true }
) {
  return performManualTrigger(db, cfg, {
    repo,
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
    number,
    subscriptionId = '',
    memberId = '',
    slot = '',
    resetRework = false,
    cfg = null,
    nowMs = Date.now(),
  } = {}
) {
  const rawRepo = String(repo || '').trim();
  const slug = rawRepo ? normalizeRepoSlug(rawRepo) : '';
  if (rawRepo && !slug) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  const cleanSub = String(subscriptionId || '').trim();
  const cleanMember = String(memberId || '').trim();
  const cleanSlot = String(slot || '').trim();
  const hasNumber = number !== undefined && number !== null && Number.isFinite(Number(number));
  if (!slug && !hasNumber && !cleanSub && !cleanMember && !cleanSlot) {
    throw new Error(
      'At least one filter (--repo, --number, --sub, --member, or --slot) is required to release slots'
    );
  }
  const released = db.releaseOccupancy({
    repo: slug,
    number,
    subscriptionId: cleanSub,
    memberId: cleanMember,
    slot: cleanSlot,
  });
  if (resetRework) {
    const resetRes = opResetRework(db, cfg, {
      repo: slug,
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
  { repo = '', number, subscriptionId = '', nowMs = Date.now() } = {}
) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isInteger(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  const cleanSub = String(subscriptionId || '').trim();
  const targetSubIds = new Set();
  if (cleanSub) {
    targetSubIds.add(cleanSub);
  } else {
    for (const s of cfg?.subscriptions || []) {
      if (s && s.repo === slug && String(s.role || '').toLowerCase() !== 'control') {
        targetSubIds.add(s.id);
      }
    }
    const rows = db?.conn
      ? db.conn
          .prepare('SELECT DISTINCT subscription_id FROM label_epochs WHERE repo = ? AND number = ?')
          .all(slug, num)
      : [];
    for (const r of rows) {
      if (r?.subscription_id) {
        const subObj = (cfg?.subscriptions || []).find((s) => s && s.id === r.subscription_id);
        if (!subObj || String(subObj.role || '').toLowerCase() !== 'control') {
          targetSubIds.add(r.subscription_id);
        }
      }
    }
  }

  const resetSubscriptions = [];
  for (const subId of targetSubIds) {
    resetSubscriptions.push(
      resetReworkCounter(db, {
        subscriptionId: subId,
        repo: slug,
        number: num,
        nowMs,
      })
    );
    db.upsertSubscriptionItem(
      subId,
      slug,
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
