import { antigravityAdapter } from './hosts/adapters/antigravity-adapter.mjs';
export {
  openInSystemBrowser,
  validateExternalHttpUrl,
} from './hosts/cli-runtime.mjs';

export async function listLocalConversations({
  fetchFn = globalThis.fetch,
  pageSize = 30,
  timeoutMs = 2000,
} = {}) {
  const res = await antigravityAdapter.listSessions({
    fetchFn,
    pageSize,
    timeoutMs,
    env: process.env,
  });
  return {
    available: Boolean(res?.available),
    conversations: Array.isArray(res?.sessions) ? res.sessions : [],
  };
}
