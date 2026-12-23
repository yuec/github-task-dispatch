import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from './paths.mjs';
import { initBaselineSchema } from './db/schema.mjs';
import {
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  ensureColumn,
  readUserVersion,
  runSchemaMigrations,
} from './db/migrations.mjs';
import {
  PANE_OWNER_TTL_MS,
  getKv,
  hasLiveActivePaneOwner,
  registerActivePaneOwner,
  releaseDeadOwnerLock,
  releaseLock,
  setKv,
  tryAcquireLock,
} from './db/coordination.mjs';
import {
  getGithubProjectMirror,
  getRepoItem,
  getRepoSyncState,
  listGithubProjectMirrors,
  listIssueDependencies,
  listRepoEvents,
  listRepoItems,
  replaceIssueDependencies,
  upsertGithubProjectMirror,
  upsertRepoEvents,
  upsertRepoItem,
  upsertRepoSyncState,
} from './db/layer1-repos.mjs';
import {
  PANE_CLAIM_TTL_MS,
  acquireOccupancy,
  claimDispatchEvent,
  claimPendingPaneDispatch,
  clearUnreadForItem,
  countActiveLeaseWatchdogRetries,
  countActiveOccupancyForMember,
  countActiveOccupancyForSubscription,
  countPendingPaneDispatches,
  countUnconfirmedDeliveries,
  getDispatchByEventKey,
  getLabelEpoch,
  getLastDispatchedAtForSubscription,
  getSubscriptionItem,
  hasActiveLeaseWatchdogEscalation,
  hasLeaseWatchdogHandled,
  hasProcessedDispatchForPrefix,
  listActiveOccupancy,
  listDispatchLogs,
  listEphemeralDispatchSessions,
  listLabelEpochsForItem,
  listLeaseWatchdogLogs,
  listPendingDeliveries,
  listPendingPaneDispatches,
  listPendingRetries,
  listQueuedBusyDispatches,
  reapExpiredOccupancy,
  reclaimStalePaneDispatchClaims,
  recordLeaseWatchdog,
  releaseClaimedDispatches,
  releaseOccupancy,
  setLabelEpoch,
  settleDelivery,
  settlePendingPaneDispatch,
  supersedeLeaseWatchdog,
  updateDispatchStatus,
  upsertSubscriptionItem,
} from './db/layer2-subscriptions.mjs';
import {
  advanceTaskChannelDecisionBaseline,
  claimChannelInboxItems,
  claimEscalationPush,
  clearChannelCursorError,
  clearTaskChannelThreadProgress,
  countTrailingAutomatedMessages,
  deleteChannelUsers,
  dismissChannelInboxForSubscription,
  dismissChannelInboxItem,
  enqueueChannelInbox,
  findChannelAttachment,
  getChannelCursor,
  getChannelInboxByEventKey,
  getChannelInboxById,
  getChannelMessage,
  getChannelThreadLatestMap,
  getChannelThreadReplyCounts,
  getChannelUser,
  getEscalationPushByKey,
  getLatestExplicitDecisionAtForThread,
  getLatestHumanReplyAtForThread,
  getTaskByChannelThread,
  getTaskChannelThread,
  hasControlBotParticipatedInThread,
  listChannelCursors,
  listChannelInboxItems,
  listChannelMessagePage,
  listChannelMessages,
  listChannelUsers,
  listDueChannelInbox,
  listEscalationPushes,
  listTaskChannelThreads,
  listTasksAnchoredToThread,
  markChannelAckReacted,
  reclaimStaleChannelInboxClaims,
  releaseChannelInboxClaims,
  resetChannelCursor,
  resetChannelInboxForRetry,
  touchChannelInboxClaim,
  updateChannelInboxStatus,
  updateEscalationPushStatus,
  updateTaskChannelThreadProgress,
  upsertChannelCursor,
  upsertChannelMessages,
  upsertChannelUsers,
  upsertTaskChannelThread,
} from './db/channels.mjs';

export {
  LATEST_SCHEMA_VERSION,
  PANE_CLAIM_TTL_MS,
  PANE_OWNER_TTL_MS,
  SCHEMA_MIGRATIONS,
  ensureColumn,
  readUserVersion,
  runSchemaMigrations,
};

export class DispatchDb {
  constructor(dbPath = getDbPath()) {
    this.dbPath = dbPath;
    this.conn = new DatabaseSync(dbPath);
    this.conn.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#initSchema();
  }

  #initSchema() {
    initBaselineSchema(this.conn);
    runSchemaMigrations(this.conn);
  }

  /** Return the current SQLite PRAGMA user_version integer. */
  getSchemaVersion() {
    return readUserVersion(this.conn);
  }

  close() {
    try {
      this.conn.close();
    } catch {
      // ignore double-close
    }
  }

  // ---------- KV Store & Locks ----------
  getKv(key, fallback = null) {
    return getKv(this.conn, key, fallback);
  }

  setKv(key, value, nowMs = Date.now()) {
    return setKv(this.conn, key, value, nowMs);
  }

  tryAcquireLock(lockKey, ownerId, ttlMs = 15_000, nowMs = Date.now()) {
    return tryAcquireLock(this.conn, lockKey, ownerId, ttlMs, nowMs);
  }

  releaseLock(lockKey, ownerId) {
    return releaseLock(this.conn, lockKey, ownerId);
  }

  releaseDeadOwnerLock(lockKey, isPidAliveFn) {
    return releaseDeadOwnerLock(this.conn, lockKey, isPidAliveFn);
  }

  // ---------- Active Pane Ownership ----------
  registerActivePaneOwner(repo, paneId, { conversationId = '', nowMs = Date.now() } = {}) {
    return registerActivePaneOwner(this.conn, repo, paneId, { conversationId, nowMs });
  }

  hasLiveActivePaneOwner(repo, nowMs = Date.now()) {
    return hasLiveActivePaneOwner(this.conn, repo, nowMs);
  }

  // ---------- Pull-only Pane Dispatch ----------
  reclaimStalePaneDispatchClaims(nowMs = Date.now(), { repo = '' } = {}) {
    return reclaimStalePaneDispatchClaims(this.conn, nowMs, { repo });
  }

  listPendingPaneDispatches({ repo = '', limit = 20, nowMs = Date.now() } = {}) {
    return listPendingPaneDispatches(this.conn, { repo, limit, nowMs });
  }

  claimPendingPaneDispatch({ repo = '', conversationId = '', paneId = '', nowMs = Date.now() } = {}) {
    return claimPendingPaneDispatch(this.conn, { repo, conversationId, paneId, nowMs });
  }

  settlePendingPaneDispatch({
    eventKey = '',
    conversationId = '',
    success = false,
    detail = '',
    nowMs = Date.now(),
  } = {}) {
    return settlePendingPaneDispatch(this.conn, { eventKey, conversationId, success, detail, nowMs });
  }

  // ---------- Layer 1: Repo Sync State, Items & Events ----------
  getRepoSyncState(repo) {
    return getRepoSyncState(this.conn, repo);
  }

  upsertRepoSyncState(repo, patch = {}, nowMs = Date.now()) {
    return upsertRepoSyncState(this.conn, repo, patch, nowMs);
  }

  upsertRepoItem(item, nowMs = Date.now()) {
    return upsertRepoItem(this.conn, item, nowMs);
  }

  getRepoItem(repo, number) {
    return getRepoItem(this.conn, repo, number);
  }

  listRepoItems({ repo = '', state = '', stage = '', priority = '', kind = '', query = '', limit = 200 } = {}) {
    return listRepoItems(this.conn, { repo, state, stage, priority, kind, query, limit });
  }

  upsertRepoEvents(repo, number, events = []) {
    return upsertRepoEvents(this.conn, repo, number, events);
  }

  listRepoEvents(repo, number, { limit = 200 } = {}) {
    return listRepoEvents(this.conn, repo, number, { limit });
  }

  // ---------- Layer 2: Subscription-Isolated State ----------
  getSubscriptionItem(subscriptionId, repo, number) {
    return getSubscriptionItem(this.conn, subscriptionId, repo, number);
  }

  upsertSubscriptionItem(subscriptionId, repo, number, patch = {}, nowMs = Date.now()) {
    return upsertSubscriptionItem(this.conn, subscriptionId, repo, number, patch, nowMs);
  }

  getLabelEpoch(subscriptionId, repo, number, ruleKey = 'stage_rule') {
    return getLabelEpoch(this.conn, subscriptionId, repo, number, ruleKey);
  }

  setLabelEpoch(subscriptionId, repo, number, ruleKey, { isActive, epoch }, nowMs = Date.now()) {
    return setLabelEpoch(this.conn, subscriptionId, repo, number, ruleKey, { isActive, epoch }, nowMs);
  }

  listLabelEpochsForItem(repo, number, opts = {}) {
    return listLabelEpochsForItem(this.conn, repo, number, opts);
  }

  // ---------- Worker Occupancy ----------
  reapExpiredOccupancy(nowMs = Date.now()) {
    return reapExpiredOccupancy(this.conn, nowMs);
  }

  listActiveOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, nowMs = Date.now() } = {}) {
    return listActiveOccupancy(this.conn, { memberId, subscriptionId, repo, number, nowMs });
  }

  countActiveOccupancyForMember(memberId, nowMs = Date.now(), { subscriptionId = '' } = {}) {
    return countActiveOccupancyForMember(this.conn, memberId, nowMs, { subscriptionId });
  }

  countActiveOccupancyForSubscription(subscriptionId, nowMs = Date.now()) {
    return countActiveOccupancyForSubscription(this.conn, subscriptionId, nowMs);
  }

  acquireOccupancy({
    memberId,
    subscriptionId,
    repo,
    number,
    slot = 'default',
    conversationId = '',
    deliveryId = '',
    unit = '',
    ttlMs = 45 * 60_000,
    nowMs = Date.now(),
  }) {
    return acquireOccupancy(this.conn, {
      memberId,
      subscriptionId,
      repo,
      number,
      slot,
      conversationId,
      deliveryId,
      unit,
      ttlMs,
      nowMs,
    });
  }

  releaseOccupancy({ memberId = '', subscriptionId = '', repo = '', number = null, slot = '' } = {}) {
    return releaseOccupancy(this.conn, { memberId, subscriptionId, repo, number, slot });
  }

  // ---------- Dispatch Log & Atomic Claims ----------
  claimDispatchEvent({
    eventKey,
    subscriptionId,
    repo,
    number,
    unit = '',
    slot = 'default',
    routeMode = '',
    ruleReason = '',
    modelRequested = '',
    promptPreview = '',
    nowMs = Date.now(),
  }) {
    return claimDispatchEvent(this.conn, {
      eventKey,
      subscriptionId,
      repo,
      number,
      unit,
      slot,
      routeMode,
      ruleReason,
      modelRequested,
      promptPreview,
      nowMs,
    });
  }

  getDispatchByEventKey(eventKey) {
    return getDispatchByEventKey(this.conn, eventKey);
  }

  updateDispatchStatus(eventKey, status, opts = {}, nowMs = Date.now()) {
    return updateDispatchStatus(this.conn, eventKey, status, opts, nowMs);
  }

  releaseClaimedDispatches(eventKeys = [], nowMs = Date.now()) {
    return releaseClaimedDispatches(this.conn, eventKeys, nowMs);
  }

  getLastDispatchedAtForSubscription(subscriptionId, repo, number) {
    return getLastDispatchedAtForSubscription(this.conn, subscriptionId, repo, number);
  }

  listPendingRetries(nowMs = Date.now(), limit = 20) {
    return listPendingRetries(this.conn, nowMs, limit);
  }

  listPendingDeliveries() {
    return listPendingDeliveries(this.conn);
  }

  settleDelivery(deliveryId, status, detail, nowMs = Date.now()) {
    return settleDelivery(this.conn, deliveryId, status, detail, nowMs);
  }

  listQueuedBusyDispatches(subscriptionId = '', limit = 50) {
    return listQueuedBusyDispatches(this.conn, subscriptionId, limit);
  }

  clearUnreadForItem(repo, number, nowMs = Date.now()) {
    return clearUnreadForItem(this.conn, repo, number, nowMs);
  }

  hasProcessedDispatchForPrefix(baseEventKey) {
    return hasProcessedDispatchForPrefix(this.conn, baseEventKey);
  }

  countPendingPaneDispatches() {
    return countPendingPaneDispatches(this.conn);
  }

  countUnconfirmedDeliveries({ repo = '' } = {}) {
    return countUnconfirmedDeliveries(this.conn, { repo });
  }

  listDispatchLogs({ subscriptionId = '', repo = '', number = null, limit = 80 } = {}) {
    return listDispatchLogs(this.conn, { subscriptionId, repo, number, limit });
  }

  listEphemeralDispatchSessions({ repo = '', limit = 500 } = {}) {
    return listEphemeralDispatchSessions(this.conn, { repo, limit });
  }

  // ---------- Cross-Domain Purge ----------
  /**
   * Purge all cached Layer 1 & Layer 2 records for a removed repository.
   */
  deleteRepoData(repo, { subscriptionIds = [] } = {}) {
    const slug = String(repo || '').trim();
    if (!slug) {
      return { deletedItems: 0, deletedEvents: 0, deletedLogs: 0, deletedOccupancies: 0 };
    }
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const linkedSubsRows = this.conn
        .prepare('SELECT DISTINCT subscription_id FROM subscription_items WHERE repo = ?')
        .all(slug);
      const subIds = Array.from(
        new Set([
          ...linkedSubsRows.map((r) => r.subscription_id).filter(Boolean),
          ...(Array.isArray(subscriptionIds) ? subscriptionIds.filter(Boolean) : []),
        ])
      );

      this.conn.prepare('DELETE FROM repos_sync_state WHERE repo = ?').run(slug);
      const itemsRes = this.conn.prepare('DELETE FROM repo_items WHERE repo = ?').run(slug);
      const eventsRes = this.conn.prepare('DELETE FROM repo_events WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM issue_dependencies WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM github_project_mirrors WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM subscription_items WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM label_epochs WHERE repo = ?').run(slug);
      const occRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE repo = ?').run(slug);
      const logsRes = this.conn.prepare('DELETE FROM dispatch_log WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM task_channel_threads WHERE repo = ?').run(slug);
      this.conn.prepare('DELETE FROM channel_escalation_log WHERE repo = ?').run(slug);
      for (const sid of subIds) {
        this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(sid);
        this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(sid);
        this.conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(sid);
      }
      this.conn.exec('COMMIT');

      const owners = this.getKv('active_pane_owners', null);
      if (owners && typeof owners === 'object') {
        let changed = false;
        const cleaned = {};
        for (const [k, v] of Object.entries(owners)) {
          if (v && v.repo === slug) {
            changed = true;
            continue;
          }
          cleaned[k] = v;
        }
        if (changed) {
          this.setKv('active_pane_owners', cleaned);
        }
      }

      return {
        deletedItems: Number(itemsRes?.changes || 0),
        deletedEvents: Number(eventsRes?.changes || 0),
        deletedLogs: Number(logsRes?.changes || 0),
        deletedOccupancies: Number(occRes?.changes || 0),
      };
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Purge subscription-scoped caches when a subscription is deleted.
   */
  deleteSubscriptionData(subscriptionId) {
    const subId = String(subscriptionId || '').trim();
    if (!subId) return 0;
    this.conn.exec('BEGIN IMMEDIATE');
    try {
      const sRes = this.conn.prepare('DELETE FROM subscription_items WHERE subscription_id = ?').run(subId);
      const eRes = this.conn.prepare('DELETE FROM label_epochs WHERE subscription_id = ?').run(subId);
      const oRes = this.conn.prepare('DELETE FROM worker_occupancy WHERE subscription_id = ?').run(subId);
      const dRes = this.conn.prepare('DELETE FROM dispatch_log WHERE subscription_id = ?').run(subId);
      const cRes = this.conn.prepare('DELETE FROM channel_cursors WHERE subscription_id = ?').run(subId);
      const mRes = this.conn.prepare('DELETE FROM channel_messages WHERE subscription_id = ?').run(subId);
      const iRes = this.conn.prepare('DELETE FROM channel_inbox WHERE subscription_id = ?').run(subId);
      const tRes = this.conn.prepare('DELETE FROM task_channel_threads WHERE subscription_id = ?').run(subId);
      const escRes = this.conn.prepare('DELETE FROM channel_escalation_log WHERE subscription_id = ?').run(subId);
      this.conn.exec('COMMIT');
      return (
        Number(sRes?.changes || 0) +
        Number(eRes?.changes || 0) +
        Number(oRes?.changes || 0) +
        Number(dRes?.changes || 0) +
        Number(cRes?.changes || 0) +
        Number(mRes?.changes || 0) +
        Number(iRes?.changes || 0) +
        Number(tRes?.changes || 0) +
        Number(escRes?.changes || 0)
      );
    } catch (err) {
      this.conn.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- External Human Channel State ----------
  getChannelCursor(subscriptionId, provider, channelId) {
    return getChannelCursor(this.conn, subscriptionId, provider, channelId);
  }

  upsertChannelCursor(subscriptionId, provider, channelId, patch = {}) {
    return upsertChannelCursor(this.conn, subscriptionId, provider, channelId, patch);
  }

  getChannelThreadLatestMap(subscriptionId, provider, channelId) {
    return getChannelThreadLatestMap(this.conn, subscriptionId, provider, channelId);
  }

  resetChannelCursor(subscriptionId) {
    return resetChannelCursor(this.conn, subscriptionId);
  }

  clearChannelCursorError(subscriptionId, provider = '', channelId = '') {
    return clearChannelCursorError(this.conn, subscriptionId, provider, channelId);
  }

  listChannelCursors({ subscriptionId = '' } = {}) {
    return listChannelCursors(this.conn, { subscriptionId });
  }

  // ---------- Persistent Channel Inbox Queue ----------
  getChannelInboxByEventKey(eventKey) {
    return getChannelInboxByEventKey(this.conn, eventKey);
  }

  getChannelInboxById(id) {
    return getChannelInboxById(this.conn, id);
  }

  enqueueChannelInbox(item, nowMs = Date.now()) {
    return enqueueChannelInbox(this.conn, item, nowMs);
  }

  listDueChannelInbox({ subscriptionId = '', subscriptionIds = null, nowMs = Date.now(), limit = 50 } = {}) {
    return listDueChannelInbox(this.conn, { subscriptionId, subscriptionIds, nowMs, limit });
  }

  listChannelInboxItems({ subscriptionId = '', subscriptionIds = null, statuses = [], limit = 50 } = {}) {
    return listChannelInboxItems(this.conn, { subscriptionId, subscriptionIds, statuses, limit });
  }

  reclaimStaleChannelInboxClaims(staleMs = 60_000, nowMs = Date.now()) {
    return reclaimStaleChannelInboxClaims(this.conn, staleMs, nowMs);
  }

  claimChannelInboxItems(ids = [], nowMs = Date.now()) {
    return claimChannelInboxItems(this.conn, ids, nowMs);
  }

  touchChannelInboxClaim(ids, nowMs = Date.now()) {
    return touchChannelInboxClaim(this.conn, ids, nowMs);
  }

  releaseChannelInboxClaims(ids = [], nowMs = Date.now()) {
    return releaseChannelInboxClaims(this.conn, ids, nowMs);
  }

  markChannelAckReacted(ids) {
    return markChannelAckReacted(this.conn, ids);
  }

  updateChannelInboxStatus(ids, status, patch = {}, nowMs = Date.now()) {
    return updateChannelInboxStatus(this.conn, ids, status, patch, nowMs);
  }

  resetChannelInboxForRetry({ id = null, subscriptionId = '', subscriptionIds = null } = {}, nowMs = Date.now()) {
    return resetChannelInboxForRetry(this.conn, { id, subscriptionId, subscriptionIds }, nowMs);
  }

  dismissChannelInboxItem(id, nowMs = Date.now()) {
    return dismissChannelInboxItem(this.conn, id, nowMs);
  }

  dismissChannelInboxForSubscription(subscriptionId, nowMs = Date.now()) {
    return dismissChannelInboxForSubscription(this.conn, subscriptionId, nowMs);
  }

  upsertChannelMessages(subscriptionId, provider, channelId, messages = [], options = {}) {
    return upsertChannelMessages(this.conn, subscriptionId, provider, channelId, messages, options);
  }

  getChannelMessage(opts = {}) {
    return getChannelMessage(this.conn, opts);
  }

  listChannelMessages(opts = {}) {
    return listChannelMessages(this.conn, opts);
  }

  listChannelMessagePage(opts = {}) {
    return listChannelMessagePage(this.conn, opts);
  }

  getChannelThreadReplyCounts(subscriptionId, provider = '', channelId = '') {
    return getChannelThreadReplyCounts(this.conn, subscriptionId, provider, channelId);
  }

  findChannelAttachment(subscriptionId, fileId, { provider = '', channelId = '', messageId = '' } = {}) {
    return findChannelAttachment(this.conn, subscriptionId, fileId, { provider, channelId, messageId });
  }

  countTrailingAutomatedMessages(subscriptionId, provider, channelId, threadId = '', opts = {}) {
    return countTrailingAutomatedMessages(this.conn, subscriptionId, provider, channelId, threadId, opts);
  }

  upsertChannelUsers(accountId, users = [], nowMs = Date.now()) {
    return upsertChannelUsers(this.conn, accountId, users, nowMs);
  }

  listChannelUsers(accountId, { includeBots = true } = {}) {
    return listChannelUsers(this.conn, accountId, { includeBots });
  }

  getChannelUser(accountId, userId) {
    return getChannelUser(this.conn, accountId, userId);
  }

  deleteChannelUsers(accountId) {
    return deleteChannelUsers(this.conn, accountId);
  }

  // ---------- Task <-> Channel Thread Anchors ----------
  upsertTaskChannelThread(opts, nowMs = Date.now()) {
    return upsertTaskChannelThread(this.conn, opts, nowMs);
  }

  advanceTaskChannelDecisionBaseline(opts = {}) {
    return advanceTaskChannelDecisionBaseline(this.conn, opts);
  }

  updateTaskChannelThreadProgress(opts = {}, nowMs = Date.now()) {
    return updateTaskChannelThreadProgress(this.conn, opts, nowMs);
  }

  clearTaskChannelThreadProgress(opts = {}, nowMs = Date.now()) {
    return clearTaskChannelThreadProgress(this.conn, opts, nowMs);
  }

  getTaskChannelThread(opts = {}) {
    return getTaskChannelThread(this.conn, opts);
  }

  getTaskByChannelThread(opts = {}) {
    return getTaskByChannelThread(this.conn, opts);
  }

  listTaskChannelThreads(opts = {}) {
    return listTaskChannelThreads(this.conn, opts);
  }

  listTasksAnchoredToThread(opts = {}) {
    return listTasksAnchoredToThread(this.conn, opts);
  }

  hasControlBotParticipatedInThread(subscriptionId, provider, channelId, threadId, opts = {}) {
    return hasControlBotParticipatedInThread(this.conn, subscriptionId, provider, channelId, threadId, opts);
  }

  getLatestHumanReplyAtForThread(opts = {}) {
    return getLatestHumanReplyAtForThread(this.conn, opts);
  }

  getLatestExplicitDecisionAtForThread(opts = {}) {
    return getLatestExplicitDecisionAtForThread(this.conn, opts);
  }

  // ---------- Channel Escalation Log ----------
  claimEscalationPush(opts) {
    return claimEscalationPush(this.conn, opts);
  }

  updateEscalationPushStatus(dedupKey, status, opts = {}, nowMs = Date.now()) {
    return updateEscalationPushStatus(this.conn, dedupKey, status, opts, nowMs);
  }

  getEscalationPushByKey(dedupKey) {
    return getEscalationPushByKey(this.conn, dedupKey);
  }

  listEscalationPushes(opts = {}) {
    return listEscalationPushes(this.conn, opts);
  }

  // ---------- Lease Watchdog Log ----------
  hasLeaseWatchdogHandled(dedupKey) {
    return hasLeaseWatchdogHandled(this.conn, dedupKey);
  }

  countActiveLeaseWatchdogRetries(opts = {}) {
    return countActiveLeaseWatchdogRetries(this.conn, opts);
  }

  hasActiveLeaseWatchdogEscalation(opts = {}) {
    return hasActiveLeaseWatchdogEscalation(this.conn, opts);
  }

  recordLeaseWatchdog(opts = {}, nowMs = Date.now()) {
    return recordLeaseWatchdog(this.conn, opts, nowMs);
  }

  supersedeLeaseWatchdog(opts = {}, nowMs = Date.now()) {
    return supersedeLeaseWatchdog(this.conn, opts, nowMs);
  }

  listLeaseWatchdogLogs(opts = {}) {
    return listLeaseWatchdogLogs(this.conn, opts);
  }

  // ---------- GitHub Project Mirrors ----------
  getGithubProjectMirror(repo, number) {
    return getGithubProjectMirror(this.conn, repo, number);
  }

  listGithubProjectMirrors(repo, { projectId = '', limit = 500 } = {}) {
    return listGithubProjectMirrors(this.conn, repo, { projectId, limit });
  }

  upsertGithubProjectMirror(entry = {}, nowMs = Date.now()) {
    return upsertGithubProjectMirror(this.conn, entry, nowMs);
  }

  // ---------- Issue Dependencies ----------
  replaceIssueDependencies(repo, issueNumber, blockers = [], nowMs = Date.now()) {
    return replaceIssueDependencies(this.conn, repo, issueNumber, blockers, nowMs);
  }

  listIssueDependencies({ repo = '', issueNumber = null } = {}) {
    return listIssueDependencies(this.conn, { repo, issueNumber });
  }
}

let sharedDb = null;

export function getSharedDb() {
  if (!sharedDb) {
    sharedDb = new DispatchDb();
  }
  return sharedDb;
}

export function closeSharedDb() {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
