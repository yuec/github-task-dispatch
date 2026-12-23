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
  assert.match(controlMd, /同源输入原则.*真实页面\/同源组件.*Schema/s);
  assert.match(controlMd, /满载真实夹具要求.*组合态/s);
  assert.match(controlMd, /按交付介质叠加的 4 张薄切面.*禁止按业务场景硬编码分类/s);
  assert.match(controlMd, /高风险 3 秒人工确认触发.*Before \/ After/s);
  assert.match(controlMd, /stage:work.*stage:judge.*递增 `Spec-Rev: rN`.*补发变更评论/s);

  const sliceNames = ['`像素/UI`', '`接口/CLI`', '`状态机/并发`', '`数据/迁移`'];
  let prevControlSliceIdx = -1;
  for (const sliceName of sliceNames) {
    const idx = controlMd.indexOf(sliceName);
    assert.ok(idx > prevControlSliceIdx, `Control must list media slice ${sliceName} in order`);
    prevControlSliceIdx = idx;
  }

  // AC-2: Worker Spec Contract v1 + rendering driver decoupling + three-way self-check
  assert.match(workerMd, /Spec Contract v1 施工与证据交付门禁/);
  assert.match(workerMd, /Spec-Rev: rN/);
  assert.match(workerMd, /read_file/);
  assert.match(workerMd, /严禁纯文字脑补/);
  assert.match(workerMd, /Traceability Table/);
  assert.match(workerMd, /AC-n -> 代码位置 -> 实测证据/);
  assert.match(workerMd, /Before \| 原件 \| After/);
  assert.match(workerMd, /dist\/app\.html/);
  assert.match(workerMd, /严禁手写仿造 HTML/);
  assert.match(workerMd, /满载真实夹具.*360px.*亮\/暗色.*PNG/s);
  assert.match(workerMd, /gh pr create\/comment --attach/);
  assert.match(workerMd, /内置浏览器\/DevTools.*file:\/\/.*127\.0\.0\.1.*无头 Chromium/s);
  assert.match(workerMd, /Before（改前基线）\| 原件（设计\/契约）\| After（改后真实产物）.*上限 2-3 轮/s);
  assert.match(workerMd, /顺序\/负向\/边界断言/);

  const workerResultIdx = workerMd.indexOf('结果导向标准');
  const workerDriverIdx = workerMd.indexOf('按环境选用渲染驱动');
  const workerCheckIdx = workerMd.indexOf('三方同基准自检闭环');
  const workerUnitIdx = workerMd.indexOf('单测断言深度要求');
  assert.ok(
    workerResultIdx > 0 &&
      workerDriverIdx > workerResultIdx &&
      workerCheckIdx > workerDriverIdx &&
      workerUnitIdx > workerCheckIdx,
    'Worker gates must keep result standard -> driver selection -> three-way self-check -> unit test order'
  );

  // AC-3: Judge Spec Contract v1 adversarial critic + 4 media slices + 3 hard blocking rules + order assertion
  const judgeSectionIdx = judgeMd.indexOf('## Spec Contract v1 独立验收与硬阻断红线');
  assert.ok(judgeSectionIdx >= 0);
  const judgeSection = judgeMd.slice(judgeSectionIdx);
  assert.match(judgeSection, /UI\/后端\/接口\/DB\/Bug 全类型/);
  assert.match(judgeSection, /dist\/app\.html.*真实截图.*三方对照证据/s);
  assert.match(judgeSection, /对抗式 Critic 原则.*先假设实现存在偏差.*反向找出最易遗漏的缺陷/s);
  assert.match(judgeSection, /`像素\/UI`：遮挡穿模\/截断溢出\/比例拉伸\/对齐重心\/意图与显隐一致/);
  assert.match(judgeSection, /`接口\/CLI`：参数组合\/退出码或错误码\/幂等\/向后与边界/);
  assert.match(judgeSection, /`状态机\/并发`：互斥\/终态可达\/取消或瞬断不吞错/);
  assert.match(judgeSection, /`数据\/迁移`：回滚或幂等\/历史空值兼容\/无静默丢行/);
  assert.match(judgeSection, /严禁降级为「非阻断建议」放行/);
  assert.match(judgeSection, /rc:ui/);
  assert.match(judgeSection, /rc:code/);
  assert.match(judgeSection, /stage:spec.*rc:spec/s);
  assert.match(judgeSection, /Spec-Rev.*落后.*禁止带过期口径合入/s);

  const criticIdx = judgeSection.indexOf('对抗式 Critic 原则');
  const mediaSlicesIdx = judgeSection.indexOf('4 张介质薄切面核查项');
  const rule1Idx = judgeSection.indexOf('1. **`AC-n`');
  const rule2Idx = judgeSection.indexOf('2. **Issue 契约残缺');
  const rule3Idx = judgeSection.indexOf('3. **PR `Spec-Rev`');
  assert.ok(
    criticIdx > 0 &&
      mediaSlicesIdx > criticIdx &&
      rule1Idx > mediaSlicesIdx &&
      rule2Idx > rule1Idx &&
      rule3Idx > rule2Idx,
    'Judge adversarial critic, media slices, and 3 blocking rules must stay in order'
  );

  // AC-4 & AC-5: Negative checks (no hardcoded Headless Chrome, no U+00B7, no depends-on) & upgrade notice ordering
  const contractSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src/shared/factory-spec-contract.mjs'),
    'utf8'
  );
  assert.equal(/Headless Chrome/i.test(contractSource), false, 'spec contract source must not hardcode Headless Chrome');
  assert.equal(contractSource.includes('\u00b7'), false, 'spec contract source must not contain U+00B7');
  assert.equal(contractSource.includes('depends-on'), false, 'spec contract source must not contain legacy depends-on');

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
    assert.equal(/Headless Chrome/i.test(md), false, `${name} must not hardcode Headless Chrome`);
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
