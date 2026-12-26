import {
  MAX_OUTGOING_FILES,
  lacksFileWriteScope,
  listChannelProviders,
  readControlChannelAttachment,
  readControlChannelHistory,
  readOutgoingFiles,
  sendControlChannelMessage,
} from '../channels/index.mjs';
import { normalizeRepoSlug } from '../config.mjs';
import { resolveOptionalRepoSlug } from './repos.mjs';

export function buildChannelInboxSummary(db, subIds) {
  const channelInboxRows = subIds?.size
    ? db
        .listChannelInboxItems({
          subscriptionIds: [...subIds],
          statuses: ['pending', 'waiting_target', 'claimed', 'queued', 'started', 'unconfirmed', 'failed', 'blocked_hop_limit'],
          limit: 50,
        })
        .filter((i) => subIds.has(i.subscription_id))
    : [];
  return {
    pendingCount: channelInboxRows.filter((i) => ['pending', 'claimed', 'queued', 'started'].includes(i.status))
      .length,
    waitingTargetCount: channelInboxRows.filter((i) => i.status === 'waiting_target').length,
    failedCount: channelInboxRows.filter((i) => i.status === 'failed').length,
    blockedHopCount: channelInboxRows.filter((i) => i.status === 'blocked_hop_limit').length,
    items: channelInboxRows.slice(0, 20),
  };
}

export function filterChannelRuntimeStatusForSubs(rawStatus, subs = [], subIds = new Set()) {
  const boundAccountIds = new Set(
    (subs || [])
      .map((s) => String(s?.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );
  const filtered = {};
  for (const [accountId, entry] of Object.entries(rawStatus || {})) {
    if (!boundAccountIds.has(accountId)) continue;
    if (entry && typeof entry === 'object' && Array.isArray(entry.subscriptionIds)) {
      filtered[accountId] = {
        ...entry,
        subscriptionIds: entry.subscriptionIds.filter((id) => subIds.has(id)),
      };
    } else {
      filtered[accountId] = entry;
    }
  }
  return filtered;
}

export function buildChannelRuntimeSnapshot(db, cfg) {
  const subIds = new Set((cfg?.subscriptions || []).map((s) => s.id));
  const channelCursors = subIds.size
    ? db.listChannelCursors().filter((c) => subIds.has(c.subscription_id))
    : [];
  const channelRuntimeStatus = db.getKv('channel_runtime_status', {}) || {};
  const channelInboxSummary = buildChannelInboxSummary(db, subIds);
  return {
    subIds,
    channelCursors,
    channelRuntimeStatus,
    channelInboxSummary,
  };
}

export function opChannelList(db, cfg, { repo = '' } = {}) {
  const scopedSlug = resolveOptionalRepoSlug(repo);
  if (!scopedSlug) {
    const controlBindings = cfg.subscriptions
      .filter((s) => s.role === 'control')
      .map((s) => ({
        subscriptionId: s.id,
        repo: s.repo,
        unit: s.unit,
        humanChannel: s.humanChannel,
      }));
    return {
      providers: listChannelProviders(),
      accounts: cfg.channelAccounts || [],
      controlBindings,
      cursors: db.listChannelCursors(),
    };
  }

  const slugLower = scopedSlug.toLowerCase();
  const scopedSubs = (cfg.subscriptions || []).filter(
    (s) => normalizeRepoSlug(s.repo).toLowerCase() === slugLower
  );
  const scopedSubIds = new Set(scopedSubs.map((s) => s.id));
  const referencedAccountIds = new Set(
    scopedSubs
      .map((s) => String(s?.humanChannel?.accountId || '').trim())
      .filter(Boolean)
  );
  const controlBindings = scopedSubs
    .filter((s) => s.role === 'control')
    .map((s) => ({
      subscriptionId: s.id,
      repo: s.repo,
      unit: s.unit,
      humanChannel: s.humanChannel,
    }));
  const accounts = (cfg.channelAccounts || []).filter((a) =>
    referencedAccountIds.has(a.id)
  );
  const cursors = scopedSubIds.size
    ? db.listChannelCursors().filter((c) => scopedSubIds.has(c.subscription_id))
    : [];
  return {
    providers: listChannelProviders(),
    accounts,
    controlBindings,
    cursors,
  };
}

export async function opChannelRead(
  db,
  cfg,
  { subscriptionId, repo = '', channelId = '', threadId = '', limit = 30, refresh = true }
) {
  if (!subscriptionId) {
    throw new Error('subscriptionId is required');
  }
  return readControlChannelHistory(db, cfg, {
    subscriptionId,
    repo: repo || '',
    channelId: channelId || '',
    threadId: threadId || '',
    limit: limit || 30,
    refresh: refresh !== false,
  });
}

export async function opChannelSend(
  db,
  cfg,
  {
    subscriptionId,
    text = '',
    filePaths = [],
    options = [],
    channelId = '',
    threadId = '',
    repo = '',
    issueNumber = null,
    checkIssueNumbers = [],
    decisionRequest = false,
    noDecision = false,
    dryRun = false,
  }
) {
  if (!subscriptionId) {
    throw new Error('subscriptionId is required');
  }
  const files = readOutgoingFiles(filePaths);
  if (files.length > MAX_OUTGOING_FILES) {
    throw new Error(`Too many attachments (max ${MAX_OUTGOING_FILES})`);
  }
  let res;
  try {
    res = await sendControlChannelMessage(db, cfg, {
      subscriptionId,
      text: text || '',
      channelId: channelId || '',
      threadId: threadId || '',
      repo: repo || '',
      issueNumber: issueNumber ?? null,
      checkIssueNumbers: Array.isArray(checkIssueNumbers) ? checkIssueNumbers : [],
      files,
      options: Array.isArray(options) ? options : [],
      decisionRequest: Boolean(decisionRequest),
      noDecision: Boolean(noDecision),
      dryRun: Boolean(dryRun),
    });
  } catch (err) {
    if (!lacksFileWriteScope(files, err)) throw err;
    throw new Error(
      '当前 Control Bot 缺少 files:write 权限，附件和文字都没有发出。请在侧栏渠道设置中点击补齐权限，或在 Slack App OAuth & Permissions 添加 files:write 后重新安装应用。'
    );
  }
  if (res.pending) {
    return {
      ...res,
      pending: true,
      attachedFiles: files.map((f) => f.name),
    };
  }
  return res;
}

export async function opChannelReadFile(
  db,
  cfg,
  { subscriptionId, fileId, repo = '', channelId = '', messageId = '', refresh = false, includeBase64 = true }
) {
  if (!subscriptionId || !fileId) {
    throw new Error('subscriptionId and fileId are required');
  }
  const res = await readControlChannelAttachment(db, cfg, {
    subscriptionId,
    fileId,
    repo: repo || '',
    channelId: channelId || '',
    messageId: messageId || '',
    refresh: Boolean(refresh),
  });

  const localPath = res.localPath || res.filePath || '';
  const wantBase64 = includeBase64 !== false;
  const isInlineReady = Boolean(res.inlineImageIncluded ?? res.inlineImage);
  const inlineImageIncluded = Boolean(wantBase64 && isInlineReady && res.base64Data);
  const inlineSkippedReason =
    res.inlineSkippedReason ||
    (!wantBase64 && res.isImage
      ? 'include_base64_false'
      : res.isImage && !isInlineReady
        ? 'exceeds_inline_limit'
        : undefined);

  return {
    structured: {
      ok: Boolean(res.ok),
      provider: res.provider,
      ...(res.repo ? { repo: res.repo } : {}),
      subscriptionId: res.subscriptionId,
      channelId: res.channelId,
      fileId: res.fileId,
      name: res.name,
      mimeType: res.mimeType,
      size: res.size,
      isImage: Boolean(res.isImage),
      cached: Boolean(res.cached),
      localPath,
      sha256: res.sha256,
      inlineImageIncluded,
      ...(inlineSkippedReason ? { inlineSkippedReason } : {}),
    },
    base64Data: inlineImageIncluded ? res.base64Data : '',
  };
}
