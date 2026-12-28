import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function assertAcyclicAndClean(dirPath, expectedFiles, label) {
  const actualFiles = fs.readdirSync(dirPath).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(actualFiles, [...expectedFiles].sort(), `${label} directory files must match expected modules`);

  const graph = new Map();
  for (const file of expectedFiles) {
    const content = fs.readFileSync(path.join(dirPath, file), 'utf8');
    assert.equal(content.includes('\u00B7'), false, `${label}/${file} must not contain U+00B7`);
    assert.equal(/(xoxb|xapp|xoxe-1)-[0-9]{6,}/.test(content), false, `${label}/${file} must not contain Slack tokens`);
    assert.equal(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(content), false, `${label}/${file} must not contain GitHub tokens`);
    const deps = [];
    for (const m of content.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
      deps.push(m[1]);
    }
    graph.set(file, deps);
  }

  const visiting = new Set();
  const visited = new Set();
  function hasCycle(node) {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (hasCycle(dep)) return true;
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  }

  for (const file of expectedFiles) {
    assert.equal(hasCycle(file), false, `${label}/${file} must not participate in a dependency cycle`);
  }
}

test('operations.mjs facade preserves all 51 exports and operations/*.mjs remain acyclic and clean', async () => {
  const opsMod = await import('../src/shared/operations.mjs');
  const expectedExports = [
    'buildChannelInboxSummary',
    'buildChannelRuntimeSnapshot',
    'buildHostInfo',
    'clearConversationRepoBinding',
    'clearConversationRepoBindingsForRepo',
    'detectHostConversationFromEnv',
    'detectWorkspaceContext',
    'ensureSubscriptionLabelsSynced',
    'getConversationRepoBinding',
    'getConversationWorkspace',
    'getIdentifyNonceResult',
    'getPluginVersion',
    'getSidecarHealth',
    'normalizeHostAdapter',
    'normalizeIdentifyNonce',
    'opApplyPreset',
    'opBindConversation',
    'opChannelList',
    'opChannelRead',
    'opChannelReadFile',
    'opChannelSend',
    'opCleanupSessions',
    'opConnectRepo',
    'opFactoryLabelWorkflowTemplate',
    'opIdentifyWindow',
    'opImportFactory',
    'opInitFactory',
    'opListRepoLabels',
    'opListRepos',
    'opListTasks',
    'opReadTask',
    'opReleaseSlot',
    'opRemoveRepo',
    'opRemoveRole',
    'opReplyTask',
    'opStatus',
    'opSyncLabels',
    'opSyncNow',
    'opTriggerTask',
    'opUpdateConfig',
    'opUpsertRepo',
    'opUpsertRole',
    'performManualTrigger',
    'readSchemaVersion',
    'readSidecarPauseState',
    'readUnconfirmedDeliveries',
    'recordConversationWorkspace',
    'recordIdentifyNonce',
    'resolveConversationRepo',
    'resolveLocalPathForRepo',
    'setConversationRepoBinding',
  ];
  assert.deepEqual(Object.keys(opsMod).sort(), expectedExports);

  const facadeContent = fs.readFileSync(path.join(ROOT, 'src/shared/operations.mjs'), 'utf8');
  assert.equal(facadeContent.includes('\u00B7'), false, 'operations.mjs must not contain U+00B7');

  assertAcyclicAndClean(
    path.join(ROOT, 'src/shared/operations'),
    ['channels.mjs', 'factory.mjs', 'handshake-store.mjs', 'pending-rebinds.mjs', 'repos.mjs', 'session.mjs', 'status.mjs', 'tasks.mjs'],
    'src/shared/operations'
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  assert.equal(opsMod.getPluginVersion(), String(manifest.version));
});
