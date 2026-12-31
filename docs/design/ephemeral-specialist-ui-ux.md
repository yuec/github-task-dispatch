# 极简统一临时岗位（Ephemeral Role）与 Challenger UI/UX 终版设计规格

> 状态：**终版设计稿（Issue #436，Spec-Rev: r3，待人类 `stage:human-gate` 审阅确认后更新实现单 `#428`）**
>
> 定稿口径来源：Slack 线程 `1798702097.356999`（`r1..r3` 全部定稿指令）。
>
> 视觉与组件基线：100% 复用仓库现有 [TeamOffice.tsx](../../src/ui/components/TeamOffice.tsx)、[TeamSheet.tsx](../../src/ui/components/TeamSheet.tsx)、[RoleDetailSheet.tsx](../../src/ui/components/RoleDetailSheet.tsx)、[RoleSettingsForm.tsx](../../src/ui/components/RoleSettingsForm.tsx)、[RoleAvatar.tsx](../../src/ui/components/RoleAvatar.tsx) 与 `src/ui/components/ui/*`（shadcn/ui 语义令牌、像素办公室语言、360px 窄侧栏约束）。
>
> 隐私与卫生说明：本文档与全部预览图均使用脱敏虚构单号（`#101` / `#102`）与虚构仓库 `acme/demo-app`，不含真实私有仓库名、`conversationId`、Token 或中点字符（`U+00B7`）。

---

## 1. 核心设计原则（极简统一口径）

1. **所有员工 UI 风格 100% 保持一致**：代码实现直接复用现有固定岗位组件 `TeamOffice.tsx`、`TeamSheet.tsx`、`RoleDetailSheet.tsx`、`RoleSettingsForm.tsx`，仅通过 `lifecycle: 'resident' | 'ephemeral'` 属性区分，不分裂第二套视觉系统。
2. **严禁任何工位区着色、脚底光环与铭牌增塞**：
   - 严禁给工位区加蓝色或任何彩色背景色、脚底光环、虚线蓝大框或地毯分区；
   - **严禁在 `TeamOffice` 小人下方铭牌卡片内添加 `临时` 标签或微点**（铭牌结构与字段密度和 6 位固定角色 100% 一致）；
   - 严禁 `TeamSheet` 双 Tab（`常驻团队 | 临时专家`）、严禁 `Separator` 分区、严禁独立「临时专家」表单块、严禁 Wave 2 虚线占位块、严禁第二个新增按钮；
   - 严禁在 `Control` 等常驻待绑定红点（`pendingTeamCount`）中计入临时岗位。
3. **1:1 等大像素小人 + 桌子配色/发饰区分硬性约束（AC-1）**：
   - 临时岗位（如 `Challenger`）在 `TeamOffice` 工位立绘与 `TeamSheet` / `RoleDetailSheet` 圆形头像中**必须使用与 6 位常驻角色完全 1:1 等大（同身高、同头身比、同占桌比例、同像素线条粗细与色温）的「人类小人形象」**（**严禁偏小、严禁机器人/机械头像或 SVG 机器人图标**，须替换 `RoleAvatar.tsx` 对 `custom` 角色回退 `<Bot />` 的默认分支）；
   - **视觉区分仅靠「不同颜色的桌子」+「小人发饰/小配饰」**：桌面采用柔和协调的浅灰木/浅青灰桌面（区别于常驻角色的暖橙木桌），小人佩戴醒目发卡发饰与胸前访客挂绳工牌，并保留可选 240ms 进退场淡入淡出动画（受 `prefers-reduced-motion: reduce` 控制）。
4. **行为差异**：禁止绑定固定会话窗口（每次任务自动新开干净窗口，完成后默认执行 `archiveSession` 自动归档）。

---

## 2. 生命周期差异对照（`resident` vs `ephemeral`）

| 对比维度 | 固定岗位 (`lifecycle: 'resident'`) | 临时岗位 (`lifecycle: 'ephemeral'`) |
| --- | --- | --- |
| **典型角色** | `Control` / `Planner` / `Sensor` / `Worker-A` / `Worker-B` / `Judge` | 内置 `Challenger` 及用户新建的临时岗位 |
| **像素形象与体量** | 6 位常驻人类像素小人 + 暖橙木桌 | **1:1 等大**同画风人类像素小人（严禁偏小、严禁机器人） |
| **视觉区分位置** | 暖橙色木桌 | **仅靠「浅灰木桌面配色」+「发卡发饰 / 挂绳工牌」**（外加可选 240ms 进退场淡入淡出） |
| **办公室铭牌与占位** | 常驻 6 工位（`.gtd-office-room`） | **空闲时不留第 7 空桌**；在席时以 **100% 相同铭牌结构**（零 `临时` 标签/微点）进入 `.gtd-office-room` |
| **团队管理列表** | 位于 `TeamSheet` 单列 `<ItemGroup>` | **平级放入同一 `<ItemGroup>`**，使用同款人类像素圆形头像，窗口态固定显示 `新窗`，文末展示 `自动归档`（不整行染色） |
| **详情与设置** | 展示并可操作固定窗口绑定 / 解除 / `routeMode` | **隐藏固定绑窗入口**，仅提示 `临时岗位：每次任务自动新开干净窗口，用完自动归档`，增量展示回收策略、规则预览与异构轻提示 |
| **新增入口** | 底部唯一 `+ 新增自定义角色` 按钮 | 复用同一按钮与表单，仅在顶部增加 `岗位类型：固定岗位 \| 临时岗位` 单选 |
| **会话回收** | 长驻窗口或手动维护 | 完成后默认执行 `archiveSession` 自动归档（可选 `keep` 保留复核） |

---

## 3. 状态流转与回收闭环

```mermaid
flowchart TD
    Idle["1. 常态空闲<br/>办公室保持 6 常驻工位<br/>无第 7 空桌 / 零视觉噪音"] -->|"命中触发规则<br/>(如 PR 进入 stage:judge 前)"| Preflight{"2. 就绪与异构校验"}

    Preflight -->|"同宿主 + 同模型"| HeteroWarn["设置/回执标记未形成异构<br/>(黄色轻提示，不阻断)"]
    Preflight -->|"就绪"| Spawn["自动新开干净窗口 (ephemeral)"]
    HeteroWarn --> Spawn

    Spawn --> Active["3. TeamOffice 等大入席 (240ms 微浮淡入)<br/>1:1 等大小人 + 浅灰木桌 + 发饰/挂绳 + 同款 3 行铭牌"]
    Active -->|"评审回写完成"| Cleanup{"会话回收策略"}
    Cleanup -->|"archive (默认)"| Archive["archiveSession 自动归档<br/>240ms 微浮淡出恢复 6 工位"]
    Cleanup -->|"keep (可选)"| Keep["保留会话供复核<br/>工位 240ms 淡出恢复 6 工位"]
```

---

## 4. 四大核心画面规格与实测图对照

### 4.1 常态空闲：`TeamOffice.tsx`（无第 7 空桌）

- 无临时岗位执行时，`.gtd-office-room` 严格维持 6 个常驻工位，底部不出现空白占位桌；
- `管理团队` 按钮待绑定红点（`pendingTeamCount`）忽略所有 `lifecycle: 'ephemeral'` 岗位。
- 预览参考：[01-idle-desktop-and-360px.png](assets/01-idle-desktop-and-360px.png)

### 4.2 临时岗位在席：`TeamOffice.tsx` 等大小人 + 异色桌/发饰 + 铭牌零 `临时` 标签（AC-1 / AC-2）

- **1:1 等大一致 + 铭牌结构 100% 统一**：
  - `Challenger` 与 6 位常驻角色保持完全相同的身高、头身比、占桌比例（约占单元格宽 `85%`、高 `89%`），直接进入 `.gtd-office-room`（`data-seats="7"`）自适应网格：680px 下 4+3 居中排布，360px 窄屏下 3+3+1 居中延展木地板；
  - **彻底移除铭牌内的 `临时` 标签与呼吸微点**：铭牌仅保留 3 行标准结构（第 1 行：`Challenger`；第 2 行：`新窗 | 忙碌`；第 3 行：`@antigravity`），卡片底色、字体、圆角与 `.gtd-desk-bubble` 任务气泡（`#101 只读评审 1/2 | fix: 补齐边界空值校验`）完全同源；
  - **零蓝色/彩色工位背景、零脚底光环、零虚线蓝框、零地毯分区**。
- **仅 2 项克制区分**：
  1. **浅灰木桌面配色 + 小人发饰/挂绳工牌**：柔和协调的浅灰木桌面（区别于常驻暖橙木桌）+ 天蓝发卡发饰与胸前访客挂绳工牌；
  2. **进/退场微浮淡入淡出（240ms）**：受 `@media (prefers-reduced-motion: reduce)` 控制自动降级为静态，图底附 3 帧示意条（`① 浮现入场 -> ② 在席工作 -> ③ 归档淡出`，示意小人同步采用等大异色桌+发饰版，且铭牌零 `临时` 标签）。
- **终版预览（680px Light + 360px Light/Dark + 3 帧动效示意条）**：
  详见 [02-guest-active-light-dark.png](assets/02-guest-active-light-dark.png)

### 4.3 团队管理列表：`TeamSheet.tsx` 100% 复用单列列表（AC-3）

- **单一 `<ItemGroup>` 平级列表**：
  - `Challenger` 与 `Control` / `Planner` / `Sensor` / `Worker` / `Judge` 同级排在同一个 `<ItemGroup>` 内；
  - 零双 Tab、零 `Separator` 分区、零下方独立表单块、零 Wave 2 虚线占位、零整行染色；
  - 行内头像使用与工位立绘一致的 1:1 像素人类小人圆形头像（含发卡与挂绳特征），窗口态固定显示 `新窗`（不显示 `本窗` / `他窗`）并展示 `自动归档`；
  - 底部保持唯一 **`+ 新增自定义角色`** 按钮。
- **360px 窄屏 `Control` 行防裁切要求**：
  - 在实现单 `#428` 中，须为 `TeamSheet.tsx` 列表行描述容器补充 `flex-wrap`（移除单行 `truncate` 对 `#ctrl` 徽标的挤压），确保 `360px` 视口下即使右侧存在 `渠道` 按钮，`Control` 行的 `本窗`、`@antigravity`、`#ctrl` 仍完整换行可见、零裁切、零横向溢出（`scrollWidth <= clientWidth`）。
- **终版预览**：
  - 540px Light / Dark：[04-team-manage-ephemeral-config.png](assets/04-team-manage-ephemeral-config.png)
  - 360px Light / Dark（含 `#ctrl` 完整显示验证）：[04b-team-manage-360px.png](assets/04b-team-manage-360px.png)

### 4.4 详情与设置：`RoleDetailSheet.tsx` + 新增岗位类型单选（AC-4）

点击 `TeamSheet` 中的 `Challenger` 行，打开完全复用的 `RoleDetailSheet.tsx`（含像素小人头部头像 + 轻量 `临时` `Badge` + `概览 | 设置` 原有 Tab）：

1. **禁止固定窗口绑定**：
   - 在 `概览` Tab 的「接收窗口」区块：隐藏 `绑定` / `更换` / `解除` 按钮，仅展示说明：`临时岗位：每次任务自动新开干净窗口，用完自动归档`；
   - 在 `设置` Tab：隐藏 `routeMode`（路由模式）与 `conversationId`（目标会话 UUID）输入框，顶部同位展示简短说明条：`临时岗位：每次任务自动新开干净窗口，用完自动归档`。
2. **复用原有控件 + 最小增量项**：
   - 原样复用 `执行宿主目标 (hostId)`、`启用该角色订阅` 开关、`主模型`、`降级回退链`、`删除角色`、`保存` 按钮；
   - 仅增量 3 项：
     - **同宿主同模型轻提示**（`Alert variant="warning"`）：命中与产物作者同 `hostId + model` 时显示 `未形成异构` 黄色轻提示（不阻断保存）；
     - **会话回收策略**（`Select`）：`自动归档 (archive，默认)` | `保留会话供复核 (keep)`；
     - **触发规则预览**（只读摘要框）：`监听 PR | 命中标签: stage:judge | 最大往返: 2 轮 | 权限: 仅只读评审`。
3. **`+ 新增自定义角色` 增量示意**：
   - 点击底部唯一 `+ 新增自定义角色` 打开 `RoleDetailSheet` 新建态时，仅在表单顶部增加 1 组单选：`岗位类型：固定岗位 | 临时岗位`（选中「临时岗位」时自动隐藏固定绑窗字段并默认启用 `archive` 回收）。
- **终版预览（540px Light 设置 + 540px Dark 概览 + 360px Light + 新增角色示意卡）**：
  详见 [06-role-detail-ephemeral.png](assets/06-role-detail-ephemeral.png)

---

## 5. 语义色板与 `prefers-reduced-motion` 规范

| 语义用途 | 令牌 / 配色 | Light 亮色 | Dark 暗色 | 用途说明 |
| --- | --- | --- | --- | --- |
| 临时岗位桌面 | 浅灰木桌面（精灵资产） | `#dde4ec` - `#e8edf2` | `#dde4ec` - `#e8edf2`（随房间滤镜自适应） | 与常驻暖橙木桌形成克制视觉区分 |
| 临时标识徽标（列表/详情） | `Badge variant="info"` (`sky-500`) | 框 `#0ea5e959` / 底 `#0ea5e91a` / 字 `#0369a1` | 框 `#0ea5e959` / 底 `#0ea5e926` / 字 `#7dd3fc` | 仅用于 `TeamSheet` / `RoleDetailSheet`，严禁放入 `TeamOffice` 铭牌 |
| 异构轻提示 | `Alert variant="warning"` (`amber-500`) | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#92400e` | 框 `#f59e0b59` / 底 `#f59e0b1a` / 字 `#fde68a` | `未形成异构` 黄色轻提示 |
| 静态无障碍降级 | `@media (prefers-reduced-motion: reduce)` | 禁用 240ms 进退场位移 | 禁用 240ms 进退场位移 | 依靠浅灰木桌 + 发饰/挂绳工牌清晰辨识 |

---

## 6. 实现单 `#428` 交付检查清单与 Anti-Goals

### 给 `#428` 的工程落地清单

1. **像素资产与 `RoleAvatar.tsx`**：将 1:1 等大 `Challenger` 人类像素立绘（浅灰木桌 + 天蓝发卡发饰 + 访客挂绳工牌 + 放大镜/夹板）补入办公室精灵图（或独立资产），并在 `RoleAvatar.tsx` 中为临时专家渲染同款人类像素小人圆形头像，彻底清除 `Bot` 机器人图标回退。
2. **`TeamOffice.tsx` & `office.css`**：基于 `lifecycle === 'ephemeral'` 渲染等大同风格工位（空闲隐藏、在席 7 席自适应进入 `.gtd-office-room`，零彩色背景、零脚底光环、**铭牌零 `临时` 标签/微点**），仅通过异色木桌 + 小人发饰/挂绳与 240ms 进退场淡入淡出区分，并排除临时岗位对 `pendingTeamCount` 的计数。
3. **`TeamSheet.tsx`**：保持单一 `<ItemGroup>` 与单一 `+ 新增自定义角色` 按钮，使用同款人类像素小人头像、固定 `新窗` 与 `自动归档`，并为行描述加 `flex-wrap` 保证 `360px` 下 `Control` 行 `#ctrl` 完整不裁切。
4. **`RoleDetailSheet.tsx` & `RoleSettingsForm.tsx`**：根据 `lifecycle === 'ephemeral'` 隐藏固定绑窗入口并展示说明文案，增量 `会话回收策略`、`触发规则预览`、`未形成异构` 轻提示与新建态 `岗位类型` 单选。

### Anti-Goals（严禁越界）

- **严禁在 `TeamOffice` 小人下方铭牌卡片内添加 `临时` 标签或微点**；
- **严禁把临时小人与桌子画得比 6 位固定角色小**；
- 严禁给工位区加蓝色或任何彩色背景色、地毯分区、虚线蓝大框或脚底蓝光环；
- 严禁在 `TeamOffice`、`TeamSheet`、`RoleDetailSheet` 或 `TaskSheet` 中使用任何机器人 / 机械头像或图标；
- 严禁画出双 Tab、独立 `临时专家` 配置表单或 Wave 2 占位块；
- 本设计单（`#436`）严禁修改任何 `src/**`、`package.json`、`scripts/**` 或 `factory/**`。
