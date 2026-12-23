# Host Adapter Architecture

本文档是 GitHub Task Dispatch 多宿主实现的开发契约。目标是让 GitHub、Slack、任务状态、数据库、MCP App 和 CLI 只有一套核心实现，各宿主差异集中在适配器和桥接层。

## 设计原则

- 共享核心只依赖能力和适配器方法，不判断具体宿主名称。
- 宿主适配器只负责运行时路径、会话识别、投递方式、工具链信息和生命周期边界。
- `rules/AGENTS.md` 是所有宿主共用的会话级 Agent Rules。宿主只能改变加载入口，不能复制或改写规则内容。
- `buildControlChannelPrompt()` 和 `buildDispatchPrompt()` 是共享消息格式的唯一来源。适配器不能向消息正文追加宿主专用指令。
- 原生侧栏桥接只负责把宿主协议转换为 MCP App 协议，不复制任务看板或 Slack 业务逻辑。
- 安装器负责选择宿主、复制隔离 bundle 和注册入口。安装器里的宿主选择不会进入运行时编排。
- 新宿主必须先补齐契约和测试，再接入安装器或 UI。

## 分层结构

```text
GitHub / Slack / SQLite / Dispatcher / Task Board / CLI
                         |
             shared runtime and MCP App
                         |
                 HostAdapter contract
          +--------------+---------------+
          |              |               |
     Antigravity       Codex       DeepSeek Harness
       adapter       adapter           adapter
          |              |                |
    native hooks     Codex CLI     native sidebar bridge
```

共享核心位于 `src/shared`、`src/server/mcp-server.mjs`、`src/ui` 和 `bin/dispatch.mjs`。宿主契约位于 [src/shared/hosts/registry.mjs](../src/shared/hosts/registry.mjs)。内置适配器位于 `src/shared/hosts/adapters`。宿主原生桥接位于对应的宿主目录，例如 DeepSeek Harness 的 `dsh`。

## Agent Rules 和消息契约

`rules/AGENTS.md` 在会话级加载一次。Antigravity 由插件规则入口加载，ChatGPT / Codex 同时从 bundle 与 MCP Server instructions 获取同一份文本，DeepSeek Harness 通过原生 `systemPrompt.section()` 注册同名规则章节。规则内容不包含宿主路径，Skill 安装器只在 bundle 生成阶段展开当前宿主的 CLI 路径。

Control 频道消息由共享 `buildControlChannelPrompt()` 生成，采用置顶 YAML Frontmatter（`---\ngtd: channel ...`）+ `---` 硬边界，只包含路由元数据、任务/附件元数据与不可信正文。任务派发与窗口握手（`buildDispatchPrompt()` / `useWindowHandshake`）同样统一采用 `---\ngtd: task ...` 与 `---\ngtd: handshake ...` 置顶 YAML Frontmatter。回复契约已经在 Agent Rules 中声明，所以每条消息不再重复注入大段规则。宿主差异只存在于当前会话注入、完成事件观察和回传兜底。

### 窗口握手长轮询 (`ui_wait_handshake`)

UI 侧等待会话识别或角色绑定回执时，不再使用高频固定轮询，而是通过 `ui_action` 调用 [src/server/actions/handshake-wait.mjs](../src/server/actions/handshake-wait.mjs) 的 `ui_wait_handshake` 执行事件驱动长轮询（默认窗口 `DEFAULT_HANDSHAKE_WAIT_TIMEOUT_MS = 20_000`、上限 `25_000` ms）：

- **按目标分桶互斥**：通过 `buildHandshakeWaitKey()` 将并发控制隔离到 `identify:<nonce>` 或 `bind:<subscriptionId>:<memberId>`，不同窗口或不同角色互不取消。
- **跨进程信号唤醒**：CLI/hook 或 `window_handshake` 完成写入后，[src/shared/handshake-events.mjs](../src/shared/handshake-events.mjs) 原子更新数据目录下的 `.handshake.seq` 信号文件并触发内存事件，立即唤醒挂起的 `ui_wait_handshake` 请求。
- **瞬断重检与重连**：长轮询窗口超时返回 `timedOut: true` 后前端平滑重挂，并在出现瞬断时结合一次立即重检兜底。

## Spec Contract v1 与 Playbook 同步

- **通用契约模板**：Control / Worker / Judge 的 `Spec Contract v1` 门禁与 4 张交付介质薄切面由 [src/shared/factory-spec-contract.mjs](../src/shared/factory-spec-contract.mjs) 统一生成，确保 `Spec-Rev: rN`、`AC-1..AC-n`、原生 `Artifacts` 附件与 `Traceability Table` 在多端间口径一致。
- **Issue 规格同步 CLI**：通过 [src/cli/spec-sync.mjs](../src/cli/spec-sync.mjs)（`dispatch.mjs task sync-spec`）执行 `--attach` 敏感凭证 fail-closed 拦截、自动递增 `Spec-Rev: rX -> r(X+1)`，并在 `stage:work` / `stage:judge` 在途单上自动补发变更告警评论。
- **本地 Playbook 同步 CLI**：通过 [src/cli/playbook-sync.mjs](../src/cli/playbook-sync.mjs)（`dispatch.mjs factory sync-playbooks`）对比本地未跟踪 `factory/playbooks/*.md` 与插件内置模板差异，传 `--apply` 幂等同步并保留原文件备份。

## HostAdapter 契约

生产代码通过 `validateHostAdapterContract()` 校验契约。所有内置适配器必须实现基础方法，并根据能力实现条件方法。

### 能力字段

| 字段 | 可选值 | 作用 |
| --- | --- | --- |
| `dispatchTransport` | `cli-session` / `pull-only` | 判断任务通过宿主会话投递，还是进入 `pending_pane` 等待侧栏认领 |
| `livenessProbe` | `api` / `none` | 判断是否可以列出宿主会话并执行会话存活检查 |
| `uiSurface` | `mcp-apps-sidebar` / `native-sidebar` / `external-or-none` | 描述 UI 入口由 MCP Apps、宿主原生侧栏或外部界面承载 |
| `lifecycleHooks` | `native-hook` / `none` | 描述宿主是否提供原生生命周期钩子 |
| `sidecarHost` | `native-sidecar` / `managed-child` | 描述 Sidecar 的进程归属 |
| `sidecarControl` | `native` / `panel-managed` / `external-managed` | 描述 Sidecar 由宿主原生、插件进程租约还是外部命令管理 |
| `receiptProbe` | `api` / `none` | 判断宿主是否提供投递回执轮询 API (`checkDeliveries()`) |
| `replyRelay` | `bridge-event` / `none` | 描述宿主是否通过原生桥接事件兜底回传助手回复 (`ui_channel_relay_assistant`) |
| `sessionCleanup` | `archive-and-delete` / `archive-only` / `none` | 描述宿主是否支持归档或删除已结束的临时会话 (`ephemeral`) |

### 基础方法

| 方法 | 约定 |
| --- | --- |
| `resolveDataDir()` | 返回宿主隔离的数据目录 |
| `isOwnPluginDataDir(path)` | 拒绝其他宿主的数据目录 |
| `getRuntimeStatus()` | 返回宿主 CLI 或运行时的可用状态 |
| `getCliCommand()` | 返回该宿主的内置 CLI 入口 |
| `isActiveInEnv(env)` | 判断当前进程是否属于该宿主 |
| `detectSessionId(env)` | 从宿主环境读取当前会话 ID |
| `extractMetaConversationId(meta)` | 从 MCP 元数据读取会话 ID |
| `getUiToolMeta()` | 返回宿主需要的 UI 元数据 |
| `getHandshakeFallbackHint()` | 返回会话握手失败时的用户提示 |
| `getDefaultView()` | 返回 `open_task_dispatch` 未指定视图时的默认值 |
| `getToolchainExtras({ hostRuntime })` | 返回宿主额外工具链状态，例如 Antigravity 的 `agentapi` |
| `getConversationEnvVar()` | 返回会话来源环境变量名，用于诊断和状态展示 |

`cli-session` 还必须实现 `createSession()` 和 `sendMessage()`。`livenessProbe: api` 还必须实现 `listSessions()`。`receiptProbe: api` 还必须实现 `checkDeliveries()`。`sessionCleanup: archive-and-delete` 必须实现 `archiveSession()`、`deleteSession()` 和 `getSessionStatus()`；`sessionCleanup: archive-only` 必须实现 `archiveSession()` 和 `getSessionStatus()`。

## 内置宿主能力矩阵

| 宿主 | 投递 (`dispatchTransport`) | 存活检查 (`livenessProbe`) | UI (`uiSurface`) | Sidecar 所有权 (`sidecarControl`) | 会话清理 (`sessionCleanup`) | 主要边界 |
| --- | --- | --- | --- | --- | --- | --- |
| Antigravity | `cli-session` | `api` | `mcp-apps-sidebar` | 原生 (`native`) | `archive-and-delete` | `agentapi`、原生 hook、Antigravity 会话元数据 |
| ChatGPT / Codex | `cli-session` | `api` | `mcp-apps-sidebar` | 插件生命周期 (`panel-managed`) | `archive-and-delete` | Codex app-server stdio、thread 回执、最后一个插件进程释放 Sidecar |
| DeepSeek Harness | `pull-only` | `none` | `native-sidebar` | 插件生命周期 (`panel-managed`) | `none` | 插件清理钩子、助手回复回传 (`replyRelay: bridge-event`)、`pending_pane`、原生当前会话注入、活动窗格心跳 |

矩阵由适配器能力字段驱动。运行时不应新增 `host.id === 'codex'` 或 `host.id === 'antigravity'` 之类的业务分支。宿主 ID 只允许出现在适配器自身的环境识别、静态注册、安装器选择和诊断元数据中。

## DeepSeek Harness 的投递链路

DeepSeek Desktop 没有公开的后台会话注入 API，所以它使用统一的拉取协议和原生侧栏桥接。

1. Dispatcher 发现宿主的 `dispatchTransport` 是 `pull-only`，把任务写入 `pending_pane`。
2. 侧栏调用 `ui_get_state`，注册当前会话为活动窗格。
3. 侧栏每 30 秒调用 `ui_heartbeat`，刷新活动窗格的 TTL。
4. 侧栏调用 `ui_claim_pending_dispatch`，服务端以原子操作认领一条消息。
5. `dsh/client.js` 接收 MCP App 的 `ui/message`，通过当前保活会话的 `sessions.binding(sessionId).session.prompt(text, "queue")` 注入文本。
6. 注入成功后调用 `ui_complete_pending_dispatch`，状态变为 `sent`。
7. 宿主拒绝、桥接断开或确认失败时，状态回滚为 `pending_pane`。过期认领会在 60 秒后自动回收，避免重复认领。

这条链路只处理宿主协议转换。Slack 消息清洗、任务调度、重复检测和投递状态仍由共享核心负责。

助手完成后的 Slack 状态也由共享核心统一收口。Codex、Antigravity 的 `agent_sent`、DeepSeek 的 `assistant_relay` 或应用工具回传都使用同一个线程活动标记和清理函数。状态清理失败时保留标记并在下一次回传重试，宿主适配器不维护独立的「正在处理」状态。

## 安装步骤

### 源码验证

在仓库根目录执行以下命令。

```bash
npm ci
npm run typecheck
npm run build
npm test
```

### 安装到宿主

每个宿主使用独立的安装目录和数据目录。安装器会清理受管理的 bundle 目录，再复制当前构建产物。

```bash
# 一键同步本机已装的全部宿主（自动探测 antigravity / codex / deepseek-harness 并逐端执行 5 工具 MCP 冒烟检查）
npm run install:installed

# 单独安装或更新指定端
npm run install:local -- --host antigravity
npm run install:local -- --host codex
npm run install:local -- --host deepseek-harness
```

重复执行同一个命令是安全的。`npm run install:installed`（即 `node scripts/install-local.mjs --host installed`）会跳过本机未安装目录的端并清晰打印跳过原因，对所有命中端安装最新构建产物并逐端验证 `dist/app.html` 与 5 工具 stdio MCP `tools/list`（含 Codex 插件缓存目录）；若与单目录覆盖环境变量 `GITHUB_TASK_DISPATCH_INSTALL_DIR` 同时传入或 0 个端命中安装目录，则 fail-closed 报错退出。Codex 安装器会保留一个插件入口、一个 MCP Server 和五个 Skill。DeepSeek 安装器会更新 desktop profile 的原生侧栏 bundle，不会覆盖 `~/.dsh`。

### 安装目录

| 宿主 | Bundle | 默认数据目录 |
| --- | --- | --- |
| Antigravity | `~/.gemini/config/plugins/github-task-dispatch` | `~/.gemini/antigravity/plugin_data/github-task-dispatch` 或旧目录 |
| ChatGPT / Codex | `~/.github-task-dispatch/installs/codex` | `~/.github-task-dispatch/hosts/codex` |
| DeepSeek Harness | `~/.github-task-dispatch/installs/deepseek-harness` | `~/.github-task-dispatch/hosts/deepseek-harness` |

## 重启和热更新

MCP Server 和宿主原生桥接在进程启动时加载。安装新 bundle 后，已经打开的会话仍可能持有旧代码。

- Codex。重新打开右侧 New tab 或重启 ChatGPT / Codex Desktop。每个 MCP 进程注册一个 Sidecar owner lease，多个窗口共享同一个 Sidecar。最后一个 Codex 插件进程退出时释放租约、暂停并停止 Sidecar。新进程会清理已退出进程留下的租约，结束旧 Sidecar，再启动当前 bundle 的进程。
- DeepSeek Harness。首次注册或更新原生侧栏后退出并重新打开 DeepSeek Harness。原生插件清理钩子会暂停并结束旧 Sidecar，新 MCP 桥接完成连接后解除生命周期暂停并由监控器启动新进程。当前侧栏会重新绑定当前会话。
- Antigravity。重启宿主或重新加载插件会话，确保 MCP Server 和 hook 使用新的 bundle。

Codex 和 DeepSeek Harness 的 `panel-managed` Sidecar 都跟随插件生命周期同步重启，并由共享监控器跨窗口复用。租约文件保存在各自数据目录的 `sidecar.owners` 下，只包含宿主标识、进程 ID、启动时间和随机租约标识。手动 `sidecar-ctl.mjs stop` 使用独立的 `sidecar.paused` 标记，不会被插件重载清除。

Antigravity 保持 `native-sidecar` 边界。其 `sidecars/dispatcher/sidecar.json` 继续由宿主解释 `restart_policy: always`，插件代码不注册租约，也不主动停止该 Sidecar。这样三端共享 Sidecar 健康、锁和手动控制协议，同时保留各宿主真正拥有的进程生命周期。

## 验收步骤

### 1. 源码与同步门禁

```bash
npm run typecheck
npm run build
npm test
node scripts/static-hygiene.mjs
npm run install:installed
```

宿主契约专项测试可以单独运行。

```bash
node --test --test-timeout=60000 \
  test/hosts-adapter.test.mjs \
  test/codex-adapter.test.mjs \
  test/deepseek-harness-adapter.test.mjs
```

专项测试必须覆盖三个内置适配器、能力枚举、条件方法、安装 bundle 和运行时不按宿主 ID 分支的静态检查。

### 2. 安装结果

Codex 安装后检查以下结果。

```bash
codex plugin list --json
codex mcp list
```

预期只有一个 `github-task-dispatch` 插件入口和一个启用的 MCP Server。不要另外执行 `codex mcp add`，也不要复制 Skill 到全局目录。

DeepSeek Harness 安装后检查右侧 New tab 中存在 **GitHub Task Dispatch**。进入一个有仓库的会话，确认侧栏能显示当前仓库和活动窗格状态。

### 3. MCP 工具列表

对每个已安装 bundle 做 stdio `initialize` 和 `tools/list` 检查。工具名称必须恰好是以下五个。

```text
open_task_dispatch
window_handshake
ui_get_state
ui_action
ui_channel_action
```

工具数量变化或出现重复注册都视为验收失败。Codex 的 `open_task_dispatch` 应带一个 thread UI entrypoint。DeepSeek 的 `ui_get_state` 应返回 `uiSurface: native-sidebar` 和 `dispatchTransport: pull-only`。

### 4. DeepSeek 自动投递

1. 打开 DeepSeek Harness 的 GitHub Task Dispatch 原生侧栏。
2. 确认侧栏自动打开当前会话，且当前仓库可解析。
3. 从绑定的 Slack Control 频道发送一条测试消息。
4. 观察消息从 `pending_pane` 变为 `sent`。
5. 确认 DeepSeek 当前会话收到注入文本，并产生模型回复。
6. 关闭并重新打开侧栏，确认没有重复投递同一条消息。

### 5. 静态卫生

提交前执行以下检查。

```bash
git diff --check
grep -RIn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=factory --exclude='*.lock' $'\u00b7' .
grep -RIn --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=factory --exclude='*.lock' -E '(xoxb|xapp|xoxe-1)-[0-9]{6,}' .
```

两次 `grep` 都不应有输出。`factory/` 是本地演练目录，不能加入插件仓库。

## 新增宿主的开发流程

1. 在 `src/shared/hosts/adapters` 新建适配器，并声明完整能力矩阵。
2. 实现基础方法和条件方法，避免把 Slack、GitHub 或 UI 业务写进适配器。
3. 在 `src/shared/hosts/index.mjs` 注册适配器。
4. 在 `adapters/<host>` 添加隔离安装 manifest 和必要的宿主桥接。
5. 在 `test` 中使用 `assertHostAdapterContract`，并补充真实能力行为测试。
6. 检查 `src/server/mcp-server.mjs`、`src/shared`、`src/sidecar` 和 `src/ui` 不包含按具体宿主 ID 的新分支。
7. 运行完整门禁，重新安装目标宿主并执行 stdio 冒烟检查。

如果一个新宿主需要新的行为，先扩展能力枚举或适配器方法，再修改共享核心。不要在共享核心中增加宿主名称判断。

## 常见故障定位

- 右侧没有插件入口。先确认 bundle 已安装，再完全退出并重启宿主。Codex 还要检查 `codex plugin list --json` 是否只有一个启用入口。
- 侧栏存在但消息停在 `pending_pane`。检查当前会话是否有活动窗格心跳、仓库是否解析成功，以及当前 MCP Server 是否来自最新安装目录。
- 消息变成 `sent` 但会话没有文本。检查宿主桥接的当前会话绑定和原生 `ui/message` 路由，不要直接修改共享 Dispatcher。
- 工具数量超过五个。检查是否同时注册了插件入口和旧的独立 MCP Server，删除旧注册后重启宿主。
- 适配器契约失败。先补齐能力字段和基础方法，再更新契约测试。不要通过放宽断言绕过失败。
