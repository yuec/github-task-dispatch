import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  SLACK_PENDING_APP_PREFIX,
  deleteChannelSecret,
  discoverSlackBotAppIdResult,
  drainChannelInbox,
  getChannelProvider,
  getChannelSecret,
  getSafeSlackAppFactorySummary,
  isSlackAccountUnhealthy,
  maskSecret,
  sendControlChannelMessage,
  setChannelSecret,
  slackTeamId,
  syncSlackWorkspaceUsers,
} from '../../shared/channels/index.mjs';
import {
  collectAccountBoundRepos,
  collectOccupiedChannelBindings,
  findMatchingChannelAccount,
  findSameRepoChannelBinding,
  loadConfig,
  normalizeHumanChannelConfig,
  normalizeRepoSlug,
  removeChannelAccount,
  saveConfig,
  upsertChannelAccount,
  upsertSubscription,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import {
  clearAccountRuntimeErrors,
  purgePendingSlackBotSecrets,
  recordLiveSlackError,
  refreshSlackAccountScopes,
  slackOAuthManager,
  syncSlackAccountAvatar,
} from '../channel-runtime.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';
import { resolveConfiguredRepoScope } from '../../shared/operations/repos.mjs';
import { resolveSubscriptionScopeKey } from '../../shared/scope-key.mjs';

function assertControlChannelBindable(cfg, subscriptionId) {
  const cleanSubId = String(subscriptionId || '').trim();
  if (!cleanSubId) return;
  const existingSub = (cfg.subscriptions || []).find((s) => s.id === cleanSubId);
  if (existingSub && existingSub.role !== 'control') {
    throw new Error('仅 Control 角色支持绑定外部需求群');
  }
  if (existingSub) {
    const otherRepoBinding = findSameRepoChannelBinding(cfg, {
      repo: existingSub.repo,
      excludeSubscriptionId: existingSub.id,
    });
    if (otherRepoBinding) {
      const otherCh = otherRepoBinding.humanChannel || {};
      const otherLabel = otherCh.channelName ? `#${otherCh.channelName}` : otherCh.channelId;
      throw new Error(
        `仓库 ${existingSub.repo} 已绑定需求群 ${otherLabel}，同一仓库仅支持绑定一个需求群`
      );
    }
  }
}

export function registerChannelAccountActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_channel_save_account',
    {
      title: 'UI Verify & Save Channel Account',
      description: 'App-only channel credential verifier and secret saver.',
      inputSchema: {
        provider: z.string(),
        label: z.string().optional(),
        credentials: z.record(z.string(), z.string()).optional(),
        accountRecordId: z.string().optional(),
        appId: z.string().optional(),
        installerUserId: z.string().optional(),
        transportMode: z.enum(['polling', 'socket']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const provider = getChannelProvider(args.provider);
      if (!provider) {
        throw new Error(`未注册的沟通平台: ${args.provider}`);
      }
      const db = getSharedDb();
      const cfg = loadConfig();
      const requestedId = String(args.accountRecordId || '').trim();
      const existingAccount = requestedId
        ? (cfg.channelAccounts || []).find((a) => a.id === requestedId) || null
        : null;
      const existingSecret = requestedId ? getChannelSecret(requestedId) || {} : {};
      const incomingCreds =
        args.credentials && typeof args.credentials === 'object' ? args.credentials : {};

      let effectiveTransportMode =
        args.transportMode || existingAccount?.transportMode || 'polling';

      const mergedCreds = {};
      for (const [k, v] of Object.entries(existingSecret)) {
        if (k === 'updatedAt' || v === undefined || v === null) continue;
        mergedCreds[k] = String(v).trim();
      }
      for (const [k, v] of Object.entries(incomingCreds)) {
        if (v === undefined || v === null) continue;
        const trimmed = String(v).trim();
        if (k === 'appToken') {
          if (trimmed) {
            mergedCreds.appToken = trimmed;
          } else {
            delete mergedCreds.appToken;
          }
        } else if (trimmed) {
          mergedCreds[k] = trimmed;
        }
      }

      const effectiveBotToken = String(mergedCreds.botToken || '').trim();
      let effectiveAppToken = String(mergedCreds.appToken || '').trim();
      const isSlackOrBotToken =
        provider.id === 'slack' ||
        Object.prototype.hasOwnProperty.call(incomingCreds, 'botToken') ||
        Object.prototype.hasOwnProperty.call(existingSecret, 'botToken');

      if (isSlackOrBotToken && !effectiveBotToken) {
        throw new Error('缺少 Bot Token，请填写后再保存');
      }
      if (effectiveTransportMode === 'socket') {
        if (!effectiveAppToken) {
          throw new Error('Socket Mode 需要填写 App-Level Token (xapp-...)');
        }
        if (!effectiveAppToken.startsWith('xapp-')) {
          throw new Error('Slack App-Level Token 格式无效，应以 xapp- 开头');
        }
      }

      const verified = await provider.verifyCredentials(mergedCreds);
      if (
        effectiveTransportMode === 'socket' &&
        typeof provider.openSocketConnection === 'function'
      ) {
        await provider.openSocketConnection({ appToken: effectiveAppToken });
      }
      const explicitAppId = String(args.appId || '').trim();
      const incomingBotToken = String(incomingCreds.botToken || '').trim();
      const botTokenChanged =
        Boolean(incomingBotToken) &&
        incomingBotToken !== String(existingSecret?.botToken || '').trim();
      let cleanAppId = explicitAppId
        ? explicitAppId
        : botTokenChanged
          ? ''
          : String(existingAccount?.appId || existingSecret.appId || '').trim();
      if (
        provider.id === 'slack' &&
        (!cleanAppId || (botTokenChanged && !explicitAppId)) &&
        effectiveBotToken
      ) {
        const discovered = await discoverSlackBotAppIdResult({
          botToken: effectiveBotToken,
          botId: verified.botId,
          appId: '',
        }).catch(() => ({ appId: '' }));
        cleanAppId = String(discovered?.appId || '').trim();
      }
      if (cleanAppId) {
        mergedCreds.appId = cleanAppId;
      } else {
        delete mergedCreds.appId;
      }

      const matchedByBot = !requestedId
        ? findMatchingChannelAccount(cfg, {
            provider: provider.id,
            workspaceId: verified.workspaceId || '',
            botId: verified.botId || '',
            appId: cleanAppId,
          })
        : null;
      const effectiveExisting = existingAccount || matchedByBot || null;
      if (
        provider.id === 'slack' &&
        effectiveExisting?.workspaceId &&
        slackTeamId(effectiveExisting.workspaceId) !== slackTeamId(verified.workspaceId)
      ) {
        throw new Error('该 Bot 属于其他 Slack 工作区，请单独接入，原有绑定已保留');
      }
      const deduplicated = Boolean(!requestedId && matchedByBot);
      const recordId =
        requestedId || matchedByBot?.id || `chacct:${provider.id}:${randomUUID().slice(0, 8)}`;

      const hasIncomingAppTokenKey = Object.prototype.hasOwnProperty.call(incomingCreds, 'appToken');
      if (deduplicated) {
        const dedupSecret = getChannelSecret(recordId) || {};
        const preservedAppToken = String(dedupSecret.appToken || '').trim();
        if (
          !args.transportMode &&
          matchedByBot?.transportMode === 'socket' &&
          !hasIncomingAppTokenKey &&
          preservedAppToken
        ) {
          effectiveTransportMode = 'socket';
        }
        for (const [k, v] of Object.entries(dedupSecret)) {
          if (
            k === 'updatedAt' ||
            k === 'botToken' ||
            k === 'appId' ||
            v === undefined ||
            v === null
          ) {
            continue;
          }
          if (k === 'appToken') {
            if (
              !hasIncomingAppTokenKey &&
              effectiveTransportMode === 'socket' &&
              preservedAppToken &&
              !mergedCreds.appToken
            ) {
              mergedCreds.appToken = preservedAppToken;
            }
            continue;
          }
          const trimmed = String(v).trim();
          if (trimmed && !mergedCreds[k]) {
            mergedCreds[k] = trimmed;
          }
        }
      }

      const botChanged = Boolean(
        existingAccount &&
          ((verified.botId && existingAccount.botId !== verified.botId) ||
            (verified.accountId && existingAccount.accountId !== verified.accountId))
      );

      let pendingBotName = '';
      if (cleanAppId && provider.id === 'slack') {
        const pendingKey = `${SLACK_PENDING_APP_PREFIX}${cleanAppId}`;
        const pendingApp = getChannelSecret(pendingKey);
        if (pendingApp?.teamId && slackTeamId(pendingApp.teamId) !== slackTeamId(verified.workspaceId)) {
          throw new Error('待安装应用与 Bot 所属的 Slack 工作区不符');
        }
        if (pendingApp) {
          pendingBotName = String(pendingApp.botName || '').trim().toLowerCase();
          if (!mergedCreds.clientId && pendingApp.clientId) {
            mergedCreds.clientId = String(pendingApp.clientId).trim();
          }
          if (!mergedCreds.clientSecret && pendingApp.clientSecret) {
            mergedCreds.clientSecret = String(pendingApp.clientSecret).trim();
          }
        }
      }

      for (const [k, v] of Object.entries(mergedCreds)) {
        if (v === undefined || v === null) {
          delete mergedCreds[k];
          continue;
        }
        const trimmed = String(v).trim();
        if (trimmed) {
          mergedCreds[k] = trimmed;
        } else {
          delete mergedCreds[k];
        }
      }
      effectiveAppToken = String(mergedCreds.appToken || '').trim();

      if (provider.id === 'slack') {
        purgePendingSlackBotSecrets({
          appId: cleanAppId,
          botNames: [pendingBotName, verified.accountName, effectiveExisting?.accountName],
          teamId: verified.workspaceId || '',
        });
      }

      setChannelSecret(recordId, mergedCreds);
      const primaryToken =
        effectiveBotToken ||
        Object.entries(mergedCreds)
          .filter(([k]) => k !== 'appToken')
          .map(([, v]) => String(v || '').trim())
          .find(Boolean) ||
        '';

      const { saved: savedAfterUpsert, account: upsertedAccount } = await withConfigLock(async () => {
        const latestCfg = loadConfig();
        const latestExisting =
          (latestCfg.channelAccounts || []).find((a) => a.id === recordId) || effectiveExisting;
        const { config: nextCfg, account } = upsertChannelAccount(latestCfg, {
          id: recordId,
          provider: provider.id,
          label:
            String(args.label || '').trim() ||
            latestExisting?.label ||
            [verified.workspaceName, verified.accountName].filter(Boolean).join(' / ') ||
            provider.name,
          appId: cleanAppId,
          workspaceId: verified.workspaceId || '',
          workspaceName: verified.workspaceName || '',
          accountId: verified.accountId || '',
          botId: verified.botId || '',
          accountName: verified.accountName || '',
          installerUserId:
            args.installerUserId !== undefined
              ? String(args.installerUserId || '').trim()
              : String(latestExisting?.installerUserId || '').trim(),
          scopes: verified.scopes?.length
            ? verified.scopes
            : latestExisting?.scopes || [],
          tokenMask: maskSecret(primaryToken),
          transportMode: effectiveTransportMode,
          hasAppToken: Boolean(effectiveAppToken),
          appTokenMask: effectiveAppToken ? maskSecret(effectiveAppToken) : '',
        });
        return { saved: saveConfig(nextCfg), account };
      });

      let saved = savedAfterUpsert;
      let savedAccount = upsertedAccount;
      clearAccountRuntimeErrors(db, saved, recordId);

      if (provider.id === 'slack' && effectiveBotToken) {
        let syncedUsers = [];
        try {
          syncedUsers = await syncSlackWorkspaceUsers({ botToken: effectiveBotToken });
          if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
            db.upsertChannelUsers(recordId, syncedUsers);
          }
        } catch {
          // non-fatal
        }
        try {
          const avatarRes = await syncSlackAccountAvatar(
            db,
            saved,
            savedAccount,
            effectiveBotToken,
            { syncedUsers }
          );
          saved = avatarRes.cfg;
          savedAccount = avatarRes.account;
        } catch {
          // non-fatal
        }
      }
      const latestCfg = loadConfig();
      return jsonToolResponse({
        account: savedAccount,
        botChanged,
        deduplicated,
        verifyResult: {
          accountName: verified.accountName,
          workspaceName: verified.workspaceName,
        },
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_delete_account',
    {
      title: 'UI Delete Channel Account',
      description: 'App-only channel account deleter.',
      inputSchema: { accountId: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const { saved, removed, affectedSubIds, affectedRepos, deletedAccount } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const targetAccount = (cfg.channelAccounts || []).find((a) => a.id === args.accountId) || null;
        const subIds = (cfg.subscriptions || [])
          .filter((s) => s.humanChannel?.accountId === args.accountId)
          .map((s) => s.id);
        const repos = Array.from(
          new Set(
            collectAccountBoundRepos(cfg, args.accountId)
              .map((entry) => entry.repo)
              .filter(Boolean)
          )
        );
        const { config: nextCfg, removed: didRemove } = removeChannelAccount(cfg, args.accountId);
        const persisted = didRemove ? saveConfig(nextCfg) : cfg;
        return {
          saved: persisted,
          removed: didRemove,
          affectedSubIds: subIds,
          affectedRepos: didRemove ? repos : [],
          deletedAccount: didRemove ? targetAccount : null,
        };
      });
      for (const subId of affectedSubIds) {
        db.resetChannelCursor(subId);
        db.dismissChannelInboxForSubscription(subId);
      }
      deleteChannelSecret(args.accountId);
      if (deletedAccount && (!deletedAccount.provider || deletedAccount.provider === 'slack')) {
        purgePendingSlackBotSecrets({
          appId: deletedAccount.appId,
          botNames: [deletedAccount.accountName],
          teamId: deletedAccount.workspaceId,
        });
      }
      db.deleteChannelUsers(args.accountId);
      clearAccountRuntimeErrors(db, saved, args.accountId);
      if (slackOAuthManager.getStatus()?.existingAccountRecordId === args.accountId) {
        slackOAuthManager.cancel();
      }
      return jsonToolResponse({
        removed,
        affectedRepos,
        state: await stateRuntime.buildStateForCall(db, saved, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_list_targets',
    {
      title: 'UI List Channel Conversations',
      description: 'App-only channel targets discovery.',
      inputSchema: {
        accountId: z.string(),
        subscriptionId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const account = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
      if (!account) {
        throw new Error('未找到对应的渠道连接账号');
      }
      const provider = getChannelProvider(account.provider);
      if (!provider) {
        throw new Error(`未注册的平台: ${account.provider}`);
      }
      const secret = getChannelSecret(account.id);
      if (!secret) {
        throw new Error('渠道凭证已缺失，请重新验证保存 Token');
      }

      assertControlChannelBindable(cfg, args.subscriptionId);
      const rawChannels = await provider.listConversations(secret, { db, accountId: account.id });
      const latestCfg = await refreshSlackAccountScopes(cfg, account.id, provider, secret);
      const occupiedMap = collectOccupiedChannelBindings(latestCfg, {
        accountId: account.id,
        excludeSubscriptionId: String(args.subscriptionId || '').trim(),
      });
      const channels = (Array.isArray(rawChannels) ? rawChannels : []).map((c) => {
        const occ = occupiedMap.get(c.id);
        return occ
          ? {
              ...c,
              occupiedByRepo: occ.repo,
              occupiedBySubscriptionId: occ.subscriptionId,
            }
          : c;
      });
      return jsonToolResponse({
        channels,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_create_target',
    {
      title: 'UI Create or Reuse Dedicated Private Control Channel',
      description:
        'App-only tool to idempotently create or reuse a dedicated private Slack channel for a repository and invite workspace human members.',
      inputSchema: {
        accountId: z.string().min(1),
        repo: z.string().min(1),
        subscriptionId: z.string().optional(),
        channelName: z.string().optional(),
        inviteUserIds: z.array(z.string()).optional(),
        listUsersOnly: z.boolean().optional(),
        skipInvite: z.boolean().optional(),
        autoSuffixOnNameTaken: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const account = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
      if (!account) {
        throw new Error('未找到对应的渠道连接账号');
      }
      const provider = getChannelProvider(account.provider);
      if (!provider || typeof provider.ensurePrivateChannel !== 'function') {
        throw new Error(`渠道 ${account.provider} 暂不支持创建专属私有频道`);
      }
      const secret = getChannelSecret(account.id);
      if (!secret) {
        throw new Error('渠道凭证已缺失，请重新验证保存 Token');
      }

      assertControlChannelBindable(cfg, args.subscriptionId);

      const rawName = String(args.channelName || args.repo || '').trim();
      const targetName =
        typeof provider.normalizeControlChannelName === 'function'
          ? provider.normalizeControlChannelName(rawName)
          : `ctrl-${String(rawName.includes('/') ? rawName.split('/').pop() : rawName)
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, '-')
              .replace(/-+/g, '-')
              .replace(/^[-_]+|[-_]+$/g, '') || 'repo'}`.slice(0, 80);

      let nonBotUsers = db.listChannelUsers(account.id, { includeBots: false });
      if (nonBotUsers.length === 0 || args.listUsersOnly === true) {
        if (account.provider === 'slack' && secret.botToken) {
          try {
            const syncedUsers = await syncSlackWorkspaceUsers({ botToken: secret.botToken });
            if (Array.isArray(syncedUsers) && syncedUsers.length > 0) {
              db.upsertChannelUsers(account.id, syncedUsers);
              nonBotUsers = db.listChannelUsers(account.id, { includeBots: false });
            }
            if (!account.avatarUrl) {
              await syncSlackAccountAvatar(db, cfg, account, secret.botToken, { syncedUsers }).catch(
                () => {}
              );
            }
          } catch {
            // Catch missing_scope (e.g. users:read) or transient sync errors without crashing
          }
        }
      }

      if (args.listUsersOnly === true) {
        return jsonToolResponse({
          ok: false,
          needsInviteSelection: true,
          listUsersOnly: true,
          channelName: targetName,
          users: nonBotUsers,
        });
      }

      const explicitInviteIds = Array.isArray(args.inviteUserIds)
        ? Array.from(new Set(args.inviteUserIds.map((u) => String(u || '').trim()).filter(Boolean)))
        : [];

      let inviteUserIds = [];
      if (args.skipInvite === true) {
        inviteUserIds = [];
      } else if (explicitInviteIds.length > 0) {
        inviteUserIds = explicitInviteIds;
      } else if (String(account.installerUserId || '').trim()) {
        inviteUserIds = [String(account.installerUserId).trim()];
      } else {
        const teamId = slackTeamId(account.workspaceId);
        const factoryUserId = teamId ? getSafeSlackAppFactorySummary({ db, cfg, teamId }).userId : '';
        if (factoryUserId) {
          inviteUserIds = [factoryUserId];
        } else {
          return jsonToolResponse({
            ok: false,
            needsInviteSelection: true,
            channelName: targetName,
            users: nonBotUsers,
          });
        }
      }

      const hasExplicitChannelName = Boolean(String(args.channelName || '').trim());
      const autoSuffixOnNameTaken =
        args.autoSuffixOnNameTaken === true ||
        (!hasExplicitChannelName && args.autoSuffixOnNameTaken !== false);
      const occupiedMap = collectOccupiedChannelBindings(cfg, {
        accountId: account.id,
        excludeSubscriptionId: String(args.subscriptionId || '').trim(),
      });

      try {
        const result = await provider.ensurePrivateChannel(secret, {
          repo: args.repo,
          channelName: targetName,
          inviteUserIds,
          botUserId: account.accountId || '',
          autoSuffixOnNameTaken,
          excludeChannelIds: Array.from(occupiedMap.keys()),
          privateOnly: true,
        });
        if (result?.ok === false && result?.nameTaken) {
          return jsonToolResponse({
            ok: false,
            nameTaken: true,
            slackError: String(result.slackError || 'name_taken'),
            channelName: String(result.channelName || targetName),
            suggestedChannelName: String(result.suggestedChannelName || `${targetName}-2`),
            error:
              result.error ||
              `频道名 #${result.channelName || targetName} 已被占用，请更换频道名后重试`,
            users: nonBotUsers,
          });
        }
        return jsonToolResponse({
          ...result,
          ok: true,
          users: nonBotUsers,
        });
      } catch (err) {
        if (err?.slackError === 'missing_scope' || String(err?.message || '').includes('missing_scope')) {
          return jsonToolResponse(
            {
              ok: false,
              slackError: 'missing_scope',
              needed: String(err?.needed || 'groups:write'),
              error: err?.message || 'Slack Bot 权限不足 (missing_scope)',
              channelName: targetName,
              users: nonBotUsers,
            },
            err?.message || 'missing_scope'
          );
        }
        if (err?.slackError === 'name_taken' || String(err?.message || '').includes('name_taken')) {
          let suggestedChannelName = '';
          if (typeof provider.listConversations === 'function') {
            try {
              const visible = await provider.listConversations(secret, { db, accountId: account.id });
              const takenNames = new Set(
                (Array.isArray(visible) ? visible : [])
                  .map((c) => String(c?.name || '').trim().toLowerCase())
                  .filter(Boolean)
              );
              const match = targetName.match(/^(.*?)-([2-9]\d*)$/);
              const base = (match ? match[1] : targetName).replace(/[-_]+$/g, '') || 'ctrl';
              let n = match ? Number(match[2]) + 1 : 2;
              for (let i = 0; i < 100; i += 1) {
                const suffix = `-${n}`;
                const maxBase = Math.max(1, 80 - suffix.length);
                const candidate = `${base.slice(0, maxBase).replace(/[-_]+$/g, '') || 'ctrl'}${suffix}`;
                if (!takenNames.has(candidate)) {
                  suggestedChannelName = candidate;
                  break;
                }
                n += 1;
              }
            } catch {
              // fallback below
            }
          }
          if (!suggestedChannelName) {
            const match = targetName.match(/^(.*?)-([2-9]\d*)$/);
            const base = (match ? match[1] : targetName).replace(/[-_]+$/g, '') || 'ctrl';
            const n = match ? Number(match[2]) + 1 : 2;
            const suffix = `-${n}`;
            suggestedChannelName = `${base.slice(0, Math.max(1, 80 - suffix.length)).replace(/[-_]+$/g, '') || 'ctrl'}${suffix}`;
          }
          return jsonToolResponse({
            ok: false,
            nameTaken: true,
            slackError: 'name_taken',
            channelName: targetName,
            suggestedChannelName,
            error:
              err?.message ||
              `频道名 #${targetName} 已被工作区中不可见或已归档的频道占用，可改用 #${suggestedChannelName}`,
            users: nonBotUsers,
          });
        }
        throw err;
      }
    }
  );

  registerUiAction(
    'ui_channel_configure_control',
    {
      title: 'UI Configure Control Human Channel',
      description: 'App-only Control humanChannel updater.',
      inputSchema: {
        subscriptionId: z.string(),
        humanChannel: z.record(z.string(), z.any()),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const {
        saved,
        targetChanged,
        subId,
        nextEnabled,
        nextAccountId,
        nextChannelId,
        channelChanged,
        accountChanged,
      } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const existing = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
        if (!existing) {
          throw new Error(`Subscription not found: ${args.subscriptionId}`);
        }
        const nextChannel = normalizeHumanChannelConfig(args.humanChannel);
        if (nextChannel.enabled && existing.role !== 'control') {
          throw new Error('仅 Control 角色支持绑定外部需求群');
        }
        if (
          nextChannel.enabled &&
          nextChannel.provider === 'slack' &&
          nextChannel.accountId &&
          !(cfg.channelAccounts || []).some((a) => a.id === nextChannel.accountId)
        ) {
          throw new Error('未找到对应的 Slack Bot 账号，请重新连接或选择可用 Bot');
        }
        const prevCh = existing.humanChannel || {};
        const changed =
          !nextChannel.enabled ||
          prevCh.provider !== nextChannel.provider ||
          prevCh.channelId !== nextChannel.channelId ||
          prevCh.accountId !== nextChannel.accountId;

        const { config: nextCfg } = upsertSubscription(cfg, {
          ...existing,
          humanChannel: nextChannel,
        });
        return {
          saved: saveConfig(nextCfg),
          targetChanged: changed,
          subId: existing.id,
          nextEnabled: nextChannel.enabled,
          nextAccountId: nextChannel.accountId || '',
          nextChannelId: nextChannel.channelId || '',
          channelChanged: (prevCh.channelId || '') !== (nextChannel.channelId || ''),
          accountChanged: (prevCh.accountId || '') !== (nextChannel.accountId || ''),
        };
      });
      if (targetChanged) {
        db.resetChannelCursor(subId);
        db.dismissChannelInboxForSubscription(subId);
        if (nextEnabled && nextAccountId) {
          const rt = db.getKv('channel_runtime_status', {});
          if (accountChanged || (channelChanged && !isSlackAccountUnhealthy(nextAccountId, rt))) {
            clearAccountRuntimeErrors(db, saved, nextAccountId, {
              channelId: nextChannelId,
              keepRuntimeEntry: true,
            });
          }
        }
      }

      return jsonToolResponse({
        state: await stateRuntime.buildStateForCall(db, saved, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_test_send',
    {
      title: 'UI Send Channel Test Message',
      description: 'App-only test sender verifying Control channel connectivity.',
      inputSchema: {
        subscriptionId: z.string(),
        channelId: z.string().optional(),
        text: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const sub = cfg.subscriptions.find((s) => s.id === args.subscriptionId);
      const defaultText = `[GitHub Task Dispatch] 联通测试成功 (${sub?.repo || ''} Control 已连接)`;
      let res;
      try {
        res = await sendControlChannelMessage(db, cfg, {
          subscriptionId: args.subscriptionId,
          channelId: args.channelId || '',
          text: String(args.text || '').trim() || defaultText,
        });
      } catch (err) {
        recordLiveSlackError(db, cfg, {
          sub,
          channelId: args.channelId || sub?.humanChannel?.channelId || '',
          err,
        });
        throw err;
      }
      const acctId = sub?.humanChannel?.accountId || '';
      if (acctId) {
        clearAccountRuntimeErrors(db, cfg, acctId, {
          channelId: args.channelId || sub?.humanChannel?.channelId || '',
          keepRuntimeEntry: true,
        });
        const provider = getChannelProvider(sub?.humanChannel?.provider || 'slack');
        const secret = getChannelSecret(acctId);
        if (provider && secret) {
          await refreshSlackAccountScopes(cfg, acctId, provider, secret);
        }
      }
      const latestCfg = loadConfig();
      return jsonToolResponse({
        ...res,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_retry_inbox',
    {
      title: 'UI Retry Undelivered Channel Messages',
      description: 'App-only tool to reset failed or waiting Control channel inbox items and drain immediately.',
      inputSchema: {
        id: z.number().optional(),
        subscriptionId: z.string().optional(),
        subscriptionIds: z.array(z.string()).optional(),
        repo: z.string().optional(),
        scopeKey: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      let singleSubId = String(args?.subscriptionId || '').trim();
      const hasExplicitId = args?.id !== undefined && args?.id !== null;
      let missingTargetId = false;
      if (!singleSubId && hasExplicitId) {
        const targetRow = db.getChannelInboxById?.(args.id);
        if (targetRow?.subscription_id) {
          singleSubId = String(targetRow.subscription_id).trim();
        } else {
          missingTargetId = true;
        }
      }
      const hasRepoFilter = Boolean(String(args?.scopeKey || args?.repo || '').trim());
      const hasSubIdsFilter = args?.subscriptionIds !== undefined;
      let scopedSubIds;
      if (!singleSubId && (hasSubIdsFilter || hasRepoFilter)) {
        let repoSubIds = null;
        if (hasRepoFilter) {
          const resolved = resolveConfiguredRepoScope(cfg, {
            repo: args?.repo || '',
            scopeKey: args?.scopeKey || '',
            allowUnconfigured: true,
          });
          const targetScopeKey = resolved?.scopeKey || '';
          const slug = resolved?.repo || normalizeRepoSlug(args?.repo || '');
          repoSubIds =
            targetScopeKey || slug
              ? (cfg.subscriptions || [])
                  .filter((s) =>
                    targetScopeKey ? resolveSubscriptionScopeKey(s) === targetScopeKey : s.repo === slug
                  )
                  .map((s) => s.id)
              : [];
        }
        let explicitSubIds = null;
        if (hasSubIdsFilter) {
          explicitSubIds = Array.from(
            new Set(
              (Array.isArray(args.subscriptionIds) ? args.subscriptionIds : [])
                .map((s) => String(s || '').trim())
                .filter(Boolean)
            )
          );
        }
        if (repoSubIds !== null && explicitSubIds !== null) {
          const repoSet = new Set(repoSubIds);
          scopedSubIds = explicitSubIds.filter((id) => repoSet.has(id));
        } else if (repoSubIds !== null) {
          scopedSubIds = repoSubIds;
        } else {
          scopedSubIds = explicitSubIds || [];
        }
      }
      const resetCount = db.resetChannelInboxForRetry({
        id: args?.id,
        subscriptionId: singleSubId,
        ...(scopedSubIds !== undefined ? { subscriptionIds: scopedSubIds } : {}),
      });
      const drainResult =
        missingTargetId && scopedSubIds === undefined
          ? {
              dispatchedCount: 0,
              failedCount: 0,
              waitingTargetCount: 0,
              retriedCount: 0,
              deferredCount: 0,
              skipped: true,
            }
          : await drainChannelInbox(db, cfg, {
              subscriptionId: singleSubId,
              ...(scopedSubIds !== undefined ? { subscriptionIds: scopedSubIds } : {}),
            }).catch((err) => ({
              dispatchedCount: 0,
              failedCount: 1,
              error: String(err?.message || err || 'Retry failed'),
            }));
      const latestCfg = loadConfig();
      return jsonToolResponse({
        resetCount,
        drainResult,
        dispatchEnabled: latestCfg.dispatchEnabled === true,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_dismiss_inbox',
    {
      title: 'UI Dismiss Undelivered Channel Message',
      description: 'App-only tool to dismiss an undelivered Control channel inbox item.',
      inputSchema: {
        id: z.number(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const dismissed = db.dismissChannelInboxItem(args.id) > 0;
      return jsonToolResponse({
        dismissed,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_channel_join_target',
    {
      title: 'UI Join Slack Channel',
      description: 'App-only tool to make the selected Bot join a public Slack channel via conversations.join.',
      inputSchema: {
        accountId: z.string().min(1),
        channelId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const acct = (cfg.channelAccounts || []).find((a) => a.id === args.accountId);
      if (!acct) {
        throw new Error(`未找到渠道账号: ${args.accountId}`);
      }
      const provider = getChannelProvider(acct.provider);
      if (!provider || typeof provider.joinConversation !== 'function') {
        throw new Error(`渠道 ${acct.provider} 暂不支持自动加入频道`);
      }
      const secret = getChannelSecret(acct.id);
      if (!secret) {
        throw new Error('渠道凭证不存在，请重新连接 Bot');
      }
      let result;
      try {
        result = await provider.joinConversation(secret, { channelId: args.channelId });
      } catch (err) {
        if (err?.slackError === 'missing_scope' || String(err?.message || '').includes('missing_scope')) {
          return jsonToolResponse(
            {
              ok: false,
              slackError: 'missing_scope',
              needed: String(err?.needed || 'channels:join'),
              error: err?.message || 'Slack Bot 权限不足 (missing_scope)',
            },
            err?.message || 'missing_scope'
          );
        }
        throw err;
      }
      clearAccountRuntimeErrors(db, cfg, acct.id, {
        channelId: args.channelId,
        keepRuntimeEntry: true,
      });
      await refreshSlackAccountScopes(cfg, acct.id, provider, secret);
      const latestCfg = loadConfig();
      return jsonToolResponse({
        ...result,
        state: await stateRuntime.buildStateForCall(db, latestCfg, extra),
      });
    }
  );
}
