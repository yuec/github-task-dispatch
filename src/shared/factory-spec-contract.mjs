export const SPEC_CONTRACT_VERSION = 'v1';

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
- **在途单改口径升版规则**：若 Issue 已处于 \`stage:work\` 或 \`stage:judge\` 仍发生口径变更，必须同步更新 Issue 正文、递增 \`Spec-Rev: rN\`，并在 Issue 补发变更评论写明受影响的 \`AC-n\`，确保在途 Worker/Judge 对齐最新契约。`;
}

/** Render the Spec Contract v1 delivery gates for the Worker playbook. */
export function renderWorkerSpecContractSection() {
  return `## Spec Contract v1 施工与证据交付门禁

- **开工前读取契约与原生附件**：开工前先核对 Issue 最新 \`Spec-Rev: rN\`、全部 \`AC-1..AC-n\` 与 \`Artifacts\` 原生附件；若存在图片/设计稿/截图附件，**必须使用 \`read_file\` 实际看图核对布局、顺序、显隐与配色，严禁纯文字脑补**。若发现缺少设计稿或 \`AC-n\` 存在歧义，立即停止施工并反馈退回 \`stage:spec\`。
- **PR 正文强制契约映射**：提交 PR 时，正文除 \`Closes #<N>\` 外**必须声明 \`Spec-Rev: rN\`**（对齐 Issue 最新版本）并附 \`Traceability Table\`（逐行映射 \`AC-n -> 代码位置 -> 实测证据\`）。
- **UI 改版真实产物截图门禁**：凡 UI 改版或视觉修复单，必须先构建真实打包产物 \`dist/app.html\`，再用本机 Headless Chrome 基于真实 \`dist/app.html\`（**严禁手写仿造 HTML**）截取全态图（覆盖\`有数据/空态/异常态/360px 窄屏\`等逐态），并通过 \`gh pr create/comment --attach <file>#<alt>\` 挂入 PR 原生附件。
- **单测断言深度要求**：新增或修改的测试**必须包含顺序/负向/边界断言**（验证元素或执行顺序、禁止旧文案/旧路径残留，以及空态/异常/边界条件）。`;
}

/** Render the Spec Contract v1 hard blocking gates for the Judge playbook. */
export function renderJudgeSpecContractSection() {
  return `## Spec Contract v1 独立验收与硬阻断红线

> 以下 3 条硬阻断规则覆盖 UI/后端/接口/DB/Bug 全类型任务；验收前须逐项对照 Issue 最新 \`Spec-Rev: rN\`、\`AC-1..AC-n\`、原生 \`Artifacts\`（UI 单须 \`read_file\` 实看原图与 PR 基于真实 \`dist/app.html\` 的 Headless Chrome 截图）及 PR \`Traceability Table\`（\`AC-n -> 代码位置 -> 实测证据\`）。

1. **\`AC-n\` 证据缺失或设计/逻辑偏差一律打回**：任一 \`AC-n\` 缺失实测证据、单测缺少顺序/负向/边界断言，或实现与最新 \`Spec-Rev\` / 原生设计稿存在肉眼可见或逻辑差异 -> 一律在关联 Issue 打回 \`stage:work\`（UI 标 \`rc:ui\`，逻辑/接口/DB/Bug 标 \`rc:code\`），**严禁降级为「非阻断建议」放行**。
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
