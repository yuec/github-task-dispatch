import assert from 'node:assert/strict';
import test from 'node:test';
import { createUiTestHarness } from './helpers/ui-harness.mjs';

const SCOPE = 'github.com|default|acme/demo-app';
const REPO = 'acme/demo-app';
const MIDDLE_DOT = '\u00b7';

let cached = null;
async function loadLib(t) {
  const harness = createUiTestHarness(t, { prefix: 'gtd-ephem-lib-432-' });
  if (!cached) {
    cached = await harness.loadBundle({
      exports: [
        `export * from '@/lib/ephemeral-specialist';`,
        `export { applyLifecycleChoice } from '@/components/EphemeralRoleFields';`,
        `export { buildRoleSubmitPayload, createDirtyBindings } from '@/components/role-settings-bindings';`,
      ],
    });
  }
  return cached;
}

const rules = (o = {}) => ({
  itemKinds: ['issue'], matchAllOpen: false, allLabels: [], anyLabels: [], excludeLabels: [], wakeAgentIds: [],
  watchMentions: [], allowSelfWakeMarkers: true, respectLeases: true, bestOf2Enabled: false, bestOf2Slots: [], ...o,
});
const sub = (o = {}) => ({
  id: 'sub:x', scopeKey: SCOPE, repo: REPO, name: 'X', unit: 'X', role: 'worker', enabled: true, routeMode: 'ephemeral',
  conversationId: '', maxConcurrent: 1, model: 'pro', fallbackModels: [], playbookPath: '', promptTemplate: '',
  cooldownSec: 0, rules: rules(), poolMembers: [], hostId: 'codex', ...o,
});
const challenger = (o = {}) => sub({
  id: 'sub:challenger', name: 'Challenger', unit: 'Challenger', role: 'custom', lifecycle: 'ephemeral',
  specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 2 },
  rules: rules({ itemKinds: ['pr'], allLabels: ['stage:judge'] }), ...o,
});
const projection = (o = {}) => ({
  subscriptionId: 'sub:challenger', scopeKey: SCOPE, repo: REPO, name: 'Challenger', unit: 'Challenger', enabled: true,
  isTemplate: false, lifecycle: 'ephemeral', routeMode: 'ephemeral', hostId: 'antigravity', nodeId: '', model: 'pro',
  fallbackModels: [], specialist: { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 2 },
  heterogeneityWarning: null,
  activeGuest: { active: true, scopeKey: SCOPE, subscriptionId: 'sub:challenger', unit: 'Challenger', issueNumber: 101, round: 2, maxRounds: 2, headSha: 'abc', status: 'in_flight', deadlineMs: 1 },
  ...o,
});

test('cleanup policy: delete and unknown values collapse to archive, keep survives, labels never mention delete', async (t) => {
  const lib = await loadLib(t);
  assert.equal(lib.normalizeCleanupPolicy('delete'), 'archive');
  assert.equal(lib.normalizeCleanupPolicy('DELETE'), 'archive');
  assert.equal(lib.normalizeCleanupPolicy(undefined), 'archive');
  assert.equal(lib.normalizeCleanupPolicy(' Keep '), 'keep');
  assert.equal(lib.cleanupPolicyLabel('delete'), '自动归档');
  assert.equal(lib.cleanupPolicyLabel('keep'), '保留会话');
  const spec = lib.resolveSpecialistConfig({ cleanupPolicy: 'delete', maxRounds: 99, builtinTemplate: 'evil' });
  assert.deepEqual(spec, { readOnly: true, triggerStage: 'stage:judge', cleanupPolicy: 'archive', maxRounds: 10, builtinTemplate: '' });
  assert.equal(lib.resolveSpecialistConfig({ maxRounds: 0 }).maxRounds, 2, 'non-positive rounds fall back to default 2');
});

test('normalizeEphemeralSub strips stale fixed-window fields only for lifecycle=ephemeral', async (t) => {
  const lib = await loadLib(t);
  const stale = challenger({ routeMode: 'per-role', conversationId: 'conv-stale-432', windowBound: true, boundNodeId: 'n', boundHostId: 'h' });
  const norm = lib.normalizeEphemeralSub(stale);
  assert.equal(norm.routeMode, 'ephemeral');
  assert.equal(norm.conversationId, '');
  assert.equal(norm.windowBound, false);
  assert.equal(JSON.stringify(norm).includes('conv-stale-432'), false);
  const resident = sub({ routeMode: 'per-role', conversationId: 'conv-keep' });
  assert.equal(lib.normalizeEphemeralSub(resident), resident, 'resident subs are returned untouched (same reference)');
});

test('heterogeneity: only enabled resident author roles in the same scope with same host+model are flagged', async (t) => {
  const lib = await loadLib(t);
  const c = challenger({ hostId: 'codex', model: 'PRO' });
  assert.equal(lib.evaluateSpecialistHeterogeneity(c, []), null, 'no peers -> no warning');
  const judge = sub({ id: 'sub:judge', role: 'judge', unit: 'Judge' });
  const disabledWorker = sub({ id: 'sub:w0', enabled: false });
  const otherScope = sub({ id: 'sub:w1', scopeKey: 'github.com|default|acme/other', repo: 'acme/other' });
  const otherEphemeral = challenger({ id: 'sub:c2' });
  assert.equal(lib.evaluateSpecialistHeterogeneity(c, [judge, disabledWorker, otherScope, otherEphemeral, c]), null);
  const pool = sub({ id: 'sub:pool', routeMode: 'pool', hostId: 'antigravity', model: 'flash', poolMembers: [
    { memberId: 'm1', unit: 'Worker-1', enabled: true, hostId: 'antigravity', model: 'flash' },
    { memberId: 'm2', unit: 'Worker-2', enabled: true, hostId: 'codex', model: 'pro' },
  ] });
  const warn = lib.evaluateSpecialistHeterogeneity(c, [judge, pool]);
  assert.equal(warn.sameHostModel, true);
  assert.equal(warn.matchedUnit, 'Worker-2', 'pool members are evaluated individually');
  assert.equal(warn.message.includes(MIDDLE_DOT), false);
  assert.equal(lib.evaluateSpecialistHeterogeneity(sub({ hostId: 'codex' }), [pool]), null, 'resident subs never get a warning');
});

test('buildGuestDesks: only enabled non-template in-flight guests take a seat, with round label and 1:1 portrait 6', async (t) => {
  const lib = await loadLib(t);
  const subs = new Map([['sub:challenger', challenger({ routeMode: 'per-role', conversationId: 'conv-stale-432' })]]);
  assert.deepEqual(lib.buildGuestDesks(undefined, subs), []);
  assert.deepEqual(lib.buildGuestDesks([projection({ activeGuest: null })], subs), [], 'idle specialists never reserve an empty desk');
  assert.deepEqual(lib.buildGuestDesks([projection({ isTemplate: true })], subs), [], 'templates never render');
  assert.deepEqual(lib.buildGuestDesks([projection({ enabled: false })], subs), [], 'disabled specialists never render');
  const desks = lib.buildGuestDesks([projection(), projection({ subscriptionId: 'sub:other', unit: 'Other', name: 'Other', activeGuest: null })], subs, { 101: 'fix: demo' });
  assert.equal(desks.length, 1);
  const [desk] = desks;
  assert.equal(desk.portrait, lib.EPHEMERAL_PORTRAIT);
  assert.notEqual(desk.portrait, lib.CUSTOM_PORTRAIT);
  assert.equal(desk.status, 'busy');
  assert.equal(desk.tasks[0].number, 101);
  assert.equal(desk.tasks[0].title, 'fix: demo');
  assert.equal(desk.tasks[0].progress.stageLabel, '只读评审 2/2');
  assert.equal(desk.guestSub.routeMode, 'ephemeral');
  assert.equal(JSON.stringify(desk).includes('conv-stale-432'), false, 'guest desks never carry a conversation id');
  const fallback = lib.buildGuestDesks([projection()], new Map());
  assert.equal(fallback[0].guestSub.lifecycle, 'ephemeral', 'missing subscription falls back to the sanitized projection');
  assert.equal(fallback[0].tasks[0].title, '只读挑战评审');
});

test('describeReceiptState maps every runner status into the four labels plus neutral fallbacks', async (t) => {
  const lib = await loadLib(t);
  const r = (o) => ({ cleanupStatus: '', status: 'completed', errorCode: '', ...o });
  assert.equal(lib.describeReceiptState(r({ cleanupStatus: 'archived' })).label, '已归档');
  assert.equal(lib.describeReceiptState(r({ cleanupStatus: 'kept' })).label, '已保留');
  assert.equal(lib.describeReceiptState(r({ cleanupStatus: 'archive_failed' })).label, '归档失败');
  assert.equal(lib.describeReceiptState(r({ status: 'archive_failed' })).label, '归档失败');
  for (const status of ['circuit_broken', 'circuit_break_pending', 'circuit_break_failed']) {
    assert.equal(lib.describeReceiptState(r({ status, cleanupStatus: 'archived' })).label, '熔断', status);
  }
  assert.equal(lib.describeReceiptState(r({ cleanupStatus: 'skipped' })).label, '已完成');
  assert.equal(lib.describeReceiptState(r({ status: 'failed', errorCode: 'session_capacity_exhausted' })).label, '未完成');
});

test('lifecycle choice and submit payload: ephemeral drafts drop fixed windows, resident drafts restore routeMode', async (t) => {
  const lib = await loadLib(t);
  const draft = sub({ id: '', role: 'custom', routeMode: 'per-role', conversationId: 'conv-draft-432', windowBound: true, lifecycle: 'resident' });
  const eph = lib.applyLifecycleChoice(draft, 'ephemeral', draft);
  assert.equal(eph.lifecycle, 'ephemeral');
  assert.equal(eph.routeMode, 'ephemeral');
  assert.equal(eph.conversationId, '');
  assert.equal(eph.specialist.cleanupPolicy, 'archive');
  const back = lib.applyLifecycleChoice(eph, 'resident', draft);
  assert.equal(back.lifecycle, 'resident');
  assert.equal(back.routeMode, 'per-role');
  assert.equal(back.specialist, undefined);

  const form = challenger({ routeMode: 'per-role', conversationId: 'conv-leak-432', specialist: { cleanupPolicy: 'delete' } });
  const payload = lib.buildRoleSubmitPayload({
    form, sub: form, lastSyncedSub: form, dirty: lib.createDirtyBindings(), fallbackModelsDraft: '',
    allLabelsDraft: 'stage:judge', anyLabelsDraft: '', excludeLabelsDraft: '', wakeAgentIdsDraft: '', assigneesDraft: '', memberCapsDrafts: {},
  });
  assert.equal(payload.routeMode, 'ephemeral');
  assert.equal(payload.conversationId, '');
  assert.equal(payload.specialist.cleanupPolicy, 'archive', 'delete is never submitted');
  assert.equal(JSON.stringify(payload).includes('conv-leak-432'), false);
  assert.equal(lib.formatSpecialistTriggerPreview(form), '关联 PR（Issue 进入 stage:judge 时触发） | 最大往返: 2 轮 | 权限: 仅只读评审');
  const staleWorkerForm = challenger({ rules: rules({ itemKinds: ['issue'], allLabels: ['stage:work'], wakeAgentIds: ['worker'] }) });
  assert.equal(lib.formatSpecialistTriggerPreview(staleWorkerForm), '关联 PR（Issue 进入 stage:judge 时触发） | 最大往返: 2 轮 | 权限: 仅只读评审');
});
