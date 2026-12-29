import path from 'node:path';
import {
  normalizeScopeMappingEntry,
  normalizeScopeMappings,
  resolveLocalScopeForRemoteDispatch,
} from '../shared/cluster/scope-mapping.mjs';
import { applyGlobalConfigPatch, loadConfig, saveConfig, withConfigLock } from '../shared/config.mjs';
import { parseScopeKey } from '../shared/scope-key.mjs';
import { getStrFlag } from './commands.mjs';

function resolveScopeMapConfigPath(dataDir, flags, configPath = '') {
  const explicitCfg = getStrFlag(flags, 'config');
  if (explicitCfg && explicitCfg.trim()) {
    return path.resolve(explicitCfg.trim());
  }
  if (configPath && String(configPath).trim()) {
    return path.resolve(String(configPath).trim());
  }
  return path.join(dataDir, 'config.json');
}

async function handleScopeMapList({ dataDir, flags, configPath }) {
  const resolvedConfigPath = resolveScopeMapConfigPath(dataDir, flags, configPath);
  const cfg = loadConfig(resolvedConfigPath);
  const filterClusterId = String(getStrFlag(flags, 'cluster-id') || '').trim();
  const all = Array.isArray(cfg?.controlClient?.scopeMappings) ? cfg.controlClient.scopeMappings : [];
  const scopeMappings = filterClusterId
    ? all.filter((m) => String(m?.clusterId || '').trim() === filterClusterId)
    : all;
  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      count: scopeMappings.length,
      scopeMappings,
    },
    text: '',
  };
}

async function handleScopeMapSet({ dataDir, flags, configPath }) {
  const clusterId = String(getStrFlag(flags, 'cluster-id') || '').trim();
  const remoteScopeKey = String(getStrFlag(flags, 'remote-scope-key') || '').trim();
  const localScopeKey = String(getStrFlag(flags, 'local-scope-key') || '').trim();
  if (!clusterId) throw new Error('--cluster-id is required');
  if (!remoteScopeKey) throw new Error('--remote-scope-key is required');
  if (!localScopeKey) throw new Error('--local-scope-key is required');

  const mapping = normalizeScopeMappingEntry({ clusterId, remoteScopeKey, localScopeKey }, 0);
  const resolvedConfigPath = resolveScopeMapConfigPath(dataDir, flags, configPath);

  const saved = await withConfigLock(
    async () => {
      const cfg = loadConfig(resolvedConfigPath);
      const existing = Array.isArray(cfg?.controlClient?.scopeMappings)
        ? cfg.controlClient.scopeMappings
        : [];
      const filtered = existing.filter(
        (m) =>
          !(
            String(m?.clusterId || '').trim() === mapping.clusterId &&
            String(m?.remoteScopeKey || '').trim() === mapping.remoteScopeKey
          )
      );
      const nextMappings = normalizeScopeMappings([...filtered, mapping]);
      return saveConfig(
        applyGlobalConfigPatch(cfg, { controlClient: { scopeMappings: nextMappings } }),
        resolvedConfigPath
      );
    },
    resolvedConfigPath
  );

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      mapping,
      scopeMappings: saved.controlClient.scopeMappings,
    },
    text: '',
  };
}

async function handleScopeMapRemove({ dataDir, flags, configPath }) {
  const clusterId = String(getStrFlag(flags, 'cluster-id') || '').trim();
  const remoteScopeKey = String(getStrFlag(flags, 'remote-scope-key') || '').trim();
  if (!clusterId) throw new Error('--cluster-id is required');
  if (!remoteScopeKey) throw new Error('--remote-scope-key is required');
  const parsedRemote = parseScopeKey(remoteScopeKey);
  const canonicalRemote = parsedRemote?.scopeKey || remoteScopeKey;

  const resolvedConfigPath = resolveScopeMapConfigPath(dataDir, flags, configPath);
  let removed = false;

  const saved = await withConfigLock(
    async () => {
      const cfg = loadConfig(resolvedConfigPath);
      const existing = Array.isArray(cfg?.controlClient?.scopeMappings)
        ? cfg.controlClient.scopeMappings
        : [];
      const nextMappings = existing.filter((m) => {
        const match =
          String(m?.clusterId || '').trim() === clusterId &&
          String(m?.remoteScopeKey || '').trim() === canonicalRemote;
        if (match) removed = true;
        return !match;
      });
      return saveConfig(
        applyGlobalConfigPatch(cfg, { controlClient: { scopeMappings: nextMappings } }),
        resolvedConfigPath
      );
    },
    resolvedConfigPath
  );

  return {
    ok: true,
    exitCode: 0,
    data: {
      ok: true,
      removed,
      clusterId,
      remoteScopeKey: canonicalRemote,
      scopeMappings: saved.controlClient.scopeMappings,
    },
    text: '',
  };
}

async function handleScopeMapCheck({ dataDir, flags, configPath }) {
  const resolvedConfigPath = resolveScopeMapConfigPath(dataDir, flags, configPath);
  const cfg = loadConfig(resolvedConfigPath);
  const filterClusterId = String(getStrFlag(flags, 'cluster-id') || '').trim();
  const all = Array.isArray(cfg?.controlClient?.scopeMappings) ? cfg.controlClient.scopeMappings : [];
  const targets = filterClusterId
    ? all.filter((m) => String(m?.clusterId || '').trim() === filterClusterId)
    : all;

  const results = targets.map((m) => {
    const check = resolveLocalScopeForRemoteDispatch({
      clusterId: m.clusterId,
      remoteScopeKey: m.remoteScopeKey,
      scopeMappings: [m],
      localRepos: cfg?.repos || [],
    });
    return {
      clusterId: m.clusterId,
      remoteScopeKey: m.remoteScopeKey,
      localScopeKey: m.localScopeKey,
      ok: check.ok,
      ...(check.ok ? { mode: check.mode, localAccountId: check.localAccountId } : { code: check.code, detail: check.detail }),
    };
  });

  const invalidCount = results.filter((r) => !r.ok).length;
  const allOk = invalidCount === 0;
  return {
    ok: allOk,
    exitCode: allOk ? 0 : 1,
    data: {
      ok: allOk,
      count: results.length,
      validCount: results.length - invalidCount,
      invalidCount,
      results,
    },
    text: '',
  };
}

export const SCOPE_MAP_HANDLERS = {
  'control scope-map list': handleScopeMapList,
  'control scope-map set': handleScopeMapSet,
  'control scope-map remove': handleScopeMapRemove,
  'control scope-map check': handleScopeMapCheck,
};

export const SCOPE_MAP_ALLOWED_FLAGS = {
  'control scope-map list': new Set(['data-dir', 'config', 'cluster-id', 'help']),
  'control scope-map set': new Set([
    'data-dir',
    'config',
    'cluster-id',
    'remote-scope-key',
    'local-scope-key',
    'help',
  ]),
  'control scope-map remove': new Set(['data-dir', 'config', 'cluster-id', 'remote-scope-key', 'help']),
  'control scope-map check': new Set(['data-dir', 'config', 'cluster-id', 'help']),
};
