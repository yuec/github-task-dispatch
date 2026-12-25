import { z } from 'zod';
import {
  collectGithubAccountBindings,
  loadConfig,
  normalizeGithubAccountId,
  normalizeRepoSlug,
  saveConfig,
  upsertGithubAccount,
  upsertRepo,
  withConfigLock,
} from '../../shared/config.mjs';
import { getSharedDb } from '../../shared/db.mjs';
import { rescopeSubscriptionsInConfig } from '../../shared/db/purge.mjs';
import { assertValidScopeKey } from '../../shared/scope-key.mjs';
import {
  discoverLocalGhAccounts,
  redactGithubSecrets,
  registerGithubAccount,
  unregisterGithubAccount,
} from '../../shared/github-accounts.mjs';
import { checkGhAuth, setGhAuthCacheEntry } from '../../shared/github-sync.mjs';
import { APP_ONLY_META, jsonToolResponse } from '../mcp-utils.mjs';

export function registerGithubAccountActions(registerUiAction, { stateRuntime }) {
  registerUiAction(
    'ui_list_github_accounts',
    {
      title: 'UI List GitHub Accounts',
      description: 'App-only sanitized GitHub account metadata and auth health lister.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const githubAccountsAuth = db.getKv('gh_auth_cache_by_account', {}) || {};
      const accounts = (cfg.githubAccounts || []).map((acct) => ({
        ...acct,
        bindings: collectGithubAccountBindings(cfg, acct.id),
      }));
      return jsonToolResponse({
        count: accounts.length,
        accounts,
        githubAccountsAuth,
      });
    }
  );

  registerUiAction(
    'ui_discover_github_accounts',
    {
      title: 'UI Discover Local gh CLI Accounts',
      description: 'App-only discovery of accounts authenticated in local gh auth status.',
      inputSchema: {
        host: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const discovered = await discoverLocalGhAccounts({
          host: args?.host || '',
        });
        const configured = Array.isArray(cfg.githubAccounts) ? cfg.githubAccounts : [];
        const accounts = discovered.map((d) => {
          const match = configured.find(
            (a) =>
              a &&
              a.source === 'gh-cli' &&
              a.host === d.host &&
              a.login.toLowerCase() === d.login.toLowerCase()
          );
          return {
            ...d,
            registeredAccountId: match?.id || '',
          };
        });
        return jsonToolResponse({
          count: accounts.length,
          accounts,
        });
      } catch (err) {
        throw new Error(redactGithubSecrets(err?.message || String(err || '发现本机 gh 账户失败')));
      }
    }
  );

  registerUiAction(
    'ui_add_github_account',
    {
      title: 'UI Verify & Add GitHub Account',
      description:
        'App-only GitHub account verifier and registrar (gh-cli or PAT) with optional repo binding.',
      inputSchema: {
        id: z.string().optional(),
        label: z.string().optional(),
        source: z.enum(['gh-cli', 'token']).optional(),
        host: z.string().optional(),
        login: z.string().optional(),
        token: z.string().optional(),
        bindRepo: z.string().optional(),
        bindScopeKey: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const cleanToken = String(args?.token || '').trim();
      const knownSecrets = cleanToken ? [cleanToken] : [];
      const source = args?.source || (cleanToken ? 'token' : 'gh-cli');
      const bindScope = String(args?.bindScopeKey || '').trim();
      const bindSlug = args?.bindRepo ? normalizeRepoSlug(args.bindRepo) : '';
      if (args?.bindRepo && !bindSlug) {
        throw new Error(`Invalid repository slug: ${args.bindRepo}`);
      }
      if (bindScope && bindSlug) {
        const parsedBind = assertValidScopeKey(bindScope);
        if (parsedBind.repo !== bindSlug.toLowerCase()) {
          throw new Error(`bindRepo "${args.bindRepo}" conflicts with bindScopeKey "${bindScope}"`);
        }
      }
      if (bindScope && !(cfg.repos || []).some((r) => r.scopeKey === bindScope)) {
        throw new Error(`Repository not configured: ${bindScope}`);
      } else if (!bindScope && bindSlug && !(cfg.repos || []).some((r) => r.repo === bindSlug)) {
        throw new Error(`Repository not configured: ${bindSlug}`);
      }

      try {
        const verified = await registerGithubAccount(cfg, {
          ...(args?.id ? { id: args.id } : {}),
          ...(args?.label !== undefined ? { label: args.label } : {}),
          source,
          host: args?.host || 'github.com',
          ...(args?.login ? { login: args.login } : {}),
          ...(cleanToken ? { token: cleanToken } : {}),
        });

        const { saved, account } = await withConfigLock(async () => {
          const latestCfg = loadConfig();
          const bindTargets = bindScope
            ? (latestCfg.repos || []).filter((r) => r.scopeKey === bindScope)
            : bindSlug
              ? (latestCfg.repos || []).filter((r) => r.repo.toLowerCase() === bindSlug.toLowerCase())
              : [];
          if ((bindScope || bindSlug) && bindTargets.length === 0) {
            throw new Error(`Repository not configured: ${bindScope || bindSlug}`);
          }
          if (bindTargets.length > 1) {
            throw new Error(`Repository "${bindSlug}" matches multiple scopes; bind from repo settings instead`);
          }
          const { config: withAcct, account: upserted } = upsertGithubAccount(latestCfg, {
            id: verified.account.id,
            label: verified.account.label,
            login: verified.account.login,
            host: verified.account.host,
            source: verified.account.source,
          });
          let finalCfg = withAcct;
          if (bindTargets.length === 1) {
            const oldRepo = bindTargets[0];
            const { config: boundCfg, repo: savedRepo } = upsertRepo(withAcct, {
              id: oldRepo.id,
              repo: oldRepo.repo,
              gitHost: oldRepo.gitHost,
              githubAccountId: upserted.id,
            });
            finalCfg = boundCfg;
            if (savedRepo && oldRepo.scopeKey !== savedRepo.scopeKey) {
              finalCfg = rescopeSubscriptionsInConfig(boundCfg, oldRepo, savedRepo);
              db.rescopeRepoData(oldRepo.scopeKey, savedRepo.scopeKey);
            }
          }
          return { saved: saveConfig(finalCfg), account: upserted };
        });

        const nowMs = Date.now();
        setGhAuthCacheEntry(
          db,
          account.id,
          {
            ok: true,
            login: account.login,
            name: '',
            error: '',
            accountId: account.id,
            checkedAt: nowMs,
          },
          nowMs
        );

        return jsonToolResponse({
          ok: true,
          created: Boolean(verified.created),
          account,
          state: await stateRuntime.buildStateForCall(db, saved, extra),
        });
      } catch (err) {
        throw new Error(
          redactGithubSecrets(err?.message || String(err || '添加 GitHub 账户失败'), {
            knownSecrets,
          })
        );
      }
    }
  );

  registerUiAction(
    'ui_verify_github_account',
    {
      title: 'UI Verify GitHub Account',
      description: 'App-only live credential verifier for registered GitHub accounts.',
      inputSchema: {
        accountId: z.string().optional(),
        all: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cfg = loadConfig();
      const nowMs = Date.now();

      if (args?.all) {
        const results = [];
        for (const acct of cfg.githubAccounts || []) {
          if (!acct?.id) continue;
          const res = await checkGhAuth({
            db,
            cfg,
            accountId: acct.id,
            nowMs,
            force: true,
          });
          results.push(res);
        }
        return jsonToolResponse({
          ok: results.every((r) => r.ok),
          results,
          state: await stateRuntime.buildStateForCall(db, cfg, extra),
        });
      }

      const cleanId = normalizeGithubAccountId(args?.accountId);
      if (!cleanId) {
        throw new Error('accountId is required');
      }
      const exists = (cfg.githubAccounts || []).some((a) => a && a.id === cleanId);
      if (!exists) {
        const err = new Error(`配置的 GitHub 账号 "${cleanId}" 不存在或已删除`);
        err.code = 'github_account_auth_failed';
        throw err;
      }

      const result = await checkGhAuth({
        db,
        cfg,
        accountId: cleanId,
        nowMs,
        force: true,
      });
      return jsonToolResponse({
        ok: Boolean(result.ok),
        result,
        state: await stateRuntime.buildStateForCall(db, cfg, extra),
      });
    }
  );

  registerUiAction(
    'ui_remove_github_account',
    {
      title: 'UI Remove GitHub Account',
      description: 'App-only GitHub account remover with secret cleanup and optional unbind.',
      inputSchema: {
        accountId: z.string().min(1),
        unbind: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const db = getSharedDb();
      const cleanId = normalizeGithubAccountId(args.accountId);
      const { saved, removed, bindings } = await withConfigLock(async () => {
        const cfg = loadConfig();
        const res = unregisterGithubAccount(cfg, cleanId, {
          unbind: Boolean(args.unbind),
        });
        const persisted = res.removed ? saveConfig(res.config) : cfg;
        return {
          saved: persisted,
          removed: Boolean(res.removed),
          bindings: res.bindings || [],
        };
      });
      if (removed) {
        setGhAuthCacheEntry(db, cleanId, null);
      }
      return jsonToolResponse({
        removed,
        accountId: cleanId,
        bindings,
        state: await stateRuntime.buildStateForCall(db, saved, extra),
      });
    }
  );
}
