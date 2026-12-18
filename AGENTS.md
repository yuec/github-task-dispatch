# GitHub Task Dispatch 设计与研发约定

## 1. UX 设计原则（核心）

1. **尽可能减少用户操作（Minimize User Actions）**
   - 能合并成一次点击的连续步骤，禁止拆成两个按钮等待用户依次点击。例如：点击创建 Slack Bot 后直接通过 Manifest API 创建并在服务端/客户端自动打开系统浏览器进入授权页，面板立即切入等待授权状态，不再额外呈现第二颗“前往授权”主按钮（仅保留极轻量的“未弹出？重新打开”兜底链接）。
   - 能自动识别、自动填入、自动选中的默认值（当前工作区仓库、已存在 Bot、专属私有频道 `ctrl-<repo>`、唯一候选对象）一律自动完成并推进流程，只在存在真实分叉或高风险不可逆操作时打断用户。
   - 同一界面避免并排堆砌过多等效入口或冗余状态标签；进行中的阻塞动作只保留一个明确主操作或等待反馈。

2. **组件复用与 shadcn/ui 一致性**
   - UI 严格复用 `src/ui/components/ui/*` 下已封装的 shadcn/ui 原语组件（`Alert`、`Badge`、`Button`、`Card`、`Checkbox`、`Dialog`、`EmptyState`、`Input`、`Item`、`Popover`、`Select`、`Separator`、`Sheet`、`Skeleton`、`Spinner`、`Tabs`、`Textarea`、`Tooltip`），禁止在业务组件中重复造轮子或手写另一套浮层/表单/列表原语。
   - 列表行、输入框、线程抽屉等跨视图复用的交互单元应提取为共享组件（如 `ChannelMessageShared.tsx`）。

## 2. 技术与安全边界

- **最小依赖约束**：`package.json` 的生产 `dependencies` 严格保持 `@modelcontextprotocol/ext-apps`、`@modelcontextprotocol/sdk`、`zod` 三项，不新增重型第三方运行时依赖。
- **极简 MCP + 内置 CLI + Skill 架构**：`src/server/mcp-server.mjs` 严格仅暴露 5 个 MCP 工具（2 个模型可见工具：UI 入口 `open_task_dispatch` 与跨宿主窗口握手 `window_handshake`；3 个仅供界面调用的 `ui_get_state` / `ui_action` / `ui_channel_action`），并通过 MCP Server `instructions` 兼容无 Shell 桌面端；所有侧栏新增交互统一挂入 `registerUiAction` 分发器；其余运维/查询/绑定/频道发送能力全部由 `bin/dispatch.mjs` 内置 CLI 承担，并通过 5 个场景 Skill（`dispatch-*`）与 `rules/AGENTS.md` 暴露给模型。
- **MCP 工具命名长度上限**：Antigravity 会将插件工具拼接为 `mcp_<pluginName>_<serverKey>_<toolName>` 并限制总长不超过 64 个字符（当前前缀 `mcp_github-task-dispatch_dispatch_` 已占 34 字符，因此每个注册工具名必须 `<= 30` 字符，超长会被宿主硬禁用且界面无法点击）。
- **敏感凭证防护**：对外发送本地文件与面板附件前必须校验并拦截私钥、`.env`、`.ssh`/`.aws` 目录、插件密钥库及文本内嵌 Token/密钥；UI 状态与消息列表工具严禁向渲染层暴露未脱敏 Token 或私有下载链接 `downloadUrl`。
- **文本与代码卫生**：
  - 源码、文档、测试、UI 文案及产物 `dist/app.html` 中禁止出现中点字符 `U+00B7`，统一使用 `|`、`-` 或顿号。
  - 严禁将任何特定私有客户/仓库名称、内部账号 ID 或真实 Slack/GitHub Token（如 `(xoxb|xapp|xoxe-1)-[0-9]{6,}`）写入源码或测试夹具。
  - 本地演练用的未跟踪 `factory/` 目录严禁 `git add` 或提交进本插件仓库。

## 3. 提交前验证门禁

1. `npm run typecheck && npm run build && npm test` 全量通过（禁止跳过或弱化断言）。
2. `npm run install:local` 安装后对目标 `src/server/mcp-server.mjs` 执行 stdio MCP 冒烟检查。
3. 静态卫生扫描通过后再显式按文件路径 `git add`、提交并推送。
