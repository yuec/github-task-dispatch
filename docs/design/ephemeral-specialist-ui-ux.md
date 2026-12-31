# 临时专家角色（Ephemeral Specialist）与内置 Challenger UI/UX 设计规格

> 状态：**待人类审阅确认（Issue #433 Spec-Rev r3 修订：现有 `TeamSheet.tsx` 与 `TeamOffice.tsx` 布局样式零改动；`TeamSheet` 同面板常驻列表下方追加 `Separator` + `临时专家` 分区（取消 Tab 拆分），`TeamOffice` 现有团队工位布局内直接新增 `Challenger` 临时工位（取消地板下方孤立横条））**
>
> 视觉与交互基线：严格对齐仓库现有 [TeamOffice.tsx](../../src/ui/components/TeamOffice.tsx)、[RoleDetailSheet.tsx](../../src/ui/components/RoleDetailSheet.tsx)、[TeamSheet.tsx](../../src/ui/components/TeamSheet.tsx)、[RoleSettingsForm.tsx](../../src/ui/components/RoleSettingsForm.tsx)、[ActivityView.tsx](../../src/ui/components/ActivityView.tsx)、[TaskSheet.tsx](../../src/ui/components/TaskSheet.tsx) 与 `src/ui/components/ui/*`（shadcn/ui 语义令牌、像素办公室语言、360px 侧栏约束）。
>
> 隐私与卫生说明：本文档与预览图全部使用脱敏虚构单号（`#101` / `#102`）与虚构仓库 `acme/demo-app`，不含真实私有仓库名、`conversationId`、Token 或中点字符。

---

## 1. 设计目标与核心原则

### 1.1 背景与设计目标

临时专家角色（Ephemeral Specialist）用于在不污染常驻 6 工位流水线、不增加固定窗口绑定心智负担的前提下，为高价值节点（Wave 1 内置 `Challenger` 对 PR 进行独立只读挑战评审）提供「随召随来、用完即收、默认归档、可回查回执」的轻量化视觉呈现与配置体验。

### 1.2 三大 UX 原则

1. **反常驻（Anti-Resident）原则**：`Challenger` 不是常驻角色，空闲时**绝不占用第 7 张空白工位**，也不在「管理团队」红点角标中制造假「待绑定」待办；仅在被触发执行的生命周期内，在现有团队工位布局内动态新增 1 个虚线天青「临时工位」，完成后立即退场。
2. **最少操作与防误配原则**：临时专家采用「每次任务新开干净上下文，用完即收」模型，因此在表单中**明确隐藏/禁用「绑定固定窗口」入口**，并提供一行只读说明；同时对「同宿主 + 同模型」同构风险主动给出醒目告警，避免用户配置出无效的自我审查。
3. **360px 原生窄屏与令牌同源原则**：所有新增访客位卡片、配置项与告警横幅严格复用 `src/ui/components/ui/*`（`Alert`、`Badge`、`Button`、`Card`、`Item`、`Select`、`Separator`、`Switch`）与 `globals.css` / `office.css` 语义令牌，确保在 360px 窄侧栏（内宽约 336px）与常规宽屏（>= 640px）下零裁切、零横向溢出。

---

## 2. 双模型对照表（`resident` vs `ephemeral`）

| 对比维度 | 常驻角色 (`resident`) | 临时专家 (`ephemeral`) |
| --- | --- | --- |
| **定位与生命周期** | 长期驻留仓库团队，持续轮询或接收任务，与仓库生命周期绑定 | 按触发规则瞬时拉起（如 PR 进入 `stage:judge` 前），任务结束即退场 |
| **典型角色** | `Control` / `Planner` / `Sensor` / `Worker-A` / `Worker-B` / `Judge` | Wave 1 内置 `Challenger`；Wave 2 用户自定义临时专家 |
| **办公室占位策略** | 固定占据 `.gtd-office-room` 主地板 6 个常驻工位 | **空闲时零占位（无第 7 空桌）**；执行中直接在 `.gtd-office-room` 现有团队工位布局内动态新增 1 个虚线天青「临时工位」（完成后退场） |
| **窗口绑定机制** | `per-role` / `pool` 需绑定固定对话或支持「绑本窗口」；未绑时计入「待绑定」红点 | **禁止绑定固定窗口**（隐去 `conversationId` / 绑窗入口）；不计入 `pendingTeamCount` |
| **上下文隔离** | 长会话上下文延续（或池槽位复用），依赖租约与 `maxRework` 控制 | 强制每次调用 `createSession` 开启全新干净上下文，互不污染 |
| **权限与动作边界** | 可认领租约、修改代码、推进阶段、审批合并 | Wave 1 `Challenger` 强制 **只读评审（Read-Only）**，仅回写评审意见与结论 |
| **默认回收策略** | 无自动会话回收（长驻对话保持打开） | 完成后默认执行 `archiveSession` 自动归档（可选 `keep` 保留供人工复核） |
| **异构性要求** | `Judge` 与 `Worker` 校验 GitHub 账号避免同号自审 | `Challenger` 额外校验 `hostId + model` 是否与产物作者同构，命中则展示「未形成异构」告警 |
| **并发与防死循环** | 依赖 `factory:lease` 排他锁与 `maxRework` 计数 | 独立只读执行不抢占 `Worker` 租约；支持 `round N / maxRound` 往返熔断上限保护 |

---

## 3. 状态流转 Mermaid 图

```mermaid
flowchart TD
    Idle["1. 常态空闲<br/>办公室保持 6 个常驻工位<br/>无第 7 空桌 / 零视觉噪音"] -->|"PR 命中触发规则<br/>(例如进入 stage:judge 前)"| Preflight{"2. 前置就绪与异构校验"}

    Preflight -->|"目标端离线 / 模型不可用"| BlockedErr["5a. 异常阻塞态<br/>临时工位或动态记录展示离线/不可用告警<br/>不产生幽灵空桌"]
    Preflight -->|"同宿主+同模型"| HeteroWarn["4b. 异构提醒<br/>记录未形成异构标记<br/>(不阻断但醒目提示)"]
    Preflight -->|"目标端与模型就绪"| Spawn["createSession 创建干净上下文<br/>标记只读评审 (read-only)"]
    HeteroWarn --> Spawn

    Spawn --> GuestActive["2. 现有团队工位内新增临时工位执行中<br/>像素工位 / 虚线天青框 / 临时|只读评审<br/>hostId / model / #101 / 第 1/2 轮"]

    GuestActive -->|"评审意见回写成功<br/>未超熔断上限"| Cleanup{"回收策略?"}
    GuestActive -->|"与上游往返达上限<br/>(如 2/2 轮未收敛)"| CircuitBreak["5b. 往返熔断态<br/>停止自动重审 + 转交 stage:human-gate<br/>保留熔断摘要待人工拍板"]

    Cleanup -->|"archive (默认)"| Archive["执行 archiveSession 自动归档"]
    Cleanup -->|"keep (可选)"| Keep["保留会话供人工复核"]

    Archive --> Receipt["3. 临时工位退场消失<br/>ActivityView 与 TaskSheet 写入归档回执"]
    Keep --> Receipt
    CircuitBreak --> Receipt
    Receipt --> Idle
```

---

## 4. 语义色板与像素视觉令牌（Light / Dark）

遵循 `src/ui/globals.css`、`src/ui/components/ui/badge.tsx` 与 `src/ui/components/ui/alert.tsx`，不引入独立色系；以下标注为本设计使用的完整语义令牌：

| 语义用途 | CSS 变量 / Tailwind 类 | Light 亮色值 | Dark 暗色值 | 使用场景 |
| --- | --- | --- | --- | --- |
| 主画布背景 | `--background` | `#ffffff` | `#0b1120` | 侧栏底色、头部底栏 |
| 卡片与名牌表面 | `--card` | `#ffffff` | `#0b1120` | 访客位卡片、配置卡片、抽屉条目 |
| 次级柔底 | `--muted` | `#f8fafc` | `#111827` | 触发规则只读预览区、归档回执折叠区 |
| 基础边框与分割线 | `--border` | `#e2e8f0` | `#1f2937` | 卡片外框、`ItemGroup` 分割线 |
| 主文本 | `--foreground` | `#0f172a` | `#f1f5f9` | 角色名、单号、配置标题 |
| 次级说明文本 | `--muted-foreground` | `#64748b` | `#94a3b8` | 模型名、耗时、禁用固定绑定说明 |
| 临时访客 / Info 强调 | `sky-500` (`Badge info`) | 框 `#0ea5e959` / 底 `#0ea5e91a` / 字 `#0369a1` | 框 `#0ea5e959` / 底 `#0ea5e926` / 字 `#7dd3fc` | 访客位虚线边框、「临时 \| 只读评审」徽标、轮次胶囊 |
| 异构告警 / 熔断 / 离线 | `amber-500` (`Alert warning`) | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#92400e` | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#fde68a` | 「未形成异构」告警、往返熔断提示、目标端离线 |
| 严重阻断 / 模型不可用 | `--destructive` (`Alert destructive`) | `#dc2626`（底 `#dc26261a`） | `#ef4444`（底 `#ef44441a`） | 模型不可用导致评审中止、目标端彻底不可达 |
| 自动归档完成 | `emerald-500` (`Badge success`) | 框 `#10b9814d` / 底 `#10b98126` / 字 `#047857` | 框 `#10b9814d` / 底 `#10b98126` / 字 `#6ee7b7` | `archiveSession` 成功回执（「已归档」徽标与 Toast） |

---

## 5. 五大核心画面与交互态规格

### 5.1 画面一：常态空闲（常规宽度 + 360px 窄屏）

- **布局规范**：
  - 办公室区域（`TeamOffice`）顶栏标题：`团队工位` + 常驻状态圆点统计（如 `6 空闲`）+ 右侧 `管理团队` 按钮。
  - 主地板（`.gtd-office-room[data-seats="6"]`）严格渲染 6 个常驻工位：`Control`、`Planner`、`Sensor`、`Worker-A`、`Worker-B`、`Judge`。
  - **禁止出现第 7 张空桌或灰色占位工位**：当无临时专家运行中时，访客位容器完全卸载（不占高度）。
  - **徽标隔离规则**：即使 `Challenger` 未启用或尚未触发，`管理团队` 按钮上的待绑定角标（`pendingTeamCount`）保持隐去，不把临时专家算作「待绑定窗口」。
- **线框结构（360px / >=640px 共享语义）**：

```text
+-------------------------------------------------------------------+
| 团队工位  ● 6 空闲                                [ 管理团队 ]    |
+-------------------------------------------------------------------+
|  [Control]         [Planner]         [Sensor]                     |
|   本窗 | 空闲        远端 | 空闲       新窗 | 空闲                |
|                                                                   |
|  [Worker-A]        [Worker-B]        [Judge]                      |
|   新窗 | 空闲        新窗 | 空闲       远端 | 空闲                |
+-------------------------------------------------------------------+
| (无临时专家任务运行，底部不渲染第 7 工位与访客位)                 |
+-------------------------------------------------------------------+
```

- **高保真视觉预览**：详见 [01-idle-desktop-and-360px.png](assets/01-idle-desktop-and-360px.png)

---

### 5.2 画面二：临时专家进场执行中（团队工位内新增临时工位）

- **位置与容器形态（Spec-Rev r3）**：
  - **直接在真实 `TeamOffice.tsx` 的 `.gtd-office-room` 现有团队工位布局内动态新增 1 个「临时工位」**（复用现有 `.gtd-office-station` / `.gtd-office-desk` / `.gtd-office-portrait` / `.gtd-office-nameplate` / `.gtd-desk-bubble` 尺寸与像素风格，**取消地板下方孤立横条**）。
  - 常规宽度（`680px`，`@container team (min-width: 640px)`）下 `.gtd-office-room[data-seats="7"]` 自动排布为 `4 + 3`（上排 4 个常驻工位，下排 `Worker-B`、`Judge` + 居中落位的 `Challenger` 临时工位）；`360px` 窄侧栏下自动折行为 `3 + 3 + 1`（`Challenger` 居中落在第 3 排延伸木地板上），零裁切、零横向溢出。
  - 顶栏统计右侧补充轻徽标：`1 临时工位`（`Badge variant="info"`），常驻 `6` 工位总数不变；空闲时不留第 7 空桌，完成后自动退场并归档。
- **必须展示的 6 项字段与视觉区分**：
  1. **临时工位容器与像素头像**：外框与名牌使用天青虚线边框（`border-dashed border-sky-500/75 bg-sky-500/[0.10]`），内嵌同比例像素临时专家工位角色头像
  2. **角色名与只读身份徽章**：`Challenger` + `临时 | 只读评审`（`Badge variant="info"`）
  3. **目标端（`hostId`）**：复用 `RoleHostBadge`，如 `antigravity`
  4. **模型名**：等宽芯片，如 `gemini-2.5-pro`（与目标端共同组成异构身份一眼可见）
  5. **当前在审单号**：工位上方天青虚线气泡展示可点击 `#101`（点击打开 `TaskSheet`）与标题摘要
  6. **进度与耗时**：气泡内展示 `只读评审 1/2 | 42s`（伴随 2 段式步骤条）
- **交互规则**：
  - 点击临时工位气泡或 `#101` -> 打开 `#101` `TaskSheet`；
  - 点击右上角「管理团队」或临时工位入口 -> 打开「管理团队 (TeamSheet)」并聚焦下区「临时专家 -> Challenger」卡片；
  - **不提供**「绑定本窗口 / 解除绑定」菜单项。
- **线框结构（>=640px 常规宽度 4+3 vs 360px 窄屏 3+3+1）**：

```text
[常规宽度 >=640px：.gtd-office-room[data-seats="7"] 自动 4 + 3]
+-------------------------------------------------------------------+
| 团队工位  ● 1 忙碌  ● 5 空闲  [1 临时工位]        [ 管理团队 ]    |
+-------------------------------------------------------------------+
|  [Control]       [Planner]       [Sensor]       [Worker-A]        |
|   本窗|空闲       他窗|空闲       新窗|空闲       新窗|空闲       |
|                                                                   |
|  [#101 编码 3/5]                 + - - - - - - - - - - - - - - +  |
|  [Worker-B]       [Judge]        | [#101 只读评审 1/2 | 42s]   |  |
|   新窗|忙碌        远端|空闲     | [像素临时工位] Challenger   |  |
|                                  | [临时|只读评审] antigravity |  |
|                                  |        gemini-2.5-pro       |  |
|                                  + - - - - - - - - - - - - - - +  |
+-------------------------------------------------------------------+

[360px 窄屏：.gtd-office-room[data-seats="7"] 自动 3 + 3 + 1]
+--------------------------------------+
| 团队工位 ●1忙碌 ●5空闲 [1临时工位]   |
+--------------------------------------+
| [Control]    [Planner]    [Sensor]   |
| [Worker-A]   [Worker-B]   [Judge]    |
|      + - - - - - - - - - - - +       |
|      | [#101 1/2 | 42s]      |       |
|      | [像素工位] Challenger |       |
|      | [临时 | 只读评审]     |       |
|      | @antigravity          |       |
|      | gemini-2.5-pro        |       |
|      + - - - - - - - - - - - +       |
+--------------------------------------+
```

- **高保真视觉预览（680px Light + 360px Light/Dark）**：详见 [02-guest-active-light-dark.png](assets/02-guest-active-light-dark.png)

---

### 5.3 画面三：完成退场与自动归档回执

- **退场即时反馈**：
  - `Challenger` 将只读评审意见回写 GitHub（例如 `#101` PR 评论）并由宿主执行 `archiveSession` 后：
    1. 办公室内的「Challenger 临时工位」立即退场消失，办公室恢复纯净 6 常驻工位；
    2. 弹出 1 条轻量 Toast：`Challenger 已完成 #101 评审并自动归档会话`。
- **双处可回查归档回执（零 `conversationId` / 零私有链接泄露）**：
  1. **活动与运行（`ActivityView` -> 「最近派发与临时专家回执」）**：
     - 列表行左侧徽标：`已归档`（`Badge variant="success"`，若策略为 `keep` 则显示 `已保留` `variant="secondary"`）+ `临时 | 只读评审`（`Badge variant="outline"`）+ `Challenger -> #101`；
     - 右侧时间戳：`刚刚` + 折叠箭头；
     - 展开 `CollapsibleContent` 展示：`目标端：antigravity | 模型：gemini-2.5-pro | 轮次：1/2 | 回收：archiveSession 已归档` 与结论摘要卡片：`结论：建议通过（已补充 1 条边界空值说明）`。
  2. **任务详情（`TaskSheet` -> 「动态」Tab）**：
     - 在对应任务（如 `#101`）的「调度与评审回执」块中保留同一条结构化摘要，方便审阅人从任务视角直接回查临时专家的历史介入记录。
- **高保真视觉预览**：详见 [03-exit-archive-receipt.png](assets/03-exit-archive-receipt.png)

---

### 5.4 画面四：「管理团队 (`TeamSheet`)」同面板上下分区（现有常驻列表零改动 + 追加临时专家）

- **同源保留原则（现有 `TeamSheet.tsx` 布局与样式零改动，仅增量追加 `临时专家` 分区）**：
  - 点击 `TeamOffice` 右上角「管理团队」打开 `TeamSheet`（面板标题沿用现有 `团队成员` 与副标题 `本仓库的全部角色与窗口去向，点击查看详情与设置`）。
  - **严格保留现有 `src/ui/components/TeamSheet.tsx` 的 100% 原始样式、布局、行结构、状态徽章、池槽位、端侧标识、操作按钮与底部「+ 新增自定义角色」按钮零改动**（严禁重画为 2x3 网格，严禁引入 `常驻团队 | 临时专家` 分段 Tabs 或折叠隐藏）。
  - 在**同一个滚动面板（`SheetBody`）内**、原有常驻角色 `<ItemGroup>` 列表之后，仅增量追加一条 `<Separator />` 与下区「**临时专家**」分区。
- **上下分区层次与视觉区分**：
  1. **上区（现有常驻团队 `<ItemGroup>` 原样保留）**：保持单列圆角卡片与 `divide-y` 分割线列表，逐行展示 `Control`、`Planner`、`Sensor`、`Worker`（池模式 `已就绪 2/2`）、`Judge` 的头像、状态徽标、GitHub 账号徽标、窗口去向与目标端徽标、`渠道` 按钮与右箭头。
  2. **分隔线 + 下区「临时专家」**：使用 `<Separator />` 与上方实线 `<ItemGroup>` 清晰区隔；分区标题为 `临时专家` + 天青虚线徽标 `按需临时`，右侧/换行副标题 `按需进场，用完归档，不绑固定窗口`；内置 **`Challenger`** 配置卡片采用天青虚线轻量边框（`border-dashed border-sky-500/45 bg-sky-500/[0.04]`），其下方附 Wave 2 `+ 新增临时专家（Wave 2 规划中）` 虚线占位入口。
- **线框结构（现有 `TeamSheet.tsx` 原样 + 下方追加 `临时专家` 分区，零 Tab）**：

```text
+-------------------------------------------------------------------+
| 团队成员                                                      [X] |
| 本仓库的全部角色与窗口去向，点击查看详情与设置                    |
+-------------------------------------------------------------------+
| +---------------------------------------------------------------+ |
| | (O) Control  [已就绪] [@acme-bot]                   [渠道]  > | |
| |     ● 本窗  @antigravity  ● #ctrl-demo                        | |
| +---------------------------------------------------------------+ |
| | (E) Planner  [已就绪] [@acme-bot]                           > | |
| |     他窗  @antigravity  Planner 规划窗口                      | |
| +---------------------------------------------------------------+ |
| | (R) Sensor   [已就绪] [@acme-bot]                           > | |
| |     ✦ 新窗  @codex                                            | |
| +---------------------------------------------------------------+ |
| | (<) Worker   [已就绪 2/2] [@acme-bot]                       > | |
| |     ✦ 新窗  @codex                                            | |
| +---------------------------------------------------------------+ |
| | (J) Judge    [已就绪] [@acme-bot]                           > | |
| |     远端  @antigravity  固定窗口（远端节点）                  | |
| +---------------------------------------------------------------+ |
| ----------------------------------------------------------------- |
| 临时专家 [按需临时]                按需进场，用完归档，不绑固定窗口 |
| + - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - + |
| | [访客] Challenger [内置] [只读评审]                  [Switch] | |
| |        在 PR 评审前提供独立异构挑战视角                       | |
| | [!] 未形成异构审查（codex / gpt-5.4 与 Worker 重合）          | |
| | ✦ 上下文模式：每次任务自动新开干净上下文，用完即收，不支持绑窗 | |
| | 目标端 (hostId)   [在线]    会话回收策略                      | |
| | [codex (local)        v]    [自动归档 (archive，默认)      v] | |
| | 主模型 (model)              降级回退链 (fallbackModels)       | |
| | [gpt-5.4               ]    [gemini-2.5-pro, flash          ] | |
| | 触发规则预览（Wave 1 内置只读）                               | |
| | 触发时机：PR 进入 stage:judge 前 | 最大往返：2 轮 | 只读评审   | |
| |                                                  [ 保存设置 ] | |
| + - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - + |
| + - - - + 新增临时专家（Wave 2 规划中） - - - - - - - - - - - - + |
+-------------------------------------------------------------------+
| [                    + 新增自定义角色                           ] |
+-------------------------------------------------------------------+
```

- **Wave 1 内置 `Challenger` 配置卡片字段与精确文案**：
  - **卡片头**：`Challenger` + 徽标 `内置` + 徽标 `只读评审` + 右侧启用 `Switch`（`aria-label="启用 Challenger 临时专家"`）
  - **异构告警态（条件渲染 `Alert variant="warning"`）**：
    - 当 `Challenger` 解析后的 `hostId + model` 与当前仓库主要产物作者（如 `Worker`）相同时，卡片顶部立即展示：
    - 标题：`未形成异构审查`
    - 描述：`Challenger 当前与 Worker 使用相同宿主（codex）与模型（gpt-5.4），难以提供独立挑战视角；建议切换为不同宿主或模型。`
  - **不可绑窗说明条（替代固定窗口输入）**：
    - **严禁出现** `routeMode` 下拉、`conversationId` 输入框或「绑定本窗口」按钮；
    - 在目标端与上下文区块展示一行轻提示（`bg-muted/40 border border-border rounded-md px-2.5 py-1.5 text-[11px] text-muted-foreground`）：
      `上下文模式：每次任务自动新开干净上下文，用完即收，不支持绑定固定窗口。`
  - **表单控件**：
    1. `目标端 (hostId)`：复用 `HostTargetSelect`（含在线/离线徽标与 `pull-only` 兼容禁用说明）
    2. `主模型 (model)`：等宽 `Input`，如 `gemini-2.5-pro`
    3. `降级回退链 (fallbackModels)`：等宽 `Input`，逗号分隔，如 `gemini-2.5-flash, gpt-5.4-mini`
    4. `触发规则预览`：只读摘要卡：`触发时机：PR 进入 stage:judge 前 | 最大往返：2 轮 | 权限：仅只读评审评论`
    5. `会话回收策略`：`Select`（默认 `自动归档（推荐）` `archive`；可选 `保留会话供复核` `keep`）
    6. 底部操作：`保存设置`（主按钮，仅改动脏字段时高亮）
- **Wave 2 预留占位**：
  - 在 `Challenger` 卡片下方展示虚线占位块：`+ 新增临时专家（Wave 2 规划中）`（置灰不可点击），附说明：`Wave 1 仅开放内置 Challenger，自定义临时专家模板与多专家编排将在 Wave 2 提供。`
- **高保真视觉预览**：
  - 常规宽度（540px Light + Dark 同面板对照）：详见 [04-team-manage-ephemeral-config.png](assets/04-team-manage-ephemeral-config.png)
  - 360px 窄屏（Light + Dark 完整纵向布局）：详见 [04b-team-manage-360px.png](assets/04b-team-manage-360px.png)

---

### 5.5 画面五：异常态与 360px 窄屏适配

1. **异常态 A：目标端离线 / 模型不可用**
   - 当配置的目标宿主离线或主模型与回退链均不可用时：
     - **配置卡片**：在 `HostTargetSelect` 下方与卡片顶部显示 `Alert variant="destructive"`（模型不可用）或 `Alert variant="warning"`（目标端离线）：
       `目标端离线（codex-remote）：临时专家暂时无法新开审查会话，请恢复宿主连接或切换至其他在线宿主。`
       `模型不可用（model-x）：主模型及回退链均不可达，本次自动触发已跳过。`
     - **办公室 / 活动视图**：不生成空占位的死桌；若任务处于等待或跳过状态，在 `ActivityView` 记录一条带 `告警` 徽标的跳过/失败回执。
2. **异常态 B：与上游往返达到熔断上限**
   - 当 `Challenger` 与上游作者（如 `Worker-B`）针对同一 PR 往返达到上限（默认 `2/2` 轮）仍未收敛时：
     - 访客位切换为熔断提示态（`Alert variant="warning"`）并随后退场归档；
     - `ActivityView` 与 `TaskSheet` 展示醒目熔断回执：
       `已达往返熔断上限（2/2 轮）：#102 的评审意见未收敛，已停止自动重审并转交人工确认（stage:human-gate）。`
3. **360px 窄屏布局约束（内宽 336px）**：
   - 所有行头标题与徽标组必须加 `min-w-0 flex-wrap gap-1`，徽标带 `max-w-full shrink-0`；
   - 访客位卡片在 `<= 420px` 下固定分两行到三行排布，绝不把 `hostId`、`model`、单号挤在同一行导致截断或撑出横向滚动条；
   - 配置表单所有字段采用 `grid-cols-1` 垂直堆叠，`SelectTrigger` / `Input` 必须带 `w-full min-w-0`；
   - 长模型名与报错文本统一启用 `[overflow-wrap:anywhere]`，确保 0 横向溢出（`scrollWidth <= clientWidth`）。
- **高保真视觉预览（含亮/暗语义色板标注）**：详见 [05-exceptions-360px-and-palette.png](assets/05-exceptions-360px-and-palette.png)

---

## 6. 360px 布局规范、Wave 边界与 Anti-Goals

### 6.1 360px 布局硬约束清单

| 组件区域 | 360px 规则 | 禁止事项 |
| --- | --- | --- |
| `TeamOffice` 临时工位 | 现有工位布局内动态新增 1 临时工位（宽屏 4+3、360px 3+3+1 居中），名牌与徽标 `flex-wrap` 自适应 | 禁止在地板下方另画孤立长横条，禁止空闲态保留第 7 空桌 |
| `TeamSheet` 同面板上下分区 | 现有 `TeamSheet.tsx` 布局与样式零改动（保持单列 `<ItemGroup>` 与原样行结构/标题/底部按钮），下方追加 `<Separator />` + 天青虚线 `Challenger` 卡片，直滚一体 | 严禁重画 2x3 网格、严禁拆分为分段 Tabs 或折叠隐藏「临时专家」分区 |
| `Challenger` 配置表单 | 全量字段 `grid-cols-1`，按钮底部全宽或右对齐自适应 | 禁止双列硬编码 `w-24` 挤压长模型名 |
| `Alert` 告警卡片 | 图标 `shrink-0`，正文 `min-w-0 flex-1 [overflow-wrap:anywhere]` | 禁止单行 `truncate` 截断异构/熔断原因 |

### 6.2 Wave 1 vs Wave 2 边界

| 能力项 | Wave 1（本次确认范围） | Wave 2（后续演进预留） |
| --- | --- | --- |
| 角色范围 | 仅内置 `Challenger` 临时专家 | 开放「+ 新增临时专家」自定义创建与模板库 |
| 权限模式 | 强制只读评审（`read-only`） | 按角色声明细分只读 / 建议补丁权限 |
| 触发规则 | 内置规则预览（PR 进入 `stage:judge` 前）与开关 | 可视化编辑标签/阶段/条件触发规则 |
| 会话回收 | 全局/角色级 `archive`（默认）或 `keep` | 支持按专家配置保留时长与手动批量归档 |
| 异构检测 | 校验 `Challenger` 与 `Worker` 的 `hostId + model` 重合告警 | 扩展多专家矩阵间的模型家族异构评分 |

### 6.3 Anti-Goals（明确不做）

1. **不在本设计单修改任何 `src/**`、`package.json`、`scripts/**` 或 `factory/**`**；须人类确认后再拆分实现切片。
2. **不将 `Challenger` 画成常驻第 7 张空桌**，空闲态办公室必须严格维持 6 个常驻工位。
3. **不在临时专家配置表单中暴露「绑定固定窗口」「绑定本窗口」「Conversation ID」入口**。
4. **不在 UI 中暴露未脱敏 `conversationId`、Token 或私有附件 `downloadUrl`**。
5. **不在 `管理团队 (TeamSheet)` 中拆分为 `常驻团队 | 临时专家` 分段 Tabs 或折叠隐藏「临时专家」分区，且不重画或改动现有 `TeamSheet.tsx` 常驻团队区域的布局与样式**。

---

## 7. 供 `yuec` 确认的决策清单

请确认以下 4 项设计拍板后，再拆分 Wave 1 实现切片：

1. **办公室占位方式**：空闲时保持 6 工位零占位；执行中直接在现有 `TeamOffice` 工位布局内新增虚线天青「Challenger 临时工位」（常规宽屏 4+3、360px 3+3+1，取消地板下方孤立横条），退场后立即消失不留空桌，是否认可？
2. **配置入口位置**：保留现有 `TeamSheet.tsx` 标题、单列 `<ItemGroup>` 常驻列表与底部「+ 新增自定义角色」布局零改动，仅在同面板常驻列表下方追加 `<Separator />` + 「临时专家」分区（零 Tab，默认直滚同屏可见），是否认可？
3. **不可绑窗与回收策略**：表单隐去固定绑窗入口并附说明，回收策略仅开放 `自动归档 (archive, 默认)` 与 `保留 (keep)`（Wave 1 不暴露高危 `delete`），是否认可？
4. **异构告警与熔断默认阈值**：`hostId + model` 与 `Worker` 相同时触发 `未形成异构` 黄色告警（不硬阻断）；默认往返熔断上限 `2` 轮后转 `stage:human-gate`，是否认可？
