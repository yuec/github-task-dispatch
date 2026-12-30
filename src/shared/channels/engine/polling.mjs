import { selectActiveControlChannelSubs } from '../../config.mjs';
import { getChannelProvider } from '../registry.mjs';
import { getChannelSecret } from '../secret-store.mjs';
import { isChannelScopedSlackError, isRateLimitSlackError } from '../slack-app-factory.mjs';
import { reconcilePendingThreadAnchors } from './anchoring.mjs';
import { compareChannelCursor, mergeWatermarks } from './coordinator.mjs';
import { dispatchInboundChannelMessage, drainChannelInbox } from './inbound.mjs';

/**
 * Poll configured Control channels for new messages, backfill catchup gaps,
 * evaluate/enqueue matched inbound items, and drain the durable inbox.
 */
export async function pollControlChannels(
  db,
  cfg,
  {
    nowMs = Date.now(),
    fetchFn,
    sleepFn,
    execFn = null,
    notifyFn = null,
    secretsPath = '',
    shouldSkipSubscriptionPoll = null,
    onSubscriptionPolled = null,
    skipInboxDrain = false,
    awaitInboxDrain = true,
    dispatchCoordinator = null,
    env = process.env,
    hostAdapter = null,
    hostRegistry = undefined,
  } = {}
) {
  const results = [];
  const subs = selectActiveControlChannelSubs(cfg);
  const rateLimitedAccounts = new Set();

  for (const sub of subs) {
    const ch = sub.humanChannel;
    const provider = getChannelProvider(ch.provider);
    if (!provider) {
      const errRes = { subscriptionId: sub.id, provider: ch.provider, error: `Unknown provider: ${ch.provider}` };
      results.push(errRes);
      continue;
    }

    const cursorRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
    if (typeof shouldSkipSubscriptionPoll === 'function' && shouldSkipSubscriptionPoll(sub, cursorRow)) {
      if (!skipInboxDrain) {
        await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
          env,
          hostAdapter,
          hostRegistry,
        });
      }
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        skipped: true,
        reason: 'socket_active',
      });
      continue;
    }

    if (rateLimitedAccounts.has(ch.accountId)) {
      if (!skipInboxDrain) {
        await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
          env,
          hostAdapter,
          hostRegistry,
        });
      }
      results.push({
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        skipped: true,
        reason: 'account_rate_limited',
      });
      continue;
    }

    const account = (cfg.channelAccounts || []).find((a) => a.id === ch.accountId);
    const secret = getChannelSecret(ch.accountId, secretsPath);
    if (!account || !secret) {
      const errMsg = '缺少渠道授权账号或凭证，请重新配置该渠道连接';
      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        scopeKey: sub.scopeKey || '',
        lastError: errMsg,
        nowMs,
      });
      const errRes = { subscriptionId: sub.id, provider: provider.id, channelId: ch.channelId, error: errMsg };
      results.push(errRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, errRes);
      }
      continue;
    }

    try {
      const isColdStart = !cursorRow?.cursor;
      const existingThreadWatermarks = isColdStart
        ? {}
        : mergeWatermarks(
            cursorRow?.thread_watermarks,
            db.getChannelThreadLatestMap(sub.id, provider.id, ch.channelId)
          );

      const catchupKvKey = `channel_catchup:${sub.id}:${provider.id}:${ch.channelId}`;
      const savedCatchup =
        !isColdStart && typeof db.getKv === 'function' ? db.getKv(catchupKvKey, null) : null;

      const runDownwardBackfill = async (initialCeilingTs, oldestBoundCursor) => {
        let ceilingTs = String(initialCeilingTs || '').trim();
        let oldestCoveredTs = ceilingTs;
        let complete = false;
        const extraMsgs = [];
        const extraWatermarks = [];

        for (let roundIdx = 0; roundIdx < 5; roundIdx++) {
          const round = await provider.fetchMessages(secret, {
            channelId: ch.channelId,
            oldestCursor: oldestBoundCursor,
            latestCursor: ceilingTs,
            seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
            threadWatermarks: existingThreadWatermarks,
            limit: 100,
            maxPages: 10,
            db,
            accountId: account.id,
            fetchFn,
            sleepFn,
          });
          if (Array.isArray(round?.messages) && round.messages.length > 0) {
            extraMsgs.push(...round.messages);
          }
          if (round?.threadWatermarks) {
            extraWatermarks.push(round.threadWatermarks);
          }
          if (!round?.truncated) {
            complete = true;
            break;
          }
          const roundMin = String(round?.minTopLevelTs || '').trim();
          if (!roundMin || compareChannelCursor(provider.id, roundMin, ceilingTs) >= 0) {
            break;
          }
          ceilingTs = roundMin;
          oldestCoveredTs = roundMin;
        }

        return { extraMsgs, extraWatermarks, complete, oldestCoveredTs };
      };

      const mergeFetchedMessages = (lists) => {
        const byId = new Map();
        for (const list of lists) {
          for (const m of Array.isArray(list) ? list : []) {
            const mid = String(m?.messageId || '').trim();
            if (!mid) continue;
            byId.set(mid, m);
          }
        }
        return Array.from(byId.values()).sort((a, b) =>
          compareChannelCursor(provider.id, a.messageId, b.messageId)
        );
      };

      const fallbackCursor = String((nowMs / 1000).toFixed(6));

      // Cold start: seed cursor from current tip without replaying old channel history!
      if (isColdStart) {
        const fetched = await provider.fetchMessages(secret, {
          channelId: ch.channelId,
          oldestCursor: '',
          seededCursor: '',
          threadWatermarks: existingThreadWatermarks,
          limit: 10,
          db,
          accountId: account.id,
          fetchFn,
          sleepFn,
        });
        const msgs = Array.isArray(fetched?.messages) ? fetched.messages : [];
        const nextCursor = fetched?.nextCursor || cursorRow?.cursor || fallbackCursor;
        reconcilePendingThreadAnchors(db, {
          subscriptionId: sub.id,
          providerId: provider.id,
          channelId: ch.channelId,
          messages: msgs,
        });

        if (msgs.length > 0) {
          db.upsertChannelMessages(
            sub.id,
            provider.id,
            ch.channelId,
            msgs.map((m) => ({
              ...m,
              direction: 'inbound',
            }))
          );
        }
        db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
          scopeKey: sub.scopeKey || '',
          cursor: nextCursor,
          seededCursor: nextCursor,
          threadWatermarks: fetched?.threadWatermarks || {},
          lastPollAt: nowMs,
          lastError: '',
          nowMs,
        });
        const coldRes = {
          subscriptionId: sub.id,
          provider: provider.id,
          channelId: ch.channelId,
          coldStartSeeded: true,
          cachedCount: msgs.length,
          dispatchedCount: 0,
        };
        results.push(coldRes);
        if (typeof onSubscriptionPolled === 'function') {
          await onSubscriptionPolled(sub, coldRes);
        }
        continue;
      }

      let msgs = [];
      let fetchedWatermarks = [];
      let nextCursor = cursorRow?.cursor || fallbackCursor;

      if (
        savedCatchup?.catchupCeiling &&
        compareChannelCursor(provider.id, savedCatchup.catchupCeiling, cursorRow.cursor) > 0
      ) {
        const backfill = await runDownwardBackfill(savedCatchup.catchupCeiling, cursorRow.cursor);
        const msgLists = [backfill.extraMsgs];
        fetchedWatermarks.push(...backfill.extraWatermarks);

        let tipCursor = String(
          savedCatchup.targetTip || savedCatchup.catchupCeiling || cursorRow.cursor
        );

        if (backfill.complete) {
          const tipFetch = await provider.fetchMessages(secret, {
            channelId: ch.channelId,
            oldestCursor: tipCursor,
            seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
            threadWatermarks: existingThreadWatermarks,
            limit: 50,
            db,
            accountId: account.id,
            fetchFn,
            sleepFn,
          });
          if (Array.isArray(tipFetch?.messages)) {
            msgLists.push(tipFetch.messages);
          }
          if (tipFetch?.threadWatermarks) {
            fetchedWatermarks.push(tipFetch.threadWatermarks);
          }
          const newTip = String(tipFetch?.nextCursor || tipCursor);
          if (tipFetch?.truncated && tipFetch?.minTopLevelTs) {
            const tipBackfill = await runDownwardBackfill(tipFetch.minTopLevelTs, tipCursor);
            msgLists.push(tipBackfill.extraMsgs);
            fetchedWatermarks.push(...tipBackfill.extraWatermarks);
            if (
              !tipBackfill.complete &&
              compareChannelCursor(provider.id, tipBackfill.oldestCoveredTs, tipFetch.minTopLevelTs) <
                0
            ) {
              db.setKv?.(
                catchupKvKey,
                {
                  catchupCeiling: tipBackfill.oldestCoveredTs,
                  targetTip: newTip,
                  updatedAt: nowMs,
                },
                nowMs
              );
              nextCursor = tipCursor;
            } else {
              db.setKv?.(catchupKvKey, null, nowMs);
              nextCursor = newTip;
            }
          } else {
            db.setKv?.(catchupKvKey, null, nowMs);
            nextCursor = newTip;
          }
        } else if (
          compareChannelCursor(provider.id, backfill.oldestCoveredTs, savedCatchup.catchupCeiling) < 0
        ) {
          db.setKv?.(
            catchupKvKey,
            {
              catchupCeiling: backfill.oldestCoveredTs,
              targetTip: tipCursor,
              updatedAt: nowMs,
            },
            nowMs
          );
          nextCursor = cursorRow.cursor;
        } else {
          db.setKv?.(catchupKvKey, null, nowMs);
          nextCursor = tipCursor;
        }

        msgs = mergeFetchedMessages(msgLists);
      } else {
        const fetched = await provider.fetchMessages(secret, {
          channelId: ch.channelId,
          oldestCursor: cursorRow.cursor,
          seededCursor: cursorRow.seeded_cursor || cursorRow.cursor,
          threadWatermarks: existingThreadWatermarks,
          limit: 50,
          db,
          accountId: account.id,
          fetchFn,
          sleepFn,
        });
        const msgLists = [Array.isArray(fetched?.messages) ? fetched.messages : []];
        if (fetched?.threadWatermarks) {
          fetchedWatermarks.push(fetched.threadWatermarks);
        }
        nextCursor = fetched?.nextCursor || cursorRow?.cursor || fallbackCursor;

        if (fetched?.truncated && fetched?.minTopLevelTs) {
          const backfill = await runDownwardBackfill(fetched.minTopLevelTs, cursorRow.cursor);
          msgLists.push(backfill.extraMsgs);
          fetchedWatermarks.push(...backfill.extraWatermarks);
          if (
            !backfill.complete &&
            compareChannelCursor(provider.id, backfill.oldestCoveredTs, fetched.minTopLevelTs) < 0
          ) {
            db.setKv?.(
              catchupKvKey,
              {
                catchupCeiling: backfill.oldestCoveredTs,
                targetTip: nextCursor,
                updatedAt: nowMs,
              },
              nowMs
            );
            nextCursor = cursorRow.cursor;
          }
        }

        msgs = mergeFetchedMessages(msgLists);
      }

      reconcilePendingThreadAnchors(db, {
        subscriptionId: sub.id,
        providerId: provider.id,
        channelId: ch.channelId,
        messages: msgs,
      });

      let enqueuedCount = 0;
      const replyWatermarks = {};
      for (const msg of msgs) {
        if (msg.threadId && msg.messageId) {
          if (!replyWatermarks[msg.threadId] || compareChannelCursor(provider.id, msg.messageId, replyWatermarks[msg.threadId]) > 0) {
            replyWatermarks[msg.threadId] = String(msg.messageId);
          }
        }
        const res = await dispatchInboundChannelMessage({
          db,
          cfg,
          subscription: sub,
          account,
          provider,
          msg,
          updateCursor: false,
          drain: false,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          env,
          hostAdapter,
          hostRegistry,
        });
        if (res?.enqueued) {
          enqueuedCount++;
        }
      }

      const latestRow = db.getChannelCursor(sub.id, provider.id, ch.channelId);
      const effectiveCursor =
        latestRow?.cursor && compareChannelCursor(provider.id, latestRow.cursor, nextCursor) > 0
          ? latestRow.cursor
          : nextCursor;

      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        scopeKey: sub.scopeKey || '',
        cursor: effectiveCursor,
        seededCursor: cursorRow.seeded_cursor || latestRow?.seeded_cursor || cursorRow.cursor,
        threadWatermarks: mergeWatermarks(
          existingThreadWatermarks,
          ...fetchedWatermarks,
          replyWatermarks
        ),
        lastPollAt: nowMs,
        lastError: '',
        nowMs,
      });

      let dispatchedCount = 0;
      let launchedCount = 0;
      if (!skipInboxDrain) {
        const drainRes = await drainChannelInbox(db, cfg, {
          subscriptionId: sub.id,
          nowMs,
          execFn,
          notifyFn,
          fetchFn,
          sleepFn,
          secretsPath,
          awaitCompletion: awaitInboxDrain,
          coordinator: dispatchCoordinator,
          env,
          hostAdapter,
          hostRegistry,
        });
        dispatchedCount = drainRes.dispatchedCount;
        launchedCount = drainRes.launchedCount || 0;
      }

      const okRes = {
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        fetchedCount: msgs.length,
        enqueuedCount,
        dispatchedCount,
        launchedCount,
      };
      results.push(okRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, okRes);
      }
    } catch (err) {
      const errMsg = String(err?.message || err || 'Channel poll failed').trim();
      const slackError = String(err?.slackError || '').trim();
      const errorScope = isChannelScopedSlackError(errMsg, slackError) ? 'channel' : 'account';
      const retryAfterMs = Number(err?.retryAfterMs || 0);
      if (isRateLimitSlackError(errMsg, slackError)) {
        rateLimitedAccounts.add(ch.accountId);
      }
      db.upsertChannelCursor(sub.id, provider.id, ch.channelId, {
        scopeKey: sub.scopeKey || '',
        lastPollAt: nowMs,
        lastError: errMsg,
        nowMs,
      });
      const errRes = {
        subscriptionId: sub.id,
        provider: provider.id,
        channelId: ch.channelId,
        error: errMsg,
        slackError,
        errorScope,
        ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      };
      results.push(errRes);
      if (typeof onSubscriptionPolled === 'function') {
        await onSubscriptionPolled(sub, errRes);
      }
    }
  }

  return results;
}
