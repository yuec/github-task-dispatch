import { validateAttachmentUrl } from './attachments.mjs';
import { defaultSleep, slackApiCall } from './client.mjs';
import { formatSlackOutgoingMentions, normalizeSlackFiles } from './messages.mjs';

/**
 * Post a message (and optionally upload files) to a Slack channel or thread.
 */
export async function sendSlackMessage(
  credentials = {},
  {
    channelId,
    text = '',
    threadId = '',
    blocks = null,
    knownUsers = [],
    files = [],
    asUser = false,
    pollDelaysMs = [0, 500, 1000, 1500, 2000, 3000],
    uploadTimeoutMs = 120_000,
    allowLocalTestServer = false,
    allowedHosts = [],
    fetchFn = globalThis.fetch,
    sleepFn = defaultSleep,
  } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const userToken = String(credentials.userToken || '').trim();
  const authToken = asUser ? userToken : botToken;
  if (asUser && !authToken) {
    const err = new Error('尚未授权个人 Slack 身份，无法以个人身份发送消息');
    err.code = 'SLACK_USER_AUTH_REQUIRED';
    err.needsUserAuth = true;
    throw err;
  }
  const cleanChannel = String(channelId || '').trim();
  const rawText = String(text || '').trim();
  const fileList = Array.isArray(files)
    ? files.filter((f) => f && Buffer.isBuffer(f.bytes) && f.bytes.length > 0)
    : [];
  const cleanThread = String(threadId || '').trim();

  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  if (!rawText && fileList.length === 0) throw new Error('发送消息内容不能为空');

  const { slackText } = rawText ? formatSlackOutgoingMentions(rawText, knownUsers) : { slackText: '' };

  if (fileList.length > 0) {
    if (typeof fetchFn !== 'function') {
      throw new Error('Runtime fetch is unavailable for Slack file upload');
    }

    const uploadErrors = {
      file_uploads_disabled: '这个工作区关闭了上传文件。',
      file_uploads_except_images_disabled: '这个工作区只允许上传图片。',
      file_type_not_allowed: '这个工作区不允许上传这种类型的文件。',
      blocked_file_type: '这个工作区不允许上传这种类型的文件。',
      file_upload_size_restricted: '文件超过了这个工作区的大小限制。',
      storage_limit_reached: '这个工作区的文件空间已满。',
      file_upload_quota_exceeded: '这个账号本月的上传额度已用完。',
      slack_connect_blocked_file_type: '与外部组织共享的频道不接收这种类型的文件。',
      slack_connect_file_upload_sharing_blocked: '与外部组织共享的频道不允许上传文件。',
      posting_to_channel_denied: '这个身份不能在这个频道发消息。',
      not_in_channel: '这个身份还没有加入这个频道。',
    };

    const extractFileShares = (fileObj) =>
      [fileObj?.shares?.public, fileObj?.shares?.private].flatMap((byChannel) =>
        Object.entries(byChannel || {}).flatMap(([cid, list]) =>
          (Array.isArray(list) ? list : []).map((share) => ({
            channelId: cid,
            ts: String(share?.ts || '').trim(),
          }))
        )
      );

    let uploaded = [];
    try {
      uploaded = await Promise.all(
        fileList.map(async ({ name, bytes }) => {
          const slot = await slackApiCall(
            'files.getUploadURLExternal',
            authToken,
            { filename: name, length: bytes.length },
            { httpMethod: 'POST', form: true, fetchFn, sleepFn }
          );
          const validatedUrl = validateAttachmentUrl(slot?.upload_url, {
            allowLocalTestServer,
            allowedHosts,
          });
          const uploadRes = await fetchFn(validatedUrl.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: bytes,
            signal: uploadTimeoutMs > 0 ? AbortSignal.timeout(uploadTimeoutMs) : undefined,
          });
          if (!uploadRes.ok) {
            throw new Error(`上传「${name}」失败：HTTP ${uploadRes.status}`);
          }
          return { id: String(slot?.file_id || '').trim(), title: name };
        })
      );

      const sharePayload = {
        files: uploaded,
        channel_id: cleanChannel,
      };
      if (slackText || rawText) {
        sharePayload.initial_comment = slackText || rawText;
      }
      if (cleanThread) {
        sharePayload.thread_ts = cleanThread;
      }

      await slackApiCall('files.completeUploadExternal', authToken, sharePayload, {
        httpMethod: 'POST',
        timeoutMs: 30_000,
        fetchFn,
        sleepFn,
      });
    } catch (err) {
      if (uploadErrors[err?.slackError]) {
        err.message = `附件没有发出：${uploadErrors[err.slackError]}`;
      }
      throw err;
    }

    const delays =
      Array.isArray(pollDelaysMs) && pollDelaysMs.length > 0
        ? pollDelaysMs
        : [0, 500, 1000, 1500, 2000, 3000];
    const readInfoToken = (asUser && botToken) || authToken;
    const readFileInfo = (fileId) =>
      slackApiCall(
        'files.info',
        readInfoToken,
        { file: fileId },
        { httpMethod: 'GET', retries: 0, fetchFn, sleepFn }
      ).then((res) => res?.file);

    for (const waitMs of delays) {
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
      let first = null;
      try {
        first = await readFileInfo(uploaded[0].id);
      } catch (err) {
        if (err?.slackError === 'missing_scope') {
          break;
        }
        continue;
      }
      const share = extractFileShares(first).find((s) => s.channelId === cleanChannel && s.ts);
      if (!share) continue;

      const rest = await Promise.all(
        uploaded
          .slice(1)
          .map(({ id, title }) => readFileInfo(id).catch(() => ({ id, name: title, title })))
      );
      const attachments = normalizeSlackFiles([first, ...rest]);
      return {
        ok: true,
        pending: false,
        channelId: cleanChannel,
        messageId: share.ts,
        threadId: cleanThread,
        attachments,
      };
    }

    return {
      ok: true,
      pending: true,
      channelId: cleanChannel,
      messageId: '',
      threadId: cleanThread,
      attachments: normalizeSlackFiles(
        uploaded.map(({ id, title }) => ({ id, name: title, title }))
      ),
    };
  }

  const body = {
    channel: cleanChannel,
    text: slackText || rawText,
  };
  if (cleanThread) {
    body.thread_ts = cleanThread;
  }
  if (Array.isArray(blocks) && blocks.length > 0) {
    body.blocks = blocks;
  }

  const res = await slackApiCall('chat.postMessage', authToken, body, {
    httpMethod: 'POST',
    fetchFn,
    sleepFn,
  });

  return {
    ok: true,
    pending: false,
    channelId: String(res.channel || cleanChannel),
    messageId: String(res.ts || ''),
    threadId: String(body.thread_ts || res?.message?.thread_ts || ''),
    attachments: [],
  };
}

/**
 * Update an existing Slack message in place via `chat.update`.
 */
export async function updateSlackMessage(
  credentials = {},
  {
    channelId,
    messageId,
    text = '',
    blocks = null,
    knownUsers = [],
    fetchFn = globalThis.fetch,
    sleepFn = defaultSleep,
  } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(messageId || '').trim();
  const rawText = String(text || '').trim();

  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  if (!cleanTs) throw new Error('Slack messageId 不能为空');
  if (!rawText && (!Array.isArray(blocks) || blocks.length === 0)) {
    throw new Error('更新消息内容不能为空');
  }

  const { slackText } = rawText ? formatSlackOutgoingMentions(rawText, knownUsers) : { slackText: '' };
  const body = {
    channel: cleanChannel,
    ts: cleanTs,
    text: slackText || rawText || '任务进度更新',
  };
  if (Array.isArray(blocks) && blocks.length > 0) {
    body.blocks = blocks;
  }

  const res = await slackApiCall('chat.update', botToken, body, {
    httpMethod: 'POST',
    retries: 1,
    fetchFn,
    sleepFn,
  });

  return {
    ok: true,
    channelId: String(res.channel || cleanChannel),
    messageId: String(res.ts || cleanTs),
  };
}

/**
 * Set or clear the Slack Agent/Assistant status indicator on a thread.
 */
export async function setSlackAssistantStatus(
  credentials = {},
  {
    channelId,
    threadId = '',
    status = '',
    title = '',
    loadingMessages = [],
    fetchFn = globalThis.fetch,
    sleepFn = defaultSleep,
  } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanThread = String(threadId || '').trim();
  const rawStatus = String(status || '').trim();
  const cleanTitle = String(title || '').trim();
  if (!botToken || !cleanChannel || !cleanThread || typeof fetchFn !== 'function') {
    return { ok: false, skipped: true, reason: 'missing_params' };
  }

  const isClearing = !rawStatus || rawStatus === 'active' || rawStatus === 'closed';
  const agentStatus = isClearing ? (rawStatus === 'closed' ? 'closed' : 'active') : 'processing';
  const assistantStatus = isClearing
    ? ''
    : rawStatus === 'processing'
      ? '正在思考并处理...'
      : rawStatus;

  const agentBody = {
    channel_id: cleanChannel,
    thread_ts: cleanThread,
    status: agentStatus,
    ...(!isClearing && cleanTitle ? { title: cleanTitle.slice(0, 200) } : {}),
  };

  try {
    await slackApiCall('agents.sessions.setStatus', botToken, agentBody, {
      httpMethod: 'POST',
      retries: 0,
      timeoutMs: 5_000,
      fetchFn,
      sleepFn,
    });
    return { ok: true, method: 'agents.sessions.setStatus', status: agentStatus };
  } catch (agentErr) {
    const code = String(agentErr?.slackError || '').trim();
    const needed = String(agentErr?.needed || '').trim();
    if (code === 'missing_scope' && needed.includes('assistant:write')) {
      return { ok: false, skipped: true, reason: code };
    }
    const assistantBody = {
      channel_id: cleanChannel,
      thread_ts: cleanThread,
      status: assistantStatus,
      ...(!isClearing && Array.isArray(loadingMessages) && loadingMessages.length > 0
        ? { loading_messages: loadingMessages }
        : {}),
    };
    try {
      await slackApiCall('assistant.threads.setStatus', botToken, assistantBody, {
        httpMethod: 'POST',
        retries: 0,
        timeoutMs: 5_000,
        fetchFn,
        sleepFn,
      });
      return { ok: true, method: 'assistant.threads.setStatus', status: assistantStatus };
    } catch (assistErr) {
      return {
        ok: false,
        skipped: true,
        reason: String(assistErr?.slackError || code || 'status_error'),
      };
    }
  }
}

/**
 * Add an emoji reaction to a Slack message (idempotent on `already_reacted`).
 */
export async function addSlackReaction(
  credentials = {},
  { channelId, messageId, reaction = 'eyes', fetchFn, sleepFn } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(messageId || '').trim();
  const cleanName = String(reaction || 'eyes').trim() || 'eyes';
  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  if (!cleanTs) throw new Error('Slack messageId 不能为空');

  try {
    await slackApiCall(
      'reactions.add',
      botToken,
      {
        channel: cleanChannel,
        timestamp: cleanTs,
        name: cleanName,
      },
      {
        httpMethod: 'POST',
        retries: 1,
        fetchFn,
        sleepFn,
      }
    );
    return { ok: true, alreadyReacted: false };
  } catch (err) {
    if (err?.slackError === 'already_reacted') {
      return { ok: true, alreadyReacted: true };
    }
    throw err;
  }
}

/**
 * Remove an emoji reaction from a Slack message (idempotent on `no_reaction`).
 */
export async function removeSlackReaction(
  credentials = {},
  { channelId, messageId, reaction = 'eyes', fetchFn, sleepFn } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(messageId || '').trim();
  const cleanName = String(reaction || 'eyes').trim() || 'eyes';
  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  if (!cleanTs) throw new Error('Slack messageId 不能为空');

  try {
    await slackApiCall(
      'reactions.remove',
      botToken,
      {
        channel: cleanChannel,
        timestamp: cleanTs,
        name: cleanName,
      },
      {
        httpMethod: 'POST',
        retries: 0,
        fetchFn,
        sleepFn,
      }
    );
    return { ok: true, notPresent: false };
  } catch (err) {
    if (err?.slackError === 'no_reaction') {
      return { ok: true, notPresent: true };
    }
    throw err;
  }
}

/**
 * Request an ephemeral Socket Mode WebSocket URL using an App-Level Token.
 */
export async function openSlackSocketConnection(credentials = {}, opts = {}) {
  const appToken = String(credentials?.appToken || '').trim();
  if (!appToken) {
    throw new Error('Slack App-Level Token (xapp-...) 不能为空');
  }
  const res = await slackApiCall(
    'apps.connections.open',
    appToken,
    {},
    {
      httpMethod: 'POST',
      fetchFn: opts.fetchFn,
      sleepFn: opts.sleepFn,
      timeoutMs: opts.timeoutMs ?? 10_000,
    }
  );
  const wsUrl = String(res?.url || '').trim();
  if (!wsUrl) {
    throw new Error('Slack apps.connections.open 未返回 WebSocket URL');
  }
  return {
    url: wsUrl,
    raw: res,
  };
}

/**
 * Retrieve a native Slack permalink URL for a channel message or thread root via `chat.getPermalink`.
 */
export async function getSlackMessagePermalink(
  credentials = {},
  { channelId, messageId, fetchFn = globalThis.fetch, sleepFn = defaultSleep } = {}
) {
  const botToken = String(credentials.botToken || '').trim();
  const cleanChannel = String(channelId || '').trim();
  const cleanTs = String(messageId || '').trim();
  if (!cleanChannel) throw new Error('Slack channelId 不能为空');
  if (!cleanTs) throw new Error('Slack messageId 不能为空');

  const res = await slackApiCall(
    'chat.getPermalink',
    botToken,
    {
      channel: cleanChannel,
      message_ts: cleanTs,
    },
    {
      httpMethod: 'GET',
      retries: 1,
      fetchFn,
      sleepFn,
    }
  );
  const permalink = String(res?.permalink || '').trim();
  if (!permalink) {
    throw new Error('Slack chat.getPermalink 未返回有效外链');
  }
  let parsed;
  try {
    parsed = new URL(permalink);
  } catch {
    throw new Error('Slack chat.getPermalink 返回了格式无效的外链');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'slack:') {
    throw new Error('Slack chat.getPermalink 返回了不受支持的链接协议');
  }
  return {
    ok: true,
    channelId: String(res?.channel || cleanChannel),
    messageId: cleanTs,
    permalink: parsed.toString(),
  };
}
