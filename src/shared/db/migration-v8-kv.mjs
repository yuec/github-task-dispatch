import { normalizeRepoSlug, parseScopeKey } from '../scope-key.mjs';

export function rewriteScopedAlertKey(rawKey, resolver) {
  const key = String(rawKey || '');
  let m = key.match(/^cycle:([^:|#]+\/[^:|#]+):(.*)$/);
  if (m) {
    const resolved = resolver(m[1], 'kv_store');
    return { key: `cycle:${resolved.scopeKey}:${m[2]}`, scope: resolved };
  }
  m = key.match(/^(inflight|pr_misplaced_work|pr_misplaced_stage|pr_misplaced_wake):([^:|#]+\/[^:|#]+)(#\d+.*)$/);
  if (m) {
    const resolved = resolver(m[2], 'kv_store');
    return { key: `${m[1]}:${resolved.scopeKey}${m[3]}`, scope: resolved };
  }
  return { key, scope: null };
}

export function rewriteDispatchEventKey(rawKey, rowRepoSlug, scopeKey) {
  const key = String(rawKey || '');
  if (key.startsWith('ch:')) return key;
  const m = key.match(
    /^((?:rule|wake|mention|esc:watchdog|esc|watchdog:control|watchdog):.*?):([^:|#]+\/[^:|#]+)#(\d+(?::.*)?)$/
  );
  if (m && m[2].toLowerCase() === rowRepoSlug.toLowerCase()) {
    return `${m[1]}:${scopeKey}#${m[3]}`;
  }
  return key;
}

export function rewriteWatchdogDedupKey(rawKey, rowRepoSlug, scopeKey) {
  const key = String(rawKey || '');
  const m = key.match(/^(watchdog:|factory_lease:)([^:|#]+\/[^:|#]+)#(\d+.*)$/);
  if (m && m[2].toLowerCase() === rowRepoSlug.toLowerCase()) {
    return `${m[1]}${scopeKey}#${m[3]}`;
  }
  return key;
}

export function rewriteEscalationDedupKey(rawKey, rowRepoSlug, scopeKey, ctx) {
  const key = String(rawKey || '');
  const dagMatch = key.match(
    /^(esc:dag:.*?):(cycle:.*|inflight:.*|pr_misplaced_work:.*|pr_misplaced_stage:.*|pr_misplaced_wake:.*)$/
  );
  if (dagMatch) {
    const inner = rewriteScopedAlertKey(dagMatch[2], (r) =>
      ctx.resolveRepoScope(r, { tableName: 'channel_escalation_log' })
    );
    return `${dagMatch[1]}:${inner.key}`;
  }
  return rewriteDispatchEventKey(key, rowRepoSlug, scopeKey);
}

export function upgradeKvStoreEntries(conn, ctx, nowMs) {
  const getStmt = conn.prepare('SELECT value_json FROM kv_store WHERE key = ?');
  const setStmt = conn.prepare(
    `INSERT INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  );
  const readKvRaw = (k) => {
    const r = getStmt.get(k);
    return r ? JSON.parse(r.value_json || 'null') : null;
  };
  const writeKvRaw = (k, val) => setStmt.run(k, JSON.stringify(val), nowMs);

  for (const key of ['repo_local_paths', 'repo_dependency_warnings', 'github_project_sync_state']) {
    const cur = readKvRaw(key);
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) continue;
    const next = {};
    for (const [k, v] of Object.entries(cur)) {
      const scope = ctx.resolveRepoScope(k, { tableName: `kv_store.${key}` });
      next[scope.scopeKey] = v;
    }
    writeKvRaw(key, next);
  }

  const factorySyncCur = readKvRaw('factory_config_sync');
  if (factorySyncCur && typeof factorySyncCur === 'object' && !Array.isArray(factorySyncCur)) {
    const next = {};
    for (const [k, v] of Object.entries(factorySyncCur)) {
      const scope = ctx.resolveRepoScope(v?.scopeKey || v?.repo || k, { tableName: 'kv_store.factory_config_sync' });
      next[scope.scopeKey] =
        v && typeof v === 'object'
          ? { ...v, scopeKey: scope.scopeKey, gitHost: scope.gitHost, accountId: scope.accountId, repo: scope.repo }
          : v;
    }
    writeKvRaw('factory_config_sync', next);
  }

  const mismatchesCur = readKvRaw('github_identity_mismatches');
  if (mismatchesCur && typeof mismatchesCur === 'object' && !Array.isArray(mismatchesCur)) {
    const next = {};
    for (const [k, v] of Object.entries(mismatchesCur)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const scope = ctx.resolveRepoScope(v.scopeKey || v.repo || k, {
        tableName: 'kv_store.github_identity_mismatches',
      });
      const innerEntries = Object.entries(v);
      const isNestedMap =
        innerEntries.length === 0 ||
        innerEntries.some(([, iv]) => Boolean(iv && typeof iv === 'object' && !Array.isArray(iv)));
      if (isNestedMap) {
        const innerNext = {};
        for (const [ik, iv] of innerEntries) {
          const nextKey = rewriteWatchdogDedupKey(ik, scope.repo, scope.scopeKey);
          if (iv && typeof iv === 'object' && !Array.isArray(iv)) {
            const nextDedup = iv.dedupKey
              ? rewriteWatchdogDedupKey(iv.dedupKey, scope.repo, scope.scopeKey)
              : nextKey;
            innerNext[nextKey] = {
              ...iv,
              dedupKey: nextDedup,
              scopeKey: scope.scopeKey,
              gitHost: scope.gitHost,
              accountId: scope.accountId,
              repo: scope.repo,
            };
          } else {
            innerNext[nextKey] = iv;
          }
        }
        next[scope.scopeKey] = innerNext;
      } else {
        next[scope.scopeKey] = {
          ...v,
          scopeKey: scope.scopeKey,
          gitHost: scope.gitHost,
          accountId: scope.accountId,
          repo: scope.repo,
        };
      }
    }
    writeKvRaw('github_identity_mismatches', next);
  }

  const paneCur = readKvRaw('active_pane_owners');
  if (paneCur && typeof paneCur === 'object' && !Array.isArray(paneCur)) {
    const next = {};
    for (const [k, v] of Object.entries(paneCur)) {
      if (!v || typeof v !== 'object') continue;
      const paneId = String(v.paneId || k.split(':').slice(1).join(':') || '').trim();
      const scope = ctx.resolveRepoScope(v.scopeKey || v.repo || k.split(':')[0], {
        tableName: 'kv_store.active_pane_owners',
      });
      next[`${scope.scopeKey}:${paneId}`] = {
        ...v,
        scopeKey: scope.scopeKey,
        gitHost: scope.gitHost,
        accountId: scope.accountId,
        repo: scope.repo,
        paneId,
      };
    }
    writeKvRaw('active_pane_owners', next);
  }

  const bindingsCur = readKvRaw('conversation_repo_bindings');
  if (bindingsCur && typeof bindingsCur === 'object' && !Array.isArray(bindingsCur)) {
    const next = {};
    for (const [convId, v] of Object.entries(bindingsCur)) {
      if (!v || typeof v !== 'object') continue;
      const scope = ctx.resolveRepoScope(v.scopeKey || v.repo, {
        tableName: 'kv_store.conversation_repo_bindings',
      });
      next[convId] = {
        ...v,
        scopeKey: scope.scopeKey,
        gitHost: scope.gitHost,
        accountId: scope.accountId,
        repo: scope.repo,
      };
    }
    writeKvRaw('conversation_repo_bindings', next);
  }

  const anchorsCur = readKvRaw('pending_thread_anchors');
  if (Array.isArray(anchorsCur)) {
    const next = anchorsCur.map((item, idx) => {
      if (!item || typeof item !== 'object') {
        throw new Error(`Invalid item at kv_store.pending_thread_anchors[${idx}]`);
      }
      const sid = String(item.subscriptionId || '').trim();
      const subScope = sid ? ctx.resolveSubscriptionOnly(sid) : null;
      if (sid && !subScope) {
        throw new Error(
          `Orphan subscriptionId "${sid}" in kv_store.pending_thread_anchors[${idx}]. Run "dispatch.mjs db prune-orphans --dry-run" to inspect orphan rows.`
        );
      }
      let scope = subScope;
      if (scope) {
        const rawItemScope = String(item.scopeKey || '').trim();
        if (rawItemScope) {
          const parsedItemScope = parseScopeKey(rawItemScope);
          if (!parsedItemScope || parsedItemScope.scopeKey !== scope.scopeKey) {
            throw new Error(
              `Cannot migrate "kv_store.pending_thread_anchors[${idx}]": subscription "${sid}" scope "${scope.scopeKey}" conflicts with item scopeKey "${rawItemScope}"`
            );
          }
        }
        const rawItemRepo = String(item.repo || '').trim();
        if (rawItemRepo) {
          const normRepo = normalizeRepoSlug(rawItemRepo);
          if (!normRepo || normRepo.toLowerCase() !== scope.repo.toLowerCase()) {
            throw new Error(
              `Cannot migrate "kv_store.pending_thread_anchors[${idx}]": subscription "${sid}" repo "${scope.repo}" conflicts with item repo "${rawItemRepo}"`
            );
          }
        }
      } else {
        scope = ctx.resolveRepoScope(item.scopeKey || item.repo, {
          tableName: 'kv_store.pending_thread_anchors',
        });
      }
      return {
        ...item,
        scopeKey: scope.scopeKey,
        gitHost: scope.gitHost,
        accountId: scope.accountId,
        repo: scope.repo,
      };
    });
    writeKvRaw('pending_thread_anchors', next);
  }

  for (const key of ['dag_alert_dedup', 'pr_misplaced_work_alert_dedup']) {
    const cur = readKvRaw(key);
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) continue;
    const resolveKvRepo = (repoRaw, tbl) => ctx.resolveRepoScope(repoRaw, { tableName: `${tbl}.${key}` });
    const next = {};
    for (const [k, v] of Object.entries(cur)) {
      const rw = rewriteScopedAlertKey(k, resolveKvRepo);
      if (rw.scope) {
        next[rw.key] =
          v && typeof v === 'object' ? { ...v, scopeKey: rw.scope.scopeKey, repo: rw.scope.repo } : v;
        continue;
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const outerScope = ctx.resolveRepoScope(k, { tableName: `kv_store.${key}` });
        const innerResolver = (repoRaw, tbl) =>
          normalizeRepoSlug(repoRaw).toLowerCase() === outerScope.repo.toLowerCase()
            ? outerScope
            : resolveKvRepo(repoRaw, tbl);
        const innerNext = {};
        for (const [ik, iv] of Object.entries(v)) {
          const irw = rewriteScopedAlertKey(ik, innerResolver);
          innerNext[irw.key] = iv;
        }
        next[outerScope.scopeKey] = innerNext;
      } else {
        const innerScope = ctx.resolveRepoScope(v?.scopeKey || v?.repo, { tableName: `kv_store.${key}` });
        next[k] =
          v && typeof v === 'object' ? { ...v, scopeKey: innerScope.scopeKey, repo: innerScope.repo } : v;
      }
    }
    writeKvRaw(key, next);
  }
}
