import { normalizeRepoSlug } from '../config.mjs';
import { attachDependencyStateToTasks } from '../dag.mjs';
import { executeDispatchTarget } from '../dispatcher.mjs';
import { extractItemSignals } from '../factory-protocol.mjs';
import { postGitHubComment, syncRepo, syncSingleTask } from '../github-sync.mjs';
import { runTickOnce } from '../orchestrator.mjs';
import { selectDispatchTargets } from '../pool-scheduler.mjs';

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

export async function opReadTask(db, { repo, number, refresh = false }) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (refresh) {
    await syncSingleTask(db, slug, num);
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
  { repo = '', number, subscriptionId = '', memberId = '', slot = '' } = {}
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
  return { released };
}

export async function opReplyTask(db, { repo, number, body, dryRun = false }) {
  const slug = normalizeRepoSlug(repo);
  const num = Number(number);
  const text = String(body || '').trim();
  if (!slug || !Number.isFinite(num) || num <= 0) {
    throw new Error('Valid --repo and --number are required');
  }
  if (!text) {
    throw new Error('Comment body cannot be empty');
  }
  if (dryRun) {
    return { dryRun: true, repo: slug, number: num, body: text };
  }
  const comment = await postGitHubComment(slug, num, text);
  await syncSingleTask(db, slug, num);
  return { posted: true, id: comment.id, html_url: comment.html_url };
}

export async function opSyncNow(
  db,
  cfg,
  { repo = '', forceFull = false, evaluateOnly = false } = {}
) {
  const rawRepo = String(repo || '').trim();
  if (rawRepo) {
    const slug = normalizeRepoSlug(rawRepo);
    if (!slug) {
      throw new Error(`Invalid repository slug: ${repo}`);
    }
    const targetRepo = cfg.repos.find((r) => r.repo === slug);
    if (!targetRepo) throw new Error(`Repo not configured: ${slug}`);
    return syncRepo(db, targetRepo, { forceFull: Boolean(forceFull) });
  }
  if (evaluateOnly) {
    return runTickOnce(db, cfg, { skipSync: true });
  }
  return runTickOnce(db, cfg);
}
