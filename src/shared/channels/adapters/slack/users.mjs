import { isAllowedSlackAvatarUrl } from '../../avatar-cache.mjs';
import { slackApiCall } from './client.mjs';

const userDisplayCache = new Map();

/**
 * Normalize a raw Slack user object into the canonical Control channel user record.
 */
export function normalizeSlackUser(u) {
  const profile = u?.profile || {};
  const id = String(u?.id || u?.user_id || '').trim();
  const name = String(u?.name || id).trim();
  const displayName = String(profile.display_name || u?.real_name || name || id).trim();
  const avatarUrl = String(
    profile.image_72 || profile.image_48 || profile.image_32 || profile.image_192 || ''
  ).trim();
  return {
    id,
    user_id: id,
    name,
    display_name: displayName,
    real_name: String(u?.real_name || '').trim(),
    avatar_url: avatarUrl,
    bot_id: String(profile.bot_id || u?.bot_id || '').trim(),
    is_bot: Boolean(u?.is_bot || u?.is_app_user),
  };
}

/**
 * Fetch the bot's avatar URL via `bots.info` with `users.info` fallback.
 */
export async function fetchSlackBotAvatarUrl({
  botToken,
  botId = '',
  userId = '',
  fetchFn,
  sleepFn,
} = {}) {
  const token = String(botToken || '').trim();
  const cleanBotId = String(botId || '').trim();
  const cleanUserId = String(userId || '').trim();
  if (!token) return '';

  if (cleanBotId) {
    try {
      const botRes = await slackApiCall(
        'bots.info',
        token,
        { bot: cleanBotId },
        { httpMethod: 'GET', retries: 0, timeoutMs: 2500, fetchFn, sleepFn }
      );
      const icons = botRes?.bot?.icons || {};
      const candidate = String(icons.image_72 || icons.image_48 || icons.image_36 || '').trim();
      if (isAllowedSlackAvatarUrl(candidate)) return candidate;
    } catch {
      // Fall back to users.info
    }
  }

  if (cleanUserId) {
    try {
      const userRes = await slackApiCall(
        'users.info',
        token,
        { user: cleanUserId },
        { httpMethod: 'GET', retries: 0, timeoutMs: 2500, fetchFn, sleepFn }
      );
      const profile = userRes?.user?.profile || {};
      const candidate = String(
        profile.image_72 || profile.image_48 || profile.image_32 || profile.image_192 || ''
      ).trim();
      if (isAllowedSlackAvatarUrl(candidate)) return candidate;
    } catch {
      // Best-effort only
    }
  }

  return '';
}

/**
 * Collect unique sender and `<@USER>` mention IDs from raw Slack messages.
 */
export function extractSlackMentionUserIds(rawMessages = []) {
  const ids = new Set();
  for (const m of Array.isArray(rawMessages) ? rawMessages : []) {
    if (!m) continue;
    const sender = String(m.user || '').trim();
    if (sender) ids.add(sender);
    const matches = String(m.text || '').matchAll(/<@([A-Z0-9_]+)(?:\|[^>]+)?>/g);
    for (const match of matches) {
      const mentioned = String(match[1] || '').trim();
      if (mentioned) ids.add(mentioned);
    }
  }
  return Array.from(ids);
}

/**
 * Fetch active workspace members via paginated `users.list` calls.
 */
export async function syncSlackWorkspaceUsers(
  credentials = {},
  { maxPages = 5, fetchFn, sleepFn } = {}
) {
  const botToken = String(credentials?.botToken || '').trim();
  if (!botToken) return [];
  const clampedPages = Math.max(1, Math.min(20, Number(maxPages) || 5));
  const users = [];
  const seenCursors = new Set();
  let cursor = '';

  for (let page = 0; page < clampedPages; page++) {
    const res = await slackApiCall(
      'users.list',
      botToken,
      {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
      { httpMethod: 'GET', fetchFn, sleepFn, retries: 1 }
    );
    for (const rawUser of Array.isArray(res?.members) ? res.members : []) {
      if (!rawUser || rawUser.deleted) continue;
      const norm = normalizeSlackUser(rawUser);
      if (norm.id) users.push(norm);
    }
    const next = String(res?.response_metadata?.next_cursor || '').trim();
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }

  return users;
}

/**
 * Resolve Slack user IDs to display names using DB cache, in-memory cache, and `users.info`.
 */
export async function resolveSlackUserDirectory(
  botToken,
  { db = null, accountId = '', userIds = [], fetchFn, sleepFn } = {}
) {
  const namesMap = new Map();
  if (db && accountId && typeof db.listChannelUsers === 'function') {
    for (const u of db.listChannelUsers(accountId, { includeBots: true })) {
      const label = String(u.display_name || u.real_name || u.name || '').trim();
      if (u.user_id && label) {
        namesMap.set(u.user_id, label);
      }
    }
  }

  const missingIds = Array.from(
    new Set(
      (Array.isArray(userIds) ? userIds : [])
        .map((u) => String(u || '').trim())
        .filter((u) => u && (!namesMap.has(u) || namesMap.get(u) === u))
    )
  ).slice(0, 15);

  if (!botToken || missingIds.length === 0) {
    return namesMap;
  }

  const resolvedRecords = [];
  await Promise.all(
    missingIds.map(async (uid) => {
      if (userDisplayCache.has(uid)) {
        const cached = userDisplayCache.get(uid);
        if (cached && cached !== uid) {
          namesMap.set(uid, cached);
          return;
        }
      }
      try {
        const res = await slackApiCall(
          'users.info',
          botToken,
          { user: uid },
          { httpMethod: 'GET', retries: 0, timeoutMs: 3000, fetchFn, sleepFn }
        );
        const norm = normalizeSlackUser(res?.user || { id: uid });
        const label = norm.display_name || norm.name || uid;
        if (userDisplayCache.size > 500) userDisplayCache.clear();
        userDisplayCache.set(uid, label);
        namesMap.set(uid, label);
        resolvedRecords.push(norm);
      } catch {
        if (!namesMap.has(uid)) namesMap.set(uid, uid);
      }
    })
  );

  if (db && accountId && resolvedRecords.length > 0 && typeof db.upsertChannelUsers === 'function') {
    try {
      db.upsertChannelUsers(accountId, resolvedRecords, Date.now());
    } catch {
      // ignore non-fatal DB cache write error
    }
  }

  return namesMap;
}

/**
 * Resolve Slack sender IDs to display names without a DB directory backing store.
 */
export async function resolveSlackSenderNames(botToken, userIds = [], { fetchFn, sleepFn } = {}) {
  return resolveSlackUserDirectory(botToken, { userIds, fetchFn, sleepFn });
}
