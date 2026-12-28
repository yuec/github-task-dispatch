import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { countFileLines, REAL_TOKEN_PATTERN } from '../scripts/static-hygiene.mjs';
import { renderBusinessFlowMarkdown, validateBusinessFlow } from '../src/shared/business-flows.mjs';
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
  assert.match(controlMd, /改变业务逻辑.*Flow-Impact.*`flow`.*`node`\/`edge`.*add\|modify\|remove\|conflict.*`note`/s);
  assert.match(controlMd, /纯修小 Bug 或内部重构单免填/);
  assert.match(controlMd, /渐进式冷启动.*flow init <flow-id>.*draft.*confirmed/s);
  assert.match(controlMd, /`conflict` 停下问人/);

  const sliceNames = ['`像素/UI`', '`接口/CLI`', '`状态机/并发`', '`数据/迁移`'];
  let prevControlSliceIdx = -1;
  for (const sliceName of sliceNames) {
    const idx = controlMd.indexOf(sliceName);
    assert.ok(idx > prevControlSliceIdx, `Control must list media slice ${sliceName} in order`);
    prevControlSliceIdx = idx;
  }
  const controlFlowIdx = controlMd.indexOf('业务流程变更与 `Flow-Impact`');
  assert.ok(controlFlowIdx > prevControlSliceIdx, 'Control Flow-Impact convention must appear after media slices');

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
  assert.match(workerMd, /docs\/flows\/<flow-id>\.json.*docs\/flows\/<flow-id>\.md.*flow render --write-md/s);
  assert.match(workerMd, /Closes #<Issue>.*flow history.*flow validate/s);
  assert.match(workerMd, /FlowReceipt v1.*commitSha.*严禁无机器回执口头标绿灯/s);
  assert.match(workerMd, /纯修小 Bug \/ 内部重构单免填/);

  const workerResultIdx = workerMd.indexOf('结果导向标准');
  const workerDriverIdx = workerMd.indexOf('按环境选用渲染驱动');
  const workerCheckIdx = workerMd.indexOf('三方同基准自检闭环');
  const workerUnitIdx = workerMd.indexOf('单测断言深度要求');
  const workerFlowIdx = workerMd.indexOf('业务流程同步更新与回执交付');
  assert.ok(
    workerResultIdx > 0 &&
      workerDriverIdx > workerResultIdx &&
      workerCheckIdx > workerDriverIdx &&
      workerUnitIdx > workerCheckIdx &&
      workerFlowIdx > workerUnitIdx,
    'Worker gates must keep result standard -> driver selection -> three-way self-check -> unit test -> flow delivery order'
  );

  // AC-3: Judge Spec Contract v1 adversarial critic + 4 media slices + 3 hard blocking rules + order assertion
  const judgeSectionIdx = judgeMd.indexOf('## Spec Contract v1 独立验收与硬阻断红线');
  assert.ok(judgeSectionIdx >= 0);
  assert.match(judgeMd, /禁止在 PR 正文\/评审\/评论中粘贴或用反引号引用任何 `wake:\*` 注释字面量/);
  assert.match(judgeMd, /统一使用「返工标记」文字说明/);
  assert.match(judgeMd, /PR 评审正文严禁粘贴或反引号引用 `wake:\*` 注释字面量/);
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
  assert.match(judgeSection, /flow validate.*零断链\/零悬空引用.*Flow-Impact.*docs\/flows\/<flow-id>\.json.*Diff 一致/s);
  assert.match(judgeSection, /面向业务方可读.*严禁塞入类名\/函数名等技术黑话/s);
  assert.match(judgeSection, /`verified`.*`commitSha` 匹配的 `FlowReceipt v1`.*`unverified` \/ `stale`/s);

  const criticIdx = judgeSection.indexOf('对抗式 Critic 原则');
  const mediaSlicesIdx = judgeSection.indexOf('4 张介质薄切面核查项');
  const judgeFlowIdx = judgeSection.indexOf('业务流程变更与回执硬阻断核验');
  const rule1Idx = judgeSection.indexOf('1. **`AC-n`');
  const rule2Idx = judgeSection.indexOf('2. **Issue 契约残缺');
  const rule3Idx = judgeSection.indexOf('3. **PR `Spec-Rev`');
  assert.ok(
    criticIdx > 0 &&
      mediaSlicesIdx > criticIdx &&
      judgeFlowIdx > mediaSlicesIdx &&
      rule1Idx > judgeFlowIdx &&
      rule2Idx > rule1Idx &&
      rule3Idx > rule2Idx,
    'Judge adversarial critic, media slices, flow verification gate, and 3 blocking rules must stay in order'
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
  assert.ok(
    initLines <= 1381,
    `src/shared/factory-init.mjs (${initLines} lines) must remain <= 1381 lines`
  );
});

test('docs/business-flow-template.json passes validateBusinessFlow() and stays desensitized in business language', () => {
  const templatePath = path.join(PROJECT_ROOT, 'docs', 'business-flow-template.json');
  const raw = fs.readFileSync(templatePath, 'utf8');
  assert.equal(raw.includes('\u00b7'), false, 'template must not contain U+00B7');
  assert.equal(REAL_TOKEN_PATTERN.test(raw), false, 'template must not contain real token patterns');

  const check = validateBusinessFlow(raw, {
    filePath: templatePath,
    expectedFlowId: 'business-flow-template',
  });
  assert.equal(check.ok, true, `template must pass validateBusinessFlow: ${JSON.stringify(check.errors)}`);
  assert.equal(check.flow.status, 'draft');

  const nodeTypes = new Set(check.flow.nodes.map((n) => n.type));
  for (const requiredType of ['action', 'decision', 'wait', 'outcome']) {
    assert.ok(nodeTypes.has(requiredType), `template must cover node type "${requiredType}"`);
  }

  for (const node of check.flow.nodes) {
    assert.doesNotMatch(node.label, /\(\)|Service|Controller|Handler|Manager/);
    for (const rule of node.rules || []) {
      assert.doesNotMatch(rule, /\(\)|Service|Controller|Handler|Manager/);
    }
  }

  const md = renderBusinessFlowMarkdown(check.flow);
  assert.match(md, /```mermaid/);
  assert.equal(md.includes('\u00b7'), false, 'rendered markdown must not contain U+00B7');
});

test('Control and Planner playbooks enforce Rolling-Wave staging and parent tracking issue closure rules', () => {
  const files = buildFactoryScaffoldFiles('acme/rolling-wave-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const plannerMd = files.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';

  // AC-1: Rolling-Wave wave gating in Control & Planner
  for (const [role, md] of [
    ['control', controlMd],
    ['planner', plannerMd],
  ]) {
    assert.match(md, /Rolling-Wave/, `${role} must declare Rolling-Wave rule`);
    assert.match(
      md,
      /禁止在上一阶段接口未合入 `main` 前提前展开下游阶段细拆子单/,
      `${role} must forbid premature downstream sub-issue expansion before upstream main merge`
    );
    assert.match(
      md,
      /占位跟踪单.*严禁提前打 `stage:plan`.*原生 `blocked_by`/s,
      `${role} must constrain placeholder tracking issues against early stage:plan without native blocked_by`
    );
    assert.equal(md.includes('\u00b7'), false, `${role} must not contain U+00B7`);
    assert.equal(md.includes('depends-on'), false, `${role} must not contain legacy depends-on`);
  }

  // AC-2: Parent tracking issue closure & downstream unlock in Planner & Control
  assert.match(
    plannerMd,
    /移除父单 `stage:plan`.*全部子单编号.*依赖末节点.*跟踪态/s,
    'planner must list all sub-issue numbers, terminal dependency node, and mark tracking state when removing stage:plan'
  );
  assert.match(
    plannerMd,
    /拆解下游阶段前.*核对前置接口是否已合入 `main`.*父单闭环清单/s,
    'planner must verify upstream main merge and parent closure checklist before splitting downstream phase'
  );
  assert.match(
    controlMd,
    /`stage:merge-queue`.*合入某父跟踪单的全部子单.*全部子单编号与依赖末节点.*关闭该父跟踪单并标记 `stage:done`.*下游阶段及时解锁/s,
    'control merge-queue must close parent tracking issue and mark stage:done after all sub-issues merge'
  );

  // Order & boundary assertions
  const controlThresholdIdx = controlMd.indexOf('## 准入与拆单阈值');
  const controlRollingIdx = controlMd.indexOf('Rolling-Wave 按波次放行');
  const controlActionsIdx = controlMd.indexOf('## 标准动作');
  const controlParentCloseIdx = controlMd.indexOf('父跟踪单收口与下游解锁');
  assert.ok(
    controlThresholdIdx >= 0 &&
      controlRollingIdx > controlThresholdIdx &&
      controlActionsIdx > controlRollingIdx &&
      controlParentCloseIdx > controlActionsIdx,
    'control Rolling-Wave must stay in threshold section before actions, and parent closure inside merge-queue actions'
  );

  const plannerThresholdIdx = plannerMd.indexOf('## 准入与拆单阈值');
  const plannerRollingIdx = plannerMd.indexOf('Rolling-Wave 按波次拆单');
  const plannerActionsIdx = plannerMd.indexOf('## 标准动作');
  const plannerParentCloseIdx = plannerMd.indexOf('6. **父跟踪单收口与下游核对**');
  const plannerSingleEntityIdx = plannerMd.indexOf('## 状态机单一实体契约');
  assert.ok(
    plannerThresholdIdx >= 0 &&
      plannerRollingIdx > plannerThresholdIdx &&
      plannerActionsIdx > plannerRollingIdx &&
      plannerParentCloseIdx > plannerActionsIdx &&
      plannerSingleEntityIdx > plannerParentCloseIdx,
    'planner Rolling-Wave and parent closure steps must stay in expected section order'
  );

  const scaffoldPath = path.join(PROJECT_ROOT, 'src/shared/factory-scaffold.mjs');
  const scaffoldSource = fs.readFileSync(scaffoldPath, 'utf8');
  const scaffoldLines = countFileLines(scaffoldSource);
  assert.ok(scaffoldLines <= 800, `src/shared/factory-scaffold.mjs (${scaffoldLines} lines) must stay <= 800 lines`);
  assert.equal(scaffoldSource.includes('\u00b7'), false, 'factory-scaffold.mjs must not contain U+00B7');
});

test('Control and Planner playbooks enforce dispatch-only boundary and non-code vertical slicing', () => {
  const files = buildFactoryScaffoldFiles('acme/dispatch-only-demo', {
    authLogin: 'octo',
    cliCommand: 'node /opt/gtd/bin/dispatch.mjs',
  });
  const controlMd = files.find((f) => f.relPath === 'factory/playbooks/control.md')?.content || '';
  const plannerMd = files.find((f) => f.relPath === 'factory/playbooks/planner.md')?.content || '';

  // Negative checks: legacy narrow wording and forbidden middle-dot must not remain
  assert.equal(
    controlMd.includes('默认不直接修改业务实现代码'),
    false,
    'control playbook must not keep narrow code-only restriction'
  );
  assert.equal(controlMd.includes('\u00b7'), false);
  assert.equal(plannerMd.includes('\u00b7'), false);

  // Positive & boundary checks: Control dispatch-only covers code + non-code while preserving Control duties
  assert.match(controlMd, /Control 只调度不执行（无论是否业务代码）/);
  assert.match(controlMd, /允许 `Control` 直接处理问答、只读排查、状态汇总、需求澄清与 `Spec-Rev` 维护、建单\/拆波次\/`blocked_by` 编排，以及 `stage:merge-queue` 复核合并与本机同步/);
  assert.match(controlMd, /产生交付物或预期耗时 `> 2` 分钟的执行类任务（无论是否为业务代码，含文档、脚本、截图\/录屏、教程、演示数据、配置生成等）/);
  assert.match(controlMd, /建 GitHub Issue 走 `stage:plan` 或 `stage:work` 并立即回线程告知单号/);

  // Positive checks: Planner splits non-code deliverables into parallel, verifiable vertical slices
  assert.match(plannerMd, /非代码交付物同样垂直切片/);
  assert.match(plannerMd, /文档、脚本、截图\/录屏、教程、演示数据、配置生成等非代码交付物/);
  assert.match(plannerMd, /拆分为可并行、可独立验收的垂直切片/);
  assert.match(plannerMd, /GitHub 原生 `blocked_by` 串联前后依赖/);

  // Order assertions inside Control and Planner playbooks
  const controlDutyIdx = controlMd.indexOf('职责定位');
  const controlThresholdIdx = controlMd.indexOf('## 准入与拆单阈值');
  const controlRuleIdx = controlMd.indexOf('调度与执行红线（Control 只调度不执行）');
  const controlFastIdx = controlMd.indexOf('`track:fast` 直派');
  const controlRollingIdx = controlMd.indexOf('Rolling-Wave 按波次放行');
  assert.ok(
    controlDutyIdx > 0 &&
      controlThresholdIdx > controlDutyIdx &&
      controlRuleIdx > controlThresholdIdx &&
      controlFastIdx > controlRuleIdx &&
      controlRollingIdx > controlFastIdx,
    'control dispatch-only rule must stay in duty summary and top of threshold section before Rolling-Wave'
  );

  const plannerThresholdIdx = plannerMd.indexOf('## 准入与拆单阈值');
  const plannerForceIdx = plannerMd.indexOf('**强制拆单**');
  const plannerNonCodeIdx = plannerMd.indexOf('**非代码交付物同样垂直切片**');
  const plannerRollingIdx = plannerMd.indexOf('**Rolling-Wave 按波次拆单**');
  assert.ok(
    plannerThresholdIdx > 0 &&
      plannerForceIdx > plannerThresholdIdx &&
      plannerNonCodeIdx > plannerForceIdx &&
      plannerRollingIdx > plannerNonCodeIdx,
    'planner non-code vertical slicing must follow forced split and precede Rolling-Wave'
  );
});
