export const SPEC_CONTRACT_VERSION = 'v1';

const DELIVERY_MEDIA_SLICES = [
  {
    name: '像素/UI',
    controlFocus: '同源组件或结构化设计源输入、满载真实夹具、固定视口与明暗态对照',
    judgeChecks: '遮挡穿模/截断溢出/比例拉伸/对齐重心/意图与显隐一致',
  },
  {
    name: '接口/CLI',
    controlFocus: '参数组合、退出码或错误码、幂等性与向后/边界契约',
    judgeChecks: '参数组合/退出码或错误码/幂等/向后与边界',
  },
  {
    name: '状态机/并发',
    controlFocus: '状态互斥、终态可达、取消或瞬断时序不吞错',
    judgeChecks: '互斥/终态可达/取消或瞬断不吞错',
  },
  {
    name: '数据/迁移',
    controlFocus: '回滚或幂等脚本、历史空值兼容与无静默丢行约束',
    judgeChecks: '回滚或幂等/历史空值兼容/无静默丢行',
  },
];

function renderMediaSlicesList(fieldKey) {
  return DELIVERY_MEDIA_SLICES.map((slice) => `    - \`${slice.name}\`：${slice[fieldKey]}`).join('\n');
}

/** Render the universal Spec Contract v1 section for the Control playbook. */
export function renderControlSpecContractSection() {
  return `## 通用 Spec Contract v1（Contract-First 契约）

- **IM/Slack 澄清仅作输入口**：Slack/IM 讨论与截屏仅用于需求输入，**定稿或中途改口径必须物化到 GitHub Issue 正文**，严禁让终稿设计图或决策结论只停留在聊天线程。
- **全类型 Issue 必填契约字段**（覆盖 UI/后端/接口/DB/Bug）：
  1. \`Spec-Rev: rN\`：首行声明版本号（初版 \`r1\`，每次变更递增 \`r2\` / \`r3\`...）；
  2. \`Root Cause & Anti-Goals\`：本质根因、明确拒绝的 Anti-Goals 与允许改动的热区/规模预算；
  3. \`Artifacts\`：涉及设计稿、截图、原型或故障现场时，必须使用 \`gh issue create/edit/comment --attach <file>#<alt>\` 上传 GitHub 原生附件，**严禁只写裸文件名**；
  4. EARS 编号 \`AC-1..AC-n\`（\`WHEN ... THE SYSTEM SHALL ...\`）：UI 改版单覆盖\`有数据/空态/异常态/360px 窄屏\`逐态，逻辑/接口/DB/Bug 单覆盖\`正向/反向/边界\`；
  5. \`Decision Log\`：记录每次定稿与变更的日期、来源线程/决策人及摘要。
- **源头保真、满载夹具与介质薄切面**：
  1. **同源输入原则**：UI 任务优先基于真实页面/同源组件或结构化设计源输入，而非另画抽象 HTML；非 UI 任务使用 Schema、接口契约或报错现场作为原件；
  2. **满载真实夹具要求**：测试与预览夹具须覆盖真实要素齐全、易冲突的组合态（如已绑 Bot 头像、多参数组合、跨阶段回放），而非空态或单一理想路径；
  3. **按交付介质叠加的 4 张薄切面**（跨介质任务直接叠加，禁止按业务场景硬编码分类）：
${renderMediaSlicesList('controlFocus')}
  4. **高风险 3 秒人工确认触发**：大改版、主观审美取舍或不可逆变更合入前，推送 \`Before / After\` 差异交人工确认。
- **在途单改口径升版规则**：若 Issue 已处于 \`stage:work\` 或 \`stage:judge\` 仍发生口径变更，必须同步更新 Issue 正文、递增 \`Spec-Rev: rN\`，并在 Issue 补发变更评论写明受影响的 \`AC-n\`，确保在途 Worker/Judge 对齐最新契约。
- **业务流程变更与 \`Flow-Impact\`（渐进式冷启动）**：仅当需求**改变业务逻辑**时填写结构化 \`Flow-Impact\`（\`flow\`、\`node\`/\`edge\`、\`change: add|modify|remove|conflict\`、\`note\`；纯修小 Bug 或内部重构单免填）；存量业务线首次被改动时走渐进式冷启动（\`flow init <flow-id>\` 生成 \`draft\` -> 人工确认基线 -> \`confirmed\`）；多单并发命中同一节点或连线时标 \`conflict\` 停下问人。`;
}

/** Render the Spec Contract v1 delivery gates for the Worker playbook. */
export function renderWorkerSpecContractSection() {
  return `## Spec Contract v1 施工与证据交付门禁

- **开工前读取契约与原生附件**：开工前先核对 Issue 最新 \`Spec-Rev: rN\`、全部 \`AC-1..AC-n\` 与 \`Artifacts\` 原生附件；若存在图片/设计稿/截图附件，**必须使用 \`read_file\` 实际看图核对布局、顺序、显隐与配色，严禁纯文字脑补**。若发现缺少设计稿或 \`AC-n\` 存在歧义，立即停止施工并反馈退回 \`stage:spec\`。
- **PR 正文强制契约映射**：提交 PR 时，正文除 \`Closes #<N>\` 外**必须声明 \`Spec-Rev: rN\`**（对齐 Issue 最新版本）并附 \`Traceability Table\`（逐行映射 \`AC-n -> 代码位置 -> 实测证据\`，并附带 \`Before | 原件 | After\` 三方对照证据）。
- **UI 改版真实产物标准与渲染驱动解耦**：
  1. **结果导向标准**：凡 UI 改版或视觉修复单，必须先构建真实打包产物 \`dist/app.html\`（**严禁手写仿造 HTML**），结合满载真实夹具在固定视口（如 \`360px\` 窄屏与常规宽屏）及亮/暗色下输出真实 PNG，并通过 \`gh pr create/comment --attach <file>#<alt>\` 挂入 PR 原生附件；
  2. **按环境选用渲染驱动**：桌面端宿主具备内置浏览器/DevTools 时优先使用内置浏览器（若受 \`file://\` 限制则起临时 \`127.0.0.1\` 静态服务）；无内置浏览器、需并发批截或 CI 回归时使用无头 Chromium。
- **三方同基准自检闭环**：交 PR 前必须执行 \`Before（改前基线）| 原件（设计/契约）| After（改后真实产物）\` 三方同基准对照自检，发现偏差立即修正（**上限 2-3 轮**防死循环）。
- **单测断言深度要求**：新增或修改的测试**必须包含顺序/负向/边界断言**（验证元素或执行顺序、禁止旧文案/旧路径残留，以及空态/异常/边界条件）。
- **业务流程同步更新与回执交付**：仅当改动业务流程时生效（纯修小 Bug / 内部重构单免填）；凡改动 \`docs/flows/<flow-id>.json\` 的 PR 须同步导出 \`docs/flows/<flow-id>.md\`（\`flow render --write-md\`）、在 PR 正文带 \`Closes #<Issue>\`（供 \`flow history\` 自动入链）并运行 \`flow validate\`；存在绑定场景测试时附 \`FlowReceipt v1\`（含对齐当前提交的 \`commitSha\`），严禁无机器回执口头标绿灯。`;
}

/** Render the Spec Contract v1 hard blocking gates for the Judge playbook. */
export function renderJudgeSpecContractSection() {
  return `## Spec Contract v1 独立验收与硬阻断红线

> 以下 3 条硬阻断规则覆盖 UI/后端/接口/DB/Bug 全类型任务；验收前须逐项对照 Issue 最新 \`Spec-Rev: rN\`、\`AC-1..AC-n\`、原生 \`Artifacts\`（UI 单须 \`read_file\` 实看原图与 PR 基于真实 \`dist/app.html\` 的真实截图）及 PR \`Traceability Table\`（\`AC-n -> 代码位置 -> 实测证据\` 与三方对照证据）。

- **对抗式 Critic 原则**：先假设实现存在偏差，对着原件与真实产物反向找出最易遗漏的缺陷，而非正向确认。
- **4 张介质薄切面核查项**（按任务涉及交付介质直接叠加）：
${renderMediaSlicesList('judgeChecks')}
- **业务流程变更与回执硬阻断核验**（仅在 Issue 含 \`Flow-Impact\` 或 PR 改动 \`docs/flows/\` 时生效）：① \`flow validate\` 零断链/零悬空引用且 \`Flow-Impact\` 与 \`docs/flows/<flow-id>.json\` Diff 一致（含同步导出的 \`docs/flows/<flow-id>.md\`）；② 节点与规则文案面向业务方可读，**严禁塞入类名/函数名等技术黑话**；③ 若宣称节点 \`verified\`，必须存在 \`commitSha\` 匹配的 \`FlowReceipt v1\` 实证（无回执或过期只能标 \`unverified\` / \`stale\`），违者按第 1 条一律打回 \`stage:work\`（\`rc:code\`）。

1. **\`AC-n\` 证据缺失或设计/逻辑偏差一律打回**：任一 \`AC-n\` 缺失实测证据或三方对照证据不一致、单测缺少顺序/负向/边界断言、命中介质薄切面缺陷，或实现与最新 \`Spec-Rev\` / 原生设计稿存在肉眼可见或逻辑差异 -> 一律在关联 Issue 打回 \`stage:work\`（UI 标 \`rc:ui\`，逻辑/接口/DB/Bug 标 \`rc:code\`），**严禁降级为「非阻断建议」放行**。
2. **Issue 契约残缺退回规格阶段**：Issue 提及设计稿/截图/UI 改版却缺失 \`Artifacts\` 原生附件或逐态 \`AC-n\`（或逻辑单缺失正向/反向/边界 \`AC-n\`） -> 一律在关联 Issue 退回 \`stage:spec\`（标 \`rc:spec\`）。
3. **PR \`Spec-Rev\` 版本落后禁止合入**：PR 声明的 \`Spec-Rev\` 落后于 Issue 当前版本，或未声明 \`Spec-Rev\` / 缺失 \`Traceability Table\` -> 一律打回 \`stage:work\` 对齐，**禁止带过期口径合入**。`;
}

/** Render the shared upgrade reminder for untracked local factory/playbooks copies. */
export function renderPlaybookUpgradeNoticeSection() {
  return `## 模板升级同步提醒

- 老仓库本地未跟踪的 \`factory/playbooks/\` 不会随插件升级自动覆盖，需由维护者按需显式同步更新（配套预览/同步 CLI：\`dispatch.mjs factory sync-playbooks\`；严禁在业务 PR 内修改或提交未跟踪 \`factory/\` 目录）。`;
}

const SPEC_CONTRACT_RENDERERS = {
  control: renderControlSpecContractSection,
  worker: renderWorkerSpecContractSection,
  judge: renderJudgeSpecContractSection,
};

/**
 * Render the Spec Contract v1 section for a given role ('control' | 'worker' | 'judge').
 */
export function renderSpecContractSection(role) {
  const key = String(role || '').trim().toLowerCase();
  const fn = SPEC_CONTRACT_RENDERERS[key];
  if (!fn) {
    throw new Error(`Unsupported Spec Contract playbook role: "${role}"`);
  }
  return fn();
}
