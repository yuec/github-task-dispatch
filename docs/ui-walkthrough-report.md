# GitHub Task Dispatch 插件侧栏 UI 全流程走查报告

> 当前版本的操作路径见[团队工位、任务总览与共享对话](./office-workflow.md)。以下为早期版本的走查记录。

> 走查基线：`main` 分支 `3742fb9`（含 #8 / #12 / #14 角色工位与抽屉改造），覆盖 `src/ui/*` 全量源码逐行核验。
> 约束边界：本报告仅做问题梳理与修复切片规划，未修改任何业务源码、`package.json` 或 `factory/` 配置。

---

## 一、核心流程与状态矩阵

### 1.1 端到端主链路状态流转

```mermaid
flowchart TD
    Boot["启动连接 MCP Host"] -->|"!state 初始加载/连接失败"| InitErr["Skeleton + errorMsg 横幅"]
    Boot -->|"!convId 无会话上下文"| Gate["SessionGateView (识别/隔离提示)"]
    Gate -->|"识别成功 convId"| RepoCheck{"activeRepo 且 !changingRepo?"}
    Boot -->|"已取得 convId"| RepoCheck
    RepoCheck -->|"否 (空仓/切换中)"| Connect["ConnectRepoView (工作区/搜索/手动接入)"]
    Connect -->|"接入或关联成功"| ModeCheck{"activeSubs.length > 0?"}
    RepoCheck -->|"是"| ModeCheck
    ModeCheck -->|"否 (待配置模式)"| Mode["ModeSetupView (极简/Factory v3/自定义)"]
    Mode -->|"选择 Factory v3"| FactoryWiz["FactoryInitDialog (选项 -> 确认)"]
    FactoryWiz -->|"完成"| Workspace["主工作区 (Header + NextStep + Tabs + IdentityBar)"]
    Mode -->|"极简/自定义保存"| Workspace
    ModeCheck -->|"是"| Workspace
    Workspace -->|"任务 Tab"| Tasks["TasksView (角色工位 / 阶段列表)"]
    Tasks -->|"角色卡片 (pending>0 或 Control消息)"| RoleDrawer["RoleStationsView Sheet 抽屉"]
    RoleDrawer -->|"点击任务行"| TaskSheet["TaskSheet 详情抽屉 (隐藏上层抽屉)"]
    TaskSheet -->|"关闭返回"| RoleDrawer
    TaskSheet -->|"点击 Slack 讨论"| Messages["ChannelMessagesView + ThreadSheet"]
    Workspace -->|"消息 Tab (已连渠道)"| Messages
    Workspace -->|"顶栏铃铛 / 消息告警"| Activity["ActivitySheet / ActivityView"]
    Workspace -->|"底栏 IdentityBar"| Bind["TeamSheet / RoleDetailSheet / WindowBindDialog"]
```

### 1.2 五大模块关键路径与状态矩阵

| 模块 | 覆盖文件 | 正向路径 | 空态 / 加载态 | 错误 / 异常恢复 | 已定位断点 / 风险摘要 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 启动与仓库接入** | `App.tsx`, `SessionGateView.tsx`, `ConnectRepoView.tsx`, `ModeSetupView.tsx`, `FactoryInitDialog.tsx`, `RepoSwitcher.tsx`, `RepoSettingsDialog.tsx`, `AppHeader.tsx` | 启动加载 -> 识别本窗口 -> 自动识别工作区 -> 接入或关联 -> 模式选择 / Factory v3 向导 -> 主工作区 | `!state` 显示 3 块 `Skeleton`；`ghReposLoading` 显示 3 行骨架；无仓库显示 `EmptyState`；`ModeSetupView` 默认选中极简模式 | `gh auth` / `Sidecar` 异常显示顶栏横幅与「重新检查」；目录选择器不支持时可手动填路径；`gh` 列表失败允许手动 `owner/name` | `App.tsx:963-996, 2019` 换仓即解绑且「返回」不恢复；`ConnectRepoView.tsx:69-98` 工作区手输重复两行；`FactoryInitDialog.tsx:175, 406` Step 1 禁用无说明；`RepoSettingsDialog.tsx:168-182` 部分失败吞错误；`App.tsx:1852-1871` 连接失败后 Skeleton 永动且无重试 |
| **2. 角色、身份与窗口绑定** | `IdentityBar.tsx`, `NextStepCard.tsx`, `TeamSheet.tsx`, `RoleDetailSheet.tsx`, `RoleSettingsForm.tsx`, `WindowBindDialog.tsx`, `RoleAvatar.tsx` | 未识别 -> 一键识别 -> `NextStepCard` 逐项绑定 -> `IdentityBar` 切换角色/查看同侪 -> `RoleDetailSheet` 概览/设置 | `TeamSheet` 无角色显示 `EmptyState`；`WindowBindDialog` 加载中显示刷新态，无对话提示展开手动 UUID | `WindowBindDialog` 检测窗口占用并默认选「已有对话」；`bindingWait` / `identifyWait` 45s 超时 Toast 兜底；解绑需 `AlertDialog` 二次确认 | `RoleSettingsForm.tsx:94-139` 编辑期间不感知外部绑定更新，保存时覆盖窗口；`IdentityBar.tsx:326-531` 360px 启用 Slack 胶囊时角色名被压缩至 ~20px；`WindowBindDialog.tsx:149-174` `currentPaneUnavailable` 未禁用「当前对话」；`TeamSheet.tsx:229-248` 与 `RoleDetailSheet` 同名「绑定」按钮行为不一致 |
| **3. 任务看板、角色工位与抽屉** | `TasksView.tsx`, `RoleStationsView.tsx`, `RoleWorkstationSvg.tsx`, `TaskRow.tsx`, `TaskSheet.tsx`, `DispatchTaskDialog.tsx` | 角色工位 / 阶段列表切换 -> 搜索与分段筛选 -> 点击角色打开待办 Sheet -> 点击任务开 `TaskSheet` -> 关闭返回上层抽屉 -> 手动派发/评论 | 无任务或筛选 0 命中显示 `EmptyState` +「立即同步」；时间线无评论显示「暂无评论记录」 | 外链按钮 `stopPropagation` 防穿透；`TaskSheet` 展示 `human-override` 与租约锁警告；`DispatchTaskDialog` 预演并内联报错 | `RoleStationsView.tsx:453-467` 筛选态保留空 Pool 与无任务体忙碌卡（PR #14 Judge 项）；`RoleStationsView.tsx:649-651` Control 0 任务有消息时抽屉头显示「0 待办」（PR #14 Judge 项）；`TasksView.tsx:136-180`「进行中」统计与工位口径不一致；`RoleStationsView.tsx:473, 634` 未传 Bot 头像；`TaskSheet.tsx:314` 日志 JSON 截断不可展开 |
| **4. Slack 渠道、消息与线程** | `ChannelMessagesView.tsx`, `ChannelMessageShared.tsx`, `src/ui/components/slack/*` | 选 Bot / 一键创建并自动弹授权 -> 选频道 / 创建专属私有频道 -> 消息流 + `@提及` + 附件上传/预览 + 线程抽屉 + 关联任务双向跳转 | 未连 Slack 显示引导卡；已连 Bot 未选频道显示「尚未选择目标频道」+「选择目标频道」；无缓存消息显示同步引导 | `PermissionsUpgradeView` 与 `IssueRow` 统一收口 `account_inactive` / `channel_not_found` / `missing_scope` / Refresh Token 失效 / App 不存在手动重绑；Composer 支持拖拽/粘贴与失败重试 | `ChannelMessagesView.tsx:708-714` 遗漏 `assistant:write` 等非文件权限横幅；`ChannelMessagesView.tsx:1140` 等 5 处剪贴板无可用检测导致虚假「已复制」；`ChannelMessageShared.tsx:853-858` `catch` 分支丢弃内联恢复提示；`ChannelMessagesView.tsx:632-651` 后台未暂停 3s 轮询 |
| **5. 运行活动、健康检查与全局反馈** | `ActivityView.tsx`, `ActivitySheet.tsx`, `App.tsx`, `toaster.tsx`, `alert.tsx` | 顶栏铃铛角标 -> `ActivitySheet` 处理未送达入站消息 / 释放槽位 / 展开派发详情；全局健康检查「重新检查」；Toast 单条轮替 | `ActivityView` 无告警/占用/日志显示「暂无动态记录」；日志默认显示 20 条可「显示更多」 | 渠道投递失败/`waiting_target` 支持单条/按仓库作用域「全部重试」与「忽略」；释放槽位需二次确认 | `ActivityView.tsx:134-190` `waiting_target` 三按钮挤压内容至 ~88px；`App.tsx:789-808, 1912-1929` `errorMsg` 与弹窗错误/Toast 三重叠加且切换/返回不清理，长报错被 `truncate` 截断 |

---

## 二、分级问题清单

> 严重度说明：**P0** 阻断核心流程或造成不可恢复数据损坏；**P1** 严重体验断点、状态不一致、静默失效或窄栏结构破坏；**P2** 中等交互摩擦、视图口径偏差或次级路径缺失；**P3** 原语规范一致性、可访问性打磨与文案细节。
>
> **P0 阻断项结论**：本次全量代码走查及 239/240 自动化测试未发现完全阻断主链路的 P0 缺陷。

### 2.1 P1 问题清单（建议优先修复）

| 编号 | 位置 (`file:line`) | 复现 / 触发条件 | 当前行为 vs 预期行为 | 影响面 | 最小修复建议 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P1-1** | `src/ui/components/RoleStationsView.tsx:374-376`, `451-467`, `474-477` | 存在忙碌角色（如 `Worker-A` 正在 `stage:work` 或 `Planner` 正在 `stage:plan`）且有其他任务命中「阻塞」或搜索关键词时，切换到「阻塞」或搜索其他任务（复核 PR #14 Judge 观察项 #1）。 | **当前**：`L465` 使用 `hasActiveFilter && !hasWork && !isPool` 放行全部 `Worker Pool` 容器；同时 `L458-463` 的 `hasWork` 计入未过滤的 `isBusy`（`L453`）与 `pendingInboxCount`，而 `L376` 与 `L477` 在 `hasActiveFilter` 时隐藏无命中任务的活动卡，导致 `Worker Pool` 全员空闲仍保留容器，或忙碌角色显示「忙碌」徽标但卡片内部无任务。**预期**：筛选/搜索态下仅保留存在命中任务的角色及池容器，不显示无任务体的「空壳忙碌卡」。 | 角色工位筛选精确度与信息信噪比（#8/#12/#14 核心区） | 筛选态下 `hasWork` 仅依据 `visibleActive.length > 0 \|\| visiblePending.length > 0`（Control 仅在无搜索词且处于 `all` 时计入 `pendingInboxCount`），移除 `&& !isPool` 豁免。 |
| **P1-2** | `src/ui/components/RoleSettingsForm.tsx:94-100`, `110-139` | 打开 `RoleDetailSheet` 切至「设置」Tab，在保存前若 `4s` 轮询、`window_handshake` 或后台绑定更新了同一 `sub.id` 的 `conversationId` / `poolMembers`。 | **当前**：`L96` 仅在 `prevSubIdRef.current !== sub.id` 时才重置表单；点击「保存」时 `buildSubmitPayload()`（`L110-124`）回写表单旧快照中的 `conversationId` 和 `poolMembers`，静默覆盖最新窗口绑定。**预期**：后台窗口绑定变化不应被规则保存动作覆盖。 | 并发绑定或轮询刷新时丢失窗口绑定 | 跟踪表单脏字段，当 `sub` 更新且用户未改动 `conversationId` / `poolMembers` 时同步最新绑定；或在 `ui_save_subscription` 前合并只读绑定字段。 |
| **P1-3** | `src/ui/App.tsx:963-996`, `2014-2024` | 点击顶栏 `RepoSwitcher` ->「更换当前对话仓库」后未选新仓，直接点击底部「返回 `<activeRepo>`」。 | **当前**：`handleChangeConversationRepo`（`L969`）立即调用 `ui_unbind_conversation_repo` 清空服务端 `sessionRepo`；点击「返回」时 `L2019` 仅执行 `setChangingRepo(false)` 而不恢复 `sessionRepo` 绑定，若窗口无工作区/角色绑定，甚至因 `activeRepo` 变空导致「返回」按钮直接消失。**预期**：切换仓库取消返回时，服务端与前端的仓库关联应保持一致。 | 会话隔离模式下对话与仓库绑定状态撕裂 | 进入切换页时仅设 `setChangingRepo(true)`，待实际选中新仓库时再更新绑定；或点击「返回」时重新调用 `ui_bind_conversation_repo`。 |
| **P1-4** | `src/ui/components/ChannelMessagesView.tsx:708-714`, `857-874` | 已连接的 Slack Bot 仅缺少 `assistant:write`（如 #6 新增的轻量思考进度提示）或 `channels:join`/`groups:write` 等非 `files:*` 权限时打开「消息」Tab。 | **当前**：`L708-714` 仅保留 `files:read` 与 `files:write`；其余缺口在消息主界面完全静默隐藏，用户无法察觉功能降级，必须手动点右上角齿轮进设置才能看到。**预期**：消息主视图应展示当前 `effectiveScopeGap` 摘要并提供直达「补齐权限」入口。 | 存量 Bot 升级 `assistant:write` 等能力的可发现性 | 当 `effectiveScopeGap?.missing?.length` 非空时均提供对应提示条（文件权限为警告，其他能力缺口可为轻量提示并带「补齐权限」按钮）。 |
| **P1-5** | `src/ui/components/ChannelMessagesView.tsx:1139-1146`, `src/ui/components/ChannelMessageShared.tsx:166-175`, `src/ui/components/RepoSettingsDialog.tsx:245-255`, `src/ui/components/slack/BotIdentityCard.tsx:37-50`, `src/ui/components/slack/useSlackChannelController.ts:1224-1232` | 在 `navigator.clipboard` 为 `undefined` 的受限 Webview 宿主中点击「复制路径」「复制 YAML」「复制 Bot ID」或「复制链接」。 | **当前**：上述 5 处使用 `await navigator.clipboard?.writeText(...)`，当 `clipboard` 不存在时返回 `undefined` 而不抛异常，界面仍显示「已复制」与成功 Toast，实际剪贴板为空（仅 `useSlackChannelController.ts:1716-1731` 的 `handleCopyInvite` 正确做了存在性判断与 `execCommand('copy')` 回退）。**预期**：剪贴板不可用时应降级 `execCommand('copy')`，全失败时报错。 | 多处高频复制操作在受限容器内静默失效 | 抽离 `copyTextToClipboard(text)` 到 `src/ui/lib/utils.ts`，统一实现 `clipboard.writeText` + `textarea` 回退与真实失败抛错。 |
| **P1-6** | `src/ui/components/IdentityBar.tsx:326-531`, `src/ui/components/RoleSettingsForm.tsx:624-686`, `src/ui/components/ActivityView.tsx:134-190`, `src/ui/components/ChannelMessageShared.tsx:972-987` | 在 360px 窄侧栏中打开对应面板或触发长内容状态。 | **当前**：<br>1. `IdentityBar` 绑定 `Control` 且显示 Slack 胶囊（最宽 96px）时，右侧头像组（约 156px）+ Slack 胶囊 + 左侧头像（46px）仅留约 20px 给角色名与窗口标题；<br>2. `RoleSettingsForm` Pool 成员第二行 `w-24` + 未设 `min-w-0` 的 `Input` + `w-24` + 无 `shrink-0` 按钮，超出抽屉内宽约 326px；<br>3. `ActivityView` `waiting_target` 行右侧 3 按钮（约 188px）将左侧内容压缩至 ~88px；<br>4. `ChannelComposer` 关联任务 `<Badge>` 缺少 `max-w-full` 与 `truncate`，长标题横向溢出。**预期**：360px 窄栏下所有视图无横向溢出、核心文本可读。 | 窄侧栏（360px - 480px）核心布局可用性 | 1. 360px 下限制 `IdentityBar` 右侧最大头像数（如 2-3 个）或压缩 Slack 胶囊宽度；<br>2. `RoleSettingsForm` Pool 成员行加 `min-w-0` / `flex-wrap`；<br>3. `ActivityView` 报错消息行操作区在窄栏下换至底部行；<br>4. 关联任务 Badge 加 `max-w-full` 与内层 `truncate`。 |
| **P1-7** | `src/ui/components/ConnectRepoView.tsx:69-72`, `84-98`, `226-271` | `workspaceContext.repo` 未出现在 `ghRepos` 列表中（如 `gh` 列表拉取失败或未包含），且用户在搜索框输入与 `workspaceContext.repo` 相同的 `owner/name`。 | **当前**：`manualInList`（`L69-71`）仅检查 `ghRepos` 而未检查 `synthesizedWorkspaceItem`（`L84-91`），导致顶部 `showManualRow`（`L226`）与下方「当前对话工作区」（`L266`）同时渲染两行同一仓库的接入卡片。**预期**：同一仓库只保留一条主操作入口。 | 接入仓库页重复入口（违背最少操作与去重原则） | `manualInList` 同时检查 `workspaceSlugLower && trimmedQuery.toLowerCase() === workspaceSlugLower`（或 `Boolean(workspaceItem)`）。 |

### 2.2 P2 问题清单（体验摩擦与口径不一致）

| 编号 | 位置 (`file:line`) | 复现 / 触发条件 | 当前行为 vs 预期行为 | 影响面 | 最小修复建议 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P2-1** | `src/ui/components/RoleStationsView.tsx:648-651`, `671-676`, `680-685` | `Control` 存在待处理渠道消息（`pendingInboxCount > 0`）且 `visiblePending.length === 0`，点击 `Control` 卡片打开抽屉（复核 PR #14 Judge 观察项 #2）。 | **当前**：卡片表面已展示 `{pendingInboxCount} 消息`，但抽屉头部仍固定展示 `0 待办` 与「待处理任务列表」；抽屉内「N 条渠道消息待处理」条为纯静态信息，无快捷跳转。**预期**：0 任务有消息时抽屉头部显示 `{pendingInboxCount} 消息`，并提供跳转「消息」/「活动」按钮。 | Control 抽屉语义一致性与操作直达性 | `L649-651` 复用卡片同款条件渲染 `{visiblePending.length > 0 ? ... : hasControlInbox ? ... : null}`，并在消息提示条加「去处理」按钮。 |
| **P2-2** | `src/ui/components/TasksView.tsx:136-140`, `153-156`, `170`, `179` | Factory v3 仓库中存在尚未贴 `stage:*` 标签且无租约的开放 Issue，切换顶部「进行中 N」筛选。 | **当前**：`activeCount`（`L170`）与「阶段列表」（`L179`）使用 `isActiveTask`（要求有 `stage` 或 `active_leases`），不计入无阶段 Issue；但「角色工位」的 `matchesFilterCandidate`（`L155`）仅排除阻塞项，把无阶段 Issue 保留在「其他 / 未匹配角色」中，导致顶部数字与工位列表数量不一致。**预期**：两视图对「进行中」的判定口径一致。 | 任务看板跨视图数量与筛选结果一致性 | 在 `matchesFilterCandidate` 的 `stageSeg === 'active'` 分支同步校验 `Boolean(c.stage) \|\| hasLeases`。 |
| **P2-3** | `src/ui/components/RoleStationsView.tsx:473`, `634`、`src/ui/components/TasksView.tsx:33-51`、`src/ui/App.tsx:2124-2142`, `2175-2193` | 已连接 Slack Bot 并拥有头像，查看任务页「角色工位」或点击 `Control` 抽屉。 | **当前**：`RoleStationsView` 调用 `resolveRoleBotAvatar(sub)` 未传第二参数 `channelAccountAvatars`（且 `TasksView` 未接收该 prop），`Control` 仅显示默认图标；而底栏、团队与角色详情页均显示真实 Bot 头像。**预期**：全界面 `Control` 头像一致。 | 跨视图视觉识别一致性 | 由 `App.tsx` -> `TasksView` -> `RoleStationsView` 透传 `channelAccountAvatars`。 |
| **P2-4** | `src/ui/components/FactoryInitDialog.tsx:172-175`, `284-288`, `312-388`, `404-418` | Step 0 开启生成本地脚手架并填写无效本地路径后点击「下一步」进入 Step 1。 | **当前**：Step 0 `L406` 仅判断 `!localPath.trim()` 放行到 Step 1；进入 Step 1 后 `preview.localPathHint` 不再显示，「确认初始化」被静默置灰（`L175`）且无原因说明。**预期**：在 Step 0 即阻断无效路径，或在 Step 1 显式展示路径错误提示。 | Factory v3 初始化向导 | Step 0 「下一步」增加 `preview && !preview.localPathValid` 禁用（或 loading 时提示），并在 Step 1 同步渲染 `localPathHint`。 |
| **P2-5** | `src/ui/components/WindowBindDialog.tsx:75-88`, `149-174`, `227-231` | 处于欢迎页等非活跃对话窗格（`currentPaneUnavailable === true`），或 `ui_list_conversations` 请求失败。 | **当前**：`currentPaneUnavailable` 时仍允许点选「当前对话」并点「确认」，触发失败后原样弹回同一弹窗；`ui_list_conversations` catch 后静默置空列表，无错误提示或重试按钮。**预期**：不可用时禁用「当前对话」选项；列表读取失败时展示错误与「重试」。 | 窗口绑定向导异常恢复 | `currentPaneUnavailable` 时给 `<RadioCard value="current" disabled />`；为对话列表增加 error 状态与重试按钮。 |
| **P2-6** | `src/ui/components/TeamSheet.tsx:223-252`、`src/ui/components/NextStepCard.tsx:69-103`、`src/ui/components/RoleDetailSheet.tsx:279-299` | 当前窗口未绑定任何角色时，对比点击 `TeamSheet` 中 `per-role` 行的「绑定」、`pool` 行的「绑定」及 `RoleDetailSheet` 的「绑定」。 | **当前**：同样标注「绑定」的按钮，`TeamSheet` 对 `per-role` 立即绑当前窗口（`L230`），对 `pool`（`L241`）及 `RoleDetailSheet`（`L287`）却弹出 `WindowBindDialog`。**预期**：文案与动作预期保持一致（直接绑定则标「绑定本窗口」，弹窗选择则标「绑定...」或统一打开弹窗）。 | 角色绑定心智模型一致性 | 统一将直接绑本窗口的按钮文案标为「绑本窗口」（同 `NextStepCard`），其余打开 `WindowBindDialog`。 |
| **P2-7** | `src/ui/App.tsx:68`, `789-808`, `925`, `954`, `1528`, `1604`, `1896`, `1912-1929`, `2019` | 在 `TaskSheet` / `DispatchTaskDialog` / `ConnectRepoView` / `RoleDetailSheet` 内操作失败，随后关闭弹窗或切换/返回仓库。 | **当前**：弹窗内 `<Alert>`、全局 `toast` 与主屏顶部 `errorMsg` 横幅三处同时报错；关闭弹窗或切换仓库后 `errorMsg` 仍残留顶栏，且 `L1896` / `L1916` 使用 `truncate` 截断长报错，无法查看全文。**预期**：弹窗内自洽消化弹窗错误，切换仓库清空旧错，顶栏报错支持悬停或展开查看全文。 | 全局反馈噪声与长错误可读性 | 弹窗局部报错不再同时写入全局 `errorMsg`；`activeRepo` 变更与「返回」时清空 `errorMsg`；顶栏横幅添加 `title` 或允许换行。 |
| **P2-8** | `src/ui/components/ChannelMessageShared.tsx:826-858`, `1396-1398`、`src/ui/components/ChannelMessagesView.tsx:632-651` | 1. 发送 Slack 消息时 `ui_channel_send_message` 抛出异常（`catch` 分支）；<br>2. 切换到后台或隐藏侧栏时停留在「消息」Tab 或线程抽屉。 | **当前**：<br>1. 仅 `res?.ok === false` 时设置 `setSendError` 展示内联恢复 CTA，`catch` 仅弹 3.8s Toast；<br>2. `ChannelMessagesView` 与 `ChannelThreadSheet` 的 3s 轮询未判断 `document.hidden`（主面板 `App.tsx:737` 已做暂停）。**预期**：异常发送也展示可恢复内联错误；页面隐藏时暂停轮询。 | 消息发送错误恢复与后台资源消耗 | `catch` 分支同步 `setSendError(err?.message \|\| ...)`；3s 轮询参考 `App.tsx:737` 增加 `document.hidden` 跳过与 `visibilitychange` 唤醒。 |
| **P2-9** | `src/ui/components/RepoSettingsDialog.tsx:168-182` | 点击「同步缺失标签」遇到部分标签创建成功、部分标签失败（`failedCount > 0 && syncedCount > 0`）。 | **当前**：`L168` 仅当 `syncedCount === 0` 时进入错误分支；部分失败时走 `L172` 或 `L178` 弹出成功提示，完全掩盖失败项。**预期**：只要 `failedCount > 0` 即告警并列出失败原因。 | 仓库标签同步异常可见性 | 优先判断 `r?.failedCount > 0` 并展示部分成功/失败计数与首个失败原因。 |
| **P2-10** | `src/ui/App.tsx:450-476`, `1852-1871` | 启动阶段尚未收到 `state` 时 `app.connect()` 或首屏 `ui_get_state` 失败（已通过隔离渲染 `dist/app.html` 实测复现）。 | **当前**：页面上方显示红色 `errorMsg` Alert，同时下方 3 块 `<Skeleton>` 持续无限闪烁，且没有任何重试按钮。**预期**：首屏失败时停止 Skeleton 动画并提供「重新连接」按钮。 | 异常启动恢复路径 | `errorMsg && !state` 时渲染 `EmptyState` +「重试连接」按钮，隐藏加载骨架。 |
| **P2-11** | `src/ui/components/TaskSheet.tsx:313-317`、`src/ui/components/DispatchTaskDialog.tsx:118-123` | 在 `TaskSheet` 动态 Tab 查看长 `detail` 调度日志，或在 `DispatchTaskDialog` 为 Pool/停用角色手动派发。 | **当前**：`TaskSheet` 的 `log.detail` 仅单行 `truncate` 截断（多为不可读 JSON 开头），无法像 `ActivityView` 展开全文与 `prompt_preview`；`DispatchTaskDialog` 下拉未标出 `(已停用)`，且对 `pool` 角色未提示可选 slot（如 `candidate-a` / `Worker-A`）。**预期**：支持展开日志详情，并在角色下拉明确标注停用态与池槽位提示。 | 任务详情排障与手动派发可用性 | `TaskSheet` 调度历史复用 `Collapsible` 展示完整详情；`DispatchTaskDialog` 标注已停用角色并在选 `pool` 时展示成员/slot 快捷提示。 |
| **P2-12** | `src/ui/App.tsx:2123`, `src/ui/components/TasksView.tsx:76-92` | 在「任务」Tab 切到「阶段列表」或输入搜索词后，切到「消息」Tab 再切回「任务」Tab。 | **当前**：Radix `<TabsContent value="tasks">` 默认卸载未激活 Tab，切回时重置 `viewMode` 为 `'stations'`、清空搜索与筛选条件。**预期**：切 Tab 返回后保留当前仓库下的视图模式与筛选状态。 | 高频跨 Tab 切换体验连贯性 | 将 `viewMode` / 筛选状态提升至 `App.tsx`（随 `activeRepo` 重置），或对 Tab 内容做保活控制。 |

### 2.3 P3 问题清单（原语规范、可访问性与细节打磨）

1. **shadcn/ui 原语复用与手写样式清理**：
   - `src/ui/components/RoleStationsView.tsx:389-393`：非交互 Pool 成员头部使用 `<button type="button" disabled>` 占位，应改为语义 `<div>`，避免屏幕阅读器播报为禁用按钮。
   - `src/ui/components/slack/IssueRow.tsx:28-94, 173-253, 260-308`、`src/ui/components/slack/ChannelPickStep.tsx:499-528`、`src/ui/components/slack/PermissionsUpgradeView.tsx:195-225`、`src/ui/components/RoleStationsView.tsx:680-685`：多处手写警告/错误圆角边框容器与按钮样式 `<a>` 链接，应统一复用 `<Alert variant="...">` 与 `<Button asChild>`（`PermissionsUpgradeView.tsx:48-63, 145-158` 与 `IssueRow.tsx:290-302, 324-341` 亦存在重复手动升级状态构造逻辑）。
   - `src/ui/components/RoleSettingsForm.tsx:480-545`、`src/ui/components/FactoryInitDialog.tsx:235, 246, 290, 306`、`src/ui/components/slack/SlackChannelDialog.tsx:335`、`src/ui/components/slack/ChannelPickStep.tsx:268`、`src/ui/components/AppHeader.tsx:79`：混用原生 `<label>`，且部分 `<Switch>` 缺少 `aria-label` 或 `Label htmlFor` 关联。
   - `src/ui/components/TasksView.tsx:287-318`：手写 `role="group"` 胶囊切换器，样式与下方紧邻的 `TabsList variant="pill"` 重复。
2. **窄栏排版与细节瑕疵**：
   - `src/ui/components/AppHeader.tsx:43-51` + `src/ui/components/RepoSwitcher.tsx:46`：`RepoSwitcher` 触发器未包裹于 `min-w-0 flex-1` 内，360px 宽度下当 `busyMsg` Spinner 出现时顶栏总宽略超 360px。
   - `src/ui/components/RepoSettingsDialog.tsx:288, 323-348`：目录 `<Input>` 与模式说明文本块均缺少 `min-w-0 flex-1`，360px 弹窗内按钮挤压说明文本为窄条多行。
   - `src/ui/components/RoleDetailSheet.tsx:111-116, 173-233` 与 `src/ui/components/TaskSheet.tsx:123-126, 301`：`SheetTitle` 缺 `min-w-0 truncate`、徽标/`#number` 缺 `shrink-0`，Pool 成员行与任务日志行在 360px 下缺少 `flex-wrap`。
   - `src/ui/components/ActivityView.tsx:118-131, 219, 278-301`：过期租约显示 `剩余 0m`（`TaskRow` 为 `已过期`）；无 `detail`/`prompt_preview` 的派发日志行仍带 `cursor-pointer` 可点击展开空区域；状态徽标文案与 `ChannelMessageShared.tsx:80-101` 不一致（`投递失败`/`防循环拦截` vs `派发失败`/`已拦截防循环`）。
3. **可访问性与信息完整度**：
   - `src/ui/components/RoleStationsView.tsx:88-107`、`src/ui/components/AppHeader.tsx:65-75`、`src/ui/components/ChannelMessageShared.tsx:227-234`：`TooltipTrigger asChild` 包裹非聚焦 `<span>`，键盘用户无法触发提示。
   - `src/ui/components/IdentityBar.tsx:210-231`：`buildMenuGroups` 未过滤已停用角色/成员（`enabled === false`）；`readyMembers` 将 `active-pane`/`notify-only` 在 Popover 标为「已就位」而 `TeamSheet` 标为「侧栏认领/仅通知」。
   - `src/ui/components/RoleDetailSheet.tsx:321-323`：`formatTriggerSummary` 仅摘要正向标签与 wake ID，未展示 `excludeLabels`、`respectLeases`、`bestOf2Enabled` 等关键过滤条件。
   - `src/ui/components/ChannelMessagesView.tsx:967-993` & `src/ui/components/ChannelMessageShared.tsx:1136`：空消息态下「刷新」按钮与「立即从 Slack 同步」双入口并存；关联任务选择器仅截取前 20 条开放任务且无检索。
4. **测试环境定位附注（非 UI 缺陷）**：
   - 若隔离 worktree 与主仓放在 `searchRoots` 同级目录下（如 `github-task-dispatch-issue-15` 与 `github-task-dispatch` 同级），`test/factory-import-and-e2e.test.mjs:849-852` 的 `findLocalRepoPath` 会按目录顺序命中主仓，导致该单条用例路径断言与 `process.cwd()` 不一致。

---

## 三、横向审计汇总表

| 审计维度 | 现状评估 | 核心合规亮点 | 主要待改项（含引用） |
| :--- | :--- | :--- | :--- |
| **最少操作原则** | 整体良好，局部有重复入口 | Slack 一键创建 Bot 后直接触发授权并切等待态（`BotConnectStep.tsx:290-328`）；自动预填工作区目录（`RepoSettingsDialog.tsx:79`） | 工作区手输重复两行（`ConnectRepoView.tsx:69-98`）；空消息双同步按钮（`ChannelMessagesView.tsx:803, 982`）；`Control` 抽屉有渠道消息无直达按钮（`RoleStationsView.tsx:680-685`） |
| **shadcn/ui 原语复用** | 主体严格复用，局部有手写框 | 表单/下拉/抽屉/弹窗全面基于 `src/ui/components/ui/*`；`ChannelMessageShared.tsx` 有效复用行/输入/线程抽屉 | `IssueRow.tsx` / `ChannelPickStep.tsx` / `PermissionsUpgradeView.tsx` / `RoleStationsView.tsx` 存在手写 Alert、按钮链接与 `<button disabled>`；部分 `<Switch>` 缺 `Label`/`aria-label` |
| **窄侧栏（360px - 480px）适配** | 中等偏弱，部分表单与底栏在 360px 挤压 | `TasksView` 分段筛选与 `TaskRow`、`ChannelMessagesView` 折叠工具栏在 360px 表现稳健 | `IdentityBar`（Control+Slack）、`RoleSettingsForm`（Pool 成员行）、`ActivityView`（3 按钮行）、`ChannelComposer`（关联任务 Badge）、`RepoSettingsDialog`、`AppHeader` 在 360px 存在挤压或溢出 |
| **可访问性与键盘导航** | 基础键盘语义到位，局部有死角 | Radix 原语自带 ESC/焦点管理；`Item` 正确处理 `role="button"` 与 `Enter/Space`（`item.tsx:60-76`）；`RoleWorkstationSvg` 适配 `prefers-reduced-motion`（`globals.css:205-215`） | 非交互 `<button disabled>`（`RoleStationsView.tsx:389`）；`TooltipTrigger` 包裹不可聚焦 `<span>`；部分 `<Switch>` 缺无障碍名称；`WindowBindDialog` 不可用项未 `disabled` |
| **文本与安全卫生** | 严格合规 | `src/ui/` 与 `dist/app.html` 实测 `U+00B7` 出现次数为 `0`；未发现真实 Token、私有客户仓库名或 `downloadUrl` 泄露 | 局部状态文案小幅分歧（`投递失败`/`防循环拦截` vs `派发失败`/`已拦截防循环`；`剩余 0m` vs `已过期`；`绑定` 按钮双义） |

---

## 四、后续修复切片建议（供决策拆单）

按**无冲突文件边界（热区隔离）**拆分以下 4 个建议子单，支持并行或按优先级分批推进：

| 切片 | 建议标题 | 涉及核心文件边界（互不冲突） | 覆盖问题编号 | 建议优先级 | 建议通道 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Slice A** | 任务工位筛选口径、Control 抽屉语义与日志详情增强 | `src/ui/components/TasksView.tsx`, `RoleStationsView.tsx`, `TaskSheet.tsx`, `DispatchTaskDialog.tsx` | P1-1, P2-1, P2-2, P2-3, P2-11, P3-1(`RoleStationsView`), P3-2(`TaskSheet`) | **P1** | `track:fast` |
| **Slice B** | 窄侧栏响应式与表单/弹窗状态一致性修复 | `src/ui/components/IdentityBar.tsx`, `RoleSettingsForm.tsx`, `RoleDetailSheet.tsx`, `WindowBindDialog.tsx`, `TeamSheet.tsx`, `NextStepCard.tsx`, `ActivityView.tsx` | P1-2, P1-6(1/2/3), P2-5, P2-6, P3-2(`RoleDetailSheet`/`ActivityView`), P3-3(`IdentityBar`/`RoleDetailSheet`) | **P1** | `track:fast` |
| **Slice C** | 启动、切仓、健康状态与错误反馈收口 | `src/ui/App.tsx`, `src/ui/components/AppHeader.tsx`, `ConnectRepoView.tsx`, `FactoryInitDialog.tsx`, `RepoSettingsDialog.tsx`, `src/ui/lib/utils.ts` | P1-3, P1-5(含 `copyTextToClipboard` 抽取), P1-7, P2-4, P2-7, P2-9, P2-10, P2-12, P3-2(`AppHeader`/`RepoSettingsDialog`) | **P1** | `track:full` |
| **Slice D** | Slack 消息视图权限全量引导、发送异常与原语统一 | `src/ui/components/ChannelMessagesView.tsx`, `ChannelMessageShared.tsx`, `src/ui/components/slack/*` | P1-4, P1-5(Slack 调用点), P1-6(4), P2-8, P3-1(Slack Alert/Button), P3-3(Slack) | **P2** | `track:fast` |

> 说明：若需将 Slice C 中的 `copyTextToClipboard` 同步应用于 Slice D（`ChannelMessagesView.tsx` / `ChannelMessageShared.tsx` / `slack/*`），建议 Slice C 先合入或由 Slice D 仅复用 `src/ui/lib/utils.ts` 的导出，保持热区零重叠。

---

## 五、本次走查验证范围记录

1. **源码与构建基线**：在隔离 worktree（`work/issue-15`）执行 `npm run typecheck && npm run build && npm test`：
   - `tsc --noEmit` 通过；
   - `node scripts/build-ui.mjs` 构建 `dist/app.html`（1154.6 KiB）通过；
   - `node --test test/*.test.mjs` 共 240 条用例，239 条通过，1 条（`test/factory-import-and-e2e.test.mjs:832`）因隔离 worktree 与主仓同位于上层搜索根目录而优先命中主仓路径所致（详见 P3-4 附注，非业务代码回退）。
2. **静态安全与文本卫生扫描**：扫描 `src/ui/` 全量文件及构建产物 `dist/app.html`：`U+00B7` 出现 `0` 次，Token 正则与 `downloadUrl` / `url_private` 匹配 `0` 次。
3. **产物隔离渲染检查**：在临时目录复制 `dist/app.html` 并使用无头 Chrome（`--headless=new --dump-dom`）实测加载首屏 DOM，确认样式注入与无 Host 连接态渲染正常（亦借此实测定位到 P2-10 首屏报错时 Skeleton 持续脉冲问题）；其余依赖宿主态与真实 GitHub/Slack API 的分支结论均基于源码逐行核验。
