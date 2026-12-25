# 分布式作用域隔离与统一 Control Plane + Thin Client 协同架构规范（Phase 0 - Phase 4）

> 本文档固化 `github-task-dispatch` 从单宿主裸 `repo` 索引演进为 **按 `scopeKey` 彻底隔离、同机全宿主与跨设备统一采用 Control Plane + Thin Client 协同（零共享 `dispatch.db`）** 的端到端架构规范。
> 基线仓库提交：`a3c3710`（`main`，**Phase 0 已上线完成**：数据库版本 `LATEST_SCHEMA_VERSION = 8`，见 [src/shared/db/migrations.mjs](../src/shared/db/migrations.mjs#L101-L112)）。

---

## 1. 问题根因与全局不变式

### 1.1 历史局限与架构演进动因

1. **已解决（Phase 0，`main` @ `a3c3710` 已上线）：`gitHost + accountId + repoSlug` 复合作用域隔离**：
   - 历史版本（Schema v7 及以前）中，[src/shared/db/schema.mjs](../src/shared/db/schema.mjs#L1-L312) 的核心表均按裸 `owner/repo` 索引，同机多 Git 实例或双账号克隆同名仓库会发生配置、同步游标与工作区路径互相覆盖。
   - Phase 0 已通过 [src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L225-L271) 与 Schema v8（[src/shared/db/schema.mjs](../src/shared/db/schema.mjs#L340-L695)）将全部 18 张表及配置/工作区键升级为 `scopeKey` 一等复合主键，并提供 `db prune-orphans` 自助清理命令（[src/shared/db/prune-orphans.mjs](../src/shared/db/prune-orphans.mjs#L14-L41)）。
2. **待解决（同机多宿主与跨设备统一协同痛点）**：
   - Antigravity、ChatGPT / Codex 与 DeepSeek Harness 在同一台机器上各自拥有独立插件目录、私有数据目录与独立升级节奏（[src/shared/paths.mjs](../src/shared/paths.mjs#L21-L52)、[src/shared/hosts/data-dir-guard.mjs](../src/shared/hosts/data-dir-guard.mjs#L70-L139)）。
   - 若让同机多宿主直接共享同一份 SQLite `dispatch.db` 目录，任何一端先升级或后升级都会立即引发 Schema 版本撕裂（如 v7 与 v8 读写不兼容）；同时同机走文件系统共享目录 + 跨宿主抢锁让渡、跨机走签名 RPC 会分裂出两套截然不同的协同模型与复杂的多端历史库合并负担。
   - [src/shared/dispatcher.mjs](../src/shared/dispatcher.mjs#L196-L219) 仍通过 `resolveActiveHostAdapter(process.env)` 假定本地单宿主投递，无法在同一 `(scopeKey)` 下由唯一 `Control` 中心统一调度并让同机/跨机各宿主实时订阅 `Control` 绑定态、`Planner/Worker/Judge` 忙碌态与推进进度。
3. **缺少跨设备信任边界、发现隐私保护与人为双主护栏**：
   - 跨机与同机本地控制面若缺少强身份认证、防重放与最小权限边界，会引入未授权指令注入（CSRF/SSRF/RCE）风险；局域网广播明文仓库名会在公共 Wi-Fi 泄漏私有项目信息；休眠唤醒或配置目录误拷贝则会引发双主轮询 GitHub 与双发 Slack。

### 1.2 架构红线与 Anti-Goals

以下红线在 Phase 1 - Phase 4 全部实现中严格禁止违反：

- **统一 Control Plane + Thin Client，严格零共享 DB**：**1 个 `(scopeKey)` 仅由用户手动指定的唯一 `Control` 中心持有权威 `dispatch.db`、`config.json` 与 GitHub/Slack 轮询器**；其余全部宿主（无论同机的 Codex / DeepSeek Harness 还是跨设备节点）一律作为 **Thin Client（薄客户端）**，通过统一版本化协议 `proto: 1` 与中心交互。**彻底取消共享 SQLite 目录、跨宿主旧库合并迁移及跨宿主锁文件抢占与让渡设计（不保留任何共享目录兼容模式）**。
- **禁止临时兼容壳与双写双读**：绝不允许“新路径有时按 `scopeKey`、有时按裸 `repo`”，绝不允许在代码中长期维护兼容 v7 裸 `repo` 主键的双写分支，绝不允许用正则从非结构化文本猜词推断作用域或宿主身份。
- **禁止凭证跨进程偷渡与跨机传输**：绝不允许跨进程读取或复制 `ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_LS_ADDRESS` 等宿主会话秘钥；绝不允许跨宿主或跨设备传输 GitHub Token、SSH 私钥、Slack Token 或 `.env`。
- **禁止裸未鉴权 `localhost` 控制面与网盘同步 SQLite**：严禁监听未鉴权的 `localhost` HTTP 接口（防御 CSRF/DNS Rebinding/SSRF/同机低权进程注入）；严禁将任何宿主的私有 `dispatch.db` 或 WAL 文件放入 iCloud / Dropbox / OneDrive 等同步目录。
- **禁止公共网络明文暴露私有仓库**：局域网 UDP 发现报文严禁包含明文 `owner/repo`、Slack 频道名或账号 login。
- **不引入自动选主共识**：不实现 Raft / Paxos / 分布式自动抢主；`Control` 中心始终由用户手动指定，仅采用单调递增 `{ centerNodeId, controlEpoch }` 防御意外双主。
- **严守 3 项生产依赖红线**：[package.json](../package.json#L26-L30) 的 `dependencies` 保持 `@modelcontextprotocol/ext-apps`、`@modelcontextprotocol/sdk`、`zod` 三项不变；同机与跨机传输（UDS `node:net`、`node:http` / `node:https`、LAN `node:dgram`）、加密验签（`node:crypto`）与持久化（`node:sqlite`）仅使用 Node 22 原生内置模块。

### 1.3 演进全景架构图（Control Plane + Thin Client 统一模型）

```text
+---------------------------------------------------------------------------------+
|                   Control 中心 (手动指定 centerNodeId)                           |
|  独占持有：权威 dispatch.db (Schema v8+) | 权威 config.json | GitHub/Slack 轮询器  |
|  托管模式：默认宿主 Sidecar 托管 | 可选独立轻量 Control Daemon                    |
|                                                                                 |
|  暴露唯一版本化控制面协议 (proto: 1, 默认鉴权/签名信封)：                             |
|    +-- 同机传输：UDS (~/.github-task-dispatch/control-endpoints/*.sock, 0o600)    |
|    |           或回落 127.0.0.1 随机端口（强制鉴权，禁裸未鉴权访问）                 |
|    +-- 跨机传输：HTTPS / LAN (Ed25519 签名) 或 可选极薄自托管 HTTPS Registry        |
+---------------------------------------------------------------------------------+
          |                                                   |
          | 同机 Thin Client (SSE/长轮询 + 能力上报 + 认领)     | 跨机 Thin Client (同协议)
          v                                                   v
+---------------------------------------+   +-------------------------------------+
| 同机非 Control 宿主 (Codex / DeepSeek)  |   | 远端执行设备 (nodeId)                |
|  - 私有目录仅存 nodeId/密钥/本地缓存     |   |  - 私有目录存 nodeId/密钥/映射配置    |
|  - 零直连中心 dispatch.db              |   |  - 本地 worktree + 本地 gh/git 凭证   |
|  - 仅认领 (scopeKey, nodeId, hostId)   |   |  - 仅收脱敏信封并回传签名回执         |
+---------------------------------------+   +-------------------------------------+
```

---

## 2. Phase 0：`scopeKey` 一等复合主键契约与 Schema v8（`main` @ `a3c3710` 已上线）

> **上线状态**：本节规范已在 `main`（`a3c3710`）完整交付并成为线上基线。后续 Phase 1 - Phase 4 全部建立在 `scopeKey` 与 Schema v8 之上，**不再对各宿主遗留历史库做跨宿主合并迁移**（各宿主保留各自本地私有数据；成为非 Control 薄客户端后不再直连中心 `dispatch.db`）。

### 2.1 规范化 `scopeKey` 语法与唯一性规则

`scopeKey` 是所有仓库级、订阅级、调度级与渠道线程级数据的**唯一第一公民标识符**，由规范化三元组 `(gitHost, accountId, repoSlug)` 确定性构成（实现见 [src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L1-L316)）：

1. **分量规范化规则**：
   - `gitHost`：`normalizeScopeGitHost()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L63-L72)）与 `normalizeGithubHost()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L78-L87)）统一转为小写 `hostname` 或 `hostname:port`（默认 `github.com`），禁止协议头、路径、查询串、`|`、空白、控制字符与 `U+00B7`。`parseGitRemoteUrl()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L160-L197)）与 `normalizeRepoSlug()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L203-L219)）支持任意合规 Git Host 的 SSH 与 HTTPS 地址。
   - `accountId`：
     - `normalizeGithubAccountId()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L93-L114)）校验显式 `githubAccountId` 满足 `^[a-z0-9][a-z0-9._:@-]{0,63}$`（小写化比对；严禁 `|`、`/`、空白、控制字符与 `U+00B7`），且明确拒绝保留字 `'default'`。
     - 未绑定显式账号时，`accountId` 统一归一化为保留常量 `'default'`，确保复合主键永不出现空段歧义。
     - 将仓库从 `'default'` 切换绑定到显式账号时，通过显式 `repo re-scope`（`rescopeRepoData()`）完成迁移，避免留下孤儿缓存。
   - `repoSlug`：规范化为 `<owner>/<repo>`，展示字段保留远端大小写，参与主键比对的规范化键统一使用 `repoSlug.toLowerCase()`。
2. **规范化序列化格式**：
   - `buildScopeKey()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L225-L271)）确定性输出 `"${gitHost}|${accountId}|${repoSlug.toLowerCase()}"`。
   - 示例：`github.com|acct-work|acme/service`、`git.example.com:8443|default|platform/core`。
   - `parseScopeKey()`（[src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L276-L305)）基于 `|` 具备 O(1) 无歧义可逆性。
3. **配置层与业务模块唯一性约束**：
   - `normalizeRepoConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L259-L281)）默认 ID 为 `repo:${scope.scopeKey}`（第 262 行）；`normalizeSubscriptionConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L283-L321)）默认 ID 为 `sub:${buildScopeId(scope.scopeKey)}:${unitSlug}`（第 290 行）。
   - `normalizeConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L354-L466)）、`upsertRepo()`（[src/shared/config.mjs](../src/shared/config.mjs#L719-L726)）、`removeRepo()`（[src/shared/config.mjs](../src/shared/config.mjs#L728-L730)）严格按 `scopeKey` 判重与删查（传入模糊裸 `repo` 命中多条作用域时 fail-closed 拒绝）。
   - `findSameRepoControlSubscription()`（[src/shared/config.mjs](../src/shared/config.mjs#L775-L777)）、`findSameRepoChannelBinding()`（[src/shared/config.mjs](../src/shared/config.mjs#L779-L781)）、`selectActiveControlChannelSubs()`（[src/shared/config.mjs](../src/shared/config.mjs#L801-L803)）及 `collectRepoOpenFlowImpacts()`（[src/server/actions/business-flows-view.mjs](../src/server/actions/business-flows-view.mjs#L11)，调用位于 [src/server/actions/business-flows.mjs](../src/server/actions/business-flows.mjs#L78) 与 [L238](../src/server/actions/business-flows.mjs#L238)）均已按 `scopeKey` 隔离；[src/shared/business-flows.mjs](../src/shared/business-flows.mjs#L467-L470) 的 `buildFlowHistory()` 按作用域对应的 `localPath` 独立追溯。

### 2.2 `src/shared/db/schema.mjs` 全量 18 表盘点与 Schema v8 现状

[src/shared/db/schema.mjs](../src/shared/db/schema.mjs#L1-L695) 定义了完整 18 张表（v7 基线位于 `#L1-L312`，Schema v8 `V8_SCHEMA_SQL` 位于 `#L340-L695`），已在 `a3c3710` 全部升级到位：

#### A. 直接以 `scope_key` 为主键或过滤键的表（12 张）

| 表名 | 历史定义（Schema v7，[schema.mjs](../src/shared/db/schema.mjs)） | Schema v8 主键与索引现状（[schema.mjs](../src/shared/db/schema.mjs)） | 关键说明 |
| --- | --- | --- | --- |
| `repos_sync_state` | PK `(repo)` (`#L3-L11`) | PK `(scope_key)` (`#L342-L353`) | 独立保存每个账号+远端作用域的 `etag`、`last_poll_at`、`last_auth_login` |
| `repo_items` | PK `(repo, number)` (`#L13-L42`) | PK `(scope_key, number)`；索引 `(scope_key, state, stage, ...)` (`#L355-L387`) | 彻底隔离同名仓库 Issue/PR 缓存 |
| `repo_events` | PK `(repo, number, event_uid)` (`#L44-L58`) | PK `(scope_key, number, event_uid)`；索引 `(scope_key, number, created_at_ms)` (`#L389-L406`) | 时间线与评论缓存按 `scope_key` 隔离 |
| `subscription_items` | PK `(subscription_id, repo, number)` (`#L61-L74`) | PK `(subscription_id, scope_key, number)` (`#L409-L425`) | 未读数与待派发标记绑定至作用域 |
| `label_epochs` | PK `(subscription_id, repo, number, rule_key)` (`#L76-L85`) | PK `(subscription_id, scope_key, number, rule_key)` (`#L427-L439`) | 标签入站/离站代际计数隔离 |
| `worker_occupancy` | PK `(member_id, repo, number, slot)` (`#L87-L101`) | PK `(member_id, scope_key, number, slot)` (`#L441-L458`) | 槽位占用不串仓；Phase 1 增 `target_node_id, target_host_id` |
| `dispatch_log` | PK `id`, UNIQUE `event_key` (`#L103-L127`) | 含 `scope_key`、索引 `idx_dispatch_log_sub` / `idx_dispatch_log_scope_status` / `idx_dispatch_log_retry` / `idx_dispatch_receipts` (`#L460-L489`) | `event_key` 含 `scope_key`；Phase 1 增 `target_node_id, target_host_id` 及待认领索引 |
| `task_channel_threads` | PK `(repo, number, subscription_id)` (`#L217-L234`) | PK `(scope_key, number, subscription_id)` (`#L584-L604`) | Slack 线程锚定按作用域隔离 |
| `channel_escalation_log` | PK `dedup_key` (`#L236-L252`) | 含 `scope_key` 及索引 `(subscription_id, scope_key, number, updated_at)` (`#L606-L625`) | `dedup_key` 含 `scope_key` |
| `lease_watchdog_log` | PK `dedup_key` (`#L254-L272`) | 含 `scope_key` 及索引 `(scope_key, number, subscription_id, slot, ...)` (`#L627-L648`) | `dedup_key` 含 `scope_key` |
| `github_project_mirrors` | PK `(repo, number)` (`#L274-L290`) | PK `(scope_key, number)` (`#L650-L669`) | GitHub Projects v2 镜像按作用域隔离 |
| `issue_dependencies` | PK `(repo, issue_number, blocked_by_repo, blocked_by_number)` (`#L294-L309`) | PK `(scope_key, issue_number, blocked_by_scope_key, blocked_by_number)` (`#L671-L690`) | 支持同作用域继承与跨作用域显式 `blocked_by_scope_key` |

#### B. 订阅关联与全局控制表（6 张）

| 表名 | 历史定义（Schema v7，[schema.mjs](../src/shared/db/schema.mjs)） | Schema v8 现状（[schema.mjs](../src/shared/db/schema.mjs)） |
| --- | --- | --- |
| `channel_cursors` | PK `(subscription_id, provider, channel_id)` (`#L135-L146`) | 新增 `scope_key TEXT NOT NULL DEFAULT ''` 并按 `subscription_id` 确定性回填 (`#L497-L509`) |
| `channel_messages` | PK `(subscription_id, provider, channel_id, message_id)` (`#L148-L166`) | 依赖 `subscription_id` 隔离，保留 `idx_channel_messages_lookup` (`#L511-L529`) |
| `channel_inbox` | PK `id`, UNIQUE `event_key` (`#L168-L195`) | 新增 `scope_key` 列与 `idx_channel_inbox_scope` (`#L531-L561`) |
| `channel_users` | PK `(account_id, user_id)` (`#L204-L215`) | 按渠道工作区 `account_id` 隔离 (`#L571-L582`) |
| `distributed_locks` | PK `lock_key` (`#L197-L202`) | 仓库级锁键统一使用 `sync:${scopeKey}` / `tick:${scopeKey}` (`#L564-L569`) |
| `kv_store` | PK `key` (`#L129-L133`) | `repo_local_paths`（[src/shared/workspace.mjs](../src/shared/workspace.mjs#L88-L101)）与 `active_pane_owners`（[src/shared/db/coordination.mjs](../src/shared/db/coordination.mjs#L157-L189)）键已迁为 `scopeKey`；Phase 1 将活动窗格进一步迁出为结构化 `active_panes` 表 |

### 2.3 Schema v7 -> v8 无损迁移与孤儿清理（已上线）

1. **前置只读备份与原子事务迁移**：`LATEST_SCHEMA_VERSION = 8`（[src/shared/db/migrations.mjs](../src/shared/db/migrations.mjs#L101-L112)）在迁移前执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并生成 `0o600` 备份；单事务 `BEGIN IMMEDIATE` 内重建 12 张表并回填附表 `scope_key`。
2. **Fail-Closed 与 `db prune-orphans`**：遇到无法唯一确定 `scopeKey` 的孤儿历史行时立即 `ROLLBACK` 报错，提示使用 `dispatch.mjs db prune-orphans --dry-run` / `--apply`（[src/shared/db/prune-orphans.mjs](../src/shared/db/prune-orphans.mjs#L14-L41)）清理后再迁移，零猜词、零静默丢数据。
3. **不保留跨宿主旧库合并迁移**：Phase 0 完成后，每个宿主的本地升级只作用于其自身私有目录；在 Phase 1 切换为 Control Plane + Thin Client 架构后，非 Control 宿主直接订阅 Control 权威状态，不再做跨宿主数据库文件合并。

### 2.4 「同一远端双账号克隆」的内部隔离与远端竞争边界

当同一台机器用两个不同 GitHub 账号克隆同一远端仓库时，两个 `scopeKey` 在本机内部完全隔离；远端 Issue 编号、标签、`factory:lease` 评论与分支在 GitHub 服务器侧仍物理共享。建议配合 [src/shared/config.mjs](../src/shared/config.mjs#L168-L175) 的 `rules.wakeAgentIds`（第 168 行）、`rules.watchMentions`（第 169 行）、`rules.assignees`（第 174 行）与 `rules.unassignedOnly`（第 175 行）做领地切分，并依赖远端 `factory:lease` CAS 评论锁仲裁并发写。

---

## 3. Phase 1：统一 Control Plane + 同机 Thin Client 协同（零共享 DB）

### 3.1 单一 Control 中心与零共享 DB 职责划分

同机多宿主（Antigravity、ChatGPT / Codex、DeepSeek Harness 及未来通过 `HostAdapterRegistry` 注册的新宿主）与跨设备节点彻底统一为 **Control Plane + Thin Client** 单一模型：

1. **Control 中心独占权威状态**：
   - 对于任意受管的 `(scopeKey)`，全协同拓扑中只存在 **1 个**由用户手动指定的唯一 `Control` 中心。
   - **仅 `Control` 中心**读写权威 `dispatch.db`（Schema v8+，[src/shared/db.mjs](../src/shared/db.mjs#L148-L169)）、权威 `config.json`（含仓库、订阅、角色池、规则与渠道账号绑定），并运行 GitHub 轮询器、Slack 轮询 / Socket 监听与调度器循环。
2. **Thin Client 零直连权威 DB**：
   - 同一台机器上的其他宿主（如 Antigravity 作为 `Control`，同机 Codex 与 DeepSeek Harness 作为执行端）一律作为 **Thin Client（薄客户端）**。
   - 各宿主继续使用各自隔离的数据目录（[src/shared/paths.mjs](../src/shared/paths.mjs#L21-L52)、[src/shared/hosts/data-dir-guard.mjs](../src/shared/hosts/data-dir-guard.mjs#L70-L139)），互不触碰他端目录，也**不**建立共享 SQLite 目录。
   - 成为 Thin Client 后，客户端本地数据目录仅保存：本端 `nodeId` 与 `Ed25519` 身份密钥、已配对 Control 端点引用与只读展示快照缓存、本机工作区路径配置；**绝不直连中心 `dispatch.db`**，也不运行面向同一 `(scopeKey)` 的 GitHub/Slack 轮询器。
3. **取消跨宿主 `sidecar.lock` 抢占与锁让渡**：
   - 每个宿主各自管理自身本地进程生命周期（Control 宿主运行控制面服务与轮询器；Thin Client 仅维持与 Control 的轻量协议长连接/客户端桥接），彻底消除 `native-sidecar` 与 `managed-child` 跨宿主抢同一把进程锁及优雅让渡时序竞态。

### 3.2 同机极薄端点发现、配对鉴权与 Control 托管模式

#### 1. 极薄只读端点描述符（零业务数据、零 Token、零 DB 共享）

当同机 `Control` 控制面启动监听时，在受严格目录权限保护的端点索引目录 `~/.github-task-dispatch/control-endpoints/`（目录权限 `0o700`）下，以原子临时文件 + `renameSync` 写入按 `scopeId` 或控制实例索引的只读描述符 `<scopeId>.json`（权限 `0o600`）：

```json
{
  "proto": 1,
  "centerNodeId": "node:9a4f...",
  "pubKeyFp": "sha256:...",
  "instanceBootId": "uuid-v4",
  "pid": 48210,
  "scopeKeys": ["github.com|default|owner/repo"],
  "transport": "uds",
  "endpoint": "/Users/<user>/.github-task-dispatch/control-endpoints/node-9a4f.sock",
  "controlEpoch": 1,
  "pairingRequired": true,
  "startedAt": 1798195360000
}
```

- **强制传输优先级**：
  - 同机默认使用 **Unix Domain Socket（`node:net` / `node:http` over UDS）**，Socket 文件与目录分别受 `0o600` / `0o700` POSIX 文件系统 UID 权限隔离保护；
  - 若运行环境不支持 UDS（例如特定受限沙箱或 Windows 命名管道兼容回落），仅允许绑定 `127.0.0.1:<ephemeralPort>`（**严禁绑定 `0.0.0.0`**），并在描述符中显式标注 `transport: "loopback-http"`。
- **最小内容红线**：描述符**仅**包含上述端点地址、`centerNodeId`、`pubKeyFp`、`proto`、`controlEpoch`、`pid` 与 `instanceBootId`；**绝对禁止**在描述符中写入 Issue/PR 缓存、Slack 消息正文、GitHub/Slack Token 或权威 `dispatch.db` 文件路径。
- **陈旧/僵尸描述符只读防误判**：Thin Client 读取描述符后，须核验 `pid` 存活并在首次握手时校验对端返回的服务端证书/`Ed25519` 公钥指纹与 `pubKeyFp`、`instanceBootId` 一致；发现僵尸描述符时只读忽略并触发重发现或进入离线态，禁止薄客户端擅自删除或篡改控制面状态文件。

#### 2. 本地首次配对与请求鉴权（严禁裸未鉴权 `localhost` 控制面）

- **禁止裸未鉴权 `localhost` 控制面**：即使仅监听 UDS 或 `127.0.0.1`，Control API Server 仍强制执行身份鉴权，彻底防御浏览器 CSRF、DNS Rebinding、SSRF 及同机低权进程未授权指令注入：
  1. 拒绝携带非预期 `Origin` / 浏览器跨域头部的 HTTP 请求；
  2. 同机首次连接须完成**一次性本地配对**：默认在 Control UI / CLI 展示短时一次性配对码（5 分钟 TTL）或通过 `0o600` 受保护挑战文件完成 `Ed25519` 公钥交换，确认后写入 Control 的 `trusted_peers`（标记 `locality = 'local'`）；
  3. 后续全部同机控制面请求均复用与跨机相同的 **`proto: 1` 签名信封**（或基于已配对 `Ed25519` 身份协商的绑定短时会话令牌，每次状态变更与任务认领仍强校验 `senderNodeId` 未撤销与防重放）。

#### 3. Control 中心托管模式

- **默认模式：宿主托管（Host-Managed Control）**：用户在指定宿主（如 Antigravity）中将该节点设为某 `scopeKey` 的 `Control` 后，控制面 API Server 与轮询器随该宿主的 Sidecar 进程一并启动运行，零额外系统服务安装成本；当宿主退出时控制面优雅停服。
- **可选模式：独立轻量 Control Daemon**：支持通过 CLI（`dispatch.mjs control daemon start|stop|status`）在后台独立运行 Control 控制面与轮询器，使同机与跨设备 Thin Client 在主桌面窗口关闭后仍可继续获取实时状态并认领任务。宿主托管与独立 Daemon 通过 `Control` 私有目录下的控制面进程锁严格互斥，同一 `centerNodeId` 绝不同时启动两份轮询器。

#### 4. Control 离线时 Thin Client 只读降级与自动重连语义

当同机或跨机 Thin Client 探测到目标 Control 端点不可达（UDS `ENOENT`/`ECONNREFUSED`、TCP 拒绝连接、长轮询/SSE 断连且心跳超时）时，必须遵循严格的只读降级状态机：

1. **禁止静默抢主**：Thin Client **绝对禁止**自行启动 GitHub/Slack 轮询器或修改本地状态冒充 Control。
2. **明确离线态与写操作锁定**：状态机进入 `control_offline`；面板顶部及任务区显示明确提示（`Control 离线，等待重连`），所有派发、认领与配置写入交互禁用（fail-closed）。
3. **只读快照降级展示**：UI 可展示最近一次从 Control 同步到本地内存/只读缓存的快照，并显著标注“**离线只读快照 | 最后同步时间**”，绝不伪造实时在线绿灯。
4. **指数退避自动重连**：客户端后台以退避间隔（`1s -> 2s -> 5s -> 15s` 上限，带抖动）重探端点描述符并重连；当 Control 重新上线且校验 `centerNodeId` 与 `controlEpoch` 合法后，立即自动重建实时状态订阅并刷新视图。

### 3.3 统一控制面协议 `proto: 1`（实时状态订阅、能力上报与 `pending_pane` 远程认领）

同机 Thin Client 与跨设备执行端**共用同一套 `proto: 1` 协议语义**，核心接口如下：

#### 1. 实时状态订阅（SSE / 长轮询）

- `GET /v1/events`（SSE 流或事件唤醒长轮询，超时重挂机制沿用 [src/server/actions/handshake-wait.mjs](../src/server/actions/handshake-wait.mjs#L15-L65) 设计，零外部 MQ 依赖）与 `GET /v1/state?scopeKey=...`。
- Control 向已配对订阅方实时推送精简状态投影：
  - `centerNodeId`、`controlEpoch`、Control 在线健康态与轮询时间戳；
  - 当前 `scopeKey` 下 `Control` 绑定态、各角色（`Planner / Worker / Judge`）与 Pool 成员的宿主绑定目标（`nodeId`, `hostId`）、忙碌占位（`worker_occupancy`）与实时推进阶段；
  - 目标指向当前 `(nodeId, hostId)` 的待认领 `pending_pane` 通知事件（触发客户端立即发起认领）。

#### 2. `host_runtimes` 在线注册与动态 `HostAdapterRegistry` 能力上报

Control 权威数据库在 Schema v9+ 新增 `host_runtimes` 表，取代环境变量猜测：

```sql
CREATE TABLE IF NOT EXISTS host_runtimes (
  node_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  dispatch_transport TEXT NOT NULL,
  ui_surface TEXT NOT NULL,
  sidecar_control TEXT NOT NULL,
  pid INTEGER DEFAULT 0,
  runtime_available INTEGER DEFAULT 0,
  capabilities_json TEXT DEFAULT '{}',
  last_heartbeat_at INTEGER NOT NULL,
  ttl_ms INTEGER NOT NULL DEFAULT 90000,
  status TEXT DEFAULT 'online',
  PRIMARY KEY (node_id, host_id)
);
```

- **动态能力声明**：各宿主（Control 本机宿主以及全部同机/跨机 Thin Client）在面板打开、MCP 会话建立或宿主桥接心跳时，通过 `POST /v1/clients/heartbeat` 上报自身 `hostId` 与能力矩阵（全部动态取自 [src/shared/hosts/registry.mjs](../src/shared/hosts/registry.mjs#L144-L214) 的 `getDefaultHostRegistry()` / `listHostAdapters()`）。
- **零硬编码宿主名单**：配置校验、CLI 参数校验与 UI 角色宿主选择下拉框全部消费 Control 返回的在线 `(nodeId, hostId)` 与 `HostAdapterRegistry` 元数据，严禁在 `src/shared/`、`src/server/` 或 `src/ui/` 中硬编码宿主 ID 列表或按 `hostId` 写业务 `if/else` 分支。

#### 3. 角色 / 池成员级 `(nodeId, hostId)` 路由与统一 `pending_pane` 远程认领

1. **配置字段扩展**：`normalizePoolMember()`（[src/shared/config.mjs](../src/shared/config.mjs#L126-L148)）与 `normalizeSubscriptionConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L283-L321)）在 Control 权威配置中新增可选字段 `nodeId` 与 `hostId`（默认 `""`，表示由 Control 本机默认可用宿主承载）。
2. **Dispatcher 统一路由与零凭证偷渡**（[src/shared/dispatcher.mjs](../src/shared/dispatcher.mjs#L196-L219)）：
   - 替换 `resolveActiveHostAdapter(process.env)` 单宿主假定，改为解析目标 `(targetNodeId, targetHostId)` 与对应 `targetAdapter`。
   - **仅当**目标在 Control 本机且当前 Control 进程可通过无偷渡直连方式驱动该宿主（`targetNodeId === centerNodeId` 且 `targetAdapter.capabilities.dispatchTransport === 'cli-session'` 且 `targetAdapter.isActiveInEnv(process.env)` 为真）时，走 Control 本地 CLI 直连投递。
   - **其余全部场景**——包括同机其他宿主（Codex / DeepSeek Harness，或无法从当前进程直接投递的同机 Antigravity）以及全部跨设备节点——**一律统一下沉到 `dispatch_log` 的 `pending_pane` 队列**，精确标注 `(scope_key, target_node_id, target_host_id)` 并通过控制面事件唤醒目标 Thin Client，**绝不跨进程偷渡 `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_LS_ADDRESS` 等宿主机密**。
3. **结构化 `active_panes` 表与远程原子认领/回执**：
   - Control DB 新增 `active_panes` 表（主键 `(scope_key, node_id, host_id, pane_id)`，含 `conversation_id`, `updated_at`, `ttl_ms = 90_000`），取代 [src/shared/db/coordination.mjs](../src/shared/db/coordination.mjs#L156-L189) 的 `kv_store['active_pane_owners']`；客户端通过心跳同步自身保活窗格。
   - `dispatch_log` 新增 `target_node_id TEXT DEFAULT ''` 与 `target_host_id TEXT DEFAULT ''` 及待认领索引 `(target_node_id, target_host_id, scope_key, status, created_at)`。
   - 放开 [src/server/actions/pane.mjs](../src/server/actions/pane.mjs#L106-L108) 中 `ui_claim_pending_dispatch` 对 `dispatchTransport !== 'pull-only'` 的硬拦截：改为任意宿主（含同机/跨机无直连 `cli-session` 与 `pull-only` 宿主）统一向 Control 发起 `POST /v1/dispatches/claim`（Control 侧在 `BEGIN IMMEDIATE` 事务内执行 [src/shared/db/pane-dispatch.mjs](../src/shared/db/pane-dispatch.mjs#L59-L127) 的 `claimPendingPaneDispatch()`，强制过滤 `WHERE scope_key = ? AND target_node_id = ? AND target_host_id = ? AND status = 'pending_pane'`），并在完成本地会话注入/启动后通过 `POST /v1/dispatches/ack`（对应 `settlePendingPaneDispatch()`，[src/shared/db/pane-dispatch.mjs](../src/shared/db/pane-dispatch.mjs#L129-L203)）回传结构化回执。
4. **UI 动态角色宿主绑定与 Control 离线态**：
   - 角色与池成员配置视图实时展示 Control 聚合的在线 `(nodeId, hostId)` 列表供用户动态绑定，并在目标宿主离线或 `control_offline` 时给出明确的降级状态提示与操作锁定。

### 3.4 `install-local.mjs` 通用跨 Schema 只读 Preflight 门禁

虽然同机各宿主不再共享同一份 `dispatch.db`，但不同宿主上的插件仍可能独立升级或回退。为避免安装旧版或跨版本插件包时损坏宿主本地既有的 `dispatch.db`：

- [scripts/install-local.mjs](../scripts/install-local.mjs#L461-L544)（覆盖单端安装与 `--host installed` 批量同步模式）在写任何目标安装目录前，增加**通用跨 Schema 只读 Preflight 门禁**：
  1. 以**纯只读模式**（`SQLite ?mode=ro` 或无副作用只读探测，绝不触发生写迁移或创建 WAL）读取对应宿主数据目录下已存在的 `dispatch.db` 的 `PRAGMA user_version` 与核心表结构；
  2. 若检测到本地库 `user_version > 当前包 LATEST_SCHEMA_VERSION`（跨高版本不兼容）或处于未释放写锁/损坏异常，**立即 fail-closed 中止安装**并输出版本差异与备份恢复指引，严禁静默覆盖或降级破坏数据；
  3. 测试与验收安装时严格使用 `GITHUB_TASK_DISPATCH_INSTALL_DIR`、`GITHUB_TASK_DISPATCH_DATA_DIR` 或 `GITHUB_TASK_DISPATCH_HOME` 隔离（[scripts/install-local.mjs](../scripts/install-local.mjs#L85-L131)）。

---

## 4. Phase 2 - Phase 4：跨设备复用同一协议、`controlEpoch` 防人为双主与双模发现

### 4.1 跨机与同机统一协议及安全模型：发现 ≠ 信任

跨设备协同**不另起一套业务协议**，而是与同机 Thin Client **完全复用同一套 `proto: 1` 签名信封、配对授权与 API 语义**（仅传输层由同机 `UDS / loopback` 扩展为跨设备 `HTTPS / LAN` 及可选薄 HTTPS Registry 中继）。在局域网或互联网中**发现一个节点不等于信任该节点**；未完成配对的节点拥有**零读取权、零认领权、零执行权**。

1. **节点 `Ed25519` 身份密钥**：
   - 任意节点（含同机非 Control 宿主与跨机设备）首次初始化各自私有数据目录时，使用 Node 22 `node:crypto` 的 `generateKeyPairSync('ed25519')` 生成本端密钥对，私钥写入私有目录 `identity/node.key`（`0o600`），公钥写入 `node.pub`。
   - `nodeId` 由公钥 DER 字节的 SHA-256 摘要派生（`node:<sha256_hex_16>`），全球唯一且密码学可验证。
2. **一次性配对与 `trusted_peers` 白名单**：
   - 用户在 `Control` 发起配对，生成短时（默认 5 分钟失效）一次性配对凭证：`{ clusterId, centerNodeId, pairingToken, pubKeyFingerprint, expiresAt }`。
   - 待配对节点（同机或跨机）提交自身 `Ed25519` 公钥并用 `pairingToken` 计算 HMAC 证明，经用户在 UI / CLI 确认指纹一致后，双方将其写入各自本地 DB 的 `trusted_peers` 表（`node_id, pub_key_pem, display_name, cluster_id, locality, paired_at, revoked_at`）。
   - 支持单键撤销（`revoked_at`），撤销后立即拒绝该 `nodeId` 的一切后续报文并触发 `clusterSalt` 轮换（见下）。
3. **`clusterSalt` 生命周期管理**：
   - **生成与存储**：由当前手动指定的 `Control` 在首次建群时通过 `crypto.randomBytes(32).toString('hex')` 生成 256-bit 随机 `clusterSalt`，连同递增整数 `saltEpoch`（初始为 `1`）持久化于 `Control` 权威 DB `cluster_state` 表作为唯一真相源。
   - **配对分发**：仅当某节点完成一次性配对并写入 `trusted_peers` 后，`Control` 方可通过已完成 `Ed25519` 签名认证的控制通道点对点下发 `{ clusterId, saltEpoch, clusterSalt }`；未配对节点绝无权获取 `clusterSalt`。
   - **撤销后轮换**：每当 `trusted_peers` 中任意节点被撤销（设置 `revoked_at`），`Control` **必须立即生成新 `clusterSalt` 并令 `saltEpoch + 1`**，仅向其余未撤销的 `trusted_peers` 签名同步新盐值；新 `saltEpoch` 生效后禁止使用旧盐广播 `scopeHashes`，防止被撤销节点在公共 Wi-Fi 继续关联仓库哈希。
4. **控制面防重放与完整性签名信封**：
   - 所有同机与跨机控制请求、心跳回执、任务信封与结果汇报均附带标准 `proto: 1` 签名信封：
     ```text
     {
       proto: 1,
       senderNodeId,
       targetNodeId,
       centerNodeId,
       controlEpoch,
       tsMs,
       nonce,        // 128-bit 随机串
       bodySha256,   // 规范化 JSON 载荷摘要
       signature     // Ed25519(senderPrivKey, canonicalHeader)
     }
     ```
   - 接收端执行四重 fail-closed 校验：
     1. `senderNodeId` 在 `trusted_peers` 中存在且未撤销；
     2. `|Date.now() - tsMs| <= 60_000`（时间窗偏差超限即拒）；
     3. `(senderNodeId, nonce)` 未命中本地持久化 **`nonce_cache` 表**（`PRIMARY KEY (sender_node_id, nonce)`，`expires_at` 索引用于周期清理过期行；**严禁仅用纯内存 LRU**，确保进程在 `60_000ms` 时间窗内重启仍可防止重放绕过）；
     4. `crypto.verify(null, canonicalBytes, peerPubKey, sig)` 通过且 `bodySha256` 一致。

### 4.2 凭证零跨机传输与远端显式授权映射

- **敏感凭证本地闭环**：GitHub PAT / `gh` 登录态、SSH 私钥、Slack Bot/App Token 以及任意宿主/插件秘钥**永远留在产生它们的设备与宿主本地**，绝不通过 UDS、LAN、Registry 或任务信封跨宿主/跨设备传输。
- **远端 `RemoteTaskEnvelope` 最小化契约**：
  - Control 仅向目标 `targetNodeId`（经由 `/v1/dispatches/claim` 或 Registry 转发）投递经过脱敏的任务信封：`{ envelopeId, scopeKey, gitHost, repo, number, kind, stage, priority, unit, slot, targetHostId, playbookPath, eventKey, controlEpoch, centerNodeId, prompt, worktreeHint }`。
  - **绝对禁止**携带下载秘钥、Slack Token、GitHub Token 或控制端本地路径绝对前缀。
- **远端显式授权映射与 Fail-Closed**：
  - 远端设备认领 `RemoteTaskEnvelope` 后，优先查找本机私有配置中的显式授权映射 `(clusterId, remoteScopeKey) -> localScopeKey`（或 `scopeKey` 完全一致的本机已授权仓库）。
  - 若未配置显式映射而允许按同 `gitHost + repoSlug` 匹配本机已授权仓库时，**必须执行严格唯一性判定（禁止模糊回退或随机挑一）**：
    - 仅当命中 **唯一 1 条** 授权记录（具备有效 `localPath` 与本机 `githubAccountId`）时生效，在本机创建/复用 `git worktree` 并使用本机 `$GTD github exec --account <localAccountId>` 执行 `git` 与 `gh` 命令；
    - 命中 **0 条** 授权记录：立即 fail-closed 向 Control 回传结构化失败回执 `UNCONFIGURED_LOCAL_SCOPE`，严禁自动克隆陌生 URL 或回退使用未知默认账号；
    - 命中 **>= 2 条** 授权记录（例如本机对同一 `gitHost + repoSlug` 绑定了两个本地账号）：立即 fail-closed 向 Control 回传 `AMBIGUOUS_LOCAL_SCOPE`，要求用户显式配置 `(clusterId, remoteScopeKey) -> localScopeKey` 映射。

### 4.3 手动指定 `Control` 与 `{ centerNodeId, controlEpoch }` 防人为双主护栏

本架构**明确不引入 Raft / Paxos 等自动选主协议**；协同拓扑中由用户手动指定唯一一台设备（及宿主）担任 `Control`（`cluster_role = 'center'`），其余同机宿主与远端设备均担任 Thin Client（`cluster_role = 'worker'`）。为防止人工操作失误导致“双 Control 并存”，保留极轻的单调递增代际护栏 `{ centerNodeId, controlEpoch }`：

1. **代际定义与递增时机**：
   - `centerNodeId`：当前被用户指定为 Control 中心的 `nodeId`。
   - `controlEpoch`：单调递增正整数（初始为 `1`），持久化于 `Control` 权威 DB `cluster_state` 表。每次用户在任意新设备上显式执行 `control designate` / `control claim` 接管中心权时，**必须**令新 `controlEpoch = maxKnownEpoch + 1`。
2. **双主场景防御矩阵**：
   - **场景 1（休眠唤醒双主）**：设备 A（原 Control，`epoch = 5`）休眠后，用户在设备 B 手动接管 Control（`centerNodeId = B, controlEpoch = 6`）。当设备 A 唤醒并恢复网络后，只要从任意 LAN 广播、Thin Client 心跳、直接 RPC 或 Registry 长轮询响应中观测到 `controlEpoch > localControlEpoch`（或相同 `epoch` 下 `centerNodeId !== localNodeId`），设备 A **立即触发自锁退让（Auto-Fence）**：
     1. 立刻停止 GitHub 轮询器与 Slack 频道轮询 / Socket 监听；
     2. 将本机角色降级为 `fenced_standby`（停止一切自动派发，保留本地正在运行的 Worker 安全收尾）；
     3. 在 UI 与桌面通知弹出高优先级告警：“检测到更高代际 Control (`epoch=6`, `node=B`)，本机已自动停止轮询以防双发 Slack”。
   - **场景 2（配置目录误拷贝）**：若用户人为拷贝了包含 `config.json` / `dispatch.db` 的目录到第二台机器并同时启动，由于两台机器本地 `identity/node.key` 不同（或同一 `nodeId` 下各自内存生成的 `instanceBootId` 不同），一旦对等节点或 Registry 在同一 `(centerNodeId, controlEpoch)` 下收到来自不同 `pubKeyFingerprint` 或不同 `instanceBootId` 的 Control 宣言，立刻广播 `SPLIT_BRAIN_CONFLICT` 警报，双方进入 **fail-closed 暂停轮询态**，直到用户手动确认唯一 Control 并执行 `epoch + 1` 恢复。

### 4.4 双模自动发现机制

#### 模式 A：默认局域网发现（Phase 2，Node 22 `node:dgram`）

- **传输机制**：使用 Node 22 原生 `node:dgram`（UDP IPv4/IPv6 多播与子网广播回退）在局域网内周期广播节点在线信标（Beacon）并响应直接单播探测。
- **零明文隐私载荷**：信标报文**严格禁止**携带明文 `owner/repo`、Slack 频道名或账号 login。仅携带：
  - `proto`、`nodeId`、`pubKeyFp`、`centerNodeId`、`controlEpoch`、`instanceBootId`
  - `listenPort`（本地加密控制 HTTPS 端口）、`onlineHostIds`（当前 `host_runtimes` 在线列表）
  - `scopeHashes`：仅在已配对获取当前 `saltEpoch` 对应的 `clusterSalt` 时，携带 `{ saltEpoch, hashes: HMAC-SHA256(clusterSalt, scopeKey).slice(...)[] }`，供未撤销的已配对节点快速比对共同托管的仓库；陌生设备与已被撤销节点在公共 Wi-Fi 下无法反推出任何仓库名或关联最新载荷。
- **AP 隔离与 macOS 隐私权限显式告警**：
  - macOS Sequoia 及以上版本对访问局域网广播/多播的应用强制弹出「本地网络（Local Network）」系统权限；同时公司/校园/访客 Wi-Fi 常开启 AP Client Isolation（客户端隔离）导致设备间 UDP 包静默丢弃。
  - 运行时必须监控 `dgram` 绑定与发送错误（`EPERM`、`EACCES`、`ENETUNREACH`）以及“已知已配对节点长期单向不可达”特征，在 Sidecar 健康状态与 UI 网络诊断面板输出**显式告警与排查指引**（检查 macOS 系统设置本地网络权限、确认未处于 AP 隔离 Wi-Fi、或引导切换至模式 B 的 HTTPS Registry）。

#### 模式 B：可选极薄自托管 HTTPS Registry 网关 + 出站长轮询（Phase 4）

当设备跨子网、处于 AP 隔离 Wi-Fi、或无 VPN 跨公网协同时，用户可选择部署极薄自托管 Registry 网关：

- **零重型外部依赖**：网关完全基于 Node 22 原生 `node:http` / `node:https`、`node:crypto` 与现有 `zod` 编写（可运行于任何反向代理 / TLS 终止后方），不引入 Express、Fastify、Redis 或外部 MQ。
- **出站长轮询穿透 NAT**：
  - Control 与 Thin Client 均不需要暴露公网 IP 或打开路由器入站端口，全部由内向外对 Registry 发起出站 HTTPS 长轮询（`GET /v1/poll?nodeId=...&sinceSeq=...`，沿用 [src/server/actions/handshake-wait.mjs](../src/server/actions/handshake-wait.mjs#L44-L120) 的事件唤醒 + 超时重挂设计）。
  - Control 通过 `POST /v1/envelopes` 提交带 `Ed25519` 签名的 `RemoteTaskEnvelope` 与状态投影；Worker 认领并在执行完成后通过 `POST /v1/results` 投递签名回执。
- **最薄信任边界**：Registry 仅验证请求头中的 `Ed25519` 签名、`clusterId` 与 `controlEpoch` 护栏并转发加密/签名信封，**不**持久化明文代码、**不**持有任何 GitHub 或 Slack Token，从而避免网关成为高价值秘钥单点靶标。

---

## 5. Phase 0 - Phase 4 可验证竖切片实施路线图与卫生门禁

### 5.1 Phase 0 已上线基线核验（`main` @ `a3c3710`）

| 切片 | 状态 | 核心交付物 | 已落地核心模块 |
| --- | --- | --- | --- |
| **Slice 0A** | **已上线 (`a3c3710`)** | `scopeKey` 解析/规范化核心库与 `config` / `workspace` / `business-flows` 升级 | [src/shared/scope-key.mjs](../src/shared/scope-key.mjs#L1-L316)、[src/shared/config.mjs](../src/shared/config.mjs#L259-L466)、[src/shared/workspace.mjs](../src/shared/workspace.mjs#L88-L130)、[src/server/actions/business-flows-view.mjs](../src/server/actions/business-flows-view.mjs#L11) |
| **Slice 0B** | **已上线 (`a3c3710`)** | Schema v8 18 表改造与 v7 -> v8 单事务无损迁移 | [src/shared/db/schema.mjs](../src/shared/db/schema.mjs#L340-L695)、[src/shared/db/migrations.mjs](../src/shared/db/migrations.mjs#L100-L112) |
| **Slice 0C** | **已上线 (`a3c3710`)** | `db prune-orphans` 孤儿数据审计/备份清理命令与 v8 fail-closed 报错引导 | [src/shared/db/prune-orphans.mjs](../src/shared/db/prune-orphans.mjs#L14-L41) |

### 5.2 Phase 1 - Phase 4 竖切片交付清单（Control Plane + Thin Client 统一架构）

| 切片 | 阶段 | 核心交付物 | 主要触达模块 | 前置条件 | 关键测试与验收门槛 | 主要风险与缓解 |
| --- | --- | --- | --- | --- | --- | --- |
| **Slice 1A** | Phase 1 | **Control Plane API Server & 同机 UDS/端点发现**：`proto: 1` 控制面服务、受 `0o700`/`0o600` 保护的 `~/.github-task-dispatch/control-endpoints/<scopeId>.json` 极薄端点描述符、同机首次配对与签名/令牌鉴权（禁裸未鉴权 `localhost`）、宿主托管 vs 可选独立轻量 Control Daemon | `src/control/server.mjs`（新增）、`src/control/endpoints.mjs`（新增）、`src/sidecar/daemon.mjs`、`bin/dispatch.mjs` | Phase 0 (`a3c3710`) | 单元测试与隔离 `HOME` 集成测试验证 UDS `0o600` 监听、未配对请求与异常 `Origin` 拦截、僵尸描述符只读忽略、宿主托管与独立 Daemon 互斥锁 | 浏览器/低权进程探测本地端口 -> 默认 UDS + 强制配对鉴权 + `Origin` 拒绝 |
| **Slice 1B** | Phase 1 | **Thin Client 实时订阅、`host_runtimes` 与安装 Preflight**：客户端 SSE/长轮询订阅中心状态、Control 离线只读降级（`control_offline`）与指数退避重连、`host_runtimes` 在线注册表与动态 `HostAdapterRegistry` 能力上报、`install-local.mjs` 通用跨 Schema 只读 Preflight 门禁 | `src/client/control-client.mjs`（新增）、`src/shared/hosts/registry.mjs`、`src/server/state.mjs`、`scripts/install-local.mjs` | Slice 1A | 验证多宿主 Thin Client 实时接收 `Control` 绑定与角色忙碌态；断掉 Control 后断言 UI 仅展示只读快照并锁定写操作；对高版本 `user_version` 模拟库验证 `install-local.mjs` 只读 fail-closed 拦截 | 跨版本插件覆盖破坏私有库 -> 安装前纯 `?mode=ro` 探测，高版本直接阻断 |
| **Slice 1C** | Phase 1 | **同机跨宿主路由与 `pending_pane` 统一认领 + UI 动态绑定**：`active_panes` 表、`dispatch_log` 目标定位列（`target_node_id`, `target_host_id`）、Dispatcher 统一下沉与放开 `ui_claim_pending_dispatch` 硬拦截、通过 Control API 完成原子认领与回执、UI 动态角色宿主绑定与 Control 离线态 | `src/shared/db/schema.mjs`、`src/shared/db/coordination.mjs`、`src/shared/db/pane-dispatch.mjs`、`src/shared/dispatcher.mjs`、`src/server/actions/pane.mjs`、`src/ui/` | Slice 1B | 混合宿主环境验证无直连 `cli-session` 与 `pull-only` 统一下沉 `pending_pane`，验证不同 `(nodeId, hostId)` 互不误抢且零读取他端 env token；UI 测试验证动态宿主下拉与离线只读态 | 跨宿主凭证边界被破坏 -> 静态检查禁止读取非本宿主进程 env token |
| **Slice 2A** | Phase 2 | **跨设备 `Ed25519` 信任与防重放复用**：复用 `proto: 1` 扩展跨机 HTTPS 信道、设备 `Ed25519` 密钥、一次性配对与 `trusted_peers` 白名单、`clusterSalt` 单一真相源（`cluster_state`）与撤销轮换、持久化 `nonce_cache` 防重放表 | `src/shared/cluster/identity.mjs`、`src/shared/cluster/pairing.mjs`、`src/shared/cluster/envelope.mjs`（新增）、`src/shared/db/schema.mjs` | Slice 1C | 验证未配对节点零权限、篡改载荷验签失败、时间窗外与重启后重复 `nonce` 拦截、节点撤销后 `clusterSalt` 立即轮换 | 时钟漂移导致正常节点被拒 -> 默认 `60s` 容忍窗口并在告警中暴露时钟偏移值 |
| **Slice 2B** | Phase 2 | **LAN `node:dgram` 脱敏发现与诊断告警**：多播/广播信标（`HMAC-SHA256(clusterSalt, scopeKey)`）、AP 隔离与 macOS 本地网络权限显式告警 | `src/shared/cluster/lan-discovery.mjs`（新增）、`src/sidecar/daemon.mjs`、`src/ui/` | Slice 2A | 模拟 UDP 广播包抓包断言零明文仓库名；注入 `EPERM` / 单向丢包验证 UI 网络诊断告警 | 公司 Wi-Fi AP 隔离不可用 -> 显式诊断提示并引导至 Phase 4 Registry |
| **Slice 3** | Phase 3 | **跨设备任务执行与 `controlEpoch` 双主护栏**：`RemoteTaskEnvelope` 脱敏投递、显式 `(clusterId, remoteScopeKey) -> localScopeKey` 授权映射（`UNCONFIGURED_LOCAL_SCOPE` / `AMBIGUOUS_LOCAL_SCOPE` fail-closed）与 `{ centerNodeId, controlEpoch }` 防人为双主（`fenced_standby` / `SPLIT_BRAIN_CONFLICT`） | `src/shared/dispatcher.mjs`、`src/shared/cluster/epoch-guard.mjs`（新增）、`src/control/server.mjs` | Slice 2B | 模拟休眠唤醒与配置拷贝双主场景，验证旧 `epoch` 节点自动停轮询退为 `fenced_standby`；验证双映射歧义与零克隆场景 fail-closed；验证零凭证出现在网络报文 | 远端缺少映射或存在多账号歧义 -> 严格 fail-closed 阻断并发回结构化错误码 |
| **Slice 4** | Phase 4 | **可选极薄自托管 HTTPS Registry 网关与出站长轮询**：基于 Node 22 `node:http`/`node:https` + `node:crypto` + `zod` 的无状态签名中继与 NAT 穿透 | `src/registry/server.mjs`、`src/shared/cluster/registry-client.mjs`（新增） | Slice 3 | 本地双节点通过 TLS Registry 完成跨子网派发、断线重连长轮询与 `controlEpoch` 校验；核对 `package.json` 依赖数仍为 3 | 网关成为明文数据泄露点 -> 网关仅验证签名头并转发，不落地凭证与代码正文 |

### 5.3 规范卫生与仓库基线核对清单

- **字符与密钥卫生**：本文档及后续各切片产物严格执行零 `U+00B7`（统一使用 `|`、`-`、顿号）、零特定私有客户/仓库名称、零内部账号 ID、零真实 Slack/GitHub Token（`(xoxb|xapp|xoxe-1)-[0-9]{6,}` 或 `gh[opsur]_*`）。
- **依赖边界核对**：Phase 1 - Phase 4 全部新增模块仅使用 Node 22 原生核心模块（`node:net`、`node:http`/`node:https`、`node:dgram`、`node:crypto`、`node:sqlite`）与 `zod`，[package.json](../package.json#L26-L30) 生产 `dependencies` 保持 3 项不变。
- **门禁验证命令**（后续每个代码切片合入前必须全量通过）：
  ```bash
  npm run typecheck && npm run build && npm test && node scripts/static-hygiene.mjs
  ```
