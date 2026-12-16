export async function listLocalConversations({
  fetchFn = globalThis.fetch,
  pageSize = 30,
  timeoutMs = 2000,
} = {}) {
  const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf || typeof fetchFn !== 'function') {
    return { available: false, conversations: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(
      `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize, includeArchived: false }),
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      return { available: false, conversations: [] };
    }

    const data = await res.json();
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    const mapped = list
      .map((c) => {
        const id = String(c?.id || c?.conversationId || '').trim();
        if (!id) return null;
        const rawTitle =
          c?.annotations?.title ||
          c?.metadata?.title ||
          c?.state?.summary ||
          `会话 ${id.slice(0, 8)}`;
        return {
          id,
          title: String(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 100),
          runState: String(c?.state?.runState || ''),
          updateTime: String(c?.state?.updateTime || ''),
          projectId: String(c?.metadata?.projectId || ''),
        };
      })
      .filter(Boolean);

    return { available: true, conversations: mapped };
  } catch {
    return { available: false, conversations: [] };
  } finally {
    clearTimeout(timer);
  }
}
