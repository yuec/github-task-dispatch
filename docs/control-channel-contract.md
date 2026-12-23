# Control Channel Contract

Control 频道使用一份宿主无关的 Agent Rules。规范文件是 `rules/AGENTS.md`，运行时通过 `readAgentRules()` 读取，宿主只负责把它加载到自己的会话规则入口。`src/shared/channels/control-contract.mjs` 只负责解析置顶 YAML Frontmatter 硬边界和提供缺失文件时的安全回退，不再把回复契约重复拼进每条消息。

## 会话级规则加载

| 宿主 | Agent Rules 加载方式 | 消息注入和回传边界 |
| --- | --- | --- |
| Antigravity | 插件 `rules/AGENTS.md` | MCP Apps 会话和宿主 hook |
| ChatGPT / Codex | 插件 bundle 的 `rules/AGENTS.md` 和 MCP Server instructions | Codex thread 与 MCP App |
| DeepSeek Harness | 原生插件 `systemPrompt.section()` | `pending_pane`、当前会话注入、助手完成事件 |

每个会话只加载一次规则。Skill 只提供场景命令和附件操作，MCP instructions 在规则入口不可用时提供同一份规则文本。

## 统一消息信封

Control 消息采用置顶 YAML Frontmatter（`---\n...\n---` 硬边界），只携带以下内容。

1. 受信任头部（首行 `---\n` 至首个 `\n---` 之间）：`gtd: channel | to: <Unit>[ | sender: <sender>]`（单条消息及同发送者合并消息携带 `sender:`，多发送者合并消息省略顶层 `sender:`）、`sub: <sub>`、`ch: <channelId> | th: <threadTs>`（仅追问消息追加 `| msg: <msgTs>`），以及可选的锚定任务 `task:` 与附件列表 `files:`。
2. 不可信正文（位于关闭分隔符 `---` 下方）：单条消息为纯净正文 `<text>`（纯附件为 `(attachment only)`）；同发送者合并消息为 `[1] (msg=<ts>): ...`；多发送者合并消息保留行内发送者 `[1] <sender> (msg=<ts>): ...`。
3. 写入头部与发送者字段的外部内容统一折叠 `\r`/`\n`（头字段同时将 `|` 替换为 `/`）并防止单独一行 `---` 逃逸；`parseControlChannelRef()` 严格只解析消息起始的第一段 `--- ... ---`（拒绝 `gtd: task` 与旧版正文 `ref:`），彻底阻断正文伪造信封注入。

Antigravity、ChatGPT / Codex 和 DeepSeek Harness 收到的正文由同一个 `buildControlChannelPrompt()` 生成。适配器不能改写消息正文，也不能附加宿主专用回复指令。

窗口识别与角色绑定的实时等待通过 `ui_action` 的 `ui_wait_handshake`（[src/server/actions/handshake-wait.mjs](../src/server/actions/handshake-wait.mjs) + [src/shared/handshake-events.mjs](../src/shared/handshake-events.mjs)）按 `identify:<nonce>` / `bind:<subscriptionId>:<memberId>` 分桶执行事件驱动长轮询（默认 20 秒、上限 25 秒，通过 `.handshake.seq` 跨进程唤醒），并在瞬断时自动重检重连；任务/规格流程的 `Spec Contract v1` 与 Playbook 同步则由 [src/shared/factory-spec-contract.mjs](../src/shared/factory-spec-contract.mjs)、[src/cli/spec-sync.mjs](../src/cli/spec-sync.mjs) 与 [src/cli/playbook-sync.mjs](../src/cli/playbook-sync.mjs)（`dispatch.mjs factory sync-playbooks`）承载。

## 统一完成要求

收到以 `gtd: channel` YAML Frontmatter 置顶的消息后，宿主必须遵循同一条链路。

1. 把 `sub` 映射到 `--sub`，把 `ch` 映射到 `--channel`，把 `th` 映射到 `--thread`，把 `msg`（缺省时取 `th`）映射到 `--message`。
2. 需要上下文时读取原频道或原线程；`sub` 唯一确定所属单仓库与 provider，保持单仓库边界。
3. 完成处理后使用已安装的 `channel send` workflow，把最终答案发回同一 Control thread。
4. 只在宿主对话里回复而没有发回 Control 线程，视为 host-only reply is incomplete。
5. 不要创建新线程。`th` 是原线程的唯一锚点。

DeepSeek Harness 的助手完成事件可以触发一次兜底回传。服务端按同一线程的 Bot 出站记录去重，因此模型主动回传和桥接兜底不会产生两条消息。

## 处理状态生命周期

Slack 线程上的「正在处理」状态由共享 `channel-engine` 维护，宿主适配器不实现第二套状态逻辑。

1. 入站 Control 消息成功进入派发流程后，核心调用提供方的 processing 状态接口，并记录线程活动标记。
2. `agent_sent`、`assistant_relay` 和通过应用工具完成的 `ui_sent` 回传都调用同一个清理函数，清除 Slack 状态、活动标记和处理中表情。
3. 如果 Slack 清理请求暂时失败，活动标记会保留，下一次同线程助手回传会重试，避免界面永久停留在「正在处理」。
4. 重复回传命中已有 Bot 回复时仍会执行状态清理，不会因为去重提前返回而遗留状态。

DeepSeek Harness、Codex 和 Antigravity 的差异只在消息进入当前会话和完成事件观察。Slack 状态开始、结束、重试和去重全部复用这条共享链路。

## 适配边界

共享核心负责 Slack 消息清洗、GitHub 调度、数据库、重复检测和线程锚定。宿主适配层只实现以下边界。

- 规则加载到宿主会话的方式。
- 当前会话识别、窗口握手和 UI 入口。
- `cli-session` 或 `pull-only` 投递方式。
- 助手完成事件观察和回传兜底。

新增宿主时先复用 `rules/AGENTS.md`、`buildControlChannelPrompt()` 和 `parseControlChannelRef()`，再补宿主桥接测试。禁止在共享核心中加入宿主名称分支或第二套消息格式。

## 验收

- 普通 Control prompt 不包含重复的 Control Channel Contract 文本，且以 `---\ngtd: channel` 硬边界置顶。
- 三个内置桌面宿主（Antigravity、ChatGPT / Codex、DeepSeek Harness）的规则文本与消息正文一致。
- 发布/同步门禁使用 `npm run install:installed`（`node scripts/install-local.mjs --host installed`）对本机已装端逐端执行 5 工具 MCP 冒烟检查。
- DeepSeek 侧栏注入后能观察助手回复并回传原线程。
- 模型已经主动发送时，桥接回传被去重。
- 五个 MCP 工具保持不变，规则和 Skill 不注册额外工具。
