import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines } from '../scripts/static-hygiene.mjs';
import {
  buildFactoryScaffoldFiles,
  renderControlPlaybook,
  renderJudgePlaybook,
  renderWorkerPlaybook,
} from '../src/shared/factory-init.mjs';
import {
  renderPlaybookUpgradeNoticeSection,
  renderSpecContractSection,
  SPEC_CONTRACT_VERSION,
} from '../src/shared/factory-spec-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('Spec Contract v1 sections are embedded in Control, Worker, and Judge playbooks with upgrade notices', () => {
  assert.equal(SPEC_CONTRACT_VERSION, 'v1');

  const files = buildFactoryScaffoldFiles('acme/spec-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const workerMd = files.find((f) => f.relPath === 'factory/playbooks/worker.md')?.content || '';
  const judgeMd = files.find((f) => f.relPath === 'factory/playbooks/judge.md')?.content || '';

  assert.equal(controlMd, renderControlPlaybook('acme/spec-demo', 'node /opt/gtd/bin/dispatch.mjs'));
  assert.equal(workerMd, renderWorkerPlaybook('acme/spec-demo'));
  assert.equal(judgeMd, renderJudgePlaybook('acme/spec-demo'));

  // AC-1: Control Spec Contract v1
  assert.match(controlMd, /通用 Spec Contract v1/);
  assert.match(controlMd, /IM\/Slack 澄清仅作输入口/);
  assert.match(controlMd, /定稿或中途改口径必须物化到 GitHub Issue/);
  assert.match(controlMd, /Spec-Rev: rN/);
  assert.match(controlMd, /Root Cause & Anti-Goals/);
  assert.match(controlMd, /Artifacts/);
  assert.match(controlMd, /gh issue create\/edit\/comment --attach <file>#<alt>/);
  assert.match(controlMd, /严禁只写裸文件名/);
  assert.match(controlMd, /AC-1\.\.AC-n/);
  assert.match(controlMd, /有数据\/空态\/异常态\/360px 窄屏/);
  assert.match(controlMd, /正向\/反向\/边界/);
  assert.match(controlMd, /Decision Log/);
  assert.match(controlMd, /stage:work.*stage:judge.*递增 `Spec-Rev: rN`.*补发变更评论/s);

  // AC-2: Worker Spec Contract v1
  assert.match(workerMd, /Spec Contract v1 施工与证据交付门禁/);
  assert.match(workerMd, /Spec-Rev: rN/);
  assert.match(workerMd, /read_file/);
  assert.match(workerMd, /严禁纯文字脑补/);
  assert.match(workerMd, /Traceability Table/);
  assert.match(workerMd, /AC-n -> 代码位置 -> 实测证据/);
  assert.match(workerMd, /Headless Chrome/);
  assert.match(workerMd, /dist\/app\.html/);
  assert.match(workerMd, /严禁手写仿造 HTML/);
  assert.match(workerMd, /gh pr create\/comment --attach/);
  assert.match(workerMd, /顺序\/负向\/边界断言/);

  // AC-3: Judge Spec Contract v1 3 hard blocking rules + order assertion
  const judgeSectionIdx = judgeMd.indexOf('## Spec Contract v1 独立验收与硬阻断红线');
  assert.ok(judgeSectionIdx >= 0);
  const judgeSection = judgeMd.slice(judgeSectionIdx);
  assert.match(judgeSection, /UI\/后端\/接口\/DB\/Bug 全类型/);
  assert.match(judgeSection, /严禁降级为「非阻断建议」放行/);
  assert.match(judgeSection, /rc:ui/);
  assert.match(judgeSection, /rc:code/);
  assert.match(judgeSection, /stage:spec.*rc:spec/s);
  assert.match(judgeSection, /Spec-Rev.*落后.*禁止带过期口径合入/s);

  const rule1Idx = judgeSection.indexOf('1. **`AC-n`');
  const rule2Idx = judgeSection.indexOf('2. **Issue 契约残缺');
  const rule3Idx = judgeSection.indexOf('3. **PR `Spec-Rev`');
  assert.ok(rule1Idx > 0 && rule2Idx > rule1Idx && rule3Idx > rule2Idx, 'Judge blocking rules must stay in 1->2->3 order');

  // AC-5 & ordering: Upgrade notice appears after Spec Contract section across Control/Worker/Judge
  const upgradeNotice = renderPlaybookUpgradeNoticeSection();
  assert.match(upgradeNotice, /factory\/playbooks\//);
  assert.match(upgradeNotice, /显式同步更新/);
  assert.match(upgradeNotice, /预览\/同步 CLI/);
  for (const [name, md] of [
    ['control', controlMd],
    ['worker', workerMd],
    ['judge', judgeMd],
  ]) {
    const specIdx = md.indexOf('Spec Contract v1');
    const upgradeIdx = md.indexOf('## 模板升级同步提醒');
    assert.ok(specIdx >= 0 && upgradeIdx > specIdx, `${name} must place upgrade notice after Spec Contract`);
    assert.equal(md.includes('\u00b7'), false, `${name} must not contain U+00B7`);
    assert.equal(md.includes('depends-on'), false, `${name} must not contain legacy depends-on`);
  }
});

test('renderSpecContractSection validates role boundaries and module line budgets hold', () => {
  assert.equal(renderSpecContractSection(' Control '), renderSpecContractSection('control'));
  assert.equal(renderSpecContractSection('WORKER'), renderSpecContractSection('worker'));
  assert.equal(renderSpecContractSection('judge'), renderSpecContractSection('judge'));

  for (const badRole of ['', '   ', null, undefined, 'planner', 'sensor', 'unknown']) {
    assert.throws(
      () => renderSpecContractSection(badRole),
      /Unsupported Spec Contract playbook role/
    );
  }

  const contractLines = countFileLines(
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/factory-spec-contract.mjs'), 'utf8')
  );
  assert.ok(
    contractLines <= 250,
    `src/shared/factory-spec-contract.mjs (${contractLines} lines) must stay <= 250 lines`
  );

  const baseline = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/file-size-baseline.json'), 'utf8')
  );
  const initLines = countFileLines(
    fs.readFileSync(path.join(PROJECT_ROOT, 'src/shared/factory-init.mjs'), 'utf8')
  );
  assert.ok(
    initLines <= baseline.files['src/shared/factory-init.mjs'],
    `src/shared/factory-init.mjs (${initLines} lines) must not exceed baseline (${baseline.files['src/shared/factory-init.mjs']})`
  );
});
