# 临时岗位（Ephemeral Specialist）与内置 Challenger UI/UX 设计规格

> 状态：**待人类审阅确认（Issue #433 Spec-Rev r5 修订：统一员工模型 + `lifecycle: 'resident' | 'ephemeral'` 属性复用；废弃旧版虚线蓝大框、双工位区地毯分区、独立「临时专家」配置表单块与双 Tab 拆分；所有员工 UI 层风格 100% 保持一致，仅以 3 处克制动效标记与禁止固定绑窗区分临时岗位）**
>
> 视觉与交互基线：严格对齐仓库现有 [TeamOffice.tsx](../../src/ui/components/TeamOffice.tsx)、[RoleDetailSheet.tsx](../../src/ui/components/RoleDetailSheet.tsx)、[TeamSheet.tsx](../../src/ui/components/TeamSheet.tsx)、[RoleSettingsForm.tsx](../../src/ui/components/RoleSettingsForm.tsx)、[ActivityView.tsx](../../src/ui/components/ActivityView.tsx)、[TaskSheet.tsx](../../src/ui/components/TaskSheet.tsx) 与 `src/ui/components/ui/*`（shadcn/ui 语义令牌、像素办公室语言、360px 侧栏约束）。
>
> 隐私与卫生说明：本文档与预览图全部使用脱敏虚构单号（`#101` / `#102`）与虚构仓库 `acme/demo-app`，不含真实私有仓库名、`conversationId`、Token 或中点字符。

---

## 1. 设计目标与核心原则

### 1.1 背景与设计目标

临时岗位（Ephemeral Specialist，Wave 1 内置 `Challenger` 对 PR 进行独立只读挑战评审）采用**统一员工模型**：UI 层与常驻员工保持 100% 一致的视觉语言、组件结构与布局逻辑，代码实现完全复用现有固定岗位组件（`TeamOffice.tsx`、`TeamSheet.tsx`、`RoleDetailSheet.tsx`、`RoleSettingsForm.tsx`），仅通过正交属性 `lifecycle: 'resident' | 'ephemeral'` 控制最小差异：

- **空闲零占位，运行同场景**：空闲时不生成第 7 张空桌，也不在「管理团队」红点角标中制造假待办；被触发运行期间直接作为同款像素工位进入 `.gtd-office-room`，完成后自动归档淡出；
- **3 处克制动效标记**：仅通过「进/退场微浮淡入淡出（240ms）」「铭牌内 2.4s 呼吸天青微点 + `临时` `Badge`」「底座 3s 低饱和天青呼吸光环」标识临时岗位，且全部遵循 `prefers-reduced-motion` 自动降级静态；
- **禁止固定绑窗 + 复用详情抽屉**：在 `TeamSheet.tsx` 单列 `<ItemGroup>` 中平级展示，点击任意临时岗位打开完全复用的 `RoleDetailSheet.tsx`，仅隐藏固定绑窗入口并附短说明，复用目标端、模型、开关与 `保存` 表单。

### 1.2 三大 UX 原则

1. **统一风格与反常驻原则**：所有员工 UI 风格 100% 一致，**严禁**绘制虚线蓝大框、双区地毯分区、双 Tab 或独立的「临时专家」大表单块；临时岗位空闲时不留空桌、不计入 `pendingTeamCount`，完成后自动退场。
2. **正交复用与防误配原则**：`lifecycle === 'ephemeral'` 仅隐藏固定窗口绑定（隐去 `per-role` / `conversationId` 绑窗操作，窗口状态固定为 `新窗`），保留并复用原有目标端（`hostId`）、模型/回退链、启停开关、`保存` 表单，同时增量展示会话回收策略（默认 `archive` / 可选 `keep`）、触发规则预览与「同宿主 + 同模型」`未形成异构` 黄色轻提示。
3. **360px 原生窄屏与令牌同源原则**：全部复用 `src/ui/components/ui/*`（`Alert`、`Badge`、`Button`、`Item`、`Select`、`Switch`、`Tabs`）与 `globals.css` / `office.css` 语义令牌，确保在 360px 窄侧栏（内宽约 336px）与 540px / 680px 常规宽屏下零裁切、零横向溢出。

---

## 2. 统一员工模型对照（`lifecycle: 'resident' | 'ephemeral'`）

| 对比维度 | 固定岗位 (`lifecycle: 'resident'`) | 临时岗位 (`lifecycle: 'ephemeral'`) |
| --- | --- | --- |
| **组件与视觉风格** | `TeamOffice` / `TeamSheet` / `RoleDetailSheet` 原生样式 | **100% 复用同一套组件与视觉风格**（无虚线大框、无地毯分区、无独立表单区） |
| **典型角色** | `Control` / `Planner` / `Sensor` / `Worker-A` / `Worker-B` / `Judge` | Wave 1 内置 `Challenger`；Wave 2 通过 `+ 新增自定义角色` 单选 `临时岗位` 创建 |
| **办公室占位与动效** | 固定驻留 `.gtd-office-room` | **空闲零占位（无第 7 空桌）**；运行时同样式进驻 `.gtd-office-room`，仅附 **3 处克制动效标记**（240ms 进退场淡入淡出 + 铭牌 2.4s 微点与 `临时` Badge + 底座 3s 低饱和天青光环） |
| **TeamSheet 列表排布** | 原有 `<ItemGroup>` 单列列表行 | **平级放入同一 `<ItemGroup>` 单列列表**（同样式、同行高），行内多一枚轻量 `临时` 角标（前置呼吸小点），窗口状态固定为 `新窗` |
| **窗口绑定机制** | `per-role` / `pool` 支持绑本窗或固定对话；未绑时计入待绑定红点 | **禁止绑定固定窗口**（隐藏 `RoleDetailSheet` 绑窗按钮与 `conversationId` 输入，附说明 `临时岗位：每次任务自动新开干净窗口，用完自动归档`）；不计入 `pendingTeamCount` |
| **上下文与回收策略** | 长会话延续或池槽位复用 | 每次任务调用 `createSession` 开启干净上下文；完成后默认 `archiveSession` 自动归档（可选 `keep` 保留） |
| **异构性检查** | `Judge` 与 `Worker` 校验 GitHub 账号避免同号自审 | `Challenger` 额外校验 `hostId + model` 是否与产物作者重合，命中时在 `RoleDetailSheet` 展示 `未形成异构` 黄色轻提示 |
| **权限与并发保护** | 可认领租约、修改代码、推进阶段、审批合并 | Wave 1 `Challenger` 强制 **只读评审（Read-Only）**，不抢占 `Worker` 租约，支持 `round N / maxRound` 往返熔断 |

---

## 3. 状态流转 Mermaid 图

```mermaid
flowchart TD
    Idle["1. 常态空闲<br/>办公室保持 6 个常驻工位<br/>无第 7 空桌 / 零视觉噪音"] -->|"PR 命中触发规则<br/>(例如进入 stage:judge 前)"| Preflight{"2. 前置就绪与异构校验"}

    Preflight -->|"目标端离线 / 模型不可用"| BlockedErr["5a. 异常阻塞态<br/>动态记录与配置提示离线/不可用<br/>不产生幽灵空桌"]
    Preflight -->|"同宿主+同模型"| HeteroWarn["4b. 未形成异构提示<br/>RoleDetailSheet 展示黄色轻提示<br/>(不阻断但醒目提醒)"]
    Preflight -->|"目标端与模型就绪"| Spawn["createSession 创建干净上下文<br/>标记只读评审 (read-only)"]
    HeteroWarn --> Spawn

    Spawn --> GuestActive["2. 240ms 微浮淡入 .gtd-office-room<br/>统一工位风格 + 铭牌微点临时角标 + 底座 3s 光环<br/>新窗 | hostId | #101 评审 1/2"]

    GuestActive -->|"评审意见回写成功<br/>未超熔断上限"| Cleanup{"会话回收策略?"}
    GuestActive -->|"与上游往返达上限<br/>(如 2/2 轮未收敛)"| CircuitBreak["5b. 往返熔断态<br/>停止自动重审 + 转交 stage:human-gate<br/>保留熔断摘要待人工拍板"]

    Cleanup -->|"archive (默认)"| Archive["执行 archiveSession 自动归档"]
    Cleanup -->|"keep (可选)"| Keep["保留会话供人工复核"]

    Archive --> Receipt["3. 240ms 淡出退场恢复 6 工位<br/>ActivityView 与 TaskSheet 写入归档回执"]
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
| 卡片与名牌表面 | `--card` | `#ffffff` | `#0b1120` | 工位名牌、`ItemGroup` 列表、抽屉表面 |
| 次级柔底 | `--muted` | `#f8fafc` | `#111827` | 触发规则预览区、归档回执折叠区 |
| 基础边框与分割线 | `--border` | `#e2e8f0` | `#1f2937` | 卡片外框、`ItemGroup` 分割线 |
| 主文本 | `--foreground` | `#0f172a` | `#f1f5f9` | 角色名、单号、表单标题 |
| 次级说明文本 | `--muted-foreground` | `#64748b` | `#94a3b8` | 耗时、禁用固定绑窗说明 |
| 临时岗位微标与光环 | `sky-500` (`Badge info`) | 框 `#0ea5e959` / 底 `#0ea5e91a` / 字 `#0369a1` | 框 `#0ea5e959` / 底 `#0ea5e926` / 字 `#7dd3fc` | 铭牌/行内「• 临时」徽标、底座 3s 低饱和天青光环 |
| 异构告警 / 熔断 / 离线 | `amber-500` (`Alert warning`) | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#92400e` | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#fde68a` | 「未形成异构」轻提示、往返熔断提示、目标端离线 |
| 严重阻断 / 模型不可用 | `--destructive` (`Alert destructive`) | `#dc2626`（底 `#dc26261a`） | `#ef4444`（底 `#ef44441a`） | 模型不可用导致评审中止、目标端彻底不可达 |
| 自动归档完成 | `emerald-500` (`Badge success`) | 框 `#10b9814d` / 底 `#10b98126` / 字 `#047857` | 框 `#10b9814d` / 底 `#10b98126` / 字 `#6ee7b7` | `archiveSession` 成功回执（「已归档」徽标与 Toast） |

---

## 5. 六大核心画面与交互态规格

### 5.1 画面一：常态空闲（常规宽度 + 360px 窄屏）

- **布局规范**：
  - 办公室区域（`TeamOffice`）顶栏标题：`团队工位` + 常驻状态圆点统计（如 `6 空闲`）+ 右侧 `管理团队` 按钮。
  - 主地板（`.gtd-office-room[data-seats="6"]`）严格渲染 6 个常驻工位：`Control`、`Planner`、`Sensor`、`Worker-A`、`Worker-B`、`Judge`。
  - **禁止出现第 7 张空桌或灰色占位工位**：当无临时岗位运行中时，临时工位不渲染（0 高度）。
  - **徽标隔离规则**：即使 `Challenger` 未启用或尚未触发，`管理团队` 按钮上的待绑定角标（`pendingTeamCount`）保持隐去，不把临时岗位算作「待绑定窗口」。
- **高保真视觉预览**：详见 [01-idle-desktop-and-360px.png](assets/01-idle-desktop-and-360px.png)

---

### 5.2 画面二：临时岗位进场执行中（统一员工样式 + 3 处克制动效标记）

- **100% 统一视觉规范（Spec-Rev r5）**：
  - 复用真实 `src/ui/components/TeamOffice.tsx` 与 `src/ui/office.css`（`.gtd-office-room`）；
  - `Challenger` 与 6 个常驻角色共用**完全相同的**像素角色桌椅、铭牌背景（`--card`）、字体、圆角、任务气泡（`.gtd-desk-bubble`）与响应式排布（`680px` 自然排布为 `4 + 3`，`360px` 自然折行为 `3 + 3 + 1`）；
  - **严禁**画虚线蓝大框、**严禁**画双区地毯或分区分隔。
- **仅通过 3 处克制动效标记区分临时岗位**（全部遵循 `@media (prefers-reduced-motion: reduce)` 自动降级为静态）：
  1. **进/退场微浮淡入淡出（240ms）**：空闲时不留第 7 空桌；触发进入时以 `240ms` `opacity 0 -> 1` + `translateY(6px -> 0)` 浮现，完成后自动归档并以 `240ms` 淡出退场（见图底部 3 帧动效示意条）；
  2. **铭牌内「2.4s 呼吸天青微点 + `临时` `Badge`」**：复用标准 `Badge variant="info"`，保持铭牌尺寸与网格对齐不被破坏；
  3. **底座 3s 低饱和天青呼吸光环**：在像素头像底座位置（同 `.gtd-office-here-glow` 结构）叠加 3s 低饱和天青光环，亮/暗色均柔和克制、不改变卡片尺寸。
- **线框结构（680px `4 + 3` 与 360px `3 + 3 + 1` 同源排布）**：

```text
[常规宽度 680px：TeamOffice.tsx 原生 .gtd-office-room (4 + 3)，无虚线大框/无双区地毯]
+------------------------------------------------------------------------+
| 团队工位  ● 2 忙碌  ● 5 空闲                                [ 管理团队 ] |
+------------------------------------------------------------------------+
|   [Control]        [Planner]          [Sensor]           [Worker-A]    |
|   ●本窗 | 空闲      他窗 | 空闲         新窗 | 空闲         新窗 | 空闲   |
|   @antigravity     @antigravity       @codex             @codex        |
|                                                                        |
|         [#101 编码 3/5]                     [#101 评审 1/2]             |
|         [Worker-B]         [Judge]          [Challenger [• 临时]]      |
|         新窗 | 忙碌         远端 | 空闲       新窗 | 忙碌 (底座天青光环)   |
|         @codex             @antigravity     @antigravity               |
+------------------------------------------------------------------------+
| 3 帧动效示意: [1. 进场浮现 240ms] -> [2. 在席双呼吸] -> [3. 归档淡出 240ms] |
+------------------------------------------------------------------------+
```

- **高保真视觉预览（680px Light + 360px Light/Dark）**：详见 [02-guest-active-light-dark.png](assets/02-guest-active-light-dark.png)

---

### 5.3 画面三：完成退场与自动归档回执

- **退场即时反馈**：
  - `Challenger` 将只读评审意见回写 GitHub（例如 `#101` PR 评论）并由宿主执行 `archiveSession` 后：
    1. 办公室内的 `Challenger` 工位以 `240ms` 淡出退场，办公室恢复纯净 6 常驻工位；
    2. 弹出 1 条轻量 Toast：`Challenger 已完成 #101 评审并自动归档会话`。
- **双处可回查归档回执（零 `conversationId` / 零私有链接泄露）**：
  1. **活动与运行（`ActivityView` -> 「最近派发与临时专家回执」）**：展示 `已归档`（或 `已保留`）+ `临时 | 只读评审` + `Challenger -> #101`，展开可查目标端、模型、轮次与结论摘要。
  2. **任务详情（`TaskSheet` -> 「动态」Tab）**：在对应任务（如 `#101`）的调度回执块中保留同一条结构化摘要。
- **高保真视觉预览**：详见 [03-exit-archive-receipt.png](assets/03-exit-archive-receipt.png)

---

### 5.4 画面四：「管理团队 (`TeamSheet`)」100% 复用单列列表

- **100% 复用单列 `<ItemGroup>`（Spec-Rev r5）**：
  - 点击 `TeamOffice` 右上角「管理团队」打开真实 `src/ui/components/TeamSheet.tsx`（标题 `团队成员` / `本仓库的全部角色与窗口去向，点击查看详情与设置`）。
  - **彻底取消** `Separator`、独立「临时专家」大分区、虚线天青配置卡片与 Wave 2 虚线占位块，**彻底取消**双 Tab 拆分。
  - 直接把 `Challenger`（以及后续自定义临时岗位）与 `Control` / `Planner` / `Sensor` / `Worker` / `Judge` **平级放入同一个原有 `<ItemGroup>` 单列列表中**，样式、行高、字体、间距、头像与右箭头 `>` 完全一致。
  - **临时岗位行内最小正交标记**：
    1. 标题行仅多一枚同款轻量 `临时` `Badge`（前置 2.4s 呼吸小点）；
    2. 窗口状态固定显示 `新窗`（不显示 `本窗` / `他窗`，不出现「绑定 / 绑本窗口」按钮）；
    3. 底部保持原有 `+ 新增自定义角色` **单一按钮**（不新增第二个新增按钮）；
    4. 360px Light/Dark 下零裁切、零横向溢出（含 `Control` 行 `#ctrl` 完整显示）。
- **线框结构（540px 与 360px 共用单列 `<ItemGroup>`）**：

```text
+-------------------------------------------------------------------+
| 团队成员                                                      [X] |
| 本仓库的全部角色与窗口去向，点击查看详情与设置                    |
+-------------------------------------------------------------------+
| +---------------------------------------------------------------+ |
| | (O) Control    [已就绪] [@acme-bot]                 [渠道]  > | |
| |     ● 本窗  @antigravity  ● #ctrl                             | |
| +---------------------------------------------------------------+ |
| | (E) Planner    [已就绪] [@acme-bot]                         > | |
| |     他窗  @antigravity  Planner 规划窗口                      | |
| +---------------------------------------------------------------+ |
| | (R) Sensor     [已就绪] [@acme-bot]                         > | |
| |     ✦ 新窗  @codex                                            | |
| +---------------------------------------------------------------+ |
| | (<) Worker     [已就绪 2/2] [@acme-bot]                     > | |
| |     ✦ 新窗  @codex                                            | |
| +---------------------------------------------------------------+ |
| | (J) Judge      [已就绪] [@acme-bot]                         > | |
| |     远端  @antigravity  固定窗口（远端节点）                  | |
| +---------------------------------------------------------------+ |
| | (B) Challenger [• 临时] [已就绪] [@acme-bot]                > | |
| |     ✦ 新窗  @codex                                            | |
| +---------------------------------------------------------------+ |
+-------------------------------------------------------------------+
| [                    + 新增自定义角色                           ] |
+-------------------------------------------------------------------+
```

- **高保真视觉预览**：
  - 常规宽度（540px Light + Dark）：详见 [04-team-manage-ephemeral-config.png](assets/04-team-manage-ephemeral-config.png)
  - 360px 窄屏（Light + Dark，零裁切零溢出）：详见 [04b-team-manage-360px.png](assets/04b-team-manage-360px.png)

---

### 5.5 画面五：异常态与 360px 窄屏适配

1. **异常态 A：目标端离线 / 模型不可用**：`RoleDetailSheet` / `HostTargetSelect` 显示 `Alert variant="warning"`（离线）或 `Alert variant="destructive"`（模型不可用），办公室不生成死桌，并在 `ActivityView` 记录带 `告警` 徽标的跳过回执。
2. **异常态 B：与上游往返达到熔断上限**：达到默认 `2/2` 轮未收敛时，停止自动重审并转交 `stage:human-gate`，工位按 `240ms` 淡出归档，`ActivityView` 与 `TaskSheet` 写入熔断回执。
3. **360px 窄屏约束（内宽 336px）**：行头标题与徽标组加 `min-w-0 flex-wrap gap-1`，长模型名与告警正文启用 `[overflow-wrap:anywhere]`，确保 `scrollWidth <= clientWidth`。
- **高保真视觉预览（含亮/暗语义色板标注）**：详见 [05-exceptions-360px-and-palette.png](assets/05-exceptions-360px-and-palette.png)

---

### 5.6 画面六：复用 `RoleDetailSheet`（临时岗位详情与新建类型选择）

- **完全复用 `src/ui/components/RoleDetailSheet.tsx`（仅按 `lifecycle === 'ephemeral'` 体现最小正交差异）**：
  - 用户点击 `TeamSheet` 中任意临时岗位行（如 `Challenger`）即打开复用的 `RoleDetailSheet`（含 `概览` 与 `设置` 双 Tab）：
  1. **隐藏固定绑窗入口 + 简短说明**：
     - 在 `概览` Tab 的「接收窗口」区块隐去「绑定 / 更换 / 解除」按钮，在 `设置` Tab 隐去 `per-role` 固定绑窗选项与 `Conversation ID` 输入框；
     - 统一展示一行轻提示：`临时岗位：每次任务自动新开干净窗口，用完自动归档`。
  2. **复用原有表单并增量展示 3 项关键信息**：
     - **复用表单**：保留并复用原有目标端（`HostTargetSelect` / `hostId`）、`显示名称`、`Unit 单元标识`、`启用该角色订阅` 开关、`主模型`（`model`）、`降级回退链`（`fallbackModels`）、`GitHub 账户` 与底部 `删除角色` / `保存` 按钮；
     - **增量 1 — `未形成异构` 黄色轻提示**：当 `hostId + model` 与产物作者（如 `Worker`）重合时，顶部显示 `Alert variant="warning"`：`未形成异构`；
     - **增量 2 — 会话回收策略**：下拉选择器（默认 `自动归档 (archive)` / 可选 `保留会话 (keep)`）；
     - **增量 3 — 触发规则预览**：只读摘要卡展示触发时机（如 `监听 PR | ALL: stage:judge | 最大往返: 2 轮 | 权限: 只读评审`）。
  3. **`+ 新增自定义角色` 岗位类型单选**：
     - 点击 `TeamSheet` 底部唯一 `+ 新增自定义角色` 按钮打开 `RoleDetailSheet`（新建态）时，顶部新增单选 `岗位类型：固定岗位 | 临时岗位`；选中 `临时岗位` 后即自动隐去固定绑窗配置、应用默认 `archive` 回收策略并复用同一套保存链路。
- **高保真视觉预览（540px Light/Dark + 360px Overview + 新建角色类型单选）**：详见 [06-role-detail-ephemeral.png](assets/06-role-detail-ephemeral.png)

---

## 6. 360px 布局规范、Wave 边界与 Anti-Goals

### 6.1 360px 布局硬约束清单

| 组件区域 | 360px 规则 | 禁止事项 |
| --- | --- | --- |
| `TeamOffice` 统一工位 | 复用 `.gtd-office-room` 原生自适应（680px `4 + 3`，360px `3 + 3 + 1`），铭牌 `临时` 角标不撑破宽度，底座光环不改变工位盒尺寸 | 禁止画虚线蓝大框、禁止画双区地毯/分区分隔、禁止空闲态留第 7 空桌 |
| `TeamSheet` 单列列表 | 100% 复用 `<ItemGroup>` 单列行与底部唯一 `+ 新增自定义角色` 按钮，`#ctrl` 与 `临时` 角标零截断零溢出 | 禁止追加 `Separator` + 独立「临时专家」分区、禁止画虚线表单卡或双 Tab |
| `RoleDetailSheet` 详情与设置 | 全量表单字段 `grid-cols-1 sm:grid-cols-2`，360px 自动单列堆叠，`SelectTrigger` / `Input` 带 `w-full min-w-0` | 禁止出现「绑定固定窗口 / Conversation ID」入口 |
| `Alert` 告警卡片 | 图标 `shrink-0`，正文 `min-w-0 flex-1 [overflow-wrap:anywhere]` | 禁止单行 `truncate` 截断「未形成异构」或熔断原因 |

### 6.2 Wave 1 vs Wave 2 边界

| 能力项 | Wave 1（本次确认范围） | Wave 2（后续演进预留） |
| --- | --- | --- |
| 角色范围 | 内置 `Challenger`（`lifecycle: 'ephemeral'`） | 通过 `+ 新增自定义角色` 单选 `临时岗位` 创建自定义临时专家 |
| 权限模式 | 强制只读评审（`read-only`） | 按角色声明细分只读 / 建议补丁权限 |
| 触发规则 | `RoleDetailSheet` 展示触发规则预览与启停开关 | 复用标签规则编辑器自定义触发条件 |
| 会话回收 | `archive`（默认）或 `keep` | 支持按专家配置保留时长与批量归档 |
| 异构检测 | 校验 `Challenger` 与 `Worker` 的 `hostId + model` 重合轻提示 | 扩展多专家矩阵间的模型家族异构评分 |

### 6.3 Anti-Goals（明确不做）

1. **不在本设计单修改任何 `src/**`、`package.json`、`scripts/**` 或 `factory/**`**；须人类确认后再拆分实现切片。
2. **严禁再画虚线蓝大框、双工位区地毯分区、双 Tab 或独立的「临时专家」大表单块**。
3. **严禁修改现有固定岗位 `TeamOffice.tsx` / `TeamSheet.tsx` / `RoleDetailSheet.tsx` 的视觉风格或另起第二套新增按钮**。
4. **不在临时岗位表单中暴露「绑定固定窗口」「绑定本窗口」「Conversation ID」入口**；不在 UI 中暴露未脱敏 `conversationId`、Token 或私有附件 `downloadUrl`。

---

## 7. 供 `yuec` 确认的决策清单

请确认以下 4 项 `Spec-Rev: r5` 终版设计后，再拆分代码实现切片：

1. **统一办公室样式 + 3 处克制动效**：`Challenger` 与 6 个常驻角色 100% 共用 `.gtd-office-room` 像素工位/铭牌/气泡风格（无虚线大框、无双区地毯），仅以「进退场 240ms 微浮淡入淡出」「铭牌 2.4s 微点 + `临时` Badge」「底座 3s 低饱和天青光环」区分，空闲不留空桌，是否认可？
2. **TeamSheet 单列列表平级展示**：取消 `Separator` 与下方独立「临时专家」表单块，直接把 `Challenger` 平级放入原有 `<ItemGroup>`（仅多 `临时` 角标与固定 `新窗` 状态），底部保留唯一 `+ 新增自定义角色` 按钮，是否认可？
3. **复用 `RoleDetailSheet` 承载详情与设置**：点击 `Challenger` 打开完全复用的 `RoleDetailSheet.tsx`，仅按 `lifecycle === 'ephemeral'` 隐藏绑窗入口并附禁绑说明、增量展示 `archive / keep` 回收策略、触发规则预览与 `未形成异构` 轻提示，并在 `+ 新增自定义角色` 提供 `岗位类型：固定岗位 | 临时岗位` 单选，是否认可？
4. **默认阈值**：回收策略默认 `archive`（可选 `keep`），`hostId + model` 与 `Worker` 重合时提示 `未形成异构`（不硬阻断），默认往返熔断上限 `2` 轮后转 `stage:human-gate`，是否认可？
