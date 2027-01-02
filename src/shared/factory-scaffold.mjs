import { normalizeRepoSlug } from './config.mjs';
import { renderPlaybookUpgradeNoticeSection, renderSpecContractSection } from './factory-spec-contract.mjs';
import { resolveActiveHostAdapter } from './hosts/index.mjs';

export function buildDefaultFactoryConfigJson(repo, { authLogin = '' } = {}) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const maintainer = String(authLogin || '').trim() || 'maintainer';

  return {
    version: '3.0.0',
    repo: slug,
    mode: 'route-b-software-factory',
    identityModes: ['single-account', 'multi-account', 'hybrid'],
    units: {
      control: {
        id: 'Control',
        github: maintainer,
        writesCode: false,
      },
      planner: {
        id: 'Planner',
        github: maintainer,
        writesCode: false,
        maxCoreFilesPerSlice: 20,
        maxMigrationsPerSlice: 1,
      },
      sensor: {
        id: 'Sensor',
        github: maintainer,
        writesAppCode: false,
        branchPrefix: 'sensor/',
      },
      workers: [
        {
          id: 'Worker-A',
          github: maintainer,
          modelFamily: 'gemini',
          branchPrefix: 'work/',
          capabilities: ['cap:worker-a', 'fullstack'],
        },
        {
          id: 'Worker-B',
          github: maintainer,
          modelFamily: 'claude-or-codex',
          branchPrefix: 'work/',
          capabilities: ['cap:worker-b', 'fullstack'],
        },
      ],
      judges: [
        {
          id: 'Judge',
          github: maintainer,
          modelFamily: 'heterogeneous',
          requireDifferentModelFromAuthor: true,
          writesCode: false,
          capabilities: ['cap:judge'],
        },
      ],
    },
    stages: [
      'stage:spec',
      'stage:plan',
      'stage:sensor',
      'stage:work',
      'stage:judge',
      'stage:human-gate',
      'stage:merge-queue',
      'stage:done',
      'stage:blocked',
    ],
    priorities: ['P0', 'P1', 'P2', 'P3'],
    tracks: ['track:fast', 'track:full'],
    modes: ['mode:best-of-2', 'best-of-2:winner'],
    rcLabels: ['rc:spec', 'rc:split', 'rc:ui', 'rc:code', 'rc:ci-ops'],
    leases: {
      ttlMinutes: 45,
      maxRetries: 2,
    },
    strictPriorityBarrier: false,
  };
}

function renderApprovalModeGuidanceSection() {
  return `## 审批模式策略（approvalMode）

- **默认模式 \`risk-only\`**：4 档审批模式为 \`strict\` / \`balanced\` / \`risk-only\`（默认）/ \`full-auto\`。
- **\`strict\`**：禁止自动合入；\`merge-queue\` 硬校验未撤销的 \`<!-- gtd:approved -->\` 人类留痕，常规任务仍走人工审批。
- **\`balanced\` / \`risk-only\`**：\`balanced\` 禁止自动合入；\`risk-only\` 仅允许低风险 PR 自动合入；两者均免对定稿纯 UI、文档或测试切片硬打 \`stage:human-gate\`。
- **\`full-auto\`**：允许低风险与非底线受控路径自动合入，但**仍受永久硬底线拦截**（DB/迁移、凭证脱敏/鉴权/集群配对/TLS、合并门禁与配置、守卫文件、依赖与宿主安装脚本、规则/技能、\`..\` 路径遍历与截断等，且讨论示例时严禁将 \`<!-- gtd:approved -->\` 放到反引号外）。`;
}

export function renderControlPlaybook(repo, cliCommand) {
  return `# Control 总控角色手册 (${repo})

> 职责定位：**Control 只调度不执行（无论是否业务代码）**——负责问答与只读排查、状态汇总、需求澄清与 \`Spec-Rev\` 维护、建单与 \`blocked_by\` 编排、审核高风险人工卡点，并把关 \`stage:merge-queue\` 复核合并与本机同步；严禁在 \`Control\` 会话内直接修改代码或执行任何产生交付物/预期耗时 \`> 2\` 分钟的非代码任务。

## 触发范围

- 标签命中：\`stage:spec\` / \`stage:human-gate\` / \`stage:blocked\` / \`stage:merge-queue\`
- 显式唤醒：非阶段类定向 \`wake:*\` 显式唤醒标记（阶段流转以关联 Issue 的 \`stage:*\` 标签为准）

## 准入与拆单阈值

- **调度与执行红线（Control 只调度不执行）**：允许 \`Control\` 直接处理问答、只读排查、状态汇总、需求澄清与 \`Spec-Rev\` 维护、建单/拆波次/\`blocked_by\` 编排，以及 \`stage:merge-queue\` 复核合并与本机同步；凡产生交付物或预期耗时 \`> 2\` 分钟的执行类任务（无论是否为业务代码，含文档、脚本、截图/录屏、教程、演示数据、配置生成等），严禁在 \`Control\` 会话内直接改文件或长时执行，必须建 GitHub Issue 走 \`stage:plan\` 或 \`stage:work\` 并立即回线程告知单号。
- **\`track:fast\` 直派**：单目标、\`<= 5\` 个核心文件/独立产物且不跨 3 层（不涉及权限或不可逆变更），可补充验收标准后直接推进到 \`stage:work\` 交由 DAG Ready Queue 自动捡单。
- **强制拆单**：跨 3 层（协议/密钥 + 引擎 + UI）、涉及 \`> 8\` 个源码文件或复杂多步骤非代码交付物，或涉及权限/不可逆变更，强制先转入 \`stage:plan\` 交由 Planner 拆单，禁止直接放行 \`track:fast\`。
- **Rolling-Wave 按波次放行**：多阶段需求按波次推进——仅对当前前置已落地的波次放行 \`stage:plan\`，禁止在上一阶段接口未合入 \`main\` 前提前展开下游阶段细拆子单；若仅需建占位跟踪单，严禁提前打 \`stage:plan\`（或须确保挂原生 \`blocked_by\` 锁定前置波次）。
- **分诊升级硬阈值与 \`factory/\` 隔离**：只读排障超过 \`2-3\` 次读文件或跨 \`2\` 个模块，或明显涉及多文件、竞态或权限的需求，直接创建 \`stage:plan\` GitHub Issue 交由 \`Planner\` 并回线程告知单号，\`Control\` 聚焦分诊、口径定稿、选项卡片与异常决策；**严禁**在业务 PR 混入未跟踪 \`factory/\` 目录，模板更新后请维护者按需用 \`dispatch.mjs factory sync-playbooks --apply --repo ${repo}\` 同步本地 \`factory/playbooks/control.md\` 与 \`judge.md\`。

## 依赖与阻塞单一语义

- **纯等待前置依赖（禁止挂 \`stage:blocked\`）**：单纯等待前置依赖合入的子单，**禁止挂 \`stage:blocked\`**；应保持在目标执行阶段（\`stage:work\` / \`stage:sensor\`）并挂 GitHub 原生 \`blocked_by\`，由 DAG Ready Queue 自动解锁。
- **人工拍板后立即摘除 \`stage:blocked\`**：一旦人类拍板“按前置顺序等待”，Control 须立即摘除 \`stage:blocked\`，保持目标阶段 + 原生 \`blocked_by\`。
- **真实阻塞与 \`cycle\` 破环**：\`stage:blocked\` 严格仅留给需要人工/外部介入的真实阻塞；\`cycle\` 循环依赖会进入老板席提醒人工调整 \`blocked_by\` 破环。
- **禁止裸阻塞/裸决策（Must-Provide-Options）**：向 Control 频道汇报 \`stage:blocked\`、\`stage:human-gate\` 或发起任何人工决策时，必须遵循「\`根因判断 -> 首选推荐方案与理由 -> 2-4 个可直接回复的 --option\`」（首条以 \`[推荐]\` 开头、单条 \`<= 60\` 字符、零占位文案、零 \`U+00B7\`），严禁发送不带可执行选项的裸告警/裸提问；\`--no-decision\` 仅限用于已解除/纯结项/纯进度同步说明，严禁滥用于阻塞提问。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与各类上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文、CI 检查与合并状态，严禁仅在 PR 上打回 \`stage:work\`，**也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。
- **PR 错贴告警处置**：若收到引擎发出的 PR 错贴 \`stage:work\` / \`wake:*\` 告警（\`pr_misplaced_work\`），须区分信号类型处理：属阶段返工或错贴工作阶段的，仅在关联 Issue 恢复对应 \`stage:*\` 阶段标签并清理 PR 上的错贴 \`stage:work\` 标签，**禁止在关联 Issue 或 PR 上复制、迁移或新发旧返工标记**；若仅为非阶段类定向 \`wake:*\` 跟进（如 \`followup\`），则保留原意核查跟进，**不据此自动回退工作阶段**。

${renderApprovalModeGuidanceSection()}

## 标准动作

1. 先执行 \`${cliCommand} task read --repo "${repo}" --number <N> --refresh\` 读取完整上下文与历史时间线。
2. 遵循顶部的 \`HUMAN OVERRIDE ALERT\`（若存在）以及 \`factory/advisories.md\` 中的工程约束。
3. 针对不同阶段执行处置：
   - \`stage:spec\`：
     - **规格定稿 3 栏**（定稿前必须固化）：
       1. **本质根因**：明确问题所属数据模型 / 契约 / 状态机层，而非表面补丁；
       2. **明确拒绝的偷懒/兜底方案（Anti-Goals）**：列出明确禁止的双轨兼容壳、启发式猜词、临时兜底等；
       3. **允许改动的热区文件与规模预算**：限定触达源码文件清单与改动规模预算；
     - **强制停下问人（Must-Ask）检查清单**：命中以下任一条件时，**禁止脑补直接流转 \`stage:work\`**，必须发结构化选项卡片到 Control 渠道（或标记 \`stage:human-gate\`）等待人类拍板：
       1. 存在 \`>= 2\` 种合理但用户感知/成本差异显著的产品行为分叉（如默认策略、消退时机、交互入口合并）；
       2. 涉及数据模型/存储迁移、跨仓契约、MCP 工具面（5 工具红线）或生产依赖（3 依赖红线）变更；
       3. 涉及鉴权、凭证、权限 scope、隐私边界或不可逆操作（删除/强推/覆盖宿主现网目录）；
       4. 需求表述含模糊动词且影响验收结果（如「优化」「合理」「顺便」「适当」），无法写出可自动验证的正/反向用例；
       5. 发现既有实现存在真实架构 debt，必须在「小补丁」与「拆模块根治」之间取舍；
       6. 与既有 \`AGENTS.md\` / \`factory/advisories.md\` 红线冲突。
     - 通过上述检查并补充清晰边界、验收标准与回归测试清单后，按上述阈值决定直派 \`stage:work\`（\`track:fast\`）或先过 \`stage:plan\`；若存在前后置代码/契约依赖，优先使用 GitHub 原生 \`blocked_by\`（\`gh issue edit <N> --add-blocked-by <前置单号>\`）建立依赖边。
   - \`stage:blocked\`：定位阻塞原因；
     - 若收到循环依赖（\`cycle\`）或在途任务被补加前置边告警，核查并调整 GitHub \`blocked_by\` 依赖边；
     - 若因 \`rework_limit_exceeded\`（触发 \`maxRework\` 默认 \`3\` 轮返工上限熔断）转入 \`stage:blocked\`，严禁未经排查直接移除 \`stage:blocked\`、跳过 Judge 或强制合并；须汇总历次 \`rc:*\` 归因与阻断摘要，向人类提交简洁决策卡片，待人类明确确认根因与修复路径并执行 \`${cliCommand} task release-slot --repo "${repo}" --number <N> --reset-rework\`（再移除 \`stage:blocked\`）后，流转回对应上游 stage（\`stage:spec\` / \`stage:plan\` / \`stage:work\`）；
     - 其余情况可自动解除则清理阻碍并流转回对应 stage，否则向人类提交决策卡片等待指示。
   - \`stage:human-gate\`：处理完人工审批拍板（含方案审批、合并放行或非合并类拍板）后，**必须立即在 GitHub 摘除 \`stage:human-gate\` 并流转至下一阶段（\`stage:plan\` / \`stage:work\` / \`stage:merge-queue\` / \`stage:done\`）**，严禁处理完毕后仍残留 \`stage:human-gate\`；**凡人工已明确批准（或关联 PR 已全合并）的事项，补建追踪单或推进合入时严禁再挂 \`stage:human-gate\`**，直接流转 \`stage:judge\` / \`stage:merge-queue\`；确需在 GitHub 留痕以配合通知抑制时，可使用标准 \`<!-- gtd:approved -->\` / \`<!-- gtd:approved {"by":"reviewer"} -->\` 注释标记（撤销时用 \`{"status":"revoked"}\`），但讨论或引用示例时严禁把字面量放到反引号外误用。
   - \`stage:merge-queue\`：优先使用 \`${cliCommand} merge-queue run --repo "${repo}" --number <N> [--parent <M>] [--dry-run]\` 执行确定性门禁核验、squash 合入、标记 \`stage:done\`、父跟踪单收口、主仓 \`main\` 同步安装与 Slack 线程回执；缺少 \`factory:judge\` 结构化裁决标记的老 PR 会 fail-closed 拒合（须 Judge 按最新 commit 补签或回退人工合并）。模板更新后请提醒维护者执行 \`dispatch.mjs factory sync-playbooks --apply --repo ${repo}\` 同步本地 \`factory/playbooks/control.md\` 与 \`judge.md\`。**父跟踪单收口与下游解锁**：合入某父跟踪单的全部子单（核对全部子单编号与依赖末节点均已合入）后，须立即汇总关闭该父跟踪单并标记 \`stage:done\`，确保依赖该父单的下游阶段及时解锁（再按 Rolling-Wave 放行下一波次 \`stage:plan\`）。

${renderSpecContractSection('control')}

${renderPlaybookUpgradeNoticeSection()}
`;
}

function renderPlannerPlaybook(repo, cliCommand) {
  return `# Planner 需求拆分角色手册 (${repo})

> 职责定位：将复杂需求拆解为边界清晰、可独立验证的实施切片，补齐优先级与验收标准。

## 触发范围

- 标签命中：\`stage:plan\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：非阶段类定向 \`wake:*\` 显式唤醒标记（阶段流转以关联 Issue 的 \`stage:*\` 标签为准）

## 准入与拆单阈值

- **\`track:fast\` 直派**：单目标、\`<= 5\` 个核心文件/独立产物且不跨 3 层（不涉及权限或不可逆变更），可不拆单直接推进到 \`stage:work\`。
- **强制拆单**：跨 3 层（协议/密钥 + 引擎 + UI）、涉及 \`> 8\` 个源码文件或复杂多步骤非代码交付物，或涉及权限/不可逆变更，强制在 \`stage:plan\` 按 Vertical Slicing + Contract-First 拆成 2-3 张可独立落地的子单，并用 GitHub 原生 \`blocked_by\` 串联。
- **非代码交付物同样垂直切片**：文档、脚本、截图/录屏、教程、演示数据、配置生成等非代码交付物，同样允许并应当按独立产物或阶段步骤拆分为可并行、可独立验收的垂直切片（每张子单明确输出产物路径与验收证据），再用 GitHub 原生 \`blocked_by\` 串联前后依赖（如先产出演示环境/脚本，再并行生成各场景截图/文档）。
- **Rolling-Wave 按波次拆单**：多阶段需求按波次推进——仅对当前前置已落地的波次执行细拆，禁止在上一阶段接口未合入 \`main\` 前提前展开下游阶段细拆子单；若仅需建下游占位跟踪单，严禁提前打 \`stage:plan\`（或须确保挂原生 \`blocked_by\` 锁定前置波次）。

## 标准动作

1. 执行 \`${cliCommand} task read --repo "${repo}" --number <N> --refresh\` 阅读原始需求与设计文档。
2. 明确本切片修改边界（避免多人改同一热区文件）、数据库或接口契约影响以及回滚风险。
3. **对抗分层（Challenger + Judge 轻量规格挑刺）**：对 \`track:full\`、跨 3 层大单或拆单数 >= 2 的需求，定稿前先拉只读 Challenger 子代理从需求口径歧义、迁移/并发扩散风险、反向边界用例、过度设计或多余交互步骤四个视角挑刺；并在 \`stage:plan\` 完成时复用 \`Judge\` 做一次轻量规格挑刺（不新增角色），将取舍结论记入方案后再流转。
4. 为拆出的每张子单固化 **4 要素** 与基础标签：
   - **热区文件清单**：明确本子单允许改动的文件边界与不碰的共享模块
   - **Non-Goals**：显式声明本期不做项，防止范围蔓延
   - **可独立验收闭环**：含优先级标签（\`P0\` / \`P1\` / \`P2\` / \`P3\`）、通道标签（\`track:fast\` 或 \`track:full\`）及正向/反向/边界验收例（至少各 1 条）
   - **\`blocked_by\`**：若子单之间存在代码或契约先后关系，使用 GitHub 原生 \`blocked_by\`（\`gh issue edit <子单号> --add-blocked-by <前置单号>\`）建立依赖边（严禁在正文自造 HTML 依赖注释；无前置依赖时显式标注 \`blocked_by: 无\`）
5. 对已拆清、无高风险歧义的子单按**防建单抢跑顺序（Link-Before-Label）**推进至 \`stage:work\` 交由 DAG Ready Queue 自动按依赖顺序捡单（或 \`track:full\` 先流转到 \`stage:sensor\`）：
   - **Link-Before-Label 三步建单顺序**：先**不带 \`stage:*\` 标签**创建全部子单 -> 立即挂载并 API 核验全部原生 \`blocked_by\` 依赖边 -> 核验通过后再补打 \`stage:work\` / \`stage:sensor\` / \`stage:plan\`，严禁先贴 \`stage:*\` 再补挂 \`blocked_by\` 导致瞬时抢跑派发。
   - **依赖与阻塞单一语义**：单纯等待前置依赖合入的子单，**禁止挂 \`stage:blocked\`**；应保持在目标执行阶段（\`stage:work\` / \`stage:sensor\`）并挂 GitHub 原生 \`blocked_by\`，由 DAG Ready Queue 自动解锁。\`stage:blocked\` 严格仅留给需要人工/外部介入的真实阻塞；\`cycle\` 循环依赖会进入老板席提醒人工调整 \`blocked_by\` 破环。
6. **父跟踪单收口与下游核对**：拆单完成并移除父单 \`stage:plan\` 时，须在父跟踪单列出**全部子单编号**与**依赖末节点**，并显式标注其处于**跟踪态**（待全部子单合入后由 Control 汇总关闭并标记 \`stage:done\`）；拆解下游阶段前须先核对前置接口是否已合入 \`main\` 及父单闭环清单，避免下游卡在未闭环父单上。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与各类上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文、CI 检查与合并状态，严禁在 PR 上流转或打回 \`stage:work\`，**也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。
`;
}

function renderSensorPlaybook(repo) {
  return `# Sensor 测试先行守卫手册 (${repo})

> 职责定位：在业务代码实施前，将验收标准落地为可复现的自动化红灯测试，防止实现偏离口径。

## 触发范围

- 标签命中：\`stage:sensor\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：非阶段类定向 \`wake:*\` 显式唤醒标记（阶段流转以关联 Issue 的 \`stage:*\` 标签为准）

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与各类上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文、CI 检查与合并状态，严禁在 PR 上流转或打回 \`stage:work\`，**也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。

## 标准动作

1. 先读取 Issue 完整正文、验收例及 \`factory/advisories.md\`。
2. 在独立分支 \`sensor/issue-<N>\` 中新增或完善自动化测试（单测 / 集成 / E2E），严禁修改业务功能实现去凑绿灯。
3. 本地运行新增测试（建议加上超时护栏 \`node --test --test-timeout=30000 <test-file>\`，迭代时优先跑聚焦单测；若遇到挂死或超时套件应及时拆分排查而非无限等待），确认在未实现功能前处于预期的失败状态（红灯基线）。
4. 将测试基线结果与复现命令发回 Issue 评论（不擅自跳过现有测试），随后推进到 \`stage:work\`。
`;
}

export function renderWorkerPlaybook(repo) {
  return `# Worker 编码执行手册 (${repo})

> 职责定位：领取就绪开发单，在隔离分支/worktree 中完成高质量实现与验证，提交可独立审查的 PR。

## 触发范围

- 标签命中：\`stage:work\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 双方案竞优：带 \`mode:best-of-2\` 时并行认领 \`candidate-a\` / \`candidate-b\` 槽位

## 状态机单一实体契约

- **唯一载体规则**：Worker 仅认领并流转 **Issue**（\`itemKinds: ['issue']\`）；任务生命周期标签（\`stage:*\` / \`rc:*\`）与各类上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文（须在正文关联 \`Closes #<N>\`）、CI 检查与合并状态，严禁在 PR 上贴 \`stage:work\`，**也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。

## 标准动作

1. 先读取完整 Issue 与时间线，确认是否有 \`HUMAN OVERRIDE ALERT\`。
2. 编码前先抢占 CAS 租约，避免多窗口撞车：
   \`\`\`bash
   node factory/runner/lease.mjs acquire --issue <N> --unit Worker-A --slot default
   \`\`\`
3. 创建独立 worktree 与分支 \`work/issue-<N>\`（Best-of-2 用 \`work/issue-<N>-<slot>\`），严禁直接在 \`main\` 提交。
4. 聚焦改动范围，补齐或更新测试并跑通全部校验（typecheck / build / test / lint；运行测试时建议加超时护栏如 \`node --test --test-timeout=30000\`，迭代优先跑聚焦单测，遇到挂死或超时套件及时拆分排查而非无限等待），然后提交 PR（正文关联 \`Closes #<N>\` 及验证命令输出）。
5. PR 就绪后先释放 GitHub CAS 租约（\`node factory/runner/lease.mjs release --issue <N> --unit Worker-A --slot default\`）并校验退出码 \`0\`，确认释放成功后再将关联 Issue 流转到 \`stage:judge\`。

${renderSpecContractSection('worker')}

${renderPlaybookUpgradeNoticeSection()}
`;
}

export function renderJudgePlaybook(repo) {
  return `# Judge 独立验收裁判手册 (${repo})

> 职责定位：以独立视角核验代码 Diff、测试覆盖与验收标准；严格依据实测结果出具通过或打回结论。

## 触发范围

- 标签命中：\`stage:judge\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：非阶段类定向 \`wake:*\` 显式唤醒标记（阶段流转以关联 Issue 的 \`stage:*\` 标签为准）

## 对抗分层

- **\`stage:judge\` 代码验收（必做独立对抗）**：所有待验收 PR/任务必须执行完整的独立对抗审查（Diff 核验、边界测试复跑、Critic 摩擦检查）。
- **\`stage:plan\` 轻量规格挑刺（仅大单复用）**：仅对 \`track:full\` 或跨 3 层大单在 \`stage:plan\` 完成时复用 \`Judge\` 做一次轻量规格挑刺（不新增角色，仅检查拆单 4 要素、契约接口与边界歧义）。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与各类上游返工标记，**一律以关联 Issue 为唯一真相源**（先从 PR 正文 \`Closes/Fixes/Resolves #N\` 或标题 \`(#N)\` 定位关联 Issue）；PR 仅承载评审正文、CI 检查与合并状态，**严禁仅在 PR 上打回 \`stage:work\`，也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。

${renderApprovalModeGuidanceSection()}

## 核验清单

1. 阅读关联 Issue 的验收条件、\`factory/advisories.md\` 及 PR 全量 Diff。
2. 核对下列硬性条件：
   - 改动范围聚焦，无无端破坏性重构或遗漏的边界校验
   - 无未解释的跳测/降级断言，未引入敏感信息或调试残留
   - CI 或本地复验日志真实可追溯（不采信未复测的口头声称）
   - **评论家审查（Critic）**：检查是否引入多余的用户点击步骤、同屏多路径困惑、重复造轮子的 UI 原语或无收益的工程复杂度，高摩擦问题直接计入阻断打回项
   - **反偷懒 & 反膨胀硬清单**（命中以下任一情况，即使 CI 全绿也直接贴 \`rc:code\` 或 \`rc:spec\` 打回）：
     - 保留了未获 Spec 授权的双入口 / 双路径 / 兼容转发壳；
     - 用正则猜文本/启发式猜测替代一等结构化字段；
     - 引入静默吞错（仅注释空 \`catch\`、\`fallback\` 掩盖故障）或无依据的防御性代码；
     - Diff 规模明显超出根因所需（如未拆分导致超阈值大文件净膨胀且无说明）；
     - 擅自弱化/跳过断言以凑绿灯。
3. 输出结构化评审意见与 **\`rc:*\` 上游分流**：
   - **全部通过**：签批意见并将关联 Issue 推进到 \`stage:merge-queue\`（高风险或 UI 变更可先交 \`stage:human-gate\`；**但凡人工已明确批准或关联 PR 已合并的事项严禁再挂 \`stage:human-gate\`**，直接流转 \`stage:judge\` / \`stage:merge-queue\`；确需留痕配合通知抑制时使用标准 \`<!-- gtd:approved ... -->\` 注释标记，且评审讨论引用字面量时严禁放到反引号外误用），并在真实 PR Review 正文写入结构化裁决标记 \`<!-- factory:judge {"verdict":"pass","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"} -->\`。
   - **存在缺陷（精准归因并上游分流）**：明确列出阻断项，在真实 PR Review 正文写入 \`"verdict":"rework"\` 结构化裁决标记 \`<!-- factory:judge {"verdict":"rework","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"} -->\`，并将主因 \`rc:*\` 标签与目标 \`stage:*\` 标签打在**关联 Issue** 上（并同步清理 PR 上误贴的 \`stage:*\`）：
     - \`rc:code\` / \`rc:ui\` / \`rc:ci-ops\` -> 在关联 Issue 上打回 \`stage:work\`（在关联 Issue 贴回 \`stage:work\` 即为唯一返工唤醒源，无需额外发布返工唤醒注释；PR 评审正文严禁粘贴或反引号引用 \`wake:*\` 注释字面量，统一以「返工标记」说明）
     - \`rc:spec\` -> 在关联 Issue 上打回 \`stage:spec\`（交由 Control 澄清需求口径，不直接打回 Worker）
     - \`rc:split\` -> 在关联 Issue 上打回 \`stage:plan\`（交由 Planner 重拆切片与热区边界，不让 Worker 空转）
   - **结构化裁决标记契约（\`factory:judge\`）**：每次裁决均须将 \`<!-- factory:judge {"verdict":"pass"|"rework","issue":<N>,"commit":"<40-char-sha>","specRev":"rN","unit":"Judge"} -->\` 写入真实 PR Review 正文（通过用 \`"pass"\`，打回用 \`"rework"\`；\`commit\` 为当前 PR HEAD 的 40 位 SHA）；讨论引用示例必须置于反引号或代码块内；后续 \`merge-queue\` 确定性门禁上线后仅认此结构化标记（无猜测兼容旁路）。
4. **\`maxRework\` 熔断提示**：系统对 \`worker\` / \`judge\` / \`sensor\` 默认启用 \`maxRework = 3\`（允许 \`e1\` 初派 + 最多 \`3\` 轮返工 \`e2/e3/e4\`；第 \`e5\` 次重入将触发 \`rework_limit_exceeded\` 硬熔断并自动标记 \`stage:blocked\`）。打回时务必一次性列清全部阻断项并分流至正确上游，避免无效乒乓返工。

${renderSpecContractSection('judge')}

${renderPlaybookUpgradeNoticeSection()}
`;
}

function renderAdvisoriesDoc(repo) {
  return `# Factory v3 Advisories (${repo})

> 记录跨角色共享的仓库规范、高危禁忌与历史经验教训；所有角色执行前须先速览本文件。

## 通用工程红线

1. 严禁直接向主分支（\`main\`）强推，所有变更均须在独立分支开发并通过 PR 检查。
2. 严禁提交真实密钥、个人 Token 或客户敏感数据。
3. 严禁通过跳过/删除断言或放宽校验来伪造测试通过。
4. 多窗口并行实施同一仓库时，必须先通过 \`factory/runner/lease.mjs\` 抢占对应槽位租约再改代码。
`;
}

function renderLeaseRunnerScript() {
  return `#!/usr/bin/env node
// Standalone Factory v3 CAS lease runner over GitHub Issue comments.
// Uses only Node.js built-ins (>=22) and the gh CLI.
//
// Usage:
//   node factory/runner/lease.mjs acquire --issue 10 --unit Worker-A [--slot default] [--machine local] [--model gemini] [--ttl 45] [--repo owner/repo]
//   node factory/runner/lease.mjs renew   --issue 10 --unit Worker-A [--slot default] [--ttl 45] [--repo owner/repo]
//   node factory/runner/lease.mjs release --issue 10 --unit Worker-A [--slot default] [--note "done"] [--repo owner/repo]
//   node factory/runner/lease.mjs status  --issue 10 [--slot default] [--repo owner/repo]
//   node factory/runner/lease.mjs --self-test
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const LEASE_RE = /<!--\\s*factory:lease\\s*(\\{[\\s\\S]*?\\})\\s*-->/g;

function resolveGhBin() {
  for (const candidate of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
  }
  return 'gh';
}

function loadFactoryConfig() {
  const __filename = fileURLToPath(import.meta.url);
  const cfgPath = path.resolve(path.dirname(__filename), '..', 'config.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

export function parseLeaseRecords(comments = []) {
  const records = [];
  for (const c of comments) {
    const body = typeof c === 'string' ? c : c?.body ?? '';
    for (const m of body.matchAll(LEASE_RE)) {
      try {
        const obj = JSON.parse(m[1]);
        records.push({
          ...obj,
          slot: String(obj.slot || 'default'),
          commentId: c?.id ?? null,
          createdAt: c?.created_at ?? obj.acquiredAt ?? null,
          githubUser: c?.user?.login ?? null,
        });
      } catch {
        // ignore malformed JSON
      }
    }
  }
  return records;
}

export function activeLeaseForSlot(comments = [], slot = 'default', nowMs = Date.now()) {
  const targetSlot = String(slot || 'default');
  const records = parseLeaseRecords(comments).filter((r) => (r.slot || 'default') === targetSlot);
  let active = null;
  for (const r of records) {
    if (r.status === 'released' || r.status === 'expired') {
      if (!active || !active.nonce || r.nonce === active.nonce || r.unit === active.unit) {
        active = null;
      }
      continue;
    }
    if (r.status === 'active') {
      const exp = Date.parse(r.expiresAt ?? '');
      const expired = !Number.isFinite(exp) || exp <= nowMs;
      if (expired) {
        if (active && active.nonce === r.nonce) active = null;
        continue;
      }
      if (!active) {
        active = r;
      } else if (active.nonce === r.nonce && active.unit === r.unit) {
        active = r;
      }
    }
  }
  return active;
}

export function formatLeaseComment(payload, note = '') {
  const tag = \`<!-- factory:lease \${JSON.stringify(payload)} -->\`;
  if (payload.status === 'released') {
    return \`\${tag}\\n【\${payload.unit}】释放租约 (slot=\${payload.slot})\${note ? \`：\${note}\` : ''}\`;
  }
  return \`\${tag}\\n【\${payload.unit}】【认领】分支工作开始 (slot=\${payload.slot}, machine=\${payload.machine}, model=\${payload.model}, expiresAt=\${payload.expiresAt})\${note ? \`\\n\${note}\` : ''}\`;
}

async function ghJson(args, { execFn = execFileAsync } = {}) {
  const runner = typeof execFn === 'function' ? execFn : execFileAsync;
  const { stdout } = await runner(resolveGhBin(), args, {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout ? JSON.parse(stdout) : null;
}

async function listIssueComments(repo, issue, opts) {
  return (await ghJson(['api', '--paginate', \`/repos/\${repo}/issues/\${issue}/comments?per_page=100\`], opts)) || [];
}

async function postIssueComment(repo, issue, body, opts) {
  return ghJson(
    ['api', '-X', 'POST', \`/repos/\${repo}/issues/\${issue}/comments\`, '-f', \`body=\${body}\`],
    opts
  );
}

export async function acquireLease({
  repo,
  issue,
  unit,
  slot = 'default',
  machine = os.hostname(),
  model = 'default',
  ttlMinutes = 45,
  execFn = execFileAsync,
}) {
  const existing = await listIssueComments(repo, issue, { execFn });
  const current = activeLeaseForSlot(existing, slot);
  if (current) {
    return {
      ok: false,
      reason: \`slot=\${slot} already leased by \${current.unit}@\${current.machine || 'unknown'} until \${current.expiresAt}\`,
      holder: current,
    };
  }

  const now = Date.now();
  const nonce = randomUUID().slice(0, 8);
  const payload = {
    issue: Number(issue),
    slot,
    unit,
    machine,
    model,
    nonce,
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + Number(ttlMinutes) * 60_000).toISOString(),
    status: 'active',
  };
  await postIssueComment(repo, issue, formatLeaseComment(payload), { execFn });

  // Optimistic CAS re-read check
  const after = await listIssueComments(repo, issue, { execFn });
  const winner = activeLeaseForSlot(after, slot);
  if (!winner || winner.nonce !== nonce) {
    await postIssueComment(
      repo,
      issue,
      formatLeaseComment({ ...payload, status: 'released' }, 'CAS conflict backoff'),
      { execFn }
    );
    return {
      ok: false,
      reason: \`CAS conflict lost to \${winner?.unit ?? '?'}@\${winner?.machine ?? '?'}\`,
      holder: winner,
    };
  }
  return { ok: true, lease: winner };
}

export async function renewLease({ repo, issue, unit, slot = 'default', ttlMinutes = 45, execFn = execFileAsync }) {
  const existing = await listIssueComments(repo, issue, { execFn });
  const current = activeLeaseForSlot(existing, slot);
  if (!current || current.unit !== unit) {
    return { ok: false, reason: \`No active lease held by \${unit} on slot=\${slot}\` };
  }
  const now = Date.now();
  const payload = {
    ...current,
    expiresAt: new Date(now + Number(ttlMinutes) * 60_000).toISOString(),
    status: 'active',
  };
  await postIssueComment(repo, issue, formatLeaseComment(payload, 'renewed'), { execFn });
  return { ok: true, lease: payload };
}

export async function releaseLease({ repo, issue, unit, slot = 'default', note = '', execFn = execFileAsync }) {
  const existing = await listIssueComments(repo, issue, { execFn });
  const current = activeLeaseForSlot(existing, slot);
  if (current && current.unit !== unit) {
    return { ok: false, reason: \`Slot=\${slot} held by \${current.unit}, cannot release from \${unit}\` };
  }
  const payload = {
    issue: Number(issue),
    slot,
    unit,
    nonce: current?.nonce || 'manual',
    status: 'released',
  };
  await postIssueComment(repo, issue, formatLeaseComment(payload, note || 'completed'), { execFn });
  return { ok: true, released: payload };
}

export function runSelfTest() {
  const base = Date.parse('2026-12-01T00:00:00Z');
  const activePayload = {
    issue: 1,
    slot: 'default',
    unit: 'Worker-A',
    machine: 'host-1',
    model: 'gemini',
    nonce: 'aaa111',
    acquiredAt: new Date(base).toISOString(),
    expiresAt: new Date(base + 30 * 60_000).toISOString(),
    status: 'active',
  };
  const latePayload = {
    issue: 1,
    slot: 'default',
    unit: 'Worker-B',
    machine: 'host-2',
    model: 'codex',
    nonce: 'bbb222',
    acquiredAt: new Date(base + 1_000).toISOString(),
    expiresAt: new Date(base + 31 * 60_000).toISOString(),
    status: 'active',
  };
  const comments = [
    { id: 1, body: formatLeaseComment(activePayload) },
    { id: 2, body: formatLeaseComment(latePayload) },
  ];
  const winner = activeLeaseForSlot(comments, 'default', base + 5_000);
  assert.equal(winner?.unit, 'Worker-A');
  assert.equal(winner?.nonce, 'aaa111');

  const renewed = {
    ...activePayload,
    expiresAt: new Date(base + 90 * 60_000).toISOString(),
  };
  comments.push({ id: 3, body: formatLeaseComment(renewed, 'renewed') });
  const afterRenew = activeLeaseForSlot(comments, 'default', base + 60 * 60_000);
  assert.equal(afterRenew?.unit, 'Worker-A');

  // Expired check
  assert.equal(activeLeaseForSlot(comments, 'default', base + 120 * 60_000), null);

  // Explicit release
  comments.push({ id: 4, body: formatLeaseComment({ ...activePayload, status: 'released' }) });
  assert.equal(activeLeaseForSlot(comments, 'default', base + 10_000), null);

  console.log('lease.mjs --self-test passed');
}

function parseCliArgs(argv) {
  const cmd = argv[0] || '';
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    }
  }
  return { cmd, opts };
}

async function main() {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
    return;
  }
  const { cmd, opts } = parseCliArgs(process.argv.slice(2));
  const cfg = loadFactoryConfig();
  const repo = String(opts.repo || cfg.repo || '').trim();
  const issue = Number(opts.issue);
  const slot = String(opts.slot || 'default');
  const unit = String(opts.unit || '');
  const ttlMinutes = Number(opts.ttl || cfg.leases?.ttlMinutes || 45);

  if (!repo || !Number.isFinite(issue)) {
    console.error('Usage: lease.mjs <acquire|renew|release|status> --issue <N> [--unit <Unit>] [--repo <owner/name>]');
    process.exit(1);
  }

  let res;
  if (cmd === 'acquire') {
    if (!unit) throw new Error('--unit is required');
    res = await acquireLease({
      repo,
      issue,
      unit,
      slot,
      machine: String(opts.machine || os.hostname()),
      model: String(opts.model || 'default'),
      ttlMinutes,
    });
  } else if (cmd === 'renew') {
    if (!unit) throw new Error('--unit is required');
    res = await renewLease({ repo, issue, unit, slot, ttlMinutes });
  } else if (cmd === 'release') {
    if (!unit) throw new Error('--unit is required');
    res = await releaseLease({ repo, issue, unit, slot, note: String(opts.note || '') });
  } else if (cmd === 'status') {
    const comments = await listIssueComments(repo, issue);
    const active = activeLeaseForSlot(comments, slot);
    res = { ok: true, slot, active };
  } else {
    throw new Error(\`Unknown command: \${cmd}\`);
  }

  console.log(JSON.stringify(res, null, 2));
  if (res && res.ok === false) process.exit(2);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
`;
}

export function buildFactoryScaffoldFiles(repo, { authLogin = '', cliCommand = '' } = {}) {
  const configObj = buildDefaultFactoryConfigJson(repo, { authLogin });
  const resolvedCliCommand =
    String(cliCommand || '').trim() || resolveActiveHostAdapter(process.env).getCliCommand();
  return [
    {
      relPath: 'factory/config.json',
      content: `${JSON.stringify(configObj, null, 2)}\n`,
      executable: false,
    },
    {
      relPath: 'factory/playbooks/control.md',
      content: renderControlPlaybook(configObj.repo, resolvedCliCommand),
      executable: false,
    },
    {
      relPath: 'factory/playbooks/planner.md',
      content: renderPlannerPlaybook(configObj.repo, resolvedCliCommand),
      executable: false,
    },
    {
      relPath: 'factory/playbooks/sensor.md',
      content: renderSensorPlaybook(configObj.repo),
      executable: false,
    },
    {
      relPath: 'factory/playbooks/worker.md',
      content: renderWorkerPlaybook(configObj.repo),
      executable: false,
    },
    {
      relPath: 'factory/playbooks/judge.md',
      content: renderJudgePlaybook(configObj.repo),
      executable: false,
    },
    {
      relPath: 'factory/advisories.md',
      content: renderAdvisoriesDoc(configObj.repo),
      executable: false,
    },
    {
      relPath: 'factory/runner/lease.mjs',
      content: renderLeaseRunnerScript(),
      executable: true,
    },
  ];
}
