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

function formatReplyToLine(replyToMessageId, anchoredTask) {
  const cleanReplyTo = sanitizeHeaderValue(
    replyToMessageId || anchoredTask?.replyToMessageId || '',
    { stripPipes: true }
  );
  return cleanReplyTo ? [`reply_to: ${cleanReplyTo}`] : [];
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

function buildChannelFrontmatter({
  unit,
  sender = '',
  subscriptionId,
  channelId,
  threadId,
  messageId,
  anchoredTask,
  replyToMessageId = '',
  attachments,
}) {
  const cleanUnit = sanitizeHeaderValue(unit || 'Control', { stripPipes: true }) || 'Control';
  const cleanSender = sanitizeHeaderValue(sender, { stripPipes: true });
  const cleanSub = sanitizeHeaderValue(subscriptionId, { stripPipes: true });
  const cleanCh = sanitizeHeaderValue(channelId, { stripPipes: true });
  const cleanTh = sanitizeHeaderValue(threadId, { stripPipes: true });
  const cleanMsg = sanitizeHeaderValue(messageId, { stripPipes: true });
  const firstLineParts = ['gtd: channel', `to: ${cleanUnit}`];
  if (cleanSender) {
    firstLineParts.push(`sender: ${cleanSender}`);
  }
  const chParts = [`ch: ${cleanCh}`, `th: ${cleanTh}`];
  if (cleanMsg && cleanMsg !== cleanTh) {
    chParts.push(`msg: ${cleanMsg}`);
  }
  return [
    '---',
    firstLineParts.join(' | '),
    `sub: ${cleanSub}`,
    chParts.join(' | '),
    ...formatAnchoredTaskLine(anchoredTask),
    ...formatReplyToLine(replyToMessageId, anchoredTask),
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
  const senderLabel = sanitizeHeaderValue(msg.senderName || msg.senderId || 'human', { stripPipes: true }) || 'human';
  const bodyText = !trimmedText && attachments.length > 0 ? '(attachment only)' : trimmedText;

  return [
    ...buildChannelFrontmatter({
      unit: subscription?.unit,
      sender: senderLabel,
      subscriptionId: subscription?.id,
      channelId: msg.channelId,
      threadId: effectiveThread,
      messageId: msg.messageId,
      anchoredTask,
      replyToMessageId:
        msg?.raw?.replyToMessageId || msg?.replyToMessageId || anchoredTask?.replyToMessageId || '',
      attachments,
    }),
    bodyText,
  ].join('\n');
}

/**
 * Coalesce multiple queued inbound messages in the same thread into one prompt envelope.
 */
export function buildCoalescedControlChannelPrompt({
  subscription,
  items = [],
  anchoredTask = null,
  replyToMessageId = '',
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

  const itemSenders = items.map(
    (it) => sanitizeHeaderValue(it.sender_name || it.sender_id || 'human', { stripPipes: true }) || 'human'
  );
  const singleSender = new Set(itemSenders).size === 1 ? itemSenders[0] : '';

  const lines = buildChannelFrontmatter({
    unit: subscription?.unit,
    sender: singleSender,
    subscriptionId: subscription?.id,
    channelId: last.channel_id,
    threadId: effectiveThread,
    messageId: last.message_id,
    anchoredTask,
    replyToMessageId: replyToMessageId || anchoredTask?.replyToMessageId || '',
    attachments: mergedAttachments,
  });

  items.forEach((it, idx) => {
    const sender = itemSenders[idx];
    const preview = String(it.text_preview || '').trim();
    const hasAtts = Array.isArray(it.attachments) && it.attachments.length > 0;
    const msgText = !preview && hasAtts ? '(attachment only)' : preview;
    const msgId = sanitizeHeaderValue(it.message_id || '');
    lines.push(
      singleSender ? `[${idx + 1}] (msg=${msgId}): ${msgText}` : `[${idx + 1}] ${sender} (msg=${msgId}): ${msgText}`
    );
  });

  return lines.join('\n');
}
