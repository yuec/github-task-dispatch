import { normalizeRepoSlug } from '../../config.mjs';
import { resolveScopeComponents } from '../../scope-key.mjs';

function resolveAnchorScope(opts = {}) {
  return (
    (opts?.scopeKey || opts?.scope_key ? resolveScopeComponents(opts) : null) ||
    (opts?.item?.scope_key || opts?.item?.scopeKey ? resolveScopeComponents(opts.item) : null) ||
    resolveScopeComponents({ repo: opts?.repo || opts?.item?.repo || '' })
  );
}

const PR_LINKED_ISSUE_BODY_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi;
const PR_LINKED_ISSUE_TITLE_RE = /\(#(\d+)\)/g;

/**
 * Delete the persisted task-to-thread anchor row when the target Slack thread is missing.
 */
export function deleteTaskChannelThreadRow(db, { scopeKey = '', repo, number, subscriptionId }) {
  if (!db) return;
  if (typeof db.deleteTaskChannelThread === 'function') {
    const scope = resolveAnchorScope({ scopeKey, repo });
    db.deleteTaskChannelThread({ scopeKey: scope?.scopeKey || '', repo, number, subscriptionId });
  }
}

/**
 * Extract issue numbers referenced by a PR body or title.
 */
export function extractLinkedIssueNumbers(item) {
  if (!item || item.kind !== 'pr') {
    return [];
  }
  const selfNum = Number(item.number || 0);
  const seen = new Set();
  const out = [];

  const pushMatch = (rawNum) => {
    const num = Number(rawNum);
    if (!Number.isSafeInteger(num) || num <= 0 || num === selfNum || seen.has(num)) {
      return;
    }
    seen.add(num);
    out.push(num);
  };

  const body = String(item.body || '');
  for (const match of body.matchAll(PR_LINKED_ISSUE_BODY_RE)) {
    pushMatch(match[1]);
  }

  if (out.length === 0) {
    const title = String(item.title || '');
    for (const match of title.matchAll(PR_LINKED_ISSUE_TITLE_RE)) {
      pushMatch(match[1]);
    }
  }

  return out;
}

/**
 * Resolve the anchored Control channel thread for an Issue or PR, inheriting from linked Issues.
 */
export function resolveTaskThreadAnchor(
  db,
  { item = null, scopeKey = '', repo = '', number = 0, subscriptionId = '', provider = '', channelId = '' } = {}
) {
  const scope = resolveAnchorScope({ scopeKey, repo, item });
  const cleanRepo = scope?.repo || normalizeRepoSlug(repo || item?.repo || '') || String(repo || item?.repo || '').trim();
  const resolvedScopeKey = scope?.scopeKey || '';
  const num = Number(number || item?.number || 0);
  if (!db || typeof db.getTaskChannelThread !== 'function' || !cleanRepo || !resolvedScopeKey || !Number.isFinite(num) || num <= 0) {
    return null;
  }

  const ownAnchor = db.getTaskChannelThread({
    scopeKey: resolvedScopeKey,
    repo: cleanRepo,
    number: num,
    subscriptionId,
    provider,
    channelId,
  });
  if (ownAnchor?.thread_id) {
    return {
      ...ownAnchor,
      inherited: false,
      inheritedFromNumber: null,
    };
  }

  const resolvedItem =
    item && (!item.number || Number(item.number) === num)
      ? item
      : typeof db.getRepoItem === 'function'
        ? db.getRepoItem(resolvedScopeKey, num)
        : null;
  if (resolvedItem?.kind !== 'pr') {
    return null;
  }

  const linkedNumbers = extractLinkedIssueNumbers({
    ...resolvedItem,
    number: Number(resolvedItem.number || num),
  });
  for (const linkedNum of linkedNumbers) {
    const parentAnchor = db.getTaskChannelThread({
      scopeKey: resolvedScopeKey,
      repo: cleanRepo,
      number: linkedNum,
      subscriptionId,
      provider,
      channelId,
    });
    if (parentAnchor?.thread_id) {
      return {
        ...parentAnchor,
        inherited: true,
        inheritedFromNumber: linkedNum,
      };
    }
  }

  return null;
}

/**
 * List all tasks anchored to a specific (subscriptionId, provider, channelId, threadId) thread.
 */
export function listTasksAnchoredToThread(
  db,
  { subscriptionId = '', provider = '', providerId = '', channelId = '', threadId = '' } = {}
) {
  const cleanSub = String(subscriptionId || '').trim();
  const cleanProvider = String(provider || providerId || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!db || !cleanSub || !cleanChannel || !cleanThread) {
    return [];
  }
  if (typeof db.listTasksAnchoredToThread === 'function') {
    return db.listTasksAnchoredToThread({
      subscriptionId: cleanSub,
      provider: cleanProvider,
      channelId: cleanChannel,
      threadId: cleanThread,
    });
  }
  if (typeof db.listTaskChannelThreads === 'function') {
    return db
      .listTaskChannelThreads({ subscriptionId: cleanSub, limit: 500 })
      .filter(
        (row) =>
          row &&
          row.channel_id === cleanChannel &&
          row.thread_id === cleanThread &&
          (!cleanProvider || row.provider === cleanProvider)
      );
  }
  return [];
}

/**
 * Return true when 2 or more distinct task numbers share the same anchored thread.
 */
export function isSharedTaskThread(
  db,
  { subscriptionId = '', provider = '', providerId = '', channelId = '', threadId = '' } = {}
) {
  const rows = listTasksAnchoredToThread(db, {
    subscriptionId,
    provider,
    providerId,
    channelId,
    threadId,
  });
  const distinctNumbers = new Set(
    rows.map((r) => Number(r?.number || 0)).filter((n) => Number.isFinite(n) && n > 0)
  );
  return distinctNumbers.size >= 2;
}

/**
 * Look up the task item anchored to a given channel thread, if any.
 */
export function resolveAnchoredTaskForThread(db, { subscriptionId, providerId, channelId, threadId }) {
  const cleanThread = String(threadId || '').trim();
  if (!db || !cleanThread || typeof db.getTaskByChannelThread !== 'function') {
    return null;
  }
  const anchor = db.getTaskByChannelThread({
    subscriptionId,
    provider: providerId,
    channelId,
    threadId: cleanThread,
  });
  if (!anchor) return null;
  const anchorScope = anchor.scope_key || resolveScopeComponents({ repo: anchor.repo })?.scopeKey || anchor.repo;
  const item =
    typeof db.getRepoItem === 'function' ? db.getRepoItem(anchorScope, anchor.number) : null;
  return {
    scopeKey: anchor.scope_key || anchorScope,
    repo: anchor.repo,
    number: anchor.number,
    title: item?.title || '',
    stage: item?.stage || '',
    html_url: item?.html_url || '',
    threadId: anchor.thread_id || cleanThread,
  };
}

/**
 * Resolve the target task for an inbound Control channel message.
 * Priority:
 * 1. Explicit structured `msg.raw.targetIssueNumber` (strictly bounded to subscription's repo).
 * 2. Referenced message via `msg.raw.replyToMessageId` carrying structured `targetIssueNumber` or `issueNumber`.
 * 3. Thread-level fallback `resolveAnchoredTaskForThread`.
 */
export function resolveInboundTargetTask(
  db,
  { subscription, providerId = '', channelId = '', threadId = '', msg = null, fallbackToThreadAnchor = true } = {}
) {
  const subScope = resolveScopeComponents(subscription);
  const cleanSubId = String(subscription?.id || '').trim();
  const subRepo = subScope?.repo || normalizeRepoSlug(subscription?.repo || '') || String(subscription?.repo || '').trim();
  const subScopeKey = subScope?.scopeKey || '';
  const cleanChannel = String(channelId || msg?.channelId || '').trim();
  const cleanThread = String(threadId || msg?.threadId || msg?.messageId || '').trim();
  const raw = msg?.raw && typeof msg.raw === 'object' ? msg.raw : {};
  const cleanReplyToId = String(raw.replyToMessageId || msg?.replyToMessageId || '').trim();

  const resolveSameRepoTask = (candidateRepo, candidateNum) => {
    const num = Number(candidateNum);
    if (!Number.isFinite(num) || num <= 0) return null;
    const normalizedNum = Math.trunc(num);
    const cleanCandidateRepo =
      normalizeRepoSlug(candidateRepo || '') || String(candidateRepo || '').trim();
    if (
      cleanCandidateRepo &&
      subRepo &&
      cleanCandidateRepo.toLowerCase() !== subRepo.toLowerCase()
    ) {
      return null;
    }
    const targetRepo = subRepo || cleanCandidateRepo;
    const targetScopeKey = subScopeKey || resolveScopeComponents({ repo: targetRepo })?.scopeKey || '';
    if (!targetRepo || !targetScopeKey) return null;
    const item =
      typeof db?.getRepoItem === 'function' ? db.getRepoItem(targetScopeKey, normalizedNum) : null;
    return {
      scopeKey: targetScopeKey,
      repo: targetRepo,
      number: normalizedNum,
      title: item?.title || '',
      stage: item?.stage || '',
      html_url: item?.html_url || '',
      threadId: cleanThread,
      ...(cleanReplyToId ? { replyToMessageId: cleanReplyToId } : {}),
    };
  };

  const explicitTarget = resolveSameRepoTask(raw.repo, raw.targetIssueNumber);
  if (explicitTarget) {
    return explicitTarget;
  }

  if (cleanReplyToId && cleanSubId && typeof db?.getChannelMessage === 'function') {
    const parentMsg = db.getChannelMessage({
      subscriptionId: cleanSubId,
      provider: providerId,
      channelId: cleanChannel,
      messageId: cleanReplyToId,
    });
    const parentRaw = parentMsg?.raw && typeof parentMsg.raw === 'object' ? parentMsg.raw : null;
    if (parentRaw) {
      const parentTarget = resolveSameRepoTask(
        parentRaw.repo,
        parentRaw.targetIssueNumber || parentRaw.issueNumber
      );
      if (parentTarget) {
        return parentTarget;
      }
    }
  }

  if (!fallbackToThreadAnchor) {
    return null;
  }

  const anchored = resolveAnchoredTaskForThread(db, {
    subscriptionId: cleanSubId,
    providerId,
    channelId: cleanChannel,
    threadId: cleanThread,
  });
  if (!anchored) return null;
  return cleanReplyToId ? { ...anchored, replyToMessageId: cleanReplyToId } : anchored;
}

/**
 * Resolve pending file-upload thread anchors once polled messages arrive with their Slack file IDs.
 */
export function reconcilePendingThreadAnchors(db, { subscriptionId, providerId, channelId, messages = [] }) {
  if (
    !db ||
    typeof db.getKv !== 'function' ||
    typeof db.setKv !== 'function' ||
    typeof db.upsertTaskChannelThread !== 'function' ||
    !Array.isArray(messages) ||
    messages.length === 0
  ) {
    return 0;
  }
  const raw = db.getKv('pending_thread_anchors', []);
  if (!Array.isArray(raw) || raw.length === 0) return 0;

  const byFileId = new Map();
  for (const m of messages) {
    if (!m?.messageId || !Array.isArray(m.attachments)) continue;
    for (const att of m.attachments) {
      const fid = String(att?.id || '').trim();
      if (fid) {
        byFileId.set(fid, m);
      }
    }
  }
  if (byFileId.size === 0) return 0;

  const now = Date.now();
  const maxAgeMs = 7 * 24 * 3600 * 1000;
  let resolvedCount = 0;
  let changed = false;
  const remaining = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      changed = true;
      continue;
    }
    if (entry.createdAt && now - Number(entry.createdAt) > maxAgeMs) {
      changed = true;
      continue;
    }
    const matchesScope =
      entry.subscriptionId === subscriptionId &&
      entry.provider === providerId &&
      (!channelId || !entry.channelId || entry.channelId === channelId);
    if (matchesScope) {
      let matchedMsg = null;
      for (const fid of Array.isArray(entry.fileIds) ? entry.fileIds : []) {
        const hit = byFileId.get(String(fid || '').trim());
        if (hit) {
          matchedMsg = hit;
          break;
        }
      }
      if (matchedMsg) {
        const resolvedThread = String(matchedMsg.threadId || matchedMsg.messageId || '').trim();
        const entryScope = resolveAnchorScope(entry);
        if (resolvedThread && Number(entry.number) > 0 && entryScope) {
          db.upsertTaskChannelThread({
            scopeKey: entryScope.scopeKey,
            gitHost: entryScope.gitHost,
            accountId: entryScope.accountId,
            repo: entryScope.repo,
            number: Number(entry.number),
            subscriptionId: entry.subscriptionId,
            provider: entry.provider,
            channelId: matchedMsg.channelId || entry.channelId || channelId,
            threadId: resolvedThread,
          });
          resolvedCount += 1;
          changed = true;
          continue;
        }
      }
    }
    remaining.push(entry);
  }

  if (changed) {
    db.setKv('pending_thread_anchors', remaining.length > 0 ? remaining : null, now);
  }
  return resolvedCount;
}
