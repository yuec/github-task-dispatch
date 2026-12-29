import { stripThinClientLocalFields } from '../client/control-client-mutations.mjs';
import { extractScopePayload } from '../client/control-client-state.mjs';
import { jsonToolResponse } from './mcp-utils.mjs';

/**
 * Handle Thin Client online `ui_list_github_repos` and `ui_connect_repo` actions
 * by forwarding signed requests to Center without touching local DB/config.
 */
export async function handleThinClientRepoAction({
  action,
  rawParams,
  client,
  resolveMutationScopeKey,
  finalizeMutationState,
}) {
  if (action === 'ui_list_github_repos') {
    const clean = stripThinClientLocalFields(rawParams);
    const res = await client.listGithubRepos({
      ...(clean.accountId !== undefined ? { accountId: clean.accountId } : {}),
      ...(clean.repo !== undefined ? { repo: clean.repo } : {}),
      ...(clean.scopeKey !== undefined ? { scopeKey: clean.scopeKey } : {}),
      ...(clean.limit !== undefined ? { limit: clean.limit } : {}),
    });
    return jsonToolResponse({
      ok: true,
      repos: Array.isArray(res?.repos) ? res.repos : [],
    });
  }

  if (action === 'ui_connect_repo') {
    const clean = stripThinClientLocalFields(rawParams);
    const res = await client.connectRepo({
      ...(clean.repo !== undefined ? { repo: clean.repo } : {}),
      ...(clean.githubAccountId !== undefined
        ? { githubAccountId: clean.githubAccountId }
        : clean.accountId !== undefined
          ? { githubAccountId: clean.accountId }
          : {}),
      ...(clean.scopeKey !== undefined ? { scopeKey: clean.scopeKey } : {}),
    });
    const resolvedScopeKey = resolveMutationScopeKey(res, clean.scopeKey || '');
    const fallbackScope =
      res?.scope && typeof res.scope === 'object' && !Array.isArray(res.scope)
        ? extractScopePayload(res, resolvedScopeKey || res.scope.scopeKey || '')
        : null;
    const state = finalizeMutationState(res, clean.scopeKey || '', {}, fallbackScope);
    return jsonToolResponse({
      ok: true,
      alreadyConfigured: Boolean(res?.alreadyConfigured),
      connectResult: res?.connectResult ?? null,
      state,
    });
  }

  return null;
}
