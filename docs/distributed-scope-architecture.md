# 分布式作用域隔离与同机多宿主 / 跨设备协同架构规范（Phase 0 - Phase 4）

> 本文档固化 `github-task-dispatch` 从单宿主裸 `repo` 索引演进为 **按 `scopeKey` 彻底隔离、同机全宿主协同、多设备以手动指定的 Control 为中心分布式协同** 的端到端架构规范。
> 基线仓库提交：`072fe40`（`main`，当前数据库版本 `LATEST_SCHEMA_VERSION = 7`）。

---

## 1. 问题根因与全局不变式

### 1.1 当前架构的三项结构性限制

1. **缺少 `gitHost + accountId` 复合作用域隔离**：
   - [src/shared/db/schema.mjs](../src/shared/db/schema.mjs) 中的核心表主键（`repos_sync_state`、`repo_items`、`repo_events`、`subscription_items`、`label_epochs`、`worker_occupancy`、`task_channel_threads`、`github_project_mirrors`、`issue_dependencies` 等）以及 `kv_store` 中的 `repo_local_paths` / `active_pane_owners` 均仅按裸 `owner/repo` 索引。
   - [src/shared/config.mjs](../src/shared/config.mjs#L98-L108) 的 `normalizeRepoSlug()` 仅剥离 `github.com` 前缀，[src/shared/config.mjs](../src/shared/config.mjs#L720-L743) 的 `upsertRepo()`（第 726 行）按 `r.repo === initial.repo` 覆盖，[src/shared/workspace.mjs](../src/shared/workspace.mjs#L19-L24) 的 `parseGitRemoteUrl()` 仅识别 `github.com`。当同机不同 Git 实例（如 `github.com` 与自托管 GHE）或不同 Git 账号克隆同名 `owner/repo` 时，本地配置、同步游标、缓存和工作区路径会互相覆盖。
2. **同机多宿主数据物理隔离且缺乏目标 `hostId` 路由**：
   - Antigravity、ChatGPT / Codex 与 DeepSeek Harness 目前各自拥有独立的数据目录、`dispatch.db`、`config.json` 与 Sidecar 锁。
   - [src/shared/dispatcher.mjs](../src/shared/dispatcher.mjs#L199) 写死 `resolveActiveHostAdapter(process.env)`，无法在同一台机器上按角色或池成员将任务精准路由至另一个已安装宿主（例如 `Control` 在 Antigravity、`Judge` 在 Codex、`Worker` 在 DeepSeek Harness）。
3. **缺少跨设备信任边界、发现隐私保护与人为双主护栏**：
   - 跨设备通信若缺少强身份认证与防重放机制，会引入未授权指令注入（RCE）风险；若在局域网广播明文仓库名，会在公共 Wi-Fi 泄漏私有项目信息；若缺少轻量的主控代际护栏，休眠唤醒或配置目录误拷贝会引发双主轮询 GitHub 与双发 Slack。

### 1.2 架构红线与 Anti-Goals

以下红线在 Phase 0 - Phase 4 全部实现中严格禁止违反：

- **禁止临时兼容壳与双写双读**：绝不允许“新路径有时按 `scopeKey`、有时按裸 `repo`”，绝不允许迁移后新老数据目录并存双写，绝不允许用正则从非结构化文本猜词推断作用域或宿主身份。
- **禁止凭证跨进程偷渡与跨机传输**：绝不允许跨进程读取或复制 `ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_LS_ADDRESS` 等宿主会话秘钥；绝不允许跨设备传输 GitHub Token、SSH 私钥、Slack Token 或 `.env`。
- **禁止网盘同步 SQLite**：严禁将 `dispatch.db` 或 WAL 文件放入 iCloud / Dropbox / OneDrive 等文件同步目录做多机共享（必然触发数据库损坏与锁冲突）。
- **禁止公共网络明文暴露私有仓库**：局域网 UDP 发现报文严禁包含明文 `owner/repo`、Slack 频道名或账号 login。
- **不引入自动选主共识**：不实现 Raft / Paxos / 分布式自动抢主；`Control` 中心始终由用户手动指定，仅采用单调递增 `controlEpoch` 防御意外双主。
- **严守 3 项生产依赖红线**：[package.json](../package.json#L26-L30) 的 `dependencies` 保持 `@modelcontextprotocol/ext-apps`、`@modelcontextprotocol/sdk`、`zod` 三项不变；Phase 0 - Phase 4 的网络发现、HTTPS 服务、加密验签与持久化仅使用 Node 22 内置 `node:dgram`、`node:http` / `node:https`、`node:crypto` 与 `node:sqlite`。

### 1.3 演进全景架构图

```text
+-----------------------------------------------------------------------------+
|                        Control 设备 (手动指定 centerNodeId)                    |
|  [Control 宿主] <-> [本地唯一 Sidecar Leader] <-> [Local Hub: hub/dispatch.db]  |
|                          |         |                                        |
|          +---------------+         +----------------+                       |
|          v (同机跨宿主)                              v (跨机 Ed25519 签名信道)  |
|  HostAdapterRegistry                         LAN UDP (脱敏 repoHash)         |
|   - Antigravity (cli-session)                或 自托管薄 HTTPS Registry       |
|   - Codex       (cli-session)                       |                       |
|   - DeepSeek    (pull-only pending_pane)            v                       |
+-----------------------------------------------------------------------------+
                                                      | (仅传脱敏 Task Envelope)
                                                      v
+-----------------------------------------------------------------------------+
|                        远端 Worker / Judge 设备 (nodeId)                      |
|  [Local Hub] <-> [本地 Worktree + 本地 gh/git 凭证] <-> [本机已装宿主池]         |
+-----------------------------------------------------------------------------+
```

---

## 2. Phase 0：`scopeKey` 一等复合主键契约与 Schema v8 迁移蓝图

### 2.1 规范化 `scopeKey` 语法与唯一性规则

`scopeKey` 是所有仓库级、订阅级、调度级与渠道线程级数据的**唯一第一公民标识符**，由规范化三元组 `(gitHost, accountId, repoSlug)` 确定性构成：

1. **分量规范化规则**：
   - `gitHost`：复用并扩展 `normalizeGithubHost()`（[src/shared/config.mjs](../src/shared/config.mjs#L44-L65)），统一转为小写 `hostname` 或 `hostname:port`（默认 `github.com`），禁止包含协议头、路径、查询串、`|`、空白及控制字符。`normalizeRepoSlug()` 与 `parseGitRemoteUrl()`（[src/shared/workspace.mjs](../src/shared/workspace.mjs#L19-L24)）升级为解析任意合规 Git Host 的 SSH (`git@<host>:<owner>/<repo>.git`) 与 HTTPS (`https://<host>/<owner>/<repo>.git`) 地址，不再硬编码 `github.com`。
   - `accountId`：
     - 当仓库配置了显式 `githubAccountId`（`ghacct:...` 或用户指定稳定 ID）时，校验其满足 `^[a-z0-9][a-z0-9._:@-]{0,63}$`（小写化比对；**严禁**出现 `|`、`/`、空白、控制字符或 `U+00B7`），且**明确拒绝**用户将 `githubAccountId` 设为保留字 `'default'`（不区分大小写），避免与未绑定哨兵冲突。
     - **默认账号归一策略**：当仓库未绑定显式 `githubAccountId`（使用系统默认 `gh` 环境）时，`accountId` 统一归一化为保留常量 `'default'`，禁止使用空字符串 `""`，确保复合主键永不出现空段歧义。
     - 将仓库从 `'default'` 绑定到具体 `githubAccountId` 时，必须通过显式 `repo re-scope` 流程完成（迁移或重建目标 `scopeKey` 记录），禁止静默留下孤儿缓存。
   - `repoSlug`：规范化为 `<owner>/<repo>`（`owner` 与 `repo` 均匹配 `^[A-Za-z0-9._-]+$` 且不含 `..`）；展示字段保留远端大小写（`repo`），参与主键比对的规范化键统一使用 `repoSlug.toLowerCase()`。
2. **规范化序列化格式**：
   - `scope_key = "${gitHost}|${accountId}|${repoSlug.toLowerCase()}"`
   - 示例：`github.com|acct-work|acme/service`、`git.example.com:8443|default|platform/core`。
   - 由于 `gitHost`、`accountId` 与 `repoSlug` 的合法字符集均严格排除了 `|`，因此 `scope_key.split('|')` 具备 O(1) 无歧义可逆性，无需任何正则回溯猜词。
3. **唯一性与入库校验**：
   - `config.repos[]` 的唯一键由 `r.repo` 升级为 `r.scopeKey`；`normalizeRepoConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L276-L295)）默认 ID 由 `repo:${repo}`（[src/shared/config.mjs](../src/shared/config.mjs#L279)）升级为 `repo:${scopeKey}`（保留已有显式不冲突的 `id`）；`upsertRepo()`（[src/shared/config.mjs](../src/shared/config.mjs#L726)）、`removeRepo()`（[src/shared/config.mjs](../src/shared/config.mjs#L745-L756)）与 `normalizeConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L369-L375)）改为按 `scopeKey` 判重与删查。
   - 数据库相关表同时存储 `scope_key TEXT NOT NULL`（用于主键、外键索引与精确 `WHERE` 过滤）与展示字段 `git_host`、`account_id`、`repo`。

### 2.2 `src/shared/db/schema.mjs` 全量 18 表盘点与 Schema v8 改造方案

基线 [src/shared/db/schema.mjs](../src/shared/db/schema.mjs#L1-L312) 共定义 18 张表（当前 `LATEST_SCHEMA_VERSION = 7`，见 [src/shared/db/migrations.mjs](../src/shared/db/migrations.mjs#L117-L120)）。Schema v8 对全部 18 张表进行一次性彻底改造与归类：

#### A. 直接以裸 `repo` 为主键或过滤键的表（12 张，全部升为主键/索引含 `scope_key`）

| 表名 | 当前定义（Schema v7，[schema.mjs](../src/shared/db/schema.mjs)） | Schema v8 主键与索引改造 | 关键说明 |
| --- | --- | --- | --- |
| `repos_sync_state` | PK `(repo)` (`L3-L11`) | PK `(scope_key)`；保留列 `git_host, account_id, repo` | 独立保存每个账号+远端作用域的 `etag`、`last_poll_at`、`last_auth_login` |
| `repo_items` | PK `(repo, number)`；索引 `(repo, state, stage, ...)` (`L13-L42`) | PK `(scope_key, number)`；索引 `(scope_key, state, stage, priority_rank, updated_at_ms)` | 彻底隔离同名仓库 Issue/PR 缓存 |
| `repo_events` | PK `(repo, number, event_uid)` (`L44-L58`) | PK `(scope_key, number, event_uid)`；索引 `(scope_key, number, created_at_ms)` | 时间线与评论缓存按 `scope_key` 隔离 |
| `subscription_items` | PK `(subscription_id, repo, number)` (`L61-L74`) | PK `(subscription_id, scope_key, number)` | 未读数与待派发标记绑定至作用域 |
| `label_epochs` | PK `(subscription_id, repo, number, rule_key)` (`L76-L85`) | PK `(subscription_id, scope_key, number, rule_key)` | 标签入站/离站代际计数隔离 |
| `worker_occupancy` | PK `(member_id, repo, number, slot)` (`L87-L101`) | PK `(member_id, scope_key, number, slot)`；索引 `(member_id, status, expires_at)` | 槽位占用不串仓；Phase 1 增 `target_node_id, target_host_id` |
| `dispatch_log` | PK `id`, UNIQUE `event_key`；索引 `(subscription_id, repo, number, updated_at)` (`L103-L127`)、`idx_dispatch_log_retry (status, next_retry_at)` (`L127`) 与部分索引 `idx_dispatch_receipts` ([migrations.mjs](../src/shared/db/migrations.mjs#L48-L50)) | 新增 `scope_key TEXT NOT NULL`；更新索引 `idx_dispatch_log_sub` 为 `(subscription_id, scope_key, number, updated_at)`、新增 `idx_dispatch_log_scope_status (scope_key, status, created_at)`，**并完整保留重建** `idx_dispatch_log_retry (status, next_retry_at)` 与部分索引 `idx_dispatch_receipts (delivery_id) WHERE status IN ('queued', 'started')` | `event_key` 必须包含 `scope_key`；Phase 1 增 `target_node_id, target_host_id` 及待认领索引 |
| `task_channel_threads` | PK `(repo, number, subscription_id)` (`L217-L234`) | PK `(scope_key, number, subscription_id)`；反向索引 `(subscription_id, provider, channel_id, thread_id)`；查询索引 `(scope_key, number)` | Slack 线程锚定按作用域隔离 |
| `channel_escalation_log` | PK `dedup_key`；索引 `(subscription_id, repo, number, updated_at)` (`L236-L252`) | 新增 `scope_key TEXT NOT NULL`；更新索引 `(subscription_id, scope_key, number, updated_at)` | `dedup_key` 含 `scope_key` |
| `lease_watchdog_log` | PK `dedup_key`；索引 `(repo, number, subscription_id, slot, ...)` (`L254-L272`) | 新增 `scope_key TEXT NOT NULL`；更新索引 `(scope_key, number, subscription_id, slot, superseded, created_at)` | `dedup_key` 含 `scope_key` |
| `github_project_mirrors` | PK `(repo, number)`；索引 `(repo, project_id, updated_at)` (`L274-L290`) | PK `(scope_key, number)`；索引 `(scope_key, project_id, updated_at)` | GitHub Projects v2 镜像按作用域隔离 |
| `issue_dependencies` | PK `(repo, issue_number, blocked_by_repo, blocked_by_number)` (`L292-L307`) | PK `(scope_key, issue_number, blocked_by_scope_key, blocked_by_number)`；更新 `lookup` 与 `blocker` 索引 | 同作用域依赖默认继承当前 `scope_key`，支持跨作用域显式 `blocked_by_scope_key` |

#### B. 订阅关联与全局控制表（6 张，同步补齐作用域约束）

| 表名 | 当前定义（Schema v7，[schema.mjs](../src/shared/db/schema.mjs)） | Schema v8 约束与改造 |
| --- | --- | --- |
| `channel_cursors` | PK `(subscription_id, provider, channel_id)` (`L135-L146`) | 依赖 `subscription_id` 唯一性隔离（见下节 ID 规则），通过 `ensureColumn` 新增校验列 `scope_key TEXT NOT NULL DEFAULT ''` 并按 `subscription_id` 确定性回填 |
| `channel_messages` | PK `(subscription_id, provider, channel_id, message_id)` (`L148-L166`) | 依赖 `subscription_id` 隔离，完整保留 `idx_channel_messages_lookup`，查询层强制带 `subscription_id` |
| `channel_inbox` | PK `id`, UNIQUE `event_key` (`L168-L195`) | `event_key` 前缀包含 `subscription_id`（已绑定单 `scope_key`），新增 `scope_key TEXT NOT NULL DEFAULT ''` 列与索引 `(scope_key, status, updated_at)`（同时保留 `idx_channel_inbox_due` 与 `idx_channel_inbox_sub`）便于按作用域审计 |
| `channel_users` | PK `(account_id, user_id)` (`L204-L215`) | 按渠道工作区 `account_id` 隔离，保持主键不变 |
| `distributed_locks` | PK `lock_key` (`L197-L202`) | 仓库级锁键强制改用 `sync:${scopeKey}`、`tick:${scopeKey}` 等，禁止再出现裸 `repo` 锁键 |
| `kv_store` | PK `key` (`L129-L133`) | `repo_local_paths`（[workspace.mjs](../src/shared/workspace.mjs#L68)）与 `active_pane_owners`（[coordination.mjs](../src/shared/db/coordination.mjs#L111)）内部键从 `slug.toLowerCase()` / `${repo}:${paneId}` 迁移为以 `scopeKey` 为键（Phase 1 将活动窗格进一步迁出为结构化 `active_panes` 表） |

**关联配置层与业务地图同步改造**：
- `normalizeRepoConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L276-L295)）默认 ID 由 `repo:${repo}`（[src/shared/config.mjs](../src/shared/config.mjs#L279)）升级为 `repo:${scopeKey}`（保留已有显式不冲突的 `id`）。
- `normalizeSubscriptionConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L303-L305)）的默认 ID 由 `sub:${repo}:${unit}` 升级为基于 `scopeKey` 哈希或唯一标识 `sub:${scopeId}:${unit}`（保留已有显式不冲突的 `id`），彻底防止同仓库双作用域角色 ID 碰撞。
- `removeRepo()`（[src/shared/config.mjs](../src/shared/config.mjs#L745-L756)）由按 `r.repo !== target.repo` 与 `s.repo !== target.repo` 过滤升级为按 `scopeKey` 精确定位并按 `r.scopeKey !== target.scopeKey` 与 `s.scopeKey !== target.scopeKey` 过滤（若传入裸 `repo` 且命中 `>= 2` 条作用域，**fail-closed** 拒绝模糊删除），严禁删除一个账号时连带误删同名远端下的另一账号。
- `selectActiveControlChannelSubs()`（[src/shared/config.mjs](../src/shared/config.mjs#L847-L870)）的 `seenRepos` 去重键由裸 `normalizeRepoSlug(sub.repo).toLowerCase()` 升级为 `sub.scopeKey`，且 `repo` 过滤条件支持按 `scopeKey` 精确过滤，防止同远端双账号的 Control 频道订阅互相遮蔽。
- `findSameRepoControlSubscription()`、`findSameRepoChannelBinding()`（[src/shared/config.mjs](../src/shared/config.mjs#L801-L827)）以及 `collectRepoOpenFlowImpacts()`（[src/server/actions/business-flows.mjs](../src/server/actions/business-flows.mjs#L37-L38)）与 [src/shared/business-flows.mjs](../src/shared/business-flows.mjs) 中的仓库索引与 `localPath` 解析统一改为接收 `scopeKey`。

### 2.3 Schema v7 -> v8 一次性无损迁移与回滚蓝图

由于 SQLite 不支持 `ALTER TABLE` 直接修改或替换 `PRIMARY KEY`，Schema v8 迁移在 [src/shared/db/migrations.mjs](../src/shared/db/migrations.mjs) 中以 `version: 8` 原子执行：

1. **前置只读备份（零损失保障）**：
   - 迁移启动前，停止调度循环并在确认无并发写后执行 `PRAGMA wal_checkpoint(TRUNCATE)`，将待迁移库与配置拷贝为 `dispatch.db.v7.bak.<timestamp>` 与 `config.json.v7.bak.<timestamp>`（权限 `0o600`）。
2. **`config.repos[]` 与 `config.subscriptions[]` 确定性升级**：
   - 为每条 `repo` 记录查找其 `githubAccountId` 对应的 `cfg.githubAccounts[].host` 与 `id`；无显式账号时归入 `gitHost = 'github.com'`、`accountId = 'default'`，生成 `scopeKey`。
   - 为每条 `subscription` 回填所属 `scopeKey`。若配置中出现同一 `scopeKey` 存在多条冲突记录，**fail-closed** 阻断迁移并输出冲突明细，禁止自动丢弃任一条配置。
3. **单事务原子表重建（`BEGIN IMMEDIATE`）**：
   - 构建内存 `Map<repoLower, scopeKey>` 映射表：
     - 若某历史 `repo` 在升级后 `config.repos[]` 中仅对应唯一 `scopeKey`，直接映射到该 `scopeKey`。
     - 若某历史 `repo` 不在 `config.repos[]` 且无显式 `scopeMapping`（历史残留孤儿行），**严格 fail-closed** 拒绝猜词分派，迁移事务立即 `ROLLBACK` 并提示运行 `dispatch.mjs db prune-orphans --dry-run`（确认后以 `--apply` 备份并清理孤儿行，或补充仓库配置）后再迁移。
     - 若同一 `repoLower` 在升级前配置中已存在多条模糊账号来源导致归属无法唯一确定，迁移事务立即 `ROLLBACK` 并提示用户显式指定，绝不猜词分派。
   - 对 12 张重构表依次执行 `CREATE TABLE <t>_v8 (...)` -> `INSERT INTO <t>_v8 SELECT ...` -> `DROP TABLE <t>` -> `ALTER TABLE <t>_v8 RENAME TO <t>` -> 重建该表全部现有索引（含 `idx_repo_items_stage`、`idx_repo_events_item`、`idx_worker_occupancy_member`、`idx_dispatch_log_sub`、`idx_dispatch_log_scope_status`、`idx_dispatch_log_retry`、`idx_dispatch_receipts`、`idx_task_channel_threads_reverse`、`idx_task_channel_threads_lookup`、`idx_escalation_log_sub`、`idx_lease_watchdog_item`、`idx_github_project_mirrors_repo`、`idx_issue_dependencies_lookup`、`idx_issue_dependencies_blocker`，严禁因 `DROP TABLE` 静默丢失现有普通索引或部分索引）。
   - 对 `channel_cursors` 与 `channel_inbox` 执行附表加列与确定性回填：
     - 通过 `ensureColumn` 执行 `ALTER TABLE channel_cursors ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''` 与 `ALTER TABLE channel_inbox ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''`，并创建 `idx_channel_inbox_scope (scope_key, status, updated_at)`；
     - 构建 `Map<subscriptionId, scopeKey>`（源自步骤 2 升级后的 `config.subscriptions[]`），在同事务内按 `subscription_id` 确定性回填两张表的 `scope_key`；
     - **孤儿记录 fail-closed 规则**：若 `channel_cursors` 或 `channel_inbox` 中存在 `subscription_id` 无法在升级后 `config.subscriptions[]` 中唯一映射出 `scopeKey` 的孤儿记录，禁止留空串或臆测默认 `scopeKey`，事务立即 `ROLLBACK` 并输出孤儿 `subscription_id`、行数明细与 `db prune-orphans --dry-run` 指引，交由用户显式补全配置或清理后再迁移。
   - 重写 `kv_store` 中的 `repo_local_paths` 与 `active_pane_owners`；最后更新 `PRAGMA user_version = 8` 并 `COMMIT`。
4. **回滚策略（无双写兼容壳）**：
   - 若升级过程中发生异常，事务自动回滚并保留未改动的 v7 文件。
   - 若升级后需要人为回退到旧版本包，直接用 `.v7.bak.<timestamp>` 恢复 `dispatch.db` 与 `config.json`，不允许在代码中长期维护兼容 v7 裸 `repo` 主键的双写分支。

### 2.4 「同一远端双账号克隆」的内部隔离与远端竞争边界

当用户在同一台机器用两个不同 GitHub 账号（如 `acct-a` 与 `acct-b`）分别克隆同一个远端仓库 `github.com/acme/app` 到 `/ws/a` 与 `/ws/b` 时：

- **内部完全隔离的能力**：两个作用域拥有不同的 `scopeKey`（`github.com|acct-a|acme/app` 与 `github.com|acct-b|acme/app`），因此各自的本地工作目录、`repos_sync_state`（各自账号视角下的 ETag 与速率限制）、`repo_items`、`dispatch_log`、`worker_occupancy`、Slack 专属频道绑定（`task_channel_threads`）以及 `$GTD github exec --account <id>` 凭证环境完全隔离、互不覆盖。
- **远端物理共享的客观边界**：GitHub 远端服务器上只存在**一个** `acme/app` 仓库，Issue 编号、标签（如 `stage:work`、`stage:judge`）、`factory:lease` 评论和远端分支由两个账号共同读写。`scopeKey` 解决的是本机状态与本地认证串台，不能消除远端共享对象的并发竞争。
- **推荐分片治理协议**：
  - 建议在订阅规则中显式使用 [src/shared/config.mjs](../src/shared/config.mjs#L185-L195) 已支持的 `rules.assignees`（第 191 行）、`rules.unassignedOnly`（第 192 行）、`rules.watchMentions`（第 186 行）与 `rules.wakeAgentIds`（第 185 行），将不同账号负责的 Issue 在拉取评估期即做静态领地切分。
  - 若双账号共享同一批未指派（unassigned）任务，仍依赖远端 `factory:lease` CAS 评论锁仲裁；架构不伪造“同一远端 Issue 可被本地隔离成两份互不干扰的远端状态”的虚假承诺。

---

## 3. Phase 1：同机中立 Local Hub 与跨宿主 `nodeId + hostId` 协同

### 3.1 中立 Hub 目录（`~/.github-task-dispatch/hub/`）与边界划分

同机所有已安装宿主（Antigravity、ChatGPT / Codex、DeepSeek Harness 及未来通过 `HostAdapterRegistry` 注册的新宿主）统一读写唯一的中立 Hub 目录：

- **默认路径**：`~/.github-task-dispatch/hub/`。`getDataDir()`（[src/shared/paths.mjs](../src/shared/paths.mjs#L21-L52)）在 Hub 模式下**必须禁用 `env.PLUGIN_DATA` 对默认 Hub 路径的覆盖**（当前实现会优先采用 `hostAdapter.isOwnPluginDataDir(env.PLUGIN_DATA, ...)`），仅保留显式 `GITHUB_TASK_DISPATCH_DATA_DIR` 与隔离 `HOME` 覆盖能力，以及在 `node --test` 下的安全守卫，防止宿主注入各自 `PLUGIN_DATA` 后静默退回多目录分裂。
- **Hub 内部文件结构**：
  - `dispatch.db`（及其 `-wal` / `-shm`）：沿用 [src/shared/db.mjs](../src/shared/db.mjs#L137-L141) 的 SQLite `WAL` 模式、`PRAGMA busy_timeout = 5000` 与 `PRAGMA foreign_keys = ON`，支持多宿主 MCP Server 与 Sidecar 高并发安全读写。
  - `config.json` 与 `.config.lock`（沿用 `withConfigLock` 原子写锁）。
  - `sidecar.lock`、`sidecar.owners/`、`sidecar.paused`、`sidecar.lifecycle.paused`、`sidecar.handoff`（统一协调单机唯一 Sidecar 生命周期）。
  - `.handshake.seq`（跨进程窗口握手信号文件）。
  - `node.json`（本机稳定 `nodeId`、显示名称与角色模式）及 `identity/`（`0o700`，Phase 2 `Ed25519` 私钥 `0o600`）。
- **宿主私有目录守卫不变**：各宿主的插件安装 bundle 目录、宿主机自有配置文件（`.codex`、`.dsh`、`.opencode`、`.gemini`）继续受 [src/shared/hosts/data-dir-guard.mjs](../src/shared/hosts/data-dir-guard.mjs#L70-L139) 保护；Hub 只存插件自身的共享编排状态，绝不触碰宿主私人目录。

### 3.2 `native-sidecar` 与 `managed-child` 跨宿主单 Leader 协同规则

三类宿主在 [src/shared/hosts/registry.mjs](../src/shared/hosts/registry.mjs#L6-L9) 中通过能力字段 `sidecarHost`（`native-sidecar` | `managed-child`）和 `sidecarControl`（`native` | `panel-managed` | `external-managed`）建模。迁移到 Hub 后，跨宿主统一竞争同一把 `~/.github-task-dispatch/hub/sidecar.lock`（沿用 [src/shared/hosts/sidecar-launcher.mjs](../src/shared/hosts/sidecar-launcher.mjs#L171-L287) 的 `linkSync` + inode 校验回收机制）：

1. **锁元数据扩展**：`sidecar.lock` JSON 扩展记录 `{ pid, startedAt, dataDir, hostId, sidecarControl, nodeId }`。
2. **启动与接管矩阵**：
   - **`native-sidecar` 已在线持锁**（如 Antigravity 先打开）：`panel-managed` 宿主（Codex / DeepSeek Harness）启动时检测到存活的 `sidecar.lock`，**不**拉起重复子进程；它们仅可作为 Hub 客户端读写 SQLite 并在 `sidecar.owners/` 登记观察者租约。
   - **`panel-managed` 已在线持锁，无 `native-sidecar`**：多个 `panel-managed` 宿主共享同一个 `managed-child` Sidecar 实例，通过 `sidecar.owners/` 跨宿主计数；仅最后一个存活 owner 释放租约后才优雅停止该 `managed-child`。
   - **`panel-managed` 运行中，`native-sidecar` 随后启动**：Antigravity 的 `native-sidecar` 宿主机通常配置了 `restart_policy: always`。为消除双进程拉锯，`native-sidecar` 启动发现 `sidecar.lock` 的持有者为 `sidecarControl: 'panel-managed'` 时，写入 `sidecar.handoff` 标记（JSON `{ fromPid, toPid, fromHostId, toHostId, createdAt, ttlMs: 15000 }`，权限 `0o600`，其中 `fromPid` 为被请求退出的旧 `managed-child` PID，`toPid` 为发起接管的 `native-sidecar` PID）并向旧 `managed-child`（`fromPid`）发送 `SIGTERM`，待旧进程清理退出并释放 `sidecar.lock` 后立即接管成为唯一 Leader；所有 `panel-managed` 监控器发现未过期的 `sidecar.handoff` 或新锁为 `native` 时退居观察者，不再尝试重启 `managed-child`。
   - **`sidecar.handoff` 清理与 TTL/PID 回收规则**：`native-sidecar` 在成功获取 `sidecar.lock` 后**必须立即原子删除** `sidecar.handoff`；在 `fromPid` 退出后、`native-sidecar` 尚未完成加锁的切换窗口内，只要 `toPid` 仍存活且未超时，`panel-managed` **必须继续等待，不得提前删除 `sidecar.handoff`**。仅当满足显式加括号条件 `(nowMs - createdAt > ttlMs || !isProcessAlive(toPid)) && !hasLiveNativeSidecarLock`（其中 `hasLiveNativeSidecarLock` 指 `sidecar.lock` 中存在存活的 `native-sidecar` 进程）时，才由任意宿主启动探测或 `panel-managed` 监控器自动回收删除过期/孤儿 `sidecar.handoff`，彻底避免标记残留导致 `panel-managed` 宿主永久无法再启动 Sidecar。
   - **手动暂停最高优先级**：`sidecar.paused`（`sidecarPaused` at [src/shared/hosts/sidecar-launcher.mjs](../src/shared/hosts/sidecar-launcher.mjs#L128-L134)）由所有宿主共同遵守；处于手动暂停时，任何宿主均不得自动拉起或接管 Sidecar。

### 3.3 一次性显式 `hub migrate`（零双写兼容）

为避免升级后多端历史数据静默分裂或引入双写兼容壳，采用**一次性显式 CLI 命令**完成平滑迁入：

- **命令入口**：`dispatch.mjs hub migrate [--from <hostId|path>...] [--dry-run] [--conflict fail|prefer:<hostId>]`
- **执行流程**：
  1. **源探测与锁检查**：自动发现本机各宿主旧数据目录（以及显式 `--from` 路径），跳过已存在 `.migrated-to-hub` 封印标记的目录；确认 Hub 与各源目录当前均无活跃 Sidecar 在写库。
  2. **Schema v8 预归一与冲突检测**：对每个源库在只读副本/事务内预演 v8 `scopeKey` 映射，按 `scopeKey` 合并 `repos`、`subscriptions`、`githubAccounts`、`channelAccounts` 及业务表。若两个宿主旧库中对同一 `scopeKey` 绑定了不同 `localPath` 或不同 Slack 频道，默认 **fail-closed** 中止并打印差异表，仅当用户显式传入 `--conflict prefer:<hostId>` 时才按指定主源裁决。
  3. **原子提交与源目录封印**：将合并后的 `config.json` 与 `dispatch.db`（Schema v8）原子写入 `~/.github-task-dispatch/hub/`；随后在每个已迁入的旧目录写入只读封印文件 `.migrated-to-hub`（记录 `migratedAt`、`hubDir`、`sourceHostId`），保留旧文件作为静态备份。
  4. **彻底切断旧路径**：迁移完成后，Runtime、CLI、MCP Server 与 Sidecar **仅**读写 Hub 目录，严禁保留任何双写、回退读取旧宿主 DB 的兼容逻辑。

### 3.4 `host_runtimes` 在线注册表与角色级动态 `hostId` 调度

#### `host_runtimes` 表契约（Schema v9 / Phase 1）

在 Hub DB 中新增结构化在线状态表，取代环境变量猜测：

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

- 各宿主在打开面板、建立 MCP 会话或触发原生桥接心跳时，以自身 `HostAdapter` 的 `id` 与能力声明（取自 `getDefaultHostRegistry()`）注册或续租 `host_runtimes`。
- 判定某宿主是否在线且可执行，严格依据 `last_heartbeat_at + ttl_ms > nowMs` 与 `runtime_available`（`cli-session` 宿主还需工具链探针就绪）。

#### 角色 / 池成员级 `hostId` 与动态 `HostAdapterRegistry` 绑定

1. **配置字段**：`normalizePoolMember()`（[src/shared/config.mjs](../src/shared/config.mjs#L143-L165)）与 `normalizeSubscriptionConfig()`（[src/shared/config.mjs](../src/shared/config.mjs#L297-L333)）新增可选字段 `hostId`（默认 `""`，表示由当前本机默认/可用宿主承载；Phase 2 起同步扩展 `nodeId`）。
2. **零硬编码宿主名单**：配置校验、CLI 参数校验与 UI 候选下拉框**全部动态调用** `listHostAdapters()` / `getHostAdapter(hostId)`（[src/shared/hosts/registry.mjs](../src/shared/hosts/registry.mjs#L200-L206)），严禁在 `src/shared/`、`src/server/` 或 `src/ui/` 中硬编码宿主 ID 列表或按 `hostId` 写业务 `if/else` 分支。
3. **Dispatcher 路由改造**：替换 [src/shared/dispatcher.mjs](../src/shared/dispatcher.mjs#L199) 中的 `resolveActiveHostAdapter(process.env)`，改为按 `target.hostId || subscription.hostId` 从 `HostAdapterRegistry` 解析目标适配器 `targetAdapter`（若未配置 `hostId`，回落到本机默认适配策略）。

### 3.5 无直连环境与 `pull-only` 宿主的 `pending_pane` 精确认领

跨宿主调度最大的进程隔离陷阱在于：**运行在宿主 A（例如 Codex）中的 Sidecar 进程，没有权限也不应该偷渡宿主 B（例如 Antigravity）的进程内凭证（如 `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_LS_ADDRESS`）**。

为此，Phase 1 将原有的 `pull-only` 队列泛化为“**任意不可直连宿主的统一拉取信箱**”：

1. **结构化 `active_panes` 表取代 `kv_store['active_pane_owners']`**：
   - 将 [src/shared/db/coordination.mjs](../src/shared/db/coordination.mjs#L109-L130) 的 JSON 大键拆出为 `active_panes` 表，主键 `(scope_key, node_id, host_id, pane_id)`，包含 `conversation_id`, `updated_at`, `ttl_ms`（默认 `PANE_OWNER_TTL_MS = 90_000`）。
2. **`dispatch_log` 增加目标定位列**：
   - `dispatch_log` 新增 `target_node_id TEXT DEFAULT ''` 与 `target_host_id TEXT DEFAULT ''`（及对应待认领索引 `(target_node_id, target_host_id, scope_key, status, created_at)`）。
3. **统一下沉条件（零凭证偷渡）**：
   - 当 `targetAdapter.capabilities.dispatchTransport === 'pull-only'`（如 DeepSeek Harness），**或** `targetAdapter.capabilities.dispatchTransport === 'cli-session'` 但当前 Sidecar 进程通过 `targetAdapter.isActiveInEnv(process.env)` / 本地无秘钥直连接口判定无法从本进程直接投递到目标宿主（例如需要注入到 Antigravity 会话但当前 Sidecar 运行在 Codex 子进程中且无显式 CLI 直连能力）时，Dispatcher 自动将任务写入 `dispatch_log` 的 `pending_pane` 状态，并精确标注 `(scope_key, target_node_id, target_host_id)`。
4. **严格隔离认领**：
   - [src/server/actions/pane.mjs](../src/server/actions/pane.mjs#L72-L74) 当前在 `hostAdapter.capabilities.dispatchTransport !== 'pull-only'` 时会直接返回 `host_does_not_use_pull_only`。Phase 1 必须同步放开 `ui_claim_pending_dispatch` 的该项硬拦截：改为允许任意宿主认领 **`target_host_id === hostAdapter.id`**（含不可直连的 `cli-session` 宿主）的 `pending_pane` 任务，同时保持未命中自身 `hostId` 的任务不可见。
   - [src/shared/db/layer2-subscriptions.mjs](../src/shared/db/layer2-subscriptions.mjs#L58-L132) 的 `claimPendingPaneDispatch()` 与 [src/server/actions/pane.mjs](../src/server/actions/pane.mjs#L58-L125) 的 `ui_claim_pending_dispatch` 在 `BEGIN IMMEDIATE` 事务内强制附加 `WHERE scope_key = ? AND target_host_id = ? AND (target_node_id = '' OR target_node_id = ?) AND status = 'pending_pane'`。
   - 只有持有相同 `(scope_key, node_id, host_id)` 的目标宿主侧栏/桥接才能原子认领并注入其自身保活的本地会话，完全消灭误抢与凭证越界。

---

## 4. Phase 2 - Phase 4：跨设备安全配对、`controlEpoch` 防人为双主与双模发现

### 4.1 安全模型：发现 ≠ 信任

跨设备协同严格遵循“先鉴权配对、后授权执行”原则。在局域网或互联网中**发现一个节点不等于信任该节点**；未完成配对的节点拥有**零读取权、零认领权、零执行权**。

1. **设备 `Ed25519` 身份密钥**：
   - 首次初始化 Hub 时使用 Node 22 `node:crypto` 的 `generateKeyPairSync('ed25519')` 生成本机密钥对，私钥写入 `~/.github-task-dispatch/hub/identity/node.key`（`0o600`），公钥写入 `node.pub`。
   - `nodeId` 由公钥 DER 字节的 SHA-256 摘要派生（如 `node:<sha256_hex_16>`），保证全球唯一且密码学可验证。
2. **一次性配对与 `trusted_peers` 白名单**：
   - 用户在目标主机或 Control 发起配对，生成短时（默认 5 分钟失效）一次性配对凭证：`{ clusterId, centerNodeId, pairingToken, pubKeyFingerprint, expiresAt }`。
   - 待配对节点提交自身 `Ed25519` 公钥并用 `pairingToken` 计算 HMAC 证明，经用户在 UI / CLI 确认指纹一致后，双方将其写入本地 Hub DB 的 `trusted_peers` 表（`node_id, pub_key_pem, display_name, cluster_id, paired_at, revoked_at`）。
   - 支持单键撤销（`revoked_at`），撤销后立即拒绝该 `nodeId` 的一切后续报文并触发 `clusterSalt` 轮换（见下）。
3. **`clusterSalt` 生命周期管理**：
   - **生成与存储**：由当前手动指定的 `Control` 在首次建群时通过 `crypto.randomBytes(32).toString('hex')` 生成 256-bit 随机 `clusterSalt`，连同递增整数 `saltEpoch`（初始为 `1`）统一持久化于 `Control` 的 Hub DB `cluster_state` 表作为唯一真相源。
   - **配对分发**：仅当某节点完成一次性配对并写入 `trusted_peers` 后，`Control` 方可通过已完成 `Ed25519` 签名认证（或配对会话密钥加密）的控制通道点对点下发 `{ clusterId, saltEpoch, clusterSalt }`；未配对节点绝无权获取 `clusterSalt`。
   - **撤销后轮换**：每当 `trusted_peers` 中任意节点被撤销（设置 `revoked_at`），`Control` **必须立即生成新 `clusterSalt` 并令 `saltEpoch + 1`**，仅向其余未撤销的 `trusted_peers` 签名同步新盐值；新 `saltEpoch` 生效后禁止使用旧盐广播 `scopeHashes`，防止被撤销节点在公共 Wi-Fi 继续关联仓库哈希。
4. **控制面防重放与完整性签名**：
   - 所有跨机控制请求、心跳回执、任务信封与结果汇报均须附带标准签名信封：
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

### 4.2 凭证零跨机传输与本地自治执行边界

- **敏感凭证本地闭环**：GitHub PAT / `gh` 登录态、SSH 私钥、Slack Bot/App Token 以及任意插件秘钥**永远留在产生它们的设备本地**，绝不通过 LAN、Registry 或任务信封同步到其他设备。
- **远端 `RemoteTaskEnvelope` 最小化契约**：
  - Control 仅向目标 `targetNodeId` 下发经过脱敏的任务信封：`{ envelopeId, scopeKey, gitHost, repo, number, kind, stage, priority, unit, slot, targetHostId, playbookPath, eventKey, controlEpoch, centerNodeId, prompt, worktreeHint }`。
  - **绝对禁止**携带下载秘钥、Slack Token、GitHub Token 或宿主本地路径绝对前缀。
- **远端显式授权映射与 Fail-Closed**：
  - 远端设备收到 `RemoteTaskEnvelope` 后，优先查找本机 Hub 配置中的显式授权映射 `(clusterId, remoteScopeKey) -> localScopeKey`（或 `scopeKey` 完全一致的本机已授权仓库）。
  - 若未配置显式映射而允许按同 `gitHost + repoSlug` 匹配本机已授权仓库时，**必须执行严格唯一性判定（禁止模糊回退或随机挑一）**：
    - 仅当命中 **唯一 1 条** 授权记录（具备有效 `localPath` 与本机 `githubAccountId`）时生效，在本机创建/复用 `git worktree` 并使用本机 `$GTD github exec --account <localAccountId>` 执行 `git` 与 `gh` 命令；
    - 命中 **0 条** 授权记录：立即 fail-closed 向 Control 回传结构化失败回执 `UNCONFIGURED_LOCAL_SCOPE`，严禁自动克隆陌生 URL 或回退使用未知默认账号；
    - 命中 **>= 2 条** 授权记录（例如本机对同一 `gitHost + repoSlug` 绑定了两个本地账号）：立即 fail-closed 向 Control 回传 `AMBIGUOUS_LOCAL_SCOPE`，要求用户显式配置 `(clusterId, remoteScopeKey) -> localScopeKey` 映射。

### 4.3 手动指定 `Control` 与 `{ centerNodeId, controlEpoch }` 防人为双主护栏

本架构**明确不引入 Raft / Paxos 等自动选主协议**；多设备中由用户手动指定唯一一台设备担任 `Control`（`cluster_role = 'center'`），其余设备担任执行节点（`cluster_role = 'worker'`）。为防止人工操作失误导致“双 Control 并存”，引入极轻的单调递增代际护栏 `{ centerNodeId, controlEpoch }`：

1. **代际定义与递增时机**：
   - `centerNodeId`：当前被用户指定为 Control 中心的 `nodeId`。
   - `controlEpoch`：单调递增正整数（初始为 `1`），持久化于 Hub DB `cluster_state` 表。每次用户在任意新设备上显式执行 `control designate` / `control claim` 接管中心权时，**必须**令新 `controlEpoch = maxKnownEpoch + 1`。
2. **双主场景防御矩阵**：
   - **场景 1（休眠唤醒双主）**：设备 A（原 Control，`epoch = 5`）休眠后，用户在设备 B 手动接管 Control（`centerNodeId = B, controlEpoch = 6`）。当设备 A 唤醒并恢复网络后，只要从任意 LAN 广播、Worker 心跳、直接 RPC 或 Registry 长轮询响应中观测到 `controlEpoch > localControlEpoch`（或相同 `epoch` 下 `centerNodeId !== localNodeId`），设备 A **立即触发自锁退让（Auto-Fence）**：
     1. 立刻停止 GitHub 轮询器与 Slack 频道轮询 / Socket 监听；
     2. 将本机角色降级为 `fenced_standby`（停止一切自动派发，保留本地正在运行的 Worker 安全收尾）；
     3. 在 UI 与桌面通知弹出高优先级告警：“检测到更高代际 Control (`epoch=6`, `node=B`)，本机已自动停止轮询以防双发 Slack”。
   - **场景 2（配置目录误拷贝）**：若用户人为拷贝了包含 `config.json` / `dispatch.db` 的目录到第二台机器并同时启动，由于两台机器本地 `identity/node.key` 不同（或同一 `nodeId` 下各自内存生成的 `instanceBootId` 不同），一旦对等节点或 Registry 在同一 `(centerNodeId, controlEpoch)` 下收到来自不同 `pubKeyFingerprint` 或不同 `instanceBootId` 的 Control 宣言，立刻广播 `SPLIT_BRAIN_CONFLICT` 警报，双方进入 **fail-closed 暂停轮询态**，直到用户手动确认唯一 Control 并执行 `epoch + 1` 恢复。

### 4.4 双模自动发现机制

#### 模式 A：默认局域网发现（Phase 2，Node 22 `node:dgram`）

- **传输机制**：使用 Node 22 原生 `node:dgram`（UDP IPv4/IPv6 多播与子网广播回退）在局域网内周期广播节点在线信标（Beacon）并响应直接单播探测。
- **零明文隐私载荷**：信标报文**严格禁止**携带明文 `owner/repo`、Slack 频道名或账号 login。仅携带：
  - `proto`、`nodeId`、`pubKeyFp`、`centerNodeId`、`controlEpoch`、`instanceBootId`
  - `listenPort`（本地加密控制 RPC 端口）、`onlineHostIds`（当前 `host_runtimes` 在线列表）
  - `scopeHashes`：仅在已配对获取当前 `saltEpoch` 对应的 `clusterSalt` 时，携带 `{ saltEpoch, hashes: HMAC-SHA256(clusterSalt, scopeKey).slice(...)[] }`，供未撤销的已配对节点快速比对共同托管的仓库；陌生设备与已被撤销节点在公共 Wi-Fi 下无法反推出任何仓库名或关联最新载荷。
- **AP 隔离与 macOS 隐私权限显式告警**：
  - macOS Sequoia 及以上版本对访问局域网广播/多播的应用强制弹出「本地网络（Local Network）」系统权限；同时公司/校园/访客 Wi-Fi 常开启 AP Client Isolation（客户端隔离）导致设备间 UDP 包静默丢弃。
  - 运行时必须监控 `dgram` 绑定与发送错误（`EPERM`、`EACCES`、`ENETUNREACH`）以及“已知已配对节点长期单向不可达”特征，在 Sidecar 健康状态与 UI 网络诊断面板输出**显式告警与排查指引**（检查 macOS 系统设置本地网络权限、确认未处于 AP 隔离 Wi-Fi、或引导切换至模式 B 的 HTTPS Registry）。

#### 模式 B：可选极薄自托管 HTTPS Registry 网关 + 出站长轮询（Phase 4）

当设备跨子网、处于 AP 隔离 Wi-Fi、或无 VPN 跨公网协同时，用户可选择部署极薄自托管 Registry 网关：

- **零重型外部依赖**：网关完全基于 Node 22 原生 `node:http` / `node:https`、`node:crypto` 与现有 `zod` 编写（可运行于任何反向代理 / TLS 终止后方），不引入 Express、Fastify、Redis 或外部 MQ。
- **出站长轮询穿透 NAT**：
  - Control 与 Worker 均不需要暴露公网 IP 或打开路由器入站端口，全部由内向外对 Registry 发起出站 HTTPS 长轮询（`GET /v1/poll?nodeId=...&sinceSeq=...`，沿用 [src/server/actions/handshake-wait.mjs](../src/server/actions/handshake-wait.mjs) 的事件唤醒 + 超时重挂设计）。
  - Control 通过 `POST /v1/envelopes` 提交带 `Ed25519` 签名的 `RemoteTaskEnvelope`；Worker 认领并在执行完成后通过 `POST /v1/results` 投递签名回执。
- **最薄信任边界**：Registry 仅验证请求头中的 `Ed25519` 签名、`clusterId` 与 `controlEpoch` 护栏并转发加密/签名信封，**不**持久化明文代码、**不**持有任何 GitHub 或 Slack Token，从而避免网关成为高价值秘钥单点靶标。

---

## 5. Phase 0 - Phase 4 可验证竖切片实施路线图与卫生门禁

### 5.1 竖切片交付清单（按依赖顺序）

| 切片 | 阶段 | 核心交付物 | 主要触达模块 | 前置条件 | 关键测试与验收门槛 | 主要风险与缓解 |
| --- | --- | --- | --- | --- | --- | --- |
| **Slice 0A** | Phase 0 | `scopeKey` 解析/规范化核心库与 `config` / `workspace` 升级 | `src/shared/scope-key.mjs`（新增）、`src/shared/config.mjs`、`src/shared/workspace.mjs`、`src/shared/github-accounts.mjs`、`src/shared/business-flows.mjs` | 无 | 单元测试覆盖非 `github.com` 主机、端口、大小写归一、`default` 账号、非法字符（含 `U+00B7` 与 `\|`）拒绝与 `upsertRepo` 同名双账号共存 | 历史 `repo` 字符串入参遗漏 -> 对入口参数做严格边界断言，禁止隐式回退裸 `repo` |
| **Slice 0B** | Phase 0 | Schema v8 18 表改造与 v7 -> v8 原子无损迁移 | `src/shared/db/schema.mjs`、`src/shared/db/migrations.mjs`、`src/shared/db/layer1-repos.mjs`、`src/shared/db/layer2-subscriptions.mjs`、`src/shared/db/channels.mjs`、`src/shared/db/coordination.mjs` | Slice 0A | 使用真实 v7 夹具验证升级前后行数零丢失、备份文件生成、多账号歧义时事务 `ROLLBACK`、同远端双账号缓存完全隔离 | SQLite 建新表漏迁移列或索引 -> 全表逐列对照测试与 `PRAGMA integrity_check` |
| **Slice 1A** | Phase 1 | 中立 Hub 目录、`node.json` 与 `hub migrate` CLI | `src/shared/paths.mjs`、`src/cli/hub-migrate.mjs`（新增）、`bin/dispatch.mjs` | Slice 0B | 在隔离临时 `HOME` 下测试多宿主旧库合并、`--dry-run`、冲突 `fail-closed`、`.migrated-to-hub` 封印与零双写验证 | 迁移期间并发写损坏 -> 迁移前强制检查 `sidecar.lock` 并要求先停服 |
| **Slice 1B** | Phase 1 | 跨宿主单 Leader Sidecar、`host_runtimes` 与角色 `hostId` 动态调度 | `src/shared/hosts/sidecar-launcher.mjs`、`src/sidecar/daemon.mjs`、`src/shared/hosts/registry.mjs`、`src/shared/dispatcher.mjs` | Slice 1A | 模拟 `native-sidecar` 与 `managed-child` 竞态及 `sidecar.handoff` 优雅让渡；验证动态 `HostAdapterRegistry` 校验与跨宿主派发 | `handoff` 超时导致短时双活 -> 设置带 `PID` 存活等待的锁接管上限，超时 fail-closed |
| **Slice 1C** | Phase 1 | `active_panes` 结构化表与 `(scope_key, target_host_id)` 精确 `pending_pane` 认领 | `src/shared/db/coordination.mjs`、`src/shared/db/layer2-subscriptions.mjs`、`src/server/actions/pane.mjs` | Slice 1B | 测试混合宿主环境下 `pull-only` 与无直连 `cli-session` 下沉到 `pending_pane`，验证不同 `hostId` 侧栏互不误抢 | 跨宿主凭证边界被破坏 -> 静态检查禁止读取非本宿主进程 env token |
| **Slice 2A** | Phase 2 | `Ed25519` 节点身份、一次性配对流程与防重放签名信道 | `src/shared/cluster/identity.mjs`、`src/shared/cluster/pairing.mjs`、`src/shared/cluster/envelope.mjs`（新增） | Slice 1C | 验证未配对节点零权限、篡改载荷验签失败、超时与重复 `nonce` 拦截、撤销后立即失效 | 时钟漂移导致正常节点被拒 -> 默认 `60s` 容忍窗口并在告警中暴露时钟偏移值 |
| **Slice 2B** | Phase 2 | LAN `node:dgram` 脱敏发现、AP 隔离与 macOS 本地网络告警 | `src/shared/cluster/lan-discovery.mjs`（新增）、`src/sidecar/daemon.mjs` | Slice 2A | 模拟 UDP 广播包抓包断言零明文仓库名；注入 `EPERM` / 单向丢包验证 UI 告警输出 | 公司 Wi-Fi AP 隔离不可用 -> 显式诊断提示并平滑引导至 Phase 4 Registry |
| **Slice 3** | Phase 3 | 跨设备 `RemoteTaskEnvelope` 下发、本地 worktree 自治执行与 `controlEpoch` 双主护栏 | `src/shared/dispatcher.mjs`、`src/shared/cluster/epoch-guard.mjs`（新增）、`src/sidecar/daemon.mjs` | Slice 2B | 模拟休眠唤醒与配置拷贝双主场景，验证旧 `epoch` 节点自动停轮询退为 `fenced_standby`；验证零凭证出现在网络报文 | 远端缺少对应 `scopeKey` 本地克隆 -> 立刻回传 `UNCONFIGURED_LOCAL_SCOPE` 阻断 |
| **Slice 4** | Phase 4 | 极薄自托管 HTTPS Registry 网关与出站长轮询 NAT 穿透 | `src/registry/server.mjs`、`src/shared/cluster/registry-client.mjs`（新增） | Slice 3 | 本地双节点通过自签/TLS Registry 完成跨子网派发、断线重连长轮询与 `controlEpoch` 校验；核对 `package.json` 依赖数仍为 3 | 网关成为明文数据泄露点 -> 网关仅验证签名头并转发，不落地凭证与仓库正文 |

### 5.2 规范卫生与仓库基线核对清单

- **字符与密钥卫生**：本文档及后续各切片产物严格执行零 `U+00B7`（统一使用 `|`、`-`、顿号）、零特定私有客户/仓库名称、零内部账号 ID、零真实 Slack/GitHub Token（`(xoxb|xapp|xoxe-1)-[0-9]{6,}` 或 `gh[opsur]_*`）。
- **依赖边界核对**：Phase 0 - Phase 4 全部新增模块仅使用 Node 22 原生核心模块与 `zod`，`package.json` 生产 `dependencies` 保持 3 项不变。
- **门禁验证命令**（后续每个代码切片合入前必须全量通过）：
  ```bash
  npm run typecheck && npm run build && npm test && node scripts/static-hygiene.mjs
  ```
