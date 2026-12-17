import { createHash } from 'node:crypto';
import {
  extractSlackMentionUserIds,
  normalizeSlackMsg,
  resolveSlackUserDirectory,
  slackAdapter,
} from './adapters/slack-adapter.mjs';
import {
  buildControlChannelPrompt,
  dispatchInboundChannelMessage,
} from './channel-engine.mjs';
import { getChannelSecret } from './secret-store.mjs';

export const SOCKET_RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000, 60000];

export const SOCKET_IGNORED_SUBTYPES = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
  'message_deleted',
  'message_replied',
  'channel_posting_permissions',
]);

function defaultJitterFn(baseDelayMs) {
  const spread = Math.min(1000, Math.round(baseDelayMs * 0.2));
  return baseDelayMs + Math.floor(Math.random() * Math.max(1, spread));
}

function bindWsListener(ws, eventName, handler) {
  if (typeof ws.addEventListener === 'function') {
    ws.addEventListener(eventName, handler);
    return;
  }
  if (typeof ws.on === 'function') {
    if (eventName === 'message') {
      ws.on('message', (data) => handler({ data }));
    } else {
      ws.on(eventName, handler);
    }
    return;
  }
  ws[`on${eventName}`] = handler;
}

export class SlackSocketClient {
  constructor({
    accountId,
    credentials = null,
    getSecretFn = null,
    openConnectionFn = null,
    WebSocketCtor = globalThis.WebSocket,
    fetchFn = globalThis.fetch,
    helloTimeoutMs = 12_000,
    minDisconnectDelayMs = 750,
    retryDelaysMs = SOCKET_RETRY_DELAYS_MS,
    jitterFn = defaultJitterFn,
    dedupMaxSize = 1000,
    onHello = null,
    onMessageEvent = null,
    onStatusChange = null,
  } = {}) {
    this.accountId = String(accountId || '').trim();
    this.credentials = credentials;
    this.getSecretFn = getSecretFn;
    this.openConnectionFn =
      openConnectionFn ||
      ((creds) => slackAdapter.openSocketConnection(creds, { fetchFn: this.fetchFn }));
    this.WebSocketCtor = WebSocketCtor;
    this.fetchFn = fetchFn;
    this.helloTimeoutMs = Math.max(100, Number(helloTimeoutMs) || 12_000);
    this.minDisconnectDelayMs = Math.max(0, Number(minDisconnectDelayMs) || 750);
    this.retryDelaysMs =
      Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
        ? retryDelaysMs
        : SOCKET_RETRY_DELAYS_MS;
    this.jitterFn = typeof jitterFn === 'function' ? jitterFn : defaultJitterFn;
    this.dedupMaxSize = Math.max(10, Number(dedupMaxSize) || 1000);

    this.onHello = onHello;
    this.onMessageEvent = onMessageEvent;
    this.onStatusChange = onStatusChange;

    this.ws = null;
    this.stopped = true;
    this.status = 'idle';
    this.lastError = '';
    this.connectedAt = 0;
    this.lastEventAt = 0;
    this.nextRetryAt = 0;
    this.retryCount = 0;

    this.helloTimer = null;
    this.reconnectTimer = null;
    this.disconnectTimer = null;
    this.dedupCache = new Map();
    this.#connecting = false;
    this.#connectSeq = 0;
  }

  #connecting = false;
  #connectSeq = 0;

  getStatus() {
    return {
      accountId: this.accountId,
      status: this.status,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastEventAt: this.lastEventAt,
      nextRetryAt: this.nextRetryAt,
      retryCount: this.retryCount,
    };
  }

  #emitStatus() {
    try {
      this.onStatusChange?.(this.getStatus());
    } catch {
      // ignore status callback errors
    }
  }

  #clearTimers() {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  #rememberDedup(channelId, ts, hasFiles = false) {
    const key = `${channelId}:${ts}`;
    const prev = this.dedupCache.get(key);
    if (prev) {
      const enrich = Boolean(!prev.hadFiles && hasFiles);
      // Refresh LRU order and upgrade hadFiles if attachment-bearing duplicate arrives
      this.dedupCache.delete(key);
      this.dedupCache.set(key, { at: Date.now(), hadFiles: Boolean(prev.hadFiles || hasFiles) });
      return { duplicate: true, isAttachmentEnrichment: enrich };
    }
    this.dedupCache.set(key, { at: Date.now(), hadFiles: Boolean(hasFiles) });
    while (this.dedupCache.size > this.dedupMaxSize) {
      const oldestKey = this.dedupCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.dedupCache.delete(oldestKey);
    }
    return { duplicate: false, isAttachmentEnrichment: false };
  }

  #scheduleReconnect(reasonError = '') {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    if (reasonError) {
      this.lastError = reasonError;
    }
    const idx = Math.min(this.retryCount, this.retryDelaysMs.length - 1);
    const baseDelay = this.retryDelaysMs[idx];
    const jittered = Number(this.jitterFn(baseDelay));
    const delayMs = Math.max(0, Number.isFinite(jittered) ? jittered : baseDelay);
    this.retryCount++;
    this.nextRetryAt = Date.now() + delayMs;
    this.status = 'reconnecting';
    this.#emitStatus();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.nextRetryAt = 0;
      void this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  start() {
    if (!this.stopped && (this.ws || this.#connecting || this.reconnectTimer)) {
      return;
    }
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    this.#connecting = false;
    this.#connectSeq++;
    this.#clearTimers();
    const activeWs = this.ws;
    this.ws = null;
    if (activeWs) {
      try {
        activeWs.close();
      } catch {
        // ignore close errors
      }
    }
    this.nextRetryAt = 0;
    this.status = 'stopped';
    this.#emitStatus();
  }

  forceReconnect(reason = 'forced_reconnect') {
    if (this.stopped) return;
    this.#connecting = false;
    this.#connectSeq++;
    this.#clearTimers();
    const activeWs = this.ws;
    this.ws = null;
    if (activeWs) {
      try {
        activeWs.close();
      } catch {
        // ignore close errors
      }
    }
    this.retryCount = 0;
    this.nextRetryAt = 0;
    this.lastError = String(reason || '').trim();
    void this.connect();
  }

  async connect() {
    if (this.stopped || this.#connecting) return;
    this.#connecting = true;
    const mySeq = ++this.#connectSeq;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }

    const prevWs = this.ws;
    this.ws = null;
    if (prevWs) {
      try {
        prevWs.close();
      } catch {
        // ignore
      }
    }

    this.status = 'connecting';
    this.#emitStatus();

    try {
      if (typeof this.WebSocketCtor !== 'function') {
        throw new Error('Runtime WebSocket is unavailable');
      }
      const creds = this.getSecretFn ? this.getSecretFn() : this.credentials;
      if (!creds?.appToken) {
        throw new Error('Missing Slack App-Level Token (xapp-...)');
      }
      const conn = await this.openConnectionFn(creds);
      if (this.stopped || mySeq !== this.#connectSeq) {
        this.#connecting = false;
        return;
      }
      const wsUrl = String(conn?.url || '').trim();
      if (!wsUrl) {
        throw new Error('Slack apps.connections.open returned empty WebSocket URL');
      }

      const socket = new this.WebSocketCtor(wsUrl);
      this.ws = socket;
      this.#connecting = false;

      let helloReceived = false;
      this.helloTimer = setTimeout(() => {
        if (this.ws !== socket || this.stopped || helloReceived) return;
        this.lastError = 'Slack Socket Mode hello timeout';
        try {
          socket.close();
        } catch {
          // ignore
        }
        this.ws = null;
        this.#scheduleReconnect(this.lastError);
      }, this.helloTimeoutMs);
      this.helloTimer.unref?.();

      bindWsListener(socket, 'message', (ev) => {
        if (this.ws !== socket || this.stopped) return;
        let rawText = '';
        if (typeof ev?.data === 'string') {
          rawText = ev.data;
        } else if (Buffer.isBuffer(ev?.data)) {
          rawText = ev.data.toString('utf8');
        } else if (ev?.data instanceof ArrayBuffer) {
          rawText = Buffer.from(ev.data).toString('utf8');
        } else if (ev?.data !== undefined && ev?.data !== null) {
          rawText = String(ev.data);
        }

        let payload;
        try {
          payload = JSON.parse(rawText);
        } catch {
          return;
        }
        if (!payload || typeof payload !== 'object') return;

        this.lastEventAt = Date.now();

        // Immediate envelope ACK before async handling
        if (payload.envelope_id) {
          try {
            socket.send(JSON.stringify({ envelope_id: payload.envelope_id }));
          } catch {
            // ignore send failure on closing socket
          }
        }

        if (payload.type === 'hello') {
          helloReceived = true;
          if (this.helloTimer) {
            clearTimeout(this.helloTimer);
            this.helloTimer = null;
          }
          this.retryCount = 0;
          this.lastError = '';
          this.connectedAt = Date.now();
          this.nextRetryAt = 0;
          this.status = 'connected';
          this.#emitStatus();
          Promise.resolve(this.onHello?.(payload, socket)).catch(() => {});
          return;
        }

        if (payload.type === 'disconnect') {
          const reason = String(payload.reason || 'disconnect_requested');
          if (!this.disconnectTimer) {
            this.disconnectTimer = setTimeout(() => {
              this.disconnectTimer = null;
              if (this.ws !== socket || this.stopped) return;
              try {
                socket.close();
              } catch {
                // ignore
              }
              this.ws = null;
              this.#scheduleReconnect(`Slack requested disconnect (${reason})`);
            }, this.minDisconnectDelayMs);
            this.disconnectTimer.unref?.();
          }
          return;
        }

        if (payload.type === 'events_api') {
          const event = payload?.payload?.event;
          if (!event || typeof event !== 'object') return;
          if (event.type !== 'message' && event.type !== 'app_mention') return;

          if (event.type === 'message' && event.subtype === 'message_changed') {
            const edited = event.message;
            if (!edited || typeof edited !== 'object') return;
            if (edited.subtype && SOCKET_IGNORED_SUBTYPES.has(String(edited.subtype))) {
              return;
            }
            const channelId = String(event.channel || edited.channel || '').trim();
            const ts = String(edited.ts || '').trim();
            if (!channelId || !ts) return;

            const hasText = Boolean(String(edited.text || '').trim());
            const hasFiles =
              Array.isArray(edited.files) &&
              edited.files.some((f) => f && f.mode !== 'tombstone' && String(f.id || '').trim());
            if (!hasText && !hasFiles) return;

            const normalizedEvent = {
              ...edited,
              type: 'message',
              channel: channelId,
              subtype: String(edited.subtype || ''),
            };

            Promise.resolve(
              this.onMessageEvent?.(normalizedEvent, payload, {
                isAttachmentEnrichment: false,
                isMessageEdit: true,
              })
            ).catch(() => {});
            return;
          }

          if (event.type === 'message' && SOCKET_IGNORED_SUBTYPES.has(String(event.subtype || ''))) {
            return;
          }

          const channelId = String(event.channel || '').trim();
          const ts = String(event.ts || '').trim();
          if (!channelId || !ts) return;

          const hasText = Boolean(String(event.text || '').trim());
          const hasFiles =
            Array.isArray(event.files) &&
            event.files.some((f) => f && f.mode !== 'tombstone' && String(f.id || '').trim());
          if (!hasText && !hasFiles) return;

          const dedup = this.#rememberDedup(channelId, ts, hasFiles);
          if (dedup.duplicate && !dedup.isAttachmentEnrichment) {
            return;
          }

          Promise.resolve(
            this.onMessageEvent?.(event, payload, {
              isAttachmentEnrichment: dedup.isAttachmentEnrichment,
              isMessageEdit: false,
            })
          ).catch(() => {});
        }
      });

      bindWsListener(socket, 'error', (errEv) => {
        if (this.ws !== socket || this.stopped) return;
        const msg = String(errEv?.message || errEv?.error?.message || 'WebSocket error');
        this.lastError = msg;
        this.status = 'error';
        this.#emitStatus();
      });

      bindWsListener(socket, 'close', () => {
        if (this.ws !== socket) return;
        if (this.helloTimer) {
          clearTimeout(this.helloTimer);
          this.helloTimer = null;
        }
        if (this.disconnectTimer) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        this.ws = null;
        if (this.stopped) return;
        this.#scheduleReconnect(this.lastError || 'WebSocket closed');
      });
    } catch (err) {
      this.#connecting = false;
      this.ws = null;
      if (this.stopped) return;
      const errMsg = String(err?.message || err || 'Socket connection failed').trim();
      this.status = 'error';
      this.lastError = errMsg;
      this.#emitStatus();
      this.#scheduleReconnect(errMsg);
    }
  }
}

export class ChannelSocketManager {
  constructor({
    db,
    loadConfigFn,
    secretsPath = '',
    WebSocketCtor = globalThis.WebSocket,
    fetchFn = globalThis.fetch,
    execFn = null,
    notifyFn = null,
    onNeedCatchUp = null,
    helloTimeoutMs = 12_000,
    minDisconnectDelayMs = 750,
    retryDelaysMs = SOCKET_RETRY_DELAYS_MS,
    jitterFn = defaultJitterFn,
    openConnectionFn = null,
    dispatchCoordinator = null,
    awaitInboxDrain = true,
  } = {}) {
    this.db = db;
    this.loadConfigFn = loadConfigFn;
    this.secretsPath = secretsPath;
    this.WebSocketCtor = WebSocketCtor;
    this.fetchFn = fetchFn;
    this.execFn = execFn;
    this.notifyFn = notifyFn;
    this.onNeedCatchUp = onNeedCatchUp;
    this.helloTimeoutMs = helloTimeoutMs;
    this.minDisconnectDelayMs = minDisconnectDelayMs;
    this.retryDelaysMs = retryDelaysMs;
    this.jitterFn = jitterFn;
    this.openConnectionFn = openConnectionFn;
    this.dispatchCoordinator = dispatchCoordinator;
    this.awaitInboxDrain = awaitInboxDrain;

    this.clients = new Map();
    this.needsCatchUpSet = new Set();
    this.catchUpEpochs = new Map();
    this.accountSubscriptions = new Map();
    this.accountCredSignatures = new Map();
    this.eventQueues = new Map();
  }

  #buildCredSignature(account, secret) {
    const tokenDigest = createHash('sha256')
      .update(`${String(secret?.appToken || '')}\0${String(secret?.botToken || '')}`)
      .digest('hex')
      .slice(0, 16);
    return `${Number(account?.updatedAt || 0)}:${Number(secret?.updatedAt || 0)}:${tokenDigest}`;
  }

  needsCatchUp(subscriptionId) {
    return this.needsCatchUpSet.has(String(subscriptionId || '').trim());
  }

  getCatchUpEpoch(subscriptionId) {
    return this.catchUpEpochs.get(String(subscriptionId || '').trim()) || 0;
  }

  markCatchUpDone(subscriptionId, expectedEpoch = undefined) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return false;
    if (expectedEpoch !== undefined) {
      const currentEpoch = this.getCatchUpEpoch(subId);
      if (Number(expectedEpoch) !== currentEpoch) {
        return false;
      }
    }
    this.needsCatchUpSet.delete(subId);
    return true;
  }

  getClient(accountId) {
    return this.clients.get(String(accountId || '').trim()) || null;
  }

  isSubscriptionSocketActive(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId || this.needsCatchUpSet.has(subId)) return false;
    for (const [accountId, subIds] of this.accountSubscriptions.entries()) {
      if (!subIds.includes(subId)) continue;
      const client = this.clients.get(accountId);
      if (client && client.status === 'connected') {
        return true;
      }
    }
    return false;
  }

  getRuntimeStatus() {
    return this.db?.getKv?.('channel_runtime_status', {}) || {};
  }

  #persistAccountStatus(accountId, extraPatch = {}) {
    if (!this.db) return;
    const nowMs = Date.now();
    const client = this.clients.get(accountId);
    const subIds = this.accountSubscriptions.get(accountId) || [];
    const cur = this.db.getKv('channel_runtime_status', {}) || {};
    const statusObj = client ? client.getStatus() : { status: 'stopped', lastError: '', connectedAt: 0, lastEventAt: 0, nextRetryAt: 0, retryCount: 0 };
    const next = {
      ...cur,
      [accountId]: {
        accountId,
        provider: 'slack',
        transportMode: 'socket',
        status: statusObj.status,
        lastError: statusObj.lastError || '',
        connectedAt: statusObj.connectedAt || 0,
        lastEventAt: statusObj.lastEventAt || 0,
        nextRetryAt: statusObj.nextRetryAt || 0,
        retryCount: statusObj.retryCount || 0,
        subscriptionIds: [...subIds],
        updatedAt: nowMs,
        ...extraPatch,
      },
    };
    this.db.setKv('channel_runtime_status', next, nowMs);
  }

  #removeAccountStatus(accountId) {
    if (!this.db) return;
    const cur = this.db.getKv('channel_runtime_status', {}) || {};
    if (!Object.prototype.hasOwnProperty.call(cur, accountId)) return;
    const next = { ...cur };
    delete next[accountId];
    this.db.setKv('channel_runtime_status', next, Date.now());
  }

  #findBoundSubsForAccount(cfg, accountId) {
    return (cfg?.subscriptions || []).filter(
      (s) =>
        s.enabled !== false &&
        s.role === 'control' &&
        s.humanChannel?.enabled &&
        s.humanChannel.provider === 'slack' &&
        s.humanChannel.accountId === accountId &&
        s.humanChannel.channelId
    );
  }

  async #handleHello(accountId) {
    const cfg = this.loadConfigFn ? this.loadConfigFn() : null;
    const boundSubs = this.#findBoundSubsForAccount(cfg, accountId);
    const catchUpSubIds = [];

    for (const sub of boundSubs) {
      const cursorRow = this.db.getChannelCursor(sub.id, 'slack', sub.humanChannel.channelId);
      if (cursorRow?.cursor) {
        this.needsCatchUpSet.add(sub.id);
        this.catchUpEpochs.set(sub.id, (this.catchUpEpochs.get(sub.id) || 0) + 1);
        catchUpSubIds.push(sub.id);
      }
    }

    this.#persistAccountStatus(accountId);

    if (catchUpSubIds.length > 0 && typeof this.onNeedCatchUp === 'function') {
      try {
        await this.onNeedCatchUp(catchUpSubIds);
      } catch {
        // non-fatal; regular tick will still catch up
      }
    }
  }

  #enqueueAccountEvent(accountId, fn) {
    const prev = this.eventQueues.get(accountId) || Promise.resolve();
    const next = prev.then(fn, fn).catch(() => {});
    this.eventQueues.set(accountId, next);
    return next;
  }

  async #handleMessageEvent(accountId, rawEvent, meta = {}) {
    const cfg = this.loadConfigFn ? this.loadConfigFn() : null;
    if (!cfg) return;

    const account = (cfg.channelAccounts || []).find((a) => a.id === accountId);
    if (!account || account.transportMode !== 'socket') return;

    const secret = getChannelSecret(accountId, this.secretsPath);
    if (!secret?.botToken) return;

    const channelId = String(rawEvent?.channel || '').trim();
    if (!channelId) return;

    const matchingSubs = this.#findBoundSubsForAccount(cfg, accountId).filter(
      (s) => s.humanChannel.channelId === channelId
    );
    if (matchingSubs.length === 0) return;

    const userIdsToResolve = extractSlackMentionUserIds([rawEvent]);
    const senderNames = await resolveSlackUserDirectory(secret.botToken, {
      db: this.db,
      accountId,
      userIds: userIdsToResolve,
      fetchFn: this.fetchFn,
    });
    const msg = normalizeSlackMsg(rawEvent, channelId, senderNames);
    const nowMs = Date.now();

    for (const sub of matchingSubs) {
      if (meta?.isAttachmentEnrichment) {
        this.db.upsertChannelMessages(sub.id, slackAdapter.id, channelId, [
          {
            ...msg,
            channelId,
            direction: 'inbound',
          },
        ]);
        const eventKey = `ch:${slackAdapter.id}:${sub.id}:${channelId}:${msg.messageId}`;
        const existingInbox = this.db.getChannelInboxByEventKey?.(eventKey);
        if (existingInbox) {
          const effectiveThread = String(msg.threadId || msg.messageId || '').trim();
          const anchor =
            effectiveThread && typeof this.db.getTaskByChannelThread === 'function'
              ? this.db.getTaskByChannelThread({
                  subscriptionId: sub.id,
                  provider: slackAdapter.id,
                  channelId,
                  threadId: effectiveThread,
                })
              : null;
          const item =
            anchor && typeof this.db.getRepoItem === 'function'
              ? this.db.getRepoItem(anchor.repo, anchor.number)
              : null;
          const anchoredTask = anchor
            ? {
                repo: anchor.repo,
                number: anchor.number,
                title: item?.title || '',
                stage: item?.stage || '',
                html_url: item?.html_url || '',
                threadId: anchor.thread_id || effectiveThread,
              }
            : null;
          const nextPrompt = buildControlChannelPrompt({
            subscription: sub,
            provider: slackAdapter,
            msg,
            anchoredTask,
          });
          const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
          if (
            existingInbox.status === 'pending' ||
            existingInbox.status === 'waiting_target' ||
            existingInbox.status === 'claimed' ||
            existingInbox.status === 'sent'
          ) {
            this.db.updateChannelInboxStatus?.(
              existingInbox.id,
              existingInbox.status,
              {
                attachments,
                prompt: nextPrompt,
              },
              nowMs
            );
          }
          if (existingInbox.status === 'claimed' || existingInbox.status === 'sent') {
            if (typeof this.notifyFn === 'function') {
              try {
                await this.notifyFn({
                  type: 'channel_attachment_enriched',
                  subscriptionId: sub.id,
                  channelId,
                  messageId: String(msg.messageId),
                  threadId: String(msg.threadId || ''),
                  attachments,
                });
              } catch {
                // non-fatal notification error
              }
            }
          }
        }
        continue;
      }
      const updateCursor = !this.needsCatchUp(sub.id);
      await dispatchInboundChannelMessage({
        db: this.db,
        cfg,
        subscription: sub,
        account,
        provider: slackAdapter,
        msg,
        updateCursor,
        awaitInboxDrain: this.awaitInboxDrain,
        dispatchCoordinator: this.dispatchCoordinator,
        nowMs,
        execFn: this.execFn,
        notifyFn: this.notifyFn,
        fetchFn: this.fetchFn,
        secretsPath: this.secretsPath,
      });
    }

    this.#persistAccountStatus(accountId);
  }

  reconcile(explicitCfg = null) {
    const cfg = explicitCfg || (this.loadConfigFn ? this.loadConfigFn() : null);
    if (!cfg) return;

    const desiredAccounts = new Map();
    const desiredCredSigs = new Map();
    for (const account of cfg.channelAccounts || []) {
      if (account.provider !== 'slack' || account.transportMode !== 'socket') continue;
      const secret = getChannelSecret(account.id, this.secretsPath);
      if (!secret?.appToken || !secret?.botToken) continue;
      const subs = this.#findBoundSubsForAccount(cfg, account.id);
      if (subs.length === 0) continue;
      desiredAccounts.set(
        account.id,
        subs.map((s) => s.id)
      );
      desiredCredSigs.set(account.id, this.#buildCredSignature(account, secret));
    }

    // Stop and remove clients no longer desired
    for (const [accountId, client] of Array.from(this.clients.entries())) {
      if (!desiredAccounts.has(accountId)) {
        client.stop();
        this.clients.delete(accountId);
        const oldSubIds = this.accountSubscriptions.get(accountId) || [];
        for (const sid of oldSubIds) {
          this.needsCatchUpSet.delete(sid);
        }
        this.accountSubscriptions.delete(accountId);
        this.accountCredSignatures.delete(accountId);
        this.eventQueues.delete(accountId);
        this.#removeAccountStatus(accountId);
      }
    }

    // Create or update desired clients
    for (const [accountId, subIds] of desiredAccounts.entries()) {
      const prevSubIds = this.accountSubscriptions.get(accountId) || [];
      const prevSubSet = new Set(prevSubIds);
      const addedSubIds = subIds.filter((sid) => !prevSubSet.has(sid));
      this.accountSubscriptions.set(accountId, subIds);

      const nextCredSig = desiredCredSigs.get(accountId) || '';
      const prevCredSig = this.accountCredSignatures.get(accountId) || '';
      this.accountCredSignatures.set(accountId, nextCredSig);

      let client = this.clients.get(accountId);
      if (!client) {
        client = new SlackSocketClient({
          accountId,
          getSecretFn: () => getChannelSecret(accountId, this.secretsPath),
          openConnectionFn: this.openConnectionFn,
          WebSocketCtor: this.WebSocketCtor,
          fetchFn: this.fetchFn,
          helloTimeoutMs: this.helloTimeoutMs,
          minDisconnectDelayMs: this.minDisconnectDelayMs,
          retryDelaysMs: this.retryDelaysMs,
          jitterFn: this.jitterFn,
          onHello: () => this.#handleHello(accountId),
          onMessageEvent: (ev, _payload, meta) =>
            this.#enqueueAccountEvent(accountId, () => this.#handleMessageEvent(accountId, ev, meta)),
          onStatusChange: () => this.#persistAccountStatus(accountId),
        });
        this.clients.set(accountId, client);
        this.#persistAccountStatus(accountId);
        client.start();
      } else {
        const credsChanged = Boolean(prevCredSig && prevCredSig !== nextCredSig);
        if (credsChanged) {
          client.forceReconnect('credentials_updated');
        } else if (addedSubIds.length > 0) {
          const newlyAddedCatchUp = [];
          for (const sid of addedSubIds) {
            const sub = (cfg.subscriptions || []).find((s) => s.id === sid);
            const chId = sub?.humanChannel?.channelId;
            const cursorRow = chId ? this.db?.getChannelCursor?.(sid, 'slack', chId) : null;
            if (cursorRow?.cursor) {
              this.needsCatchUpSet.add(sid);
              this.catchUpEpochs.set(sid, (this.catchUpEpochs.get(sid) || 0) + 1);
              newlyAddedCatchUp.push(sid);
            }
          }
          if (
            newlyAddedCatchUp.length > 0 &&
            client.status === 'connected' &&
            typeof this.onNeedCatchUp === 'function'
          ) {
            Promise.resolve(this.onNeedCatchUp(newlyAddedCatchUp)).catch(() => {});
          }
        }
        this.#persistAccountStatus(accountId);
      }
    }
  }

  forceReconnectAll(reason = 'system_resume') {
    const allCatchUpSubIds = [];
    for (const [accountId, client] of this.clients.entries()) {
      const subIds = this.accountSubscriptions.get(accountId) || [];
      for (const sid of subIds) {
        this.needsCatchUpSet.add(sid);
        this.catchUpEpochs.set(sid, (this.catchUpEpochs.get(sid) || 0) + 1);
        allCatchUpSubIds.push(sid);
      }
      client.forceReconnect(reason);
      this.#persistAccountStatus(accountId);
    }
    if (allCatchUpSubIds.length > 0 && typeof this.onNeedCatchUp === 'function') {
      Promise.resolve(this.onNeedCatchUp(allCatchUpSubIds)).catch(() => {});
    }
    return allCatchUpSubIds.length;
  }

  stop() {
    for (const [accountId, client] of Array.from(this.clients.entries())) {
      client.stop();
      this.#persistAccountStatus(accountId, { status: 'stopped', nextRetryAt: 0 });
    }
    this.clients.clear();
    this.needsCatchUpSet.clear();
    this.accountSubscriptions.clear();
    this.accountCredSignatures.clear();
    this.eventQueues.clear();
  }
}
