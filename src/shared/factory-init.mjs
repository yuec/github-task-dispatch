import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeConfig, normalizeRepoSlug, saveConfig, upsertRepo, upsertSubscription,
} from './config.mjs';
import {
  collectDesiredLabelsForRepo, parseFactoryConfigToSubscriptions, STANDARD_FACTORY_LABELS,
} from './factory-protocol.mjs';
import { renderPlaybookUpgradeNoticeSection, renderSpecContractSection } from './factory-spec-contract.mjs';
import {
  ensureRepoGithubProject, importRepoItemsToProject, MISSING_PROJECT_SCOPE_HINT, redactSensitiveText,
} from './github-projects.mjs';
import { resolveScopedGithubAccountStrict } from './github-accounts.mjs';
import { listRepoLabels, runGh } from './github-sync.mjs';
import { resolveActiveHostAdapter } from './hosts/index.mjs';
import { importFactoryConfig } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export { STANDARD_FACTORY_LABELS };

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

export function buildPresetSubscriptions(
  repo,
  preset,
  { localPath = '', authLogin = '', existingSubscriptions = [] } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const repoSlugKey = slug.replace('/', '__');
  const existingForRepo = (Array.isArray(existingSubscriptions) ? existingSubscriptions : []).filter(
    (s) => s.repo === slug
  );

  if (preset === 'simple') {
    const coderId = `sub:${repoSlugKey}:coder`;
    const prevCoder =
      existingForRepo.find((s) => s.id === coderId) ||
      existingForRepo.find((s) => s.unit === 'Coder') ||
      null;

    const reviewerId = `sub:${repoSlugKey}:reviewer`;
    const prevReviewer =
      existingForRepo.find((s) => s.id === reviewerId) ||
      existingForRepo.find((s) => s.unit === 'Reviewer') ||
      null;

    return [
      {
        id: coderId,
        repo: slug,
        name: 'Coder',
        description:
          '研发编码助手：自动承接仓库中所有开放 Issue，无需贴标签，来活自动新开独立窗口编码并提 PR。',
        unit: 'Coder',
        role: 'worker',
        enabled: true,
        routeMode: prevCoder?.conversationId ? prevCoder.routeMode || 'per-role' : 'ephemeral',
        conversationId: prevCoder?.conversationId || '',
        maxConcurrent: prevCoder?.maxConcurrent || 1,
        model: prevCoder?.model || 'inherit',
        fallbackModels: prevCoder?.fallbackModels?.length ? prevCoder.fallbackModels : ['flash'],
        playbookPath: '',
        promptTemplate: prevCoder?.promptTemplate || '',
        cooldownSec: 20,
        rules: {
          itemKinds: ['issue'],
          matchAllOpen: true,
          allLabels: [],
          anyLabels: [],
          excludeLabels: ['blocked', 'wontfix', '叫停'],
          wakeAgentIds: ['coder', 'worker'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: ['candidate-a', 'candidate-b'],
        },
        poolMembers: [],
      },
      {
        id: reviewerId,
        repo: slug,
        name: 'Reviewer',
        description:
          '代码审查助手：自动审查仓库中所有开放 PR，核验变更逻辑、边界与测试，来活自动新开窗口输出评审结论。',
        unit: 'Reviewer',
        role: 'judge',
        enabled: true,
        routeMode: prevReviewer?.conversationId ? prevReviewer.routeMode || 'per-role' : 'ephemeral',
        conversationId: prevReviewer?.conversationId || '',
        maxConcurrent: prevReviewer?.maxConcurrent || 1,
        model: prevReviewer?.model || 'pro',
        fallbackModels: prevReviewer?.fallbackModels?.length ? prevReviewer.fallbackModels : ['flash'],
        playbookPath: '',
        promptTemplate: prevReviewer?.promptTemplate || '',
        cooldownSec: 20,
        rules: {
          itemKinds: ['pr'],
          matchAllOpen: true,
          allLabels: [],
          anyLabels: [],
          excludeLabels: ['blocked', 'wip', '叫停'],
          wakeAgentIds: ['reviewer', 'judge'],
          watchMentions: [],
          allowSelfWakeMarkers: true,
          respectLeases: false,
          bestOf2Enabled: false,
          bestOf2Slots: ['candidate-a', 'candidate-b'],
        },
        poolMembers: [],
      },
    ];
  }

  if (preset === 'factory-v3') {
    const factoryJson = buildDefaultFactoryConfigJson(slug, { authLogin });
    return parseFactoryConfigToSubscriptions(factoryJson, {
      repo: slug,
      localPath,
      existingSubscriptions,
    }).subscriptions;
  }

  throw new Error(`Unknown preset "${preset}". Valid presets: simple, factory-v3`);
}

export function applyRepoPreset(
  cfg,
  {
    repo,
    preset = 'simple',
    localPath = '',
    authLogin = '',
    replaceExisting = false,
    configPath,
  } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }

  let nextCfg = normalizeConfig(cfg);
  const existingRepo = nextCfg.repos.find((r) => r.repo === slug);
  const resolvedLocalPath = String(localPath || existingRepo?.localPath || '').trim();

  nextCfg = upsertRepo(nextCfg, {
    repo: slug,
    localPath: resolvedLocalPath,
    ...(existingRepo ? {} : { enabled: true }),
  }).config;

  if (replaceExisting) {
    nextCfg = {
      ...nextCfg,
      subscriptions: nextCfg.subscriptions.filter((s) => s.repo !== slug),
    };
  }

  const subscriptions = buildPresetSubscriptions(slug, preset, {
    localPath: resolvedLocalPath,
    authLogin,
    existingSubscriptions: nextCfg.subscriptions,
  });

  for (const sub of subscriptions) {
    nextCfg = upsertSubscription(nextCfg, sub).config;
  }

  const savedCfg = saveConfig(nextCfg, configPath);
  const savedRepo = savedCfg.repos.find((r) => r.repo === slug);
  return {
    preset,
    repo: savedRepo,
    subscriptions,
    config: savedCfg,
  };
}

export function renderControlPlaybook(repo, cliCommand) {
  return `# Control 总控角色手册 (${repo})

> 职责定位：维护需求口径、协调跨角色阻塞、审核高风险人工卡点，并把关合并队列。默认不直接修改业务实现代码。

## 触发范围

- 标签命中：\`stage:spec\` / \`stage:human-gate\` / \`stage:blocked\` / \`stage:merge-queue\`
- 显式唤醒：\`<!-- wake:control:... -->\`

## 准入与拆单阈值

- **\`track:fast\` 直派**：单目标、\`<= 5\` 个核心源码文件且不跨 3 层（不涉及权限或不可逆变更），可补充验收标准后直接推进到 \`stage:work\` 交由 DAG Ready Queue 自动捡单。
- **强制拆单**：跨 3 层（协议/密钥 + 引擎 + UI）、涉及 \`> 8\` 个源码文件或涉及权限/不可逆变更，强制先转入 \`stage:plan\` 交由 Planner 拆单，禁止直接放行 \`track:fast\`。

## 依赖与阻塞单一语义

- **纯等待前置依赖（禁止挂 \`stage:blocked\`）**：单纯等待前置依赖合入的子单，**禁止挂 \`stage:blocked\`**；应保持在目标执行阶段（\`stage:work\` / \`stage:sensor\`）并挂 GitHub 原生 \`blocked_by\`，由 DAG Ready Queue 自动解锁。
- **人工拍板后立即摘除 \`stage:blocked\`**：一旦人类拍板“按前置顺序等待”，Control 须立即摘除 \`stage:blocked\`，保持目标阶段 + 原生 \`blocked_by\`。
- **真实阻塞与 \`cycle\` 破环**：\`stage:blocked\` 严格仅留给需要人工/外部介入的真实阻塞；\`cycle\` 循环依赖会进入老板席提醒人工调整 \`blocked_by\` 破环。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与 \`<!-- wake:worker:... -->\` / \`<!-- wake:planner:... -->\` 等上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文、CI 检查与合并状态，严禁仅在 PR 上打回 \`stage:work\`。
- **PR 错贴告警处置**：若收到引擎发出的 PR 错贴 \`stage:work\` / \`wake:worker\` 告警（\`pr_misplaced_work\`），须将 \`stage:work\` 与返工标记移至关联 Issue，并移除 PR 上的 \`stage:work\`。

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
   - \`stage:human-gate\`：处理完人工审批拍板（含方案审批、合并放行或非合并类拍板）后，**必须立即在 GitHub 摘除 \`stage:human-gate\` 并流转至下一阶段（\`stage:plan\` / \`stage:work\` / \`stage:merge-queue\` / \`stage:done\`）**，严禁处理完毕后仍残留 \`stage:human-gate\`。
   - \`stage:merge-queue\`：核验 CI 与 Judge 意见均绿灯后，推进合入并标记 \`stage:done\`。

${renderSpecContractSection('control')}

${renderPlaybookUpgradeNoticeSection()}
`;
}

function renderPlannerPlaybook(repo, cliCommand) {
  return `# Planner 需求拆分角色手册 (${repo})

> 职责定位：将复杂需求拆解为边界清晰、可独立验证的实施切片，补齐优先级与验收标准。

## 触发范围

- 标签命中：\`stage:plan\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：\`<!-- wake:planner:... -->\`

## 准入与拆单阈值

- **\`track:fast\` 直派**：单目标、\`<= 5\` 个核心源码文件且不跨 3 层（不涉及权限或不可逆变更），可不拆单直接推进到 \`stage:work\`。
- **强制拆单**：跨 3 层（协议/密钥 + 引擎 + UI）、涉及 \`> 8\` 个源码文件或涉及权限/不可逆变更，强制在 \`stage:plan\` 按 Vertical Slicing + Contract-First 拆成 2-3 张可独立落地的子单，并用 GitHub 原生 \`blocked_by\` 串联。

## 标准动作

1. 执行 \`${cliCommand} task read --repo "${repo}" --number <N> --refresh\` 阅读原始需求与设计文档。
2. 明确本切片修改边界（避免多人改同一热区文件）、数据库或接口契约影响以及回滚风险。
3. **对抗分层（Challenger + Judge 轻量规格挑刺）**：对 \`track:full\`、跨 3 层大单或拆单数 >= 2 的需求，定稿前先拉只读 Challenger 子代理从需求口径歧义、迁移/并发扩散风险、反向边界用例、过度设计或多余交互步骤四个视角挑刺；并在 \`stage:plan\` 完成时复用 \`Judge\` 做一次轻量规格挑刺（不新增角色），将取舍结论记入方案后再流转。
4. 为拆出的每张子单固化 **4 要素** 与基础标签：
   - **热区文件清单**：明确本子单允许改动的文件边界与不碰的共享模块
   - **Non-Goals**：显式声明本期不做项，防止范围蔓延
   - **可独立验收闭环**：含优先级标签（\`P0\` / \`P1\` / \`P2\` / \`P3\`）、通道标签（\`track:fast\` 或 \`track:full\`）及正向/反向/边界验收例（至少各 1 条）
   - **\`blocked_by\`**：若子单之间存在代码或契约先后关系，使用 GitHub 原生 \`blocked_by\`（\`gh issue edit <子单号> --add-blocked-by <前置单号>\`）建立依赖边（严禁在正文自造 HTML 依赖注释；无前置依赖时显式标注 \`blocked_by: 无\`）
5. 对已拆清、无高风险歧义的子单直接打 \`stage:work\` 交由 DAG Ready Queue 自动按依赖顺序捡单（或 \`track:full\` 先流转到 \`stage:sensor\`）。
   - **依赖与阻塞单一语义**：单纯等待前置依赖合入的子单，**禁止挂 \`stage:blocked\`**；应保持在目标执行阶段（\`stage:work\` / \`stage:sensor\`）并挂 GitHub 原生 \`blocked_by\`，由 DAG Ready Queue 自动解锁。\`stage:blocked\` 严格仅留给需要人工/外部介入的真实阻塞；\`cycle\` 循环依赖会进入老板席提醒人工调整 \`blocked_by\` 破环。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与 \`<!-- wake:worker:... -->\` / \`<!-- wake:planner:... -->\` 等上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文、CI 检查与合并状态，严禁在 PR 上流转或打回 \`stage:work\`。
`;
}

function renderSensorPlaybook(repo) {
  return `# Sensor 测试先行守卫手册 (${repo})

> 职责定位：在业务代码实施前，将验收标准落地为可复现的自动化红灯测试，防止实现偏离口径。

## 触发范围

- 标签命中：\`stage:sensor\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：\`<!-- wake:sensor:... -->\`

## 标准动作

1. 先读取 Issue 完整正文、验收例及 \`factory/advisories.md\`。
2. 在独立分支 \`sensor/issue-<N>\` 中新增或完善自动化测试（单测 / 集成 / E2E），严禁修改业务功能实现去凑绿灯。
3. 本地运行新增测试，确认在未实现功能前处于预期的失败状态（红灯基线）。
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

- **唯一载体规则**：Worker 仅认领并流转 **Issue**（\`itemKinds: ['issue']\`）；任务生命周期标签（\`stage:*\` / \`rc:*\`）与 \`<!-- wake:worker:... -->\` / \`<!-- wake:planner:... -->\` 等上游返工标记，**一律以关联 Issue 为唯一真相源**；PR 仅承载评审正文（须在正文关联 \`Closes #<N>\`）、CI 检查与合并状态，严禁在 PR 上贴 \`stage:work\`。

## 标准动作

1. 先读取完整 Issue 与时间线，确认是否有 \`HUMAN OVERRIDE ALERT\`。
2. 编码前先抢占 CAS 租约，避免多窗口撞车：
   \`\`\`bash
   node factory/runner/lease.mjs acquire --issue <N> --unit Worker-A --slot default
   \`\`\`
3. 创建独立 worktree 与分支 \`work/issue-<N>\`（Best-of-2 用 \`work/issue-<N>-<slot>\`），严禁直接在 \`main\` 提交。
4. 聚焦改动范围，补齐或更新测试并跑通全部校验（typecheck / build / test / lint），然后提交 PR（正文关联 \`Closes #<N>\` 及验证命令输出）。
5. PR 就绪后将关联 Issue 流转到 \`stage:judge\` 并释放本地租约（\`node factory/runner/lease.mjs release --issue <N> --unit Worker-A --slot default\`）。

${renderSpecContractSection('worker')}

${renderPlaybookUpgradeNoticeSection()}
`;
}

export function renderJudgePlaybook(repo) {
  return `# Judge 独立验收裁判手册 (${repo})

> 职责定位：以独立视角核验代码 Diff、测试覆盖与验收标准；严格依据实测结果出具通过或打回结论。

## 触发范围

- 标签命中：\`stage:judge\`（且未标记 \`stage:blocked\` / \`叫停\`）
- 显式唤醒：\`<!-- wake:judge:... -->\`

## 对抗分层

- **\`stage:judge\` 代码验收（必做独立对抗）**：所有待验收 PR/任务必须执行完整的独立对抗审查（Diff 核验、边界测试复跑、Critic 摩擦检查）。
- **\`stage:plan\` 轻量规格挑刺（仅大单复用）**：仅对 \`track:full\` 或跨 3 层大单在 \`stage:plan\` 完成时复用 \`Judge\` 做一次轻量规格挑刺（不新增角色，仅检查拆单 4 要素、契约接口与边界歧义）。

## 状态机单一实体契约

- **唯一载体规则**：任务生命周期标签（\`stage:*\` / \`rc:*\`）与 \`<!-- wake:worker:... -->\` / \`<!-- wake:planner:... -->\` 等上游返工标记，**一律以关联 Issue 为唯一真相源**（先从 PR 正文 \`Closes/Fixes/Resolves #N\` 或标题 \`(#N)\` 定位关联 Issue）；PR 仅承载评审正文、CI 检查与合并状态，**严禁仅在 PR 上打回 \`stage:work\`，也禁止在 PR 正文/评审/评论中粘贴或用反引号引用任何 \`wake:*\` 注释字面量（统一使用「返工标记」文字说明）**。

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
   - **全部通过**：签批意见并将关联 Issue 推进到 \`stage:merge-queue\`（高风险或 UI 变更可先交 \`stage:human-gate\`）。
   - **存在缺陷（精准归因并上游分流）**：明确列出阻断项，将主因 \`rc:*\` 标签、目标 \`stage:*\` 标签与唤醒注释打在**关联 Issue** 上（并同步清理 PR 上误贴的 \`stage:*\`）：
     - \`rc:code\` / \`rc:ui\` / \`rc:ci-ops\` -> 在关联 Issue 上打回 \`stage:work\`（在关联 Issue 评论附上 \`<!-- wake:worker:rework from=Judge -->\` 方便精确唤醒；PR 评审正文严禁粘贴或反引号引用 \`wake:*\` 注释字面量，统一以「返工标记」说明）
     - \`rc:spec\` -> 在关联 Issue 上打回 \`stage:spec\`（交由 Control 澄清需求口径，不直接打回 Worker）
     - \`rc:split\` -> 在关联 Issue 上打回 \`stage:plan\`（交由 Planner 重拆切片与热区边界，不让 Worker 空转）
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

export async function syncFactoryLabels(
  repo,
  { labels = STANDARD_FACTORY_LABELS, execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const list = Array.isArray(labels) ? labels : STANDARD_FACTORY_LABELS;
  const results = new Array(list.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < list.length) {
      const idx = nextIdx++;
      const label = list[idx];
      const args = [
        'label',
        'create',
        label.name,
        '--repo',
        slug,
        '--color',
        label.color,
        '--description',
        label.description,
        '--force',
      ];
      try {
        await runGh(args, { execFn, timeout: 15_000, ...ghOpts });
        results[idx] = { name: label.name, ok: true };
      } catch (err) {
        const msg = String(err?.stderr || err?.message || err || 'gh label create failed').trim();
        results[idx] = {
          name: label.name,
          ok: false,
          error: msg,
          ...(err?.code ? { code: err.code } : {}),
        };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(6, Math.max(1, list.length)) }, () => worker())
  );

  const syncedCount = results.filter((r) => r?.ok).length;
  const failedCount = results.length - syncedCount;
  return {
    total: results.length,
    syncedCount,
    failedCount,
    results,
  };
}

/**
 * Strictly additive GitHub label sync: fetches existing labels first and creates ONLY missing ones
 * without `--force`, preserving manual colors/descriptions and never deleting existing labels.
 */
export async function syncMissingRepoLabels(
  repo,
  { labels = [], dryRun = false, execFn = execFileAsync, ...ghOpts } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }
  const desired = collectDesiredLabelsForRepo({ extraLabels: labels });
  if (desired.length === 0) {
    return {
      repo: slug,
      dryRun: Boolean(dryRun),
      existingCount: 0,
      desiredCount: 0,
      skippedExisting: [],
      missingLabels: [],
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const existing = await listRepoLabels(slug, { execFn, ...ghOpts });
  const existingSet = new Set(existing.map((l) => l.name.toLowerCase()));
  const skippedExisting = [];
  const missingLabels = [];

  for (const label of desired) {
    if (existingSet.has(label.name.toLowerCase())) {
      skippedExisting.push(label.name);
    } else {
      missingLabels.push(label);
    }
  }

  if (dryRun || missingLabels.length === 0) {
    return {
      repo: slug,
      dryRun: Boolean(dryRun),
      existingCount: existing.length,
      desiredCount: desired.length,
      skippedExisting,
      missingLabels,
      created: [],
      failed: [],
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const results = new Array(missingLabels.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < missingLabels.length) {
      const idx = nextIdx++;
      const label = missingLabels[idx];
      const args = [
        'label',
        'create',
        label.name,
        '--repo',
        slug,
        '--color',
        label.color,
        '--description',
        label.description,
      ];
      try {
        await runGh(args, { execFn, timeout: 15_000, ...ghOpts });
        results[idx] = { name: label.name, ok: true, status: 'created' };
      } catch (err) {
        if (err?.code === 'github_account_auth_failed' || err?.code === 'GITHUB_ACCOUNT_NOT_FOUND') {
          throw err;
        }
        const msg = String(err?.stderr || err?.message || err || 'gh label create failed').trim();
        if (/already exists/i.test(msg)) {
          results[idx] = { name: label.name, ok: true, status: 'skipped_existing' };
        } else {
          results[idx] = { name: label.name, ok: false, status: 'failed', error: msg };
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(6, Math.max(1, missingLabels.length)) }, () => worker())
  );

  const created = [];
  const failed = [];
  for (const r of results) {
    if (!r) continue;
    if (r.status === 'created') {
      created.push(r.name);
    } else if (r.status === 'skipped_existing') {
      skippedExisting.push(r.name);
    } else if (!r.ok) {
      failed.push({ name: r.name, error: r.error || 'gh label create failed' });
    }
  }

  return {
    repo: slug,
    dryRun: false,
    existingCount: existing.length,
    desiredCount: desired.length,
    skippedExisting,
    missingLabels,
    created,
    failed,
    syncedCount: created.length,
    failedCount: failed.length,
    results,
  };
}

/**
 * Render an optional additive GitHub Actions workflow template for syncing Factory labels on push.
 */
export function renderFactoryLabelsSyncWorkflowYaml({
  factoryConfigPath = 'factory/config.json',
} = {}) {
  const cleanPath = String(factoryConfigPath || 'factory/config.json').trim() || 'factory/config.json';
  return `name: Sync Factory Workflow Labels

on:
  push:
    branches:
      - main
    paths:
      - '${cleanPath}'
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  sync-labels:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Create missing Factory labels (additive only)
        env:
          GH_TOKEN: \${{ github.token }}
          FACTORY_CONFIG_PATH: ${cleanPath}
        run: |
          node -e '
          const fs = require("node:fs");
          const { execFileSync } = require("node:child_process");
          const repo = process.env.GITHUB_REPOSITORY;
          const cfgPath = process.env.FACTORY_CONFIG_PATH || "factory/config.json";
          if (!fs.existsSync(cfgPath)) process.exit(0);
          const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
          const desired = new Map();
          const add = (entry) => {
            const isObj = entry && typeof entry === "object";
            const name = String(isObj ? entry.name : entry || "").trim();
            if (!name) return;
            const key = name.toLowerCase();
            if (!desired.has(key)) {
              const color = isObj && entry.color ? String(entry.color).replace(/^#/, "") : (key.startsWith("stage:") ? "0EA5E9" : "6366F1");
              const desc = isObj && entry.description ? String(entry.description) : "Factory workflow label";
              desired.set(key, { name, color: /^[0-9a-fA-F]{6}$/.test(color) ? color : "6366F1", desc: desc.slice(0, 100) });
            }
          };
          for (const l of Array.isArray(cfg.labels) ? cfg.labels : []) add(l);
          for (const s of Array.isArray(cfg.stages) ? cfg.stages : []) add(s);
          const customRoles = Array.isArray(cfg.customRoles) ? cfg.customRoles : (Array.isArray(cfg.units?.customRoles) ? cfg.units.customRoles : []);
          for (const cr of customRoles) {
            const r = cr?.rules || cr || {};
            for (const arr of [r.allLabels, r.anyLabels, r.excludeLabels]) {
              for (const l of Array.isArray(arr) ? arr : []) add(l);
            }
          }
          const existing = new Set();
          for (let page = 1; page <= 5; page++) {
            const raw = execFileSync("gh", ["api", "/repos/" + repo + "/labels?per_page=100&page=" + page], { encoding: "utf8" });
            const list = JSON.parse(raw);
            if (!Array.isArray(list) || list.length === 0) break;
            for (const item of list) existing.add(String(item.name || "").toLowerCase());
            if (list.length < 100) break;
          }
          for (const [key, spec] of desired.entries()) {
            if (existing.has(key)) continue;
            try {
              execFileSync("gh", ["label", "create", spec.name, "--repo", repo, "--color", spec.color, "--description", spec.desc], { stdio: "inherit" });
            } catch (err) {
              console.warn("Skipped existing or failed label:", spec.name, err.message);
            }
          }
          '
`;
}

export async function initFactoryRepository(
  cfg,
  {
    repo,
    localPath = '',
    authLogin = '',
    syncLabels = true,
    writeScaffold = true,
    overwrite = false,
    applySubscriptions = true,
    replaceExisting = false,
    createGithubProject = false,
    githubProjectTitle = '',
    projectItems = [],
    includeClosedProjectItems = false,
    dryRun = false,
    cliCommand = '',
    configPath,
    execFn = execFileAsync,
  } = {}
) {
  const slug = normalizeRepoSlug(repo);
  if (!slug) {
    throw new Error('Invalid repository slug (expected owner/name)');
  }

  const baseCfg = normalizeConfig(cfg);
  const existingRepo = baseCfg.repos.find((r) => r.repo === slug);
  const resolvedLocalInput = String(localPath || existingRepo?.localPath || '').trim();
  const absLocalPath = resolvedLocalInput ? path.resolve(resolvedLocalInput) : '';
  const localPathValid = Boolean(
    absLocalPath && fs.existsSync(absLocalPath) && fs.statSync(absLocalPath).isDirectory()
  );

  let localPathHint = '';
  if (!resolvedLocalInput) {
    localPathHint =
      '请填写仓库在本地磁盘的绝对路径（如 /Users/.../repo），或取消勾选本地脚手架仅同步 GitHub 标签。';
  } else if (!localPathValid) {
    localPathHint = `目录不存在或不可访问: ${absLocalPath}`;
  }

  if (!dryRun && writeScaffold && !localPathValid) {
    throw new Error(localPathHint || '写入 factory/ 脚手架需要有效的本地仓库目录路径');
  }

  const scaffoldFiles = buildFactoryScaffoldFiles(slug, { authLogin, cliCommand });
  const filesPlan = scaffoldFiles.map((f) => {
    let exists = false;
    let absTarget = '';
    if (localPathValid) {
      absTarget = path.resolve(absLocalPath, f.relPath);
      if (!absTarget.startsWith(`${absLocalPath}${path.sep}`)) {
        throw new Error(`Unsafe scaffold path: ${f.relPath}`);
      }
      exists = fs.existsSync(absTarget);
    }
    return {
      relPath: f.relPath,
      executable: Boolean(f.executable),
      exists,
      action: exists ? (overwrite ? 'overwrite' : 'skip_exists') : 'create',
    };
  });

  if (dryRun) {
    return {
      dryRun: true,
      applied: false,
      repo: slug,
      localPath: absLocalPath || resolvedLocalInput,
      localPathValid,
      localPathHint,
      syncLabels: Boolean(syncLabels),
      writeScaffold: Boolean(writeScaffold),
      applySubscriptions: Boolean(applySubscriptions),
      createGithubProject: Boolean(createGithubProject),
      labelsPlan: syncLabels ? STANDARD_FACTORY_LABELS : [],
      filesPlan: writeScaffold ? filesPlan : [],
      willImportRoles: applySubscriptions ? 5 : 0,
      gitPush: false,
    };
  }

  let labelResult = null;
  const warnings = [];
  if (syncLabels) {
    const repoObj = (baseCfg.repos || []).find((r) => r.repo === slug) || existingRepo || null;
    const scoped = resolveScopedGithubAccountStrict(baseCfg, { repo: repoObj || slug });
    labelResult = await syncFactoryLabels(slug, {
      execFn,
      ...(scoped?.id ? { accountId: scoped.id, cfg: baseCfg } : {}),
    });
    if (labelResult.syncedCount === 0 && labelResult.failedCount > 0) {
      const firstFailed = labelResult.results.find((r) => !r?.ok) || null;
      const firstErr = firstFailed?.error || 'gh label create failed';
      const err = new Error(`同步 GitHub 标签失败（${labelResult.failedCount}/${labelResult.total}）: ${firstErr}`);
      if (firstFailed?.code) err.code = firstFailed.code;
      throw err;
    }
    if (labelResult.failedCount > 0) {
      const firstErr = labelResult.results.find((r) => !r?.ok)?.error || 'gh label create failed';
      warnings.push(
        `部分 GitHub 标签同步失败（${labelResult.failedCount}/${labelResult.total}）: ${firstErr}`
      );
    }
  }

  const fileResults = [];
  if (writeScaffold) {
    for (let i = 0; i < scaffoldFiles.length; i++) {
      const f = scaffoldFiles[i];
      const plan = filesPlan[i];
      const absTarget = path.resolve(absLocalPath, f.relPath);
      if (plan.action === 'skip_exists') {
        fileResults.push({ relPath: f.relPath, action: 'skipped_exists' });
        continue;
      }
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, f.content, { encoding: 'utf8' });
      if (f.executable) {
        try {
          fs.chmodSync(absTarget, 0o755);
        } catch {
          // ignore on filesystems that don't support chmod
        }
      }
      fileResults.push({
        relPath: f.relPath,
        action: plan.action === 'overwrite' ? 'overwritten' : 'created',
      });
    }
  }

  let nextCfg = baseCfg;
  if (replaceExisting) {
    nextCfg = {
      ...nextCfg,
      subscriptions: nextCfg.subscriptions.filter((s) => s.repo !== slug),
    };
  }

  let importedSubscriptions = [];
  const effectiveLocalPath = localPathValid ? absLocalPath : existingRepo?.localPath || '';

  if (applySubscriptions) {
    const localFactoryCfgPath = effectiveLocalPath
      ? path.join(effectiveLocalPath, 'factory', 'config.json')
      : '';
    if (localFactoryCfgPath && fs.existsSync(localFactoryCfgPath)) {
      const imported = await importFactoryConfig(nextCfg, {
        repo: slug,
        localPath: effectiveLocalPath,
        dryRun: false,
        configPath,
        execFn,
      });
      nextCfg = imported.config;
      importedSubscriptions = imported.subscriptions;
    } else {
      const presetRes = applyRepoPreset(nextCfg, {
        repo: slug,
        preset: 'factory-v3',
        localPath: effectiveLocalPath,
        authLogin,
        replaceExisting: false,
        configPath,
      });
      nextCfg = presetRes.config;
      importedSubscriptions = presetRes.subscriptions;
    }
  } else {
    nextCfg = upsertRepo(nextCfg, {
      repo: slug,
      localPath: effectiveLocalPath,
      ...(existingRepo ? {} : { enabled: true }),
    }).config;
    nextCfg = saveConfig(nextCfg, configPath);
  }

  let githubProjectResult = null;
  if (createGithubProject) {
    try {
      const currentRepo = (nextCfg.repos || []).find((r) => r.repo === slug) || existingRepo || null;
      const projectRes = await ensureRepoGithubProject({
        repo: slug,
        mode: 'factory-v3',
        title: githubProjectTitle,
        existingProject: currentRepo?.githubProject || null,
        execFn,
        cfg: nextCfg,
        ...(currentRepo?.githubAccountId ? { accountId: currentRepo.githubAccountId } : {}),
      });
      if (projectRes?.ok && projectRes.project) {
        nextCfg = upsertRepo(nextCfg, {
          repo: slug,
          githubProject: projectRes.project,
        }).config;
        nextCfg = saveConfig(nextCfg, configPath);

        let importResult = null;
        if (Array.isArray(projectItems) && projectItems.length > 0) {
          importResult = await importRepoItemsToProject({
            repo: slug,
            project: projectRes.project,
            items: projectItems,
            mode: 'factory-v3',
            includeClosed: Boolean(includeClosedProjectItems),
            execFn,
            cfg: nextCfg,
            ...(currentRepo?.githubAccountId ? { accountId: currentRepo.githubAccountId } : {}),
          });
          if (Array.isArray(importResult?.warnings) && importResult.warnings.length > 0) {
            warnings.push(`部分任务同步到 GitHub 看板失败: ${importResult.warnings.slice(0, 3).join('; ')}`);
          }
        }
        githubProjectResult = { ...projectRes, importResult };
      } else {
        const hint = projectRes?.hint || MISSING_PROJECT_SCOPE_HINT;
        const reasonText = projectRes?.error || '未获得 project 权限或看板创建失败';
        warnings.push(`已跳过 GitHub Projects 看板创建（${reasonText}；可执行 ${hint}）`);
        githubProjectResult = projectRes || {
          ok: false,
          skipped: true,
          reason: 'github_project_error',
          hint,
        };
      }
    } catch (err) {
      const msg = redactSensitiveText(
        String(err?.stderr || err?.message || err || 'GitHub Project setup failed')
      ).trim();
      warnings.push(`已跳过 GitHub Projects 看板创建（${msg}；可执行 ${MISSING_PROJECT_SCOPE_HINT}）`);
      githubProjectResult = {
        ok: false,
        skipped: true,
        reason: 'github_project_error',
        hint: MISSING_PROJECT_SCOPE_HINT,
        error: msg,
      };
    }
  }

  return {
    dryRun: false,
    applied: true,
    repo: slug,
    localPath: effectiveLocalPath,
    labelResult,
    warnings,
    fileResults,
    importedSubscriptions,
    githubProjectResult,
    config: nextCfg,
    gitPush: false,
  };
}
