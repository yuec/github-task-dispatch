function sanitizeHeaderValue(value, { stripPipes = false } = {}) {
  let clean = String(value ?? '')
    .replace(/[\r\n\v\f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripPipes) {
    clean = clean.replace(/\|/g, '/').trim();
  }
  return clean;
}

function formatAnchoredTaskLine(anchoredTask) {
  if (!anchoredTask || !anchoredTask.repo || !Number(anchoredTask.number)) {
    return [];
  }
  const repo = sanitizeHeaderValue(anchoredTask.repo);
  const num = Number(anchoredTask.number);
  const stage = sanitizeHeaderValue(anchoredTask.stage || '');
  const title = sanitizeHeaderValue(anchoredTask.title || '');
  const parts = [
    `${repo}#${num}`,
    stage ? `[${stage}]` : '',
    title ? `- ${title}` : '',
  ].filter(Boolean);
  return [`task: ${parts.join(' ')}`];
}

function formatAttachmentLines(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }
  const lines = ['files:'];
  for (const att of attachments) {
    const fileId = sanitizeHeaderValue(att?.id || '');
    const name = sanitizeHeaderValue(att?.name || fileId || 'attachment').replace(/"/g, "'");
    const mime = sanitizeHeaderValue(att?.mimeType || 'application/octet-stream');
    const size = Math.max(0, Number(att?.size || 0) || 0);
    const type = att?.isImage ? 'image' : 'file';
    lines.push(`  - file_id=${fileId} name="${name}" mime=${mime} size=${size} type=${type}`);
  }
  return lines;
}

function buildChannelFrontmatter({ unit, subscriptionId, channelId, threadId, messageId, anchoredTask, attachments }) {
  const cleanUnit = sanitizeHeaderValue(unit || 'Control', { stripPipes: true }) || 'Control';
  const cleanSub = sanitizeHeaderValue(subscriptionId, { stripPipes: true });
  const cleanCh = sanitizeHeaderValue(channelId, { stripPipes: true });
  const cleanTh = sanitizeHeaderValue(threadId, { stripPipes: true });
  const cleanMsg = sanitizeHeaderValue(messageId, { stripPipes: true });
  const chParts = [`ch: ${cleanCh}`, `th: ${cleanTh}`];
  if (cleanMsg && cleanMsg !== cleanTh) {
    chParts.push(`msg: ${cleanMsg}`);
  }
  return [
    '---',
    `gtd: channel | to: ${cleanUnit}`,
    `sub: ${cleanSub}`,
    chParts.join(' | '),
    ...formatAnchoredTaskLine(anchoredTask),
    ...formatAttachmentLines(attachments),
    '---',
  ];
}

/**
 * Format a single inbound Control channel message into the YAML Frontmatter prompt envelope.
 */
export function buildControlChannelPrompt({
  subscription,
  msg,
  anchoredTask = null,
}) {
  const effectiveThread = String(msg.threadId || msg.messageId || '').trim();
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const trimmedText = String(msg.text || '').trim();
  const senderLabel = sanitizeHeaderValue(msg.senderName || msg.senderId || 'human') || 'human';
  const bodyLine =
    !trimmedText && attachments.length > 0
      ? `${senderLabel}: (attachment only)`
      : `${senderLabel}: ${trimmedText}`;

  return [
    ...buildChannelFrontmatter({
      unit: subscription?.unit,
      subscriptionId: subscription?.id,
      channelId: msg.channelId,
      threadId: effectiveThread,
      messageId: msg.messageId,
      anchoredTask,
      attachments,
    }),
    bodyLine,
  ].join('\n');
}

/**
 * Coalesce multiple queued inbound messages in the same thread into one prompt envelope.
 */
export function buildCoalescedControlChannelPrompt({
  subscription,
  items = [],
  anchoredTask = null,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return '';
  }
  if (items.length === 1) {
    return String(items[0].prompt || '');
  }

  const last = items[items.length - 1];
  const effectiveThread = String(last.thread_id || last.message_id || '').trim();

  const attachmentMap = new Map();
  for (const it of items) {
    for (const att of Array.isArray(it.attachments) ? it.attachments : []) {
      const fileId = String(att?.id || '').trim();
      const key = fileId || `${att?.name || 'attachment'}:${att?.size || 0}`;
      if (!attachmentMap.has(key)) {
        attachmentMap.set(key, att);
      }
    }
  }
  const mergedAttachments = Array.from(attachmentMap.values());

  const lines = buildChannelFrontmatter({
    unit: subscription?.unit,
    subscriptionId: subscription?.id,
    channelId: last.channel_id,
    threadId: effectiveThread,
    messageId: last.message_id,
    anchoredTask,
    attachments: mergedAttachments,
  });

  items.forEach((it, idx) => {
    const sender = sanitizeHeaderValue(it.sender_name || it.sender_id || 'human') || 'human';
    const preview = String(it.text_preview || '').trim();
    const hasAtts = Array.isArray(it.attachments) && it.attachments.length > 0;
    const msgText = !preview && hasAtts ? '(attachment only)' : preview;
    const msgId = sanitizeHeaderValue(it.message_id || '');
    lines.push(`[${idx + 1}] ${sender} (msg=${msgId}): ${msgText}`);
  });

  return lines.join('\n');
}
