import { compareSlackTs, slackApiCall } from './client.mjs';
import { normalizeSlackControlChannelName } from './manifest.mjs';
import { SKIP_SUBTYPES, normalizeSlackFiles, normalizeSlackMsg } from './messages.mjs';
import {
  extractSlackMentionUserIds,
  resolveSlackSenderNames,
  resolveSlackUserDirectory,
} from './users.mjs';

/**
 * Verify Slack Bot credentials and return identity plus granted OAuth scopes.
 */
export async function verifySlackCredentials(credentials = {}, opts = {}) {
  const botToken = String(credentials.botToken || '').trim();
  let scopes = [];
  const res = await slackApiCall(
    'auth.test',
    botToken,
    {},
    {
      httpMethod: 'POST',
      fetchFn: opts.fetchFn,
      sleepFn: opts.sleepFn,
      onHeaders: (headers) => {
        const granted = headers?.get?.('x-oauth-scopes') || '';
        if (granted) {
          scopes = granted
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
      },
    }
  );

  if (!res?.user_id) {
    throw new Error('Slack auth.test 未返回有效的 user_id');
  }

  return {
    accountId: String(res.user_id || '').trim(),
    botId: String(res.bot_id || '').trim(),
    accountName: String(res.user || '').trim(),
    workspaceId: String(res.team_id || '').trim(),
    workspaceName: String(res.team || '').trim(),
    scopes,
  };
}

/**
 * Verify a personal Slack User OAuth token (`xoxp-...`) via `auth.test` and reject Bot tokens.
 */
export async function verifySlackUserCredentials(credentials = {}, opts = {}) {
  const userToken = String(credentials.userToken || '').trim();
  if (!userToken) {
    throw new Error('Slack User Token 不能为空');
  }
  let scopes = [];
  const res = await slackApiCall(
    'auth.test',
    userToken,
    {},
    {
      httpMethod: 'POST',
      fetchFn: opts.fetchFn,
      sleepFn: opts.sleepFn,
      onHeaders: (headers) => {
        const granted = headers?.get?.('x-oauth-scopes') || '';
        if (granted) {
          scopes = granted
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
      },
    }
  );

  if (!res?.user_id) {
    throw new Error('Slack auth.test 未返回有效的 user_id');
  }
  if (res?.bot_id) {
    throw new Error('需要个人 Slack User Token，不能使用 Bot Token');
  }

  return {
    userId: String(res.user_id || '').trim(),
    userName: String(res.user || '').trim(),
    displayName: String(res.user || '').trim(),
    teamId: String(res.team_id || '').trim(),
    teamName: String(res.team || '').trim(),
    scopes,
  };
}

/**
 * List visible Slack public/private channels and DMs with graceful `missing_scope` degradation.
 */
export async function listSlackConversations(credentials = {}, opts = {}) {
  const botToken = String(credentials.botToken || '').trim();
  const maxPages = Math.max(1, Math.min(20, Number(opts.maxPages) || 5));

  const fetchPages = async (types) => {
    const items = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = '';

    for (let page = 0; page < maxPages; page++) {
      const res = await slackApiCall(
        'conversations.list',
        botToken,
        {
          types,
          exclude_archived: true,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        },
        { httpMethod: 'GET', fetchFn: opts.fetchFn, sleepFn: opts.sleepFn }
      );

      const pageChannels = Array.isArray(res?.channels) ? res.channels : [];
      for (const c of pageChannels) {
        const id = String(c?.id || '').trim();
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        items.push(c);
      }

      const next = String(res?.response_metadata?.next_cursor || '').trim();
      if (!next || pageChannels.length === 0 || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return items;
  };

  let rawChannels;
  try {
    rawChannels = await fetchPages('public_channel,private_channel,im');
  } catch (err) {
    if (err?.slackError === 'missing_scope') {
      try {
        rawChannels = await fetchPages('public_channel,private_channel');
      } catch (err2) {
        if (err2?.slackError !== 'missing_scope') {
          throw err2;
        }
        const merged = [];
        const seenIds = new Set();
        let scopeErrorCount = 0;
        let lastScopeErr = err2;
        for (const singleType of ['public_channel', 'private_channel', 'im']) {
          try {
            const part = await fetchPages(singleType);
            for (const ch of part) {
              const cid = String(ch?.id || '').trim();
              if (!cid || seenIds.has(cid)) continue;
              seenIds.add(cid);
              merged.push(ch);
            }
          } catch (singleErr) {
            if (singleErr?.slackError !== 'missing_scope') {
              throw singleErr;
            }
            scopeErrorCount += 1;
            lastScopeErr = singleErr;
          }
        }
        if (scopeErrorCount === 3) {
          throw lastScopeErr;
        }
        rawChannels = merged;
      }
    } else {
      throw err;
    }
  }

  const activeChannels = rawChannels.filter((c) => !(c?.is_im && c?.is_user_deleted));
  const imUserIds = Array.from(
    new Set(
      activeChannels
        .filter((c) => c?.is_im && c?.user)
        .map((c) => String(c.user || '').trim())
        .filter(Boolean)
    )
  );

  const userNames =
    imUserIds.length > 0
      ? await resolveSlackUserDirectory(botToken, {
          db: opts.db || null,
          accountId: opts.accountId || '',
          userIds: imUserIds,
          fetchFn: opts.fetchFn,
          sleepFn: opts.sleepFn,
        })
      : new Map();

  return activeChannels
    .map((c) => {
      const id = String(c.id || '').trim();
      const isIm = Boolean(c.is_im);
      const userId = isIm ? String(c.user || '').trim() : '';
      const name = isIm
        ? String((userId && userNames.get(userId)) || userId || id).trim()
        : String(c.name || id).trim();
      return {
        id,
        name,
        kind: isIm ? 'im' : c.is_private ? 'private_channel' : 'public_channel',
        isMember: isIm ? true : Boolean(c.is_member),
        userId,
        memberCount: Number(c.num_members || 0),
      };
    })
    .filter((c) => c.id)
    .sort((a, b) => {
      if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

/**
 * Join a public Slack channel or report a friendly error for private channels.
 */
export async function joinSlackConversation(credentials = {}, { channelId, fetchFn, sleepFn } = {}) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  try {
    const res = await slackApiCall(
      'conversations.join',
      botToken,
      { channel: cleanChannel },
      { httpMethod: 'POST', fetchFn, sleepFn }
    );
    return {
      ok: true,
      alreadyInChannel: Boolean(res?.already_in_channel),
      channelId: String(res?.channel?.id || cleanChannel),
    };
  } catch (err) {
    const code = err?.slackError || '';
    if (code === 'already_in_channel') {
      return { ok: true, alreadyInChannel: true, channelId: cleanChannel };
    }
    if (code === 'method_not_supported_for_channel_type' || code === 'channel_not_found') {
      const privErr = new Error('私有频道不支持自动加入，请在目标频道内手动发送 /invite 邀请该机器人');
      privErr.slackError = code;
      throw privErr;
    }
    throw err;
  }
}

/**
 * Find or create a dedicated private Control channel and invite specified workspace users.
 */
export async function ensureSlackPrivateChannel(
  credentials = {},
  {
    repo = '',
    channelName = '',
    inviteUserIds = [],
    botUserId = '',
    autoSuffixOnNameTaken = false,
    maxAutoSuffixAttempts = 10,
    excludeChannelIds = [],
    privateOnly = false,
    fetchFn,
    sleepFn,
  } = {}
) {
  const botToken = String(credentials?.botToken || '').trim();
  if (!botToken) {
    throw new Error('Slack Bot Token 不能为空');
  }

  const joinFn =
    typeof this?.joinConversation === 'function'
      ? this.joinConversation.bind(this)
      : joinSlackConversation;

  const excludedIds = new Set(
    (Array.isArray(excludeChannelIds) ? excludeChannelIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  );
  const targetName = normalizeSlackControlChannelName(channelName || repo);
  const visibleChannelNames = new Set();
  const visibleChannelsByName = new Map();
  const recordVisibleChannel = (c) => {
    const cname = String(c?.name || '').trim().toLowerCase();
    if (!cname) return;
    visibleChannelNames.add(cname);
    const prev = visibleChannelsByName.get(cname);
    if (!prev || (!prev.is_member && c?.is_member)) {
      visibleChannelsByName.set(cname, c);
    }
  };

  const findChannelByTypes = async (types) => {
    const seenCursors = new Set();
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const res = await slackApiCall(
        'conversations.list',
        botToken,
        {
          types,
          exclude_archived: true,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        },
        { httpMethod: 'GET', fetchFn, sleepFn }
      );
      const list = Array.isArray(res?.channels) ? res.channels : [];
      for (const c of list) {
        recordVisibleChannel(c);
      }
      const found = list.find(
        (c) => String(c?.name || '').trim().toLowerCase() === targetName
      );
      if (found) return found;
      const next = String(res?.response_metadata?.next_cursor || '').trim();
      if (!next || list.length === 0 || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }
    return null;
  };

  const findReusableSuffixedPrivateChannel = (baseName) => {
    const escapedBase = String(baseName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escapedBase) return null;
    const re = new RegExp(`^${escapedBase}-([2-9]\\d*)$`);
    let best = null;
    let bestNum = Infinity;
    for (const [cname, c] of visibleChannelsByName.entries()) {
      if (!c?.is_private || !c?.is_member) continue;
      if (excludedIds.has(String(c?.id || '').trim())) continue;
      const match = cname.match(re);
      if (!match) continue;
      const num = Number(match[1]);
      if (Number.isFinite(num) && num < bestNum) {
        bestNum = num;
        best = c;
      }
    }
    return best;
  };

  const suggestNextChannelName = (baseName) => {
    const match = String(baseName || '').match(/^(.*?)-([2-9]\d*)$/);
    const base = (match ? match[1] : String(baseName || 'ctrl-repo')).replace(/[-_]+$/g, '') || 'ctrl';
    let nextNum = match ? Number(match[2]) + 1 : 2;
    for (let i = 0; i < 100; i++) {
      const suffix = `-${nextNum}`;
      const maxBaseLen = Math.max(1, 80 - suffix.length);
      const trimmedBase = base.slice(0, maxBaseLen).replace(/[-_]+$/g, '') || 'ctrl';
      const candidate = `${trimmedBase}${suffix}`;
      if (!visibleChannelNames.has(candidate)) {
        return candidate;
      }
      nextNum += 1;
    }
    return `${base.slice(0, 74)}-${Date.now().toString(36).slice(-4)}`;
  };

  const findChannelByName = async () => {
    try {
      return await findChannelByTypes('public_channel,private_channel');
    } catch (err) {
      if (err?.slackError !== 'missing_scope') throw err;
      let scopeErrorCount = 0;
      let lastScopeErr = err;
      for (const singleType of ['private_channel', 'public_channel']) {
        try {
          const found = await findChannelByTypes(singleType);
          if (found) return found;
        } catch (singleErr) {
          if (singleErr?.slackError !== 'missing_scope') throw singleErr;
          scopeErrorCount += 1;
          lastScopeErr = singleErr;
        }
      }
      if (scopeErrorCount === 2) throw lastScopeErr;
      return null;
    }
  };

  const isReusableVisibleChannel = (c) =>
    Boolean(
      c &&
        c.id &&
        !excludedIds.has(String(c.id).trim()) &&
        (privateOnly ? c.is_private && c.is_member : !c.is_private || c.is_member)
    );

  let channelId = '';
  let resolvedName = targetName;
  let isPrivate = true;
  let created = false;
  let reused = false;
  let fallbackFromName = '';

  const existing = await findChannelByName();
  if (isReusableVisibleChannel(existing)) {
    channelId = String(existing.id || '').trim();
    resolvedName = String(existing.name || targetName).trim();
    isPrivate = Boolean(existing.is_private);
    created = false;
    reused = true;
    if (!isPrivate && !existing.is_member) {
      await joinFn({ botToken }, { channelId, fetchFn, sleepFn });
    }
  } else {
    try {
      const createdRes = await slackApiCall(
        'conversations.create',
        botToken,
        { name: targetName, is_private: true },
        { httpMethod: 'POST', fetchFn, sleepFn }
      );
      channelId = String(createdRes?.channel?.id || '').trim();
      resolvedName = String(createdRes?.channel?.name || targetName).trim();
      isPrivate = createdRes?.channel?.is_private !== false;
      created = true;
      reused = false;
    } catch (err) {
      if (err?.slackError === 'name_taken') {
        const raced = await findChannelByName();
        if (isReusableVisibleChannel(raced)) {
          channelId = String(raced.id || '').trim();
          resolvedName = String(raced.name || targetName).trim();
          isPrivate = Boolean(raced.is_private);
          created = false;
          reused = true;
          if (!isPrivate && !raced.is_member) {
            await joinFn({ botToken }, { channelId, fetchFn, sleepFn });
          }
        } else {
          let resolvedFallback = false;
          if (autoSuffixOnNameTaken === true) {
            const reusableSuffix = findReusableSuffixedPrivateChannel(targetName);
            if (reusableSuffix) {
              channelId = String(reusableSuffix.id || '').trim();
              resolvedName = String(reusableSuffix.name || targetName).trim();
              isPrivate = true;
              created = false;
              reused = true;
              fallbackFromName = targetName;
              resolvedFallback = Boolean(channelId);
            } else {
              const maxAttempts = Math.max(1, Math.min(20, Number(maxAutoSuffixAttempts) || 10));
              for (let attempt = 0; attempt < maxAttempts; attempt++) {
                const candidate = suggestNextChannelName(targetName);
                visibleChannelNames.add(candidate);
                try {
                  const fallbackRes = await slackApiCall(
                    'conversations.create',
                    botToken,
                    { name: candidate, is_private: true },
                    { httpMethod: 'POST', fetchFn, sleepFn }
                  );
                  channelId = String(fallbackRes?.channel?.id || '').trim();
                  resolvedName = String(fallbackRes?.channel?.name || candidate).trim();
                  isPrivate = fallbackRes?.channel?.is_private !== false;
                  created = true;
                  reused = false;
                  fallbackFromName = targetName;
                  resolvedFallback = Boolean(channelId);
                  break;
                } catch (err2) {
                  if (err2?.slackError === 'name_taken') {
                    continue;
                  }
                  throw err2;
                }
              }
            }
          }

          if (!resolvedFallback) {
            const suggestedChannelName = suggestNextChannelName(targetName);
            return {
              ok: false,
              nameTaken: true,
              slackError: 'name_taken',
              channelName: targetName,
              suggestedChannelName,
              error: `频道名 #${targetName} 已被工作区中不可见或已归档的频道占用，可改用 #${suggestedChannelName} 或在 Slack 中先邀请该 Bot 加入`,
            };
          }
        }
      } else {
        throw err;
      }
    }
  }

  if (!channelId) {
    throw new Error(`未能创建或解析 Slack 频道 #${targetName}`);
  }

  const cleanBotUserId = String(botUserId || '').trim();
  const uniqueInviteIds = Array.from(
    new Set(
      (Array.isArray(inviteUserIds) ? inviteUserIds : [])
        .map((u) => String(u || '').trim())
        .filter((u) => u && (!cleanBotUserId || u !== cleanBotUserId))
    )
  );

  const invitedUserIds = [];
  const inviteErrors = [];
  for (const uid of uniqueInviteIds) {
    try {
      await slackApiCall(
        'conversations.invite',
        botToken,
        { channel: channelId, users: uid },
        { httpMethod: 'POST', fetchFn, sleepFn }
      );
      invitedUserIds.push(uid);
    } catch (err) {
      if (err?.slackError === 'already_in_channel') {
        invitedUserIds.push(uid);
        continue;
      }
      if (err?.slackError === 'cant_invite_self') {
        continue;
      }
      inviteErrors.push({
        userId: uid,
        error: err?.message || String(err),
        slackError: err?.slackError || '',
      });
    }
  }

  return {
    ok: true,
    created,
    reused,
    channelId,
    channelName: resolvedName,
    kind: isPrivate ? 'private_channel' : 'public_channel',
    isMember: true,
    invitedUserIds,
    ...(fallbackFromName ? { fallbackFromName } : {}),
    ...(inviteErrors.length > 0 ? { inviteErrors } : {}),
  };
}

/**
 * Fetch top-level messages and active thread replies since `oldestCursor`.
 */
export async function fetchSlackMessages(
  credentials = {},
  {
    channelId,
    oldestCursor = '',
    latestCursor = '',
    seededCursor = '',
    threadWatermarks = null,
    limit = 50,
    maxPages = 5,
    maxThreadsToSync = 15,
    maxThreadPages = 3,
    db = null,
    accountId = '',
    fetchFn,
    sleepFn,
  } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanLatest = String(latestCursor || '').trim();
  if (!cleanChannel) {
    throw new Error('Slack channelId 不能为空');
  }

  const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const clampedMaxPages = Math.max(1, Math.min(20, Number(maxPages) || 5));
  const clampedMaxThreads = Math.max(1, Math.min(50, Number(maxThreadsToSync) || 15));
  const clampedMaxThreadPages = Math.max(1, Math.min(10, Number(maxThreadPages) || 3));

  const watermarksIn =
    threadWatermarks instanceof Map
      ? Object.fromEntries(threadWatermarks.entries())
      : threadWatermarks && typeof threadWatermarks === 'object'
        ? threadWatermarks
        : {};

  const topLevelMsgs = [];
  const seenTopTs = new Set();
  const seenHistoryCursors = new Set();
  let pageCursor = '';
  let truncated = false;
  let minTopLevelTs = '';

  for (let page = 0; page < clampedMaxPages; page++) {
    const params = {
      channel: cleanChannel,
      limit: clampedLimit,
    };
    if (cleanLatest) {
      params.latest = cleanLatest;
      params.inclusive = 'false';
    }
    if (pageCursor) {
      params.cursor = pageCursor;
    }

    const hist = await slackApiCall('conversations.history', botToken, params, {
      httpMethod: 'GET',
      fetchFn,
      sleepFn,
    });

    const pageMsgs = Array.isArray(hist?.messages) ? hist.messages : [];
    let newInPage = 0;
    let minPageTs = '';

    for (const m of pageMsgs) {
      const ts = String(m?.ts || '').trim();
      if (!ts) continue;
      if (!minPageTs || compareSlackTs(ts, minPageTs) < 0) {
        minPageTs = ts;
      }
      if (
        (!cleanLatest || compareSlackTs(ts, cleanLatest) < 0) &&
        (!minTopLevelTs || compareSlackTs(ts, minTopLevelTs) < 0)
      ) {
        minTopLevelTs = ts;
      }
      if (!seenTopTs.has(ts)) {
        seenTopTs.add(ts);
        topLevelMsgs.push(m);
        newInPage++;
      }
    }

    const nextPageCursor = String(hist?.response_metadata?.next_cursor || '').trim();
    if (!oldestCursor || !nextPageCursor || pageMsgs.length === 0 || newInPage === 0) {
      break;
    }
    if (minPageTs && compareSlackTs(minPageTs, oldestCursor) <= 0) {
      break;
    }
    if (seenHistoryCursors.has(nextPageCursor)) {
      break;
    }
    seenHistoryCursors.add(nextPageCursor);

    if (page + 1 >= clampedMaxPages) {
      truncated = true;
      break;
    }
    pageCursor = nextPageCursor;
  }

  const updatedThreadWatermarks = {};
  const acceptedReplies = new Map();

  const getThreadBaseline = (parentTs) => {
    const base = String(seededCursor || oldestCursor || '').trim();
    const wm = String(watermarksIn[parentTs] || '').trim();
    if (wm && (!base || compareSlackTs(wm, base) > 0)) {
      return wm;
    }
    return base;
  };

  if (!oldestCursor) {
    // Cold start: seed latest_reply watermarks for active threads so old history is not replayed
    for (const m of topLevelMsgs) {
      const ts = String(m?.ts || '').trim();
      const latestReply = String(m?.latest_reply || '').trim();
      if (ts && Number(m?.reply_count || 0) > 0 && latestReply) {
        updatedThreadWatermarks[ts] = latestReply;
      }
    }
  } else {
    // Poll updated threads even when parent.ts <= oldestCursor (Slack history omits parent when oldest is set)
    const updatedThreads = topLevelMsgs
      .filter((m) => {
        const ts = String(m?.ts || '').trim();
        const latestReply = String(m?.latest_reply || '').trim();
        if (!ts || Number(m?.reply_count || 0) <= 0 || !latestReply) return false;
        const baseline = getThreadBaseline(ts);
        return !baseline || compareSlackTs(latestReply, baseline) > 0;
      })
      .sort((a, b) => compareSlackTs(String(b.latest_reply || ''), String(a.latest_reply || '')))
      .slice(0, clampedMaxThreads);

    for (const parent of updatedThreads) {
      const parentTs = String(parent.ts || '').trim();
      const baseline = getThreadBaseline(parentTs);
      try {
        const threadMsgs = [];
        const seenReplyTs = new Set();
        const seenReplyCursors = new Set();
        let replyCursor = '';
        let hitMaxThreadPages = false;

        for (let rPage = 0; rPage < clampedMaxThreadPages; rPage++) {
          const repParams = {
            channel: cleanChannel,
            ts: parentTs,
            limit: 100,
          };
          if (baseline) {
            repParams.oldest = baseline;
            repParams.inclusive = 'false';
          }
          if (replyCursor) {
            repParams.cursor = replyCursor;
          }

          const rep = await slackApiCall('conversations.replies', botToken, repParams, {
            httpMethod: 'GET',
            fetchFn,
            sleepFn,
          });
          const repPageMsgs = Array.isArray(rep?.messages) ? rep.messages : [];
          let newReplyCount = 0;
          for (const replyMsg of repPageMsgs) {
            const rTs = String(replyMsg?.ts || '').trim();
            if (!rTs || seenReplyTs.has(rTs)) continue;
            seenReplyTs.add(rTs);
            threadMsgs.push(replyMsg);
            newReplyCount++;
          }

          const nextReplyCursor = String(rep?.response_metadata?.next_cursor || '').trim();
          if (!nextReplyCursor || repPageMsgs.length === 0 || newReplyCount === 0) {
            break;
          }
          if (seenReplyCursors.has(nextReplyCursor)) {
            break;
          }
          if (rPage + 1 >= clampedMaxThreadPages) {
            hitMaxThreadPages = true;
            break;
          }
          seenReplyCursors.add(nextReplyCursor);
          replyCursor = nextReplyCursor;
        }

        let maxReplyTs = hitMaxThreadPages ? '' : String(parent.latest_reply || '').trim();
        for (const replyMsg of threadMsgs) {
          const rTs = String(replyMsg?.ts || '').trim();
          if (!rTs || rTs === parentTs) continue;
          if (!maxReplyTs || compareSlackTs(rTs, maxReplyTs) > 0) {
            maxReplyTs = rTs;
          }
          if (!baseline || compareSlackTs(rTs, baseline) > 0) {
            acceptedReplies.set(rTs, replyMsg);
          }
        }
        if (maxReplyTs) {
          updatedThreadWatermarks[parentTs] = maxReplyTs;
        }
      } catch {
        // Leave updatedThreadWatermarks[parentTs] unset so next poll retries this thread
      }
    }
  }

  const dedupMap = new Map();
  for (const m of topLevelMsgs) {
    const ts = String(m?.ts || '').trim();
    if (!ts) continue;
    if (SKIP_SUBTYPES.has(String(m?.subtype || ''))) continue;
    if (oldestCursor && compareSlackTs(ts, oldestCursor) <= 0) continue;
    if (cleanLatest && compareSlackTs(ts, cleanLatest) >= 0) continue;
    const hasText = Boolean(String(m?.text || '').trim());
    const hasFiles = normalizeSlackFiles(m?.files).length > 0;
    const hasSlackAtts = Array.isArray(m?.attachments) && m.attachments.length > 0;
    if (!hasText && !hasFiles && !hasSlackAtts) continue;
    dedupMap.set(ts, m);
  }

  for (const [ts, r] of acceptedReplies.entries()) {
    if (SKIP_SUBTYPES.has(String(r?.subtype || ''))) continue;
    const hasText = Boolean(String(r?.text || '').trim());
    const hasFiles = normalizeSlackFiles(r?.files).length > 0;
    const hasSlackAtts = Array.isArray(r?.attachments) && r.attachments.length > 0;
    if (!hasText && !hasFiles && !hasSlackAtts) continue;
    dedupMap.set(ts, r);
  }

  const rawValues = Array.from(dedupMap.values());
  const userIdsToResolve = extractSlackMentionUserIds(rawValues);
  const senderNames =
    db && accountId
      ? await resolveSlackUserDirectory(botToken, {
          db,
          accountId,
          userIds: userIdsToResolve,
          fetchFn,
          sleepFn,
        })
      : await resolveSlackSenderNames(botToken, userIdsToResolve, { fetchFn, sleepFn });

  const messages = rawValues
    .map((m) => normalizeSlackMsg(m, cleanChannel, senderNames))
    .sort((a, b) => compareSlackTs(a.messageId, b.messageId));

  let nextCursor = String(oldestCursor || '');
  for (const m of messages) {
    if (compareSlackTs(m.messageId, nextCursor) > 0) {
      nextCursor = m.messageId;
    }
  }
  // Include raw top-level history timestamps (even if filtered by subtype) so cursor never stalls on noisy system events
  for (const m of topLevelMsgs) {
    const ts = String(m?.ts || '').trim();
    if (ts && (!cleanLatest || compareSlackTs(ts, cleanLatest) < 0) && compareSlackTs(ts, nextCursor) > 0) {
      nextCursor = ts;
    }
    if (!oldestCursor) {
      const latestReply = String(m?.latest_reply || '').trim();
      if (latestReply && compareSlackTs(latestReply, nextCursor) > 0) {
        nextCursor = latestReply;
      }
    }
  }

  return {
    messages,
    nextCursor,
    threadWatermarks: updatedThreadWatermarks,
    truncated,
    minTopLevelTs,
  };
}

/**
 * Fetch normalized replies for a single Slack thread.
 */
export async function fetchSlackThread(
  credentials = {},
  { channelId, threadId, limit = 50, maxPages = 5, db = null, accountId = '', fetchFn, sleepFn } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  if (!cleanChannel || !cleanThread) {
    return [];
  }
  const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const clampedMaxPages = Math.max(1, Math.min(10, Number(maxPages) || 5));

  const list = [];
  const seenTs = new Set();
  const seenCursors = new Set();
  let cursor = '';

  for (let page = 0; page < clampedMaxPages; page++) {
    const rep = await slackApiCall(
      'conversations.replies',
      botToken,
      {
        channel: cleanChannel,
        ts: cleanThread,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      },
      { httpMethod: 'GET', fetchFn, sleepFn }
    );
    const pageList = Array.isArray(rep?.messages) ? rep.messages : [];
    let newCount = 0;
    for (const m of pageList) {
      const ts = String(m?.ts || '').trim();
      if (!ts || seenTs.has(ts)) continue;
      seenTs.add(ts);
      list.push(m);
      newCount += 1;
    }
    const next = String(rep?.response_metadata?.next_cursor || '').trim();
    if (!next || pageList.length === 0 || newCount === 0 || seenCursors.has(next)) {
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }

  const userIdsToResolve = extractSlackMentionUserIds(list);
  const senderNames =
    db && accountId
      ? await resolveSlackUserDirectory(botToken, {
          db,
          accountId,
          userIds: userIdsToResolve,
          fetchFn,
          sleepFn,
        })
      : await resolveSlackSenderNames(botToken, userIdsToResolve, { fetchFn, sleepFn });
  return list
    .filter(
      (m) =>
        Boolean(String(m?.text || '').trim()) ||
        normalizeSlackFiles(m?.files).length > 0 ||
        (Array.isArray(m?.attachments) && m.attachments.length > 0)
    )
    .map((m) => normalizeSlackMsg(m, cleanChannel, senderNames))
    .sort((a, b) => compareSlackTs(a.messageId, b.messageId))
    .slice(-clampedLimit);
}
