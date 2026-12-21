import { slackTsToMs } from './client.mjs';

export const SKIP_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
]);

const IMAGE_FILETYPES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

/**
 * Normalize a single Slack file metadata object.
 */
export function normalizeSlackFile(f) {
  if (!f || f.mode === 'tombstone') return null;
  const id = String(f.id || f.fileId || '').trim();
  if (!id) return null;
  const mimeType = String(f.mimeType || f.mimetype || f.mime_type || 'application/octet-stream').trim();
  const filetype = String(f.filetype || '').trim();
  const isImage = Boolean(
    f.isImage ?? (mimeType.toLowerCase().startsWith('image/') || IMAGE_FILETYPES.has(filetype.toLowerCase()))
  );
  return {
    id,
    name: String(f.name || f.title || id).trim(),
    title: String(f.title || f.name || '').trim(),
    mimeType,
    filetype,
    size: Math.max(0, Number(f.size || 0) || 0),
    isImage,
    downloadUrl: String(f.downloadUrl || f.url_private_download || f.url_private || '').trim(),
    permalink: String(f.permalink || '').trim(),
    mode: String(f.mode || '').trim(),
  };
}

/**
 * Normalize an array of Slack file objects, filtering out tombstones and invalid entries.
 */
export function normalizeSlackFiles(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const f of files) {
    const norm = normalizeSlackFile(f);
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * Decode Slack HTML entities (`&amp;`, `&lt;`, `&gt;`).
 */
export function decodeSlackEntities(str) {
  return String(str || '').replace(/&(amp|lt|gt);/g, (m, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    return m;
  });
}

/**
 * Convert Slack mrkdwn mentions, links, channels, and entities into readable plain text.
 */
export function cleanSlackMessageText(rawText, resolvedNamesMap = null) {
  const raw = String(rawText || '');
  if (!raw.trim()) return '';
  let text = raw.replace(/<@([A-Z0-9_]+)(?:\|([^>]+))?>/g, (full, uid, inlineLabel) => {
    const resolved =
      resolvedNamesMap && typeof resolvedNamesMap.get === 'function'
        ? String(resolvedNamesMap.get(uid) || '').trim()
        : '';
    if (resolved && resolved !== uid) return `@${resolved}`;
    const fallback = String(inlineLabel || '').trim();
    return fallback ? `@${fallback}` : full;
  });
  text = text
    .replace(/<mailto:([^|>\s]+)\|([^>]+)>/g, '$2')
    .replace(/<mailto:([^>\s]+)>/g, '$1')
    .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, (_, url, label) =>
      label.trim() === url.trim() ? url : `${label} (${url})`
    )
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<#[A-Z0-9_]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, (_, kind) => `@${kind.toLowerCase()}`);
  return decodeSlackEntities(text);
}

/**
 * Encode `@name` / `@here` / `@channel` / `@everyone` mentions outside code blocks into Slack tokens.
 */
export function formatSlackOutgoingMentions(text, users = []) {
  const src = String(text || '');
  const byLowerKey = new Map([
    ['here', { key: 'here', slack: '<!here>', display: '@here', isBot: false }],
    ['channel', { key: 'channel', slack: '<!channel>', display: '@channel', isBot: false }],
    ['everyone', { key: 'everyone', slack: '<!everyone>', display: '@everyone', isBot: false }],
  ]);
  const idToDisplay = new Map();
  for (const u of Array.isArray(users) ? users : []) {
    const uid = String(u?.id || u?.user_id || '').trim();
    if (!uid || uid === 'USLACKBOT') continue;
    const label = String(u.display_name || u.real_name || u.name || uid).trim();
    if (!label) continue;
    idToDisplay.set(uid, label);
    for (const candidateRaw of [u.display_name, u.name, u.real_name]) {
      const candidate = String(candidateRaw || '').trim();
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      const existing = byLowerKey.get(lower);
      if (!existing || (!u.is_bot && existing.isBot)) {
        byLowerKey.set(lower, {
          key: candidate,
          slack: `<@${uid}>`,
          display: `@${label}`,
          isBot: Boolean(u.is_bot),
        });
      }
    }
  }

  const candidates = Array.from(byLowerKey.values()).sort((a, b) => b.key.length - a.key.length);
  const codeSegments = src.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  let slackOut = '';
  let displayOut = '';
  let resolvedCount = 0;

  for (const seg of codeSegments) {
    if (!seg) continue;
    if (
      (seg.startsWith('```') && seg.endsWith('```') && seg.length >= 6) ||
      (seg.startsWith('`') && seg.endsWith('`') && seg.length >= 2)
    ) {
      slackOut += seg;
      displayOut += seg;
      continue;
    }

    const tokenParts = seg.split(/(<@[A-Z0-9_]+>|<!(?:here|channel|everyone)(?:\|[^>]+)?>)/g);
    for (const part of tokenParts) {
      if (!part) continue;
      const userTok = part.match(/^<@([A-Z0-9_]+)>$/);
      if (userTok) {
        slackOut += part;
        displayOut += `@${idToDisplay.get(userTok[1]) || userTok[1]}`;
        continue;
      }
      const bcTok = part.match(/^<!(here|channel|everyone)(?:\|[^>]+)?>$/);
      if (bcTok) {
        slackOut += part;
        displayOut += `@${bcTok[1]}`;
        continue;
      }

      const partLower = part.toLowerCase();
      let idx = 0;
      while (idx < part.length) {
        const at = part.indexOf('@', idx);
        if (at === -1) {
          const tail = part.slice(idx);
          slackOut += tail;
          displayOut += tail;
          break;
        }
        if (at > idx) {
          const head = part.slice(idx, at);
          slackOut += head;
          displayOut += head;
        }
        const prevCh = at > 0 ? part[at - 1] : '';
        if (prevCh && /[A-Za-z0-9._+-]/.test(prevCh)) {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
          continue;
        }
        let matched = null;
        for (const c of candidates) {
          const kLower = c.key.toLowerCase();
          if (!partLower.startsWith(kLower, at + 1)) continue;
          const endPos = at + 1 + c.key.length;
          const nextCh = endPos < part.length ? part[endPos] : '';
          if (!nextCh || !/[A-Za-z0-9._-]/.test(nextCh)) {
            matched = { entry: c, endPos };
            break;
          }
        }
        if (matched) {
          slackOut += matched.entry.slack;
          displayOut += matched.entry.display;
          resolvedCount += 1;
          idx = matched.endPos;
        } else {
          slackOut += '@';
          displayOut += '@';
          idx = at + 1;
        }
      }
    }
  }

  return { slackText: slackOut, displayText: displayOut, resolvedCount };
}

/**
 * Normalize a raw Slack event/message payload into the Control channel message schema.
 */
export function normalizeSlackMsg(m, channelId, senderNames = new Map()) {
  const ts = String(m?.ts || '').trim();
  const threadTs = String(m?.thread_ts || '').trim();
  const senderId = String(m?.user || m?.bot_id || '').trim();
  const botId = String(m?.bot_id || '').trim();
  const isBot = Boolean(botId || m?.subtype === 'bot_message');
  const senderName =
    String(m?.username || '').trim() ||
    senderNames.get(senderId) ||
    senderId ||
    'unknown';
  const attachments = normalizeSlackFiles(m?.files);

  let rawText = String(m?.text || '').trim();
  if (!rawText && Array.isArray(m?.attachments) && m.attachments.length > 0) {
    rawText = m.attachments
      .map((a) => String(a?.fallback || a?.text || a?.title || '').trim())
      .filter(Boolean)
      .join('\n');
  }
  const text = cleanSlackMessageText(rawText, senderNames).trim();

  return {
    messageId: ts,
    threadId: threadTs && threadTs !== ts ? threadTs : '',
    channelId,
    senderId,
    senderName,
    botId,
    isBot,
    isDirectMessage: String(channelId || '').startsWith('D'),
    text,
    attachments,
    createdAtMs: slackTsToMs(ts),
    raw: {
      ts,
      thread_ts: threadTs || undefined,
      subtype: m?.subtype || undefined,
      reply_count: Number(m?.reply_count || 0),
      bot_id: botId || undefined,
      text: rawText || undefined,
    },
  };
}
