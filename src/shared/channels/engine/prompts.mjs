function formatAnchoredTaskLines(anchoredTask, fallbackThreadId = '') {
  if (!anchoredTask || !anchoredTask.repo || !Number(anchoredTask.number)) {
    return [];
  }
  const parts = [
    `${anchoredTask.repo} #${Number(anchoredTask.number)}`,
    anchoredTask.stage ? `[${anchoredTask.stage}]` : '',
    anchoredTask.title ? `- ${anchoredTask.title}` : '',
    anchoredTask.html_url ? `(${anchoredTask.html_url})` : '',
  ].filter(Boolean);
  const threadVal = String(anchoredTask.threadId || fallbackThreadId || '').trim();
  return [
    `Anchored Task: ${parts.join(' ')}`,
    ...(threadVal ? [`Anchored Thread: ${threadVal}`] : []),
  ];
}

function formatAttachmentLines(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }
  const lines = ['Attachments:'];
  for (const att of attachments) {
    const fileId = String(att?.id || '').trim();
    const name = String(att?.name || fileId || 'attachment').trim();
    const mime = String(att?.mimeType || 'application/octet-stream').trim();
    const size = Number(att?.size || 0);
    const type = att?.isImage ? 'image' : 'file';
    lines.push(`- file_id=${fileId} name="${name}" mime=${mime} size=${size} type=${type}`);
  }
  return lines;
}

function formatTaskRefSuffix(anchoredTask) {
  if (!anchoredTask || !anchoredTask.repo || !Number(anchoredTask.number)) {
    return '';
  }
  return ` task=${anchoredTask.repo}#${Number(anchoredTask.number)}`;
}

/**
 * Format a single inbound Control channel message into the host prompt envelope.
 */
export function buildControlChannelPrompt({
  subscription,
  provider,
  msg,
  anchoredTask = null,
}) {
  const ch = subscription.humanChannel || {};
  const channelLabel = ch.channelName ? `#${ch.channelName}` : msg.channelId;
  const effectiveThread = msg.threadId || msg.messageId;
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const trimmedText = String(msg.text || '').trim();
  const messageLine =
    !trimmedText && attachments.length > 0
      ? 'Message: (no text; see attachments)'
      : `Message: ${trimmedText}`;

  const senderLabel = msg.senderName || msg.senderId || 'human';
  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider.name} / ${channelLabel}) | ${senderLabel}`,
    ...formatAnchoredTaskLines(anchoredTask, effectiveThread),
    messageLine,
    ...formatAttachmentLines(attachments),
  ];

  const taskRef = formatTaskRefSuffix(anchoredTask);
  lines.push(
    '',
    `ref: provider=${provider.id} sub=${subscription.id} repo=${subscription.repo} channel=${msg.channelId} thread=${effectiveThread} msg=${msg.messageId}${taskRef}`
  );

  return lines.join('\n');
}

/**
 * Coalesce multiple queued inbound messages in the same thread into one prompt envelope.
 */
export function buildCoalescedControlChannelPrompt({
  subscription,
  provider,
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
  const ch = subscription?.humanChannel || {};
  const channelLabel = ch.channelName ? `#${ch.channelName}` : last.channel_id;
  const effectiveThread = last.thread_id || last.message_id;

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

  const lines = [
    `[GitHub Task Dispatch Channel -> ${subscription.unit}] (${provider?.name || last.provider} / ${channelLabel}) | ${items.length} messages (coalesced)`,
    ...formatAnchoredTaskLines(anchoredTask, effectiveThread),
  ];

  items.forEach((it, idx) => {
    const preview = String(it.text_preview || '').trim();
    const hasAtts = Array.isArray(it.attachments) && it.attachments.length > 0;
    const msgLine = !preview && hasAtts ? '(no text; see attachments)' : preview;
    lines.push(
      `[${idx + 1}] ${it.sender_name || it.sender_id || 'human'} (msg=${it.message_id}): ${msgLine}`
    );
  });

  lines.push(...formatAttachmentLines(mergedAttachments));

  const taskRef = formatTaskRefSuffix(anchoredTask);
  lines.push(
    '',
    `ref: provider=${provider?.id || last.provider} sub=${subscription.id} repo=${subscription.repo} channel=${last.channel_id} thread=${effectiveThread} msg=${last.message_id}${taskRef}`
  );

  return lines.join('\n');
}
