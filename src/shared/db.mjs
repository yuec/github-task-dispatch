import { DatabaseSync } from 'node:sqlite';
import { getConfigPath, getDbPath } from './paths.mjs';
import { initializeDatabaseWithV8Guard } from './db/migration-v8.mjs';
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
  listLiveActivePanes,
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
  acquireOccupancy,
  claimDispatchEvent,
  clearUnreadForItem,
  countActiveOccupancyForMember,
  countActiveOccupancyForSubscription,
  countPendingPaneDispatches,
  countUnconfirmedDeliveries,
  getDispatchByEventKey,
  getLabelEpoch,
  getLastDispatchedAtForSubscription,
  getLastSentDispatchAtForMember,
  getSubscriptionItem,
  hasProcessedDispatchForPrefix,
  listActiveOccupancy,
  listDispatchLogs,
  listEphemeralDispatchSessions,
  listLabelEpochScopeKeysForRepo,
  listLabelEpochSubscriptions,
  listLabelEpochsForItem,
  listPendingDeliveries,
  listPendingRetries,
  listQueuedBusyDispatches,
  reapExpiredOccupancy,
  releaseClaimedDispatches,
  releaseOccupancy,
  setLabelEpoch,
  settleDelivery,
  updateDispatchStatus,
  upsertSubscriptionItem,
} from './db/layer2-subscriptions.mjs';
import {
  ackExpiredOccupancyAlerts,
  drainExpiredOccupancyAlerts,
  getMaxRepoEventCreatedAtMs,
  peekExpiredOccupancyAlerts,
} from './db/occupancy-alerts.mjs';
import {
  PANE_CLAIM_TTL_MS,
  claimPendingPaneDispatch,
  listPendingPaneDispatches,
  reclaimStalePaneDispatchClaims,
  reclaimStalePaneDispatchClaimsWithRows,
  settlePendingPaneDispatch,
} from './db/pane-dispatch.mjs';
import {
  countActiveLeaseWatchdogRetries,
  hasActiveLeaseWatchdogEscalation,
  hasLeaseWatchdogHandled,
  listLeaseWatchdogLogs,
  recordLeaseWatchdog,
  supersedeLeaseWatchdog,
} from './db/lease-watchdog.mjs';
import {
  clearChannelCursorError,
  countTrailingAutomatedMessages,
  deleteChannelUsers,
  findChannelAttachment,
  getChannelCursor,
  getChannelMessage,
  getChannelThreadLatestMap,
  getChannelThreadReplyCounts,
  getChannelUser,
  listChannelCursors,
  listChannelMessagePage,
  listChannelMessages,
  listChannelUsers,
  listPendingQuickReplyThreads,
  resetChannelCursor,
  upsertChannelCursor,
  upsertChannelMessages,
  upsertChannelUsers,
} from './db/channels.mjs';
import {
  claimChannelInboxItems,
  dismissChannelInboxForSubscription,
  dismissChannelInboxItem,
  enqueueChannelInbox,
  getChannelInboxByEventKey,
  getChannelInboxById,
  listChannelInboxItems,
  listDueChannelInbox,
  markChannelAckReacted,
  reclaimStaleChannelInboxClaims,
  releaseChannelInboxClaims,
  resetChannelInboxForRetry,
  touchChannelInboxClaim,
  updateChannelInboxStatus,
} from './db/channel-inbox.mjs';
import {
  advanceTaskChannelDecisionBaseline,
  clearTaskChannelThreadProgress,
  deleteTaskChannelThread,
  getLatestExplicitDecisionAtForThread,
  getLatestHumanReplyAtForThread,
  getTaskByChannelThread,
  getTaskChannelThread,
  hasControlBotParticipatedInThread,
  listTaskChannelThreads,
  listTasksAnchoredToThread,
  updateTaskChannelThreadProgress,
  upsertTaskChannelThread,
} from './db/task-threads.mjs';
import {
  claimEscalationPush,
  getEscalationPushByKey,
  listEscalationPushes,
  updateEscalationPushStatus,
} from './db/escalations.mjs';
import { deleteRepoData, deleteSubscriptionData, rescopeRepoData } from './db/purge.mjs';
import {
  claimControlEpoch,
  getClusterState,
  getTrustedPeer,
  initOrGetClusterState,
  isTrustedPeerRevoked,
  listTrustedPeers,
  reconcileRevokedPeerDispatches,
  recordClusterFence,
  recordMaxKnownEpoch,
  recordSplitBrainConflict,
  revokePeerAndRotateSalt,
} from './db/cluster-state.mjs';
import { getHostRuntime, listHostRuntimes, upsertHostRuntime } from './db/host-runtimes.mjs';
import { summarizeUnconfirmedDeliveries } from './db/delivery-audit.mjs';

export {
  LATEST_SCHEMA_VERSION,
  PANE_CLAIM_TTL_MS,
  PANE_OWNER_TTL_MS,
  SCHEMA_MIGRATIONS,
  ensureColumn,
  readUserVersion,
  runSchemaMigrations,
  summarizeUnconfirmedDeliveries,
};

export class DispatchDb {
  #dispatchQueuedListener = null;

  constructor(dbPath = getDbPath(), options = {}) {
    this.dbPath = dbPath;
    this.conn = new DatabaseSync(dbPath);
    try {
      this.conn.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
      `);
      this.#initSchema(options);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  #initSchema(options = {}) {
    initializeDatabaseWithV8Guard(this.conn, this.dbPath, options, {
      targetVersion: LATEST_SCHEMA_VERSION,
      runMigrationsFn: (conn, opts) => runSchemaMigrations(conn, SCHEMA_MIGRATIONS, opts),
    });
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
  registerActivePaneOwner(scopeKey, paneId, opts = {}) {
    return registerActivePaneOwner(this.conn, scopeKey, paneId, opts);
  }

  hasLiveActivePaneOwner(scopeKey, nowMs = Date.now(), opts = {}) {
    return hasLiveActivePaneOwner(this.conn, scopeKey, nowMs, opts);
  }

  listLiveActivePanes(opts = {}) {
    return listLiveActivePanes(this.conn, opts);
  }

  // ---------- Pull-only Pane Dispatch ----------
  setDispatchQueuedListener(fn) {
    this.#dispatchQueuedListener = typeof fn === 'function' ? fn : null;
  }

  notifyDispatchQueued(evt) {
    if (typeof this.#dispatchQueuedListener !== 'function') return;
    try {
      this.#dispatchQueuedListener(evt);
    } catch (err) {
      console.error('[db] dispatchQueuedListener failed:', err?.message || err);
    }
  }

  reclaimStalePaneDispatchClaims(nowMs = Date.now(), opts = {}) {
    const res = reclaimStalePaneDispatchClaimsWithRows(this.conn, nowMs, opts);
    for (const row of res.rows) {
      if (row.status === 'pending_pane' && ['pool', 'per-role', 'ephemeral'].includes(row.route_mode)) {
        this.notifyDispatchQueued({
          scopeKey: row.scope_key,
          targetNodeId: row.target_node_id || '',
          targetHostId: row.target_host_id || '',
          routeMode: row.route_mode,
          eventKey: row.event_key,
        });
      }
    }
    return res.reclaimed;
  }

  reclaimStalePaneDispatchClaimsWithRows(nowMs = Date.now(), opts = {}) {
    return reclaimStalePaneDispatchClaimsWithRows(this.conn, nowMs, opts);
  }

  listPendingPaneDispatches(opts = {}) {
    return listPendingPaneDispatches(this.conn, opts);
  }

  claimPendingPaneDispatch(opts = {}) {
    return claimPendingPaneDispatch(this.conn, opts);
  }

  settlePendingPaneDispatch(opts = {}) {
    return settlePendingPaneDispatch(this.conn, opts);
  }

  // ---------- Layer 1: Repo Sync State, Items & Events ----------
  getRepoSyncState(scopeKey) {
    return getRepoSyncState(this.conn, scopeKey);
  }

  upsertRepoSyncState(scopeKey, patch = {}, nowMs = Date.now()) {
    return upsertRepoSyncState(this.conn, scopeKey, patch, nowMs);
  }

  upsertRepoItem(item, nowMs = Date.now()) {
    return upsertRepoItem(this.conn, item, nowMs);
  }

  getRepoItem(scopeKey, number) {
    return getRepoItem(this.conn, scopeKey, number);
  }

  listRepoItems(opts = {}) {
    return listRepoItems(this.conn, opts);
  }

  upsertRepoEvents(scopeKey, number, events = []) {
    return upsertRepoEvents(this.conn, scopeKey, number, events);
  }

  listRepoEvents(scopeKey, number, { limit = 200 } = {}) {
    return listRepoEvents(this.conn, scopeKey, number, { limit });
  }

  getMaxRepoEventCreatedAtMs(scopeKey, number) {
    return getMaxRepoEventCreatedAtMs(this.conn, scopeKey, number);
  }

  // ---------- Layer 2: Subscription-Isolated State ----------
  getSubscriptionItem(subscriptionId, scopeKey, number) {
    return getSubscriptionItem(this.conn, subscriptionId, scopeKey, number);
  }

  upsertSubscriptionItem(subscriptionId, scopeKey, number, patch = {}, nowMs = Date.now()) {
    return upsertSubscriptionItem(this.conn, subscriptionId, scopeKey, number, patch, nowMs);
  }

  getLabelEpoch(subscriptionId, scopeKey, number, ruleKey = 'stage_rule') {
    return getLabelEpoch(this.conn, subscriptionId, scopeKey, number, ruleKey);
  }

  setLabelEpoch(subscriptionId, scopeKey, number, ruleKey, { isActive, epoch }, nowMs = Date.now()) {
    return setLabelEpoch(this.conn, subscriptionId, scopeKey, number, ruleKey, { isActive, epoch }, nowMs);
  }

  listLabelEpochsForItem(scopeKey, number, opts = {}) {
    return listLabelEpochsForItem(this.conn, scopeKey, number, opts);
  }

  listLabelEpochSubscriptions(scopeKey, number) {
    return listLabelEpochSubscriptions(this.conn, scopeKey, number);
  }

  listLabelEpochScopeKeysForRepo(repo, number = null) {
    return listLabelEpochScopeKeysForRepo(this.conn, repo, number);
  }

  // ---------- Worker Occupancy ----------
  reapExpiredOccupancy(nowMs = Date.now()) {
    return reapExpiredOccupancy(this.conn, nowMs);
  }

  drainExpiredOccupancyAlerts(scopeKey, nowMs = Date.now()) {
    return drainExpiredOccupancyAlerts(this.conn, scopeKey, nowMs);
  }

  peekExpiredOccupancyAlerts(scopeKey) {
    return peekExpiredOccupancyAlerts(this.conn, scopeKey);
  }

  ackExpiredOccupancyAlerts(scopeKey, keys = [], nowMs = Date.now()) {
    return ackExpiredOccupancyAlerts(this.conn, scopeKey, keys, nowMs);
  }

  listActiveOccupancy(opts = {}) {
    return listActiveOccupancy(this.conn, opts);
  }

  countActiveOccupancyForMember(memberId, nowMs = Date.now(), { subscriptionId = '' } = {}) {
    return countActiveOccupancyForMember(this.conn, memberId, nowMs, { subscriptionId });
  }

  countActiveOccupancyForSubscription(subscriptionId, nowMs = Date.now()) {
    return countActiveOccupancyForSubscription(this.conn, subscriptionId, nowMs);
  }

  acquireOccupancy(opts = {}) {
    return acquireOccupancy(this.conn, opts);
  }

  releaseOccupancy(opts = {}) {
    return releaseOccupancy(this.conn, opts);
  }

  // ---------- Dispatch Log & Atomic Claims ----------
  claimDispatchEvent(opts = {}) {
    return claimDispatchEvent(this.conn, opts);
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

  getLastDispatchedAtForSubscription(subscriptionId, scopeKey, number) {
    return getLastDispatchedAtForSubscription(this.conn, subscriptionId, scopeKey, number);
  }

  getLastSentDispatchAtForMember({ subscriptionId, conversationId = '', unit = '' } = {}) {
    return getLastSentDispatchAtForMember(this.conn, { subscriptionId, conversationId, unit });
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

  listQueuedBusyDispatches(subscriptionId = '', limit = 50, scopeKey = '') {
    return listQueuedBusyDispatches(this.conn, subscriptionId, limit, scopeKey);
  }

  clearUnreadForItem(scopeKey, number, nowMs = Date.now()) {
    return clearUnreadForItem(this.conn, scopeKey, number, nowMs);
  }

  hasProcessedDispatchForPrefix(baseEventKey) {
    return hasProcessedDispatchForPrefix(this.conn, baseEventKey);
  }

  countPendingPaneDispatches(opts = {}) {
    return countPendingPaneDispatches(this.conn, opts);
  }

  countUnconfirmedDeliveries(opts = {}) {
    return countUnconfirmedDeliveries(this.conn, opts);
  }

  summarizeUnconfirmedDeliveries(opts = {}) {
    return summarizeUnconfirmedDeliveries(this.conn, opts);
  }

  listDispatchLogs(opts = {}) {
    return listDispatchLogs(this.conn, opts);
  }

  listEphemeralDispatchSessions(opts = {}) {
    return listEphemeralDispatchSessions(this.conn, opts);
  }

  // ---------- Cross-Domain Purge ----------
  /**
   * Purge all cached Layer 1, Layer 2, channel, and KV records for a removed repository scopeKey.
   */
  deleteRepoData(scopeKey, { subscriptionIds = [], nowMs = Date.now() } = {}) {
    return deleteRepoData(this.conn, scopeKey, { subscriptionIds, nowMs });
  }

  /**
   * Atomically migrate all 18-table records, locks, and 10 KV entries from oldScopeKey to newScopeKey.
   */
  rescopeRepoData(oldScopeKey, newScopeKey, { nowMs = Date.now() } = {}) {
    return rescopeRepoData(this.conn, oldScopeKey, newScopeKey, { nowMs });
  }

  /**
   * Purge subscription-scoped caches when a subscription is deleted.
   */
  deleteSubscriptionData(subscriptionId) {
    return deleteSubscriptionData(this.conn, subscriptionId);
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

  listPendingQuickReplyThreads(opts = {}) {
    return listPendingQuickReplyThreads(this.conn, opts);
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

  deleteTaskChannelThread(opts = {}) {
    return deleteTaskChannelThread(this.conn, opts);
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
  getGithubProjectMirror(scopeKey, number) {
    return getGithubProjectMirror(this.conn, scopeKey, number);
  }

  listGithubProjectMirrors(scopeKey, { projectId = '', limit = 500 } = {}) {
    return listGithubProjectMirrors(this.conn, scopeKey, { projectId, limit });
  }

  upsertGithubProjectMirror(entry = {}, nowMs = Date.now()) {
    return upsertGithubProjectMirror(this.conn, entry, nowMs);
  }

  // ---------- Issue Dependencies ----------
  replaceIssueDependencies(scopeKey, issueNumber, blockers = [], nowMs = Date.now()) {
    return replaceIssueDependencies(this.conn, scopeKey, issueNumber, blockers, nowMs);
  }

  listIssueDependencies(opts = {}) {
    return listIssueDependencies(this.conn, opts);
  }

  // ---------- Cluster Trust & Pairing State ----------
  initOrGetClusterState(opts = {}) {
    return initOrGetClusterState(this.conn, opts);
  }

  getClusterState() {
    return getClusterState(this.conn);
  }

  getTrustedPeer(nodeId) {
    return getTrustedPeer(this.conn, nodeId);
  }

  listTrustedPeers(opts = {}) {
    return listTrustedPeers(this.conn, opts);
  }

  isTrustedPeerRevoked(nodeId) {
    return isTrustedPeerRevoked(this.conn, nodeId);
  }

  revokePeerAndRotateSalt(nodeId, opts = {}) {
    return revokePeerAndRotateSalt(this.conn, nodeId, opts);
  }

  reconcileRevokedPeerDispatches(opts = {}) {
    return reconcileRevokedPeerDispatches(this.conn, opts);
  }

  recordMaxKnownEpoch(opts = {}) {
    return recordMaxKnownEpoch(this.conn, opts);
  }

  recordClusterFence(opts = {}) {
    return recordClusterFence(this.conn, opts);
  }

  recordSplitBrainConflict(opts = {}) {
    return recordSplitBrainConflict(this.conn, opts);
  }

  claimControlEpoch(opts = {}) {
    return claimControlEpoch(this.conn, opts);
  }

  // ---------- Global Host Runtimes ----------
  upsertHostRuntime(entry, nowMs = Date.now()) {
    return upsertHostRuntime(this.conn, entry, nowMs);
  }

  getHostRuntime(nodeId, hostId, opts = {}) {
    return getHostRuntime(this.conn, nodeId, hostId, opts);
  }

  listHostRuntimes(opts = {}) {
    return listHostRuntimes(this.conn, opts);
  }
}

let sharedDb = null;

export function getSharedDb() {
  if (!sharedDb) {
    sharedDb = new DispatchDb(getDbPath(), { configPath: getConfigPath() });
  }
  return sharedDb;
}

export function closeSharedDb() {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
