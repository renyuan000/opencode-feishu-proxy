# 架构与会话

> Updated: 2026-12-19
> Baseline: `a0e30b8`
> Status: current

系统分层、进程与连接模型、消息处理流程、会话模型、上下文/记忆、重启恢复、目录结构、安全边界和当前开发状态。

## 定位：插件专用 Agent Harness

`opencode-atme-proxy` 不是简单飞书桥接器，而是**运行在 OpenCode 插件/守护进程上的飞书任务型 AI Agent Harness**。

它负责：
- 飞书事件、历史消息、卡片回调、附件接入
- 群消息筛选、归属/画像、上下文与记忆
- 任务识别、状态机、审批、执行、评审、审计
- OpenCode worker/session/子 agent 编排
- 卡片/通知生命周期、去重、恢复、模型降级

不负责：
- 通用聊天转发；仅 @ 机器人的简单桥接
- 绕过审批自动改代码/自动 push/merge
- 立即支持多个非飞书平台（先飞书优先）
- LLM 推理、工具执行、模型 provider 鉴权（这些在 `opencode serve` 内）

## 系统总览与分层

### 整体拓扑

```text
飞书云（群/私聊/卡片/附件/在线文档）
  │  ▲
  │  │ HTTPS REST：发消息、回复、更新/撤回卡片、拉历史、下载资源、读文档
  │  └──────────────────────────────────────────────────────────┐
  │ WebSocket（双向长连接，自动重连）                            │
  │ 事件：消息/@、卡片回调、撤回、进群                            │
  ▼                                                             │
opencode-atme-proxy                                             │
  ├─ 平台接入层：FeishuAdapter / FeishuEventSource / Hybrid     │
  ├─ Harness 编排层：ProxyRuntime、MessageIngress、Poller、Scan、 │
  │   TaskService、ApprovalService、ReplyService、              │
  │   ExecutionService、SessionManager、ContextService、        │
  │   RecoveryService、watchdog、预算                            │
  ├─ 交互与呈现层：PermissionBridge、QuestionBridge、            │
  │   OpenCodeStreamHub、StreamingCard、Card lifecycle、Notification
  ├─ 持久化层：每群 state.db / JSON / JSONL / messages / memory │
  └─ 观测层：audit、logger（轮转）、heartbeat、model-health、    │
             token-budget / execution-budget                    │
  │                                                             │
  │ OpenCodeBridge：HTTP API（prompt/session/permission/        │
  │ question）+ SSE 事件流（session/message/part/permission/     │
  │ question 单向推送）                                          │
  ▼
opencode serve（127.0.0.1:19876）
  ├─ session 循环、子 agent、工具执行、权限判定、模型路由        │
  ▼
LLM Provider（模型与密钥由 OpenCode 管理）                       │
```

说明：飞书侧事件是 WebSocket 双向长连接，出站消息与资源走 HTTPS REST；OpenCode 侧 API 调用是 HTTP，事件订阅是 **SSE 单向推送**（客户端作答/发 prompt 仍走 HTTP）。

### 分层职责

| 层 | 代码位置 | 职责 | 对外边界 |
|---|---|---|---|
| 平台接入层 | `src/adapters/feishu/` | 飞书 WS 事件接入、REST 发/收/改/撤消息与卡片、历史消息拉取、附件/资源下载、在线文档读取、卡片渲染 | 只实现 `PlatformAdapter`（`src/core/ports.ts`） |
| 桥接/能力层 | `src/core/opencode.ts`、`src/core/opencode-llm.ts`、`src/core/relevance.ts` | OpenCode 会话与 prompt 调用、token 用量读取、SSE 事件订阅、可选的外部 OpenAI-compatible 筛选客户端 | `OpenCodeBridge`、`LlmClient` 接口 |
| Harness 编排层 | `src/core/`（runtime、task-service、approval-service、execution-service、session-manager、context-service、scan-service、poller、dispatcher、recovery-service…） | 消息入库/去重/轮询/恢复、筛选与任务状态机、审批门禁、上下文组装、会话编排、执行/评审/交付、交互桥接、watchdog、预算 | 平台无关，不直接依赖飞书或 OpenCode SDK 细节 |
| 交互与状态呈现层 | `src/core/card-lifecycle.ts`、`notification-service.ts`、`approval-service.ts`、`auto-reply-notifier.ts`、`permission-bridge.ts`、`question-bridge.ts`、`stream-hub.ts`、`streaming-card.ts`、`src/adapters/feishu/cards.ts` | 卡片原地更新/节流/重试/删除、审批与回复管理、自动回复通知、权限/问题卡片、私聊流式回复卡 | 通过 `PlatformAdapter.render*` / `send` / `updateMessage` |
| 持久化层 | `src/core/*-store.ts`、`task-state-db.ts`、`group-state.ts`、`message-archive.ts`、`document-store.ts` | 每群隔离的 `state.db` / JSON / JSONL / SQLite 消息库；全局 owner/预算/模型健康/通知状态 | `stateDir`、`groups/<群名__短ID>/` |
| 观测与治理层 | `src/core/logger.ts`、`audit.ts`、`model-health.ts`、`token-budget.ts`、`src/cli.ts` 的 doctor/status/logs | 日志轮转、审计追加写、心跳、模型健康、token/执行预算、运维命令 | 日志/JSON 文件 + CLI |

### 外部连接与进程边界

| 连接 | 方向 | 协议 | 用途 | 实现 |
|---|---|---|---|---|
| 飞书事件 | 飞书 → 本进程 | WebSocket（`Lark.WSClient`，双向长连接，自动重连） | 消息、@、卡片回调、撤回、进群等实时事件 | `src/adapters/feishu/events.ts` |
| 飞书 OpenAPI | 本进程 → 飞书 | HTTPS REST | 发/回复消息、更新/撤回卡片、拉群历史、下载图片/文件、读在线文档、群列表 | `src/adapters/feishu/adapter.ts` |
| OpenCode API | 本进程 → OpenCode | HTTP（`@opencode-ai/sdk` v2） | 创建/查询/归档/删除 session，prompt，权限回复，question 回复，健康检查 | `src/core/opencode.ts` |
| OpenCode 事件流 | OpenCode → 本进程 | SSE（服务端单向推送；客户端另用 HTTP POST 回复） | 权限请求、question 请求、session 状态/空闲、流式文本增量、压缩事件 | `permission-bridge.ts`、`question-bridge.ts`、`stream-hub.ts` |
| 外部筛选模型（可选） | 本进程 → LLM | HTTPS（OpenAI-compatible） | 仅当 `filter.mode="external"` 且 `policy.allowExternalModel=true` 时绕过 OpenCode 直接筛选 | `src/core/relevance.ts` `OpenAiCompatibleClient` |

- **SSE 是单向的**：服务端→客户端事件推送；prompt 提交、权限/问题作答仍走独立 HTTP 请求。
- **WebSocket 是双向的**：仅用于飞书侧事件接入；不承担 OpenCode 通信。
- **运行形态**：独立守护进程（`atme-proxy start`，systemd 推荐）或 OpenCode 插件（`src/index.ts` 的 `server()`，随 `opencode serve` 启停，使用注入的 `client`）。两者共用 `instance.lock`，同一 `stateDir` 同时只允许一个实例。
- 插件模式仍通过 OpenCode 的 client 调 session/事件接口，不把 session/工具/provider 逻辑搬进插件；独立进程模式与 OpenCode 生命周期解耦。

### 关键数据流

1. **群消息接入与筛选**
   `FeishuEventSource(WS)` → `HybridFeishuAdapter` → `ProxyRuntime.onMessage` → `MessageIngress`（去重/入库/上下文）→ `@` 消息走 `MeMentionFlow`/`BotMentionFlow`；普通消息由 `PollingService` 拉取后交 `ScanService` 批量筛选（`RelevanceService`，经 OpenCode 或外部模型）→ 产出候选/关注/通知卡。
2. **任务生命周期**
   任务识别 → `analyzing` → `TaskAnalysis` → `awaiting_approval`（审批卡，所有者/审批人点击）→ `approved` → `ExecutionService`（worktree + 执行 child session + 测试）→ `verifying`（只读评审）→ `awaiting_merge`（交付待确认：推送分支/创建 PR/合并/打 tag/暂不处理）→ `done`。执行中断不自动重放。
3. **交互请求**
   SSE 收到 `permission.asked` / `question.asked` → 仅处理 session store 中已知会话 → `PermissionBridge`/`QuestionBridge` 渲染 owner 卡片（或私聊文本回复）→ 通过 OpenCode HTTP API 作答；15 分钟未处理自动拒绝并通知。
4. **私聊回复与流式卡片**
   owner 私聊 → `ReplyContextService.runReplyWorker`（持久 worker 或浅答临时会话）→ `OpenCodeStreamHub` 订阅 SSE 文本增量 → `StreamingCard` 在 `cards.streamIntervalMs`（默认 5 秒）后创建/原地更新回复卡 → 完成后同卡更新最终回答；失败撤回并降级文本。群聊不做逐 token 流式。
5. **卡片回调**
   飞书卡片 action → `events.ts` `runCardActionWithFastAck`（1.5 秒内先回「处理中」）→ 后台 `ProxyRuntime.onAction` 执行审批/取消/交付等 → 原地更新或撤回卡片。
6. **恢复与巡检**
   启动 `recovery` 补拉窗口 + `sessionManager.reconcileSessions`；每分钟 sweep 处理审批过期、任务归档/重试、session 清理、worktree TTL、消息保留、摘要重试；每 60 秒 OpenCode watchdog 检查健康/pending 交互/孤立 busy session。

### 源码分层映射

```text
src/
  adapters/feishu/      平台接入层：adapter（REST）、events（WS）、cards、hybrid、mappers
  core/                 平台无关 Harness 层（见上表）
  index.ts              OpenCode 插件入口（server()）
  cli.ts                独立守护进程与运维 CLI（start/status/doctor/logs/agents/setup）
  scripts/              probe-history、demo、e2e-smoke 等脚本
tests/                  单元/集成测试（node:test + tsx）
docs/                   当前行为、设计、历史、审计四类文档（入口 docs/INDEX.md）
.opencode/agents/       内置 agent 定义（atme-analyst/executor/reviewer/filter）
```

### 扩展点

- `PlatformAdapter`（`src/core/ports.ts`）：新增平台只实现消息收发、历史拉取、卡片渲染与 actor 校验。
- `OpenCodeBridge`（`src/core/opencode.ts`）：HTTP 与注入两种实现，测试可替换为轻量 fake。
- `LlmClient`（`src/core/relevance.ts`）：筛选/摘要/意图等模型调用抽象，支持 OpenCode 与外部 OpenAI-compatible。

### 需求与模块边界

本文件只描述**当前实现**的结构。目标设计、取舍与未实现边界分别见：
`docs/REQUIREMENTS.md`、`docs/SESSION-ARCHITECTURE-REVIEW.md`、
`docs/CONTEXT-ASSEMBLY-DESIGN.md`、`docs/MEMORY-DESIGN.md`、
`docs/MESSAGE-STORAGE-DESIGN.md`、`docs/FILE-INGESTION-DESIGN.md`、
`docs/OPTIMIZATION-DESIGN.md`。

### 项目定位与上下文

机器人在飞书里是“机器人助手”，在 OpenCode 里是“架构师 + 研发负责人”：

- 它需要知道当前工作空间/代码目录，而不是在 `/mnt/c/Users/...` 里凭空回答。
- 优先级：群 `workspace` → 群 `project.primary/core` → `project.worktree`（显式）→ `project.id` → 最近有会话的 git 项目 → 最近更新的 git 项目 → `repos[0].path` → `fallbackWorktree`。
- `workspace` 模式下，OpenCode 主目录是群工作空间；`worktrees/` 下代码项目平级，没有 primary/core 主次。
- 默认会忽略 `global` 项目（worktree 为 `/` 或 home 目录），避免在用户目录下开发。
- 群 `workspace` 模式下，后续同一群的对话、分析、执行都使用该工作空间；旧模式才会把群绑定到单个项目（`projects.json`）。
- 可用 `project.allowlist` 限制只能在哪些仓库下工作，防止越界。
- 解析结果写入日志：`projectId / worktree / reason / score`，便于排查“为什么选了这个项目”。
- 群聊上下文默认保留最近 50 条逻辑消息、7 天，用于回答、任务分析与历史关联，不写进群；可在 `context` 中关闭。

### 会话架构（当前实现 v0.2）

> 会话模型：一个 conversation 一个锚点；群和私聊都是独立 conversation。详见 `docs/MEMORY-DESIGN.md` 与 `docs/SESSION-ARCHITECTURE-REVIEW.md` 第 12 节。

- 每个群一个 coordinator session，只作锚点，不跑 prompt，避免 `SessionBusyError`。
- 每个私聊 conversation 一个 coordinator session；单 owner、单机器人时通常就是一个 owner DM。
- 每个 conversation 使用持久 worker；滚动摘要由本地 `rolling-context.json` 维护，不依赖旧群摘要会话。
- `reply`、`analysis`、`review` 复用每个 conversation 的持久 worker，同一 worker 串行执行 job。
- `execution` 仍是每任务临时 child，在独立 worktree 中执行。
- 不存在“所有群共用一个全局 LLM session”的设计。
- worker 与滚动摘要存储不参与 7/30 清理；execution child 完成 7 天归档、30 天删除。
- 关闭 `subagents.enabled` 可退回“每条消息独立 session”的旧行为。
- 内置四个 agent 定义：`.opencode/agents/atme-analyst.md`、`atme-executor.md`、`atme-reviewer.md`、`atme-filter.md`；均使用 OpenCode 1.x `permission:` map 并 deny `question`，实际 session 权限还由插件创建时传入的 permission 兜底。

### 架构评审：会话与并发

详细评审见 `docs/SESSION-ARCHITECTURE-REVIEW.md`。结论：

- **采纳**：每个 conversation 一个 coordinator 锚点 + 持久 worker；滚动摘要由本地存储维护；execution 每任务临时 child。
- **不采纳**：全局 LLM 主 session、按人拆 subagent、用 subagent 做轮询、主 session 存聊天历史、每条消息建 root session。
- **快慢路径分离**：分类/必要性/通知走快路径（秒级）；分析/执行/评审走 child（分钟级，不阻塞）。
- **生命周期**：root 长期保留；child 完成 7 天归档、30 天删除；每任务最多 3 个 child，全局 8，depth=1。

### 上下文与关键信息记忆

分三层，避免把没用的聊天都存下来：

| 层           | 文件                | 存什么                                                                   | 默认              |
|--------------|---------------------|--------------------------------------------------------------------------|-------------------|
| 聊天上下文   | `groups/<群名__短ID>/chat-context.json` | 群内文本消息（纯表情/回执除外）、@消息、媒体占位符                           | 每群 50 条 / 7 天 |
| 关键信息记忆 | `groups/<群名__短ID>/memory/` | 任务、决策、事实、偏好、截止时间、结论；主动 upsert、可 pin、可 TTL              | 2000 条 / 90 天   |
| 运行日志     | stderr / `logFile`  | `messageId/chatId/类型/结果` 等元数据，**最多 80 字预览（明显凭据已掩码）** | 关                |

- 普通群消息：除了纯表情/回执，全部进 `chat-context.json` 和 `groups/<群名__短ID>/replies/<YYYY-MM>.jsonl`；AI 需要时回查最近 7 天原文。
- 关键信息在 @ 消息处理、任务分析后主动提取；回答和任务分析会注入相关记忆。
- 热上下文只保留最近 50 条/7 天；历史证据按月 JSONL 保存并维护 active pointer，日志只记最多 80 字脱敏预览，不写全文。

### 重启恢复与不重复

WSL2 可能随时重启，插件启动时会做四件事：

1. **同步机器人所在群**：启动时调用飞书群列表，把新加入的群补进本次白名单（`autoSyncGroups` 默认 `true`）。
2. **补拉最近的 @我 / @机器人 消息**：`recovery.lookbackSeconds` 默认 6 小时。
3. **少量补拉非 @ 的群消息**：每个群最多 `maxPlainMessagesPerGroup` 条（默认 50），只做项目相关筛选，不刷屏。
4. **续作未完成任务**：`analyzing` 重新分析；`candidate` 保留待 owner 按需整理，不自动分析；`awaiting_approval/needs_info` 到期提醒；`executing/verifying` 若超过 `staleRunningMinutes` 则标记中断并等你重新批准，**不会自动重放代码修改**。

去重记录的是什么：

- `dedup.json`：`platform:message_id -> 成功处理时间`，只记消息级，不存正文。
- `cursors.json`：每个群的 `lastEndTime`（上一轮成功窗口结束时间）+ 该窗口最后一条消息的 `lastMessageId / lastMessageTime`。
- 拉取从 `游标 - overlap` 开始；整批消息（含 @消息）全部处理成功后才推进游标，失败则保持原位。
- `outbound.json`：出站消息幂等键，防止重复发送。

不重复的关键：

- 只有成功回复/通知后才写入去重；发送失败下次会重试。
- 出站消息带稳定 `uuid`，飞书侧幂等；本地 `outbound.json` 再兜底。
- 已 `done/rejected/canceled` 的任务不会重跑。
- `queued`、超时、失败的消息保持未处理，下次补拉会继续。

配置项：

```json
{
  "recovery": {
    "enabled": true,
    "onStartup": true,
    "lookbackSeconds": 21600,
    "maxMessages": 200,
    "maxPlainMessagesPerGroup": 50,
    "includeMentions": true,
    "includeRelevantPlain": true,
    "resumeTasks": true,
    "resumeMaxAgeDays": 7,
    "staleRunningMinutes": 30,
    "nudgeHours": 24
  }
}
```

### 目录与上下文

> 消息存储、引用链、清理与任务关联的目标方案见 `docs/MESSAGE-STORAGE-DESIGN.md`。
> 上下文分层、滑动摘要、画像和 token 预算见 `docs/CONTEXT-ASSEMBLY-DESIGN.md`。

`stateDir` 默认 `~/.local/state/opencode-atme-proxy`。群数据按 `群名__短ID` 物理隔离：

```text
groups/<群名__短ID>/
  group.json          群身份、项目、职责
  group-knowledge.json  初始/持续演进的群画像
  group-knowledge-history.jsonl 群画像变更历史
  chat-context.json   本群最近上下文（默认 50 条 / 7 天）
  rolling-context.json 本群滚动摘要（有来源、可失效）
  group-context.json  旧群摘要兼容文件（不再作为事实源）
  memory.json         本群记忆兼容文件
  document-cache.json 在线文档正文缓存（7 天）
  document-refs.json  在线文档 URL/来源记录（90 天）
  memory/             本群记忆分片 + history/
  replies/            本群证据（YYYY-MM.jsonl + pointer.json + index.jsonl）
  evidence/           本群历史聊天证据
  cache/state.db      本群任务、事件、通知、消息索引（当前实际路径）
  messages/           本群消息，按年/季拆分（YYYY/qN.db）
  jobs/               本群持久任务记录
  analyses/           本群分析
  approvals/          本群审批（部分仍为 JSON，待迁入 state.db）
  executions/         本群执行
  reviews/            本群评审
  pending.json        本群待审批卡（待迁入 state.db）
  sessions.json       本群 coordinator/group/worker/child 映射
  sent-replies.json   本群已发送回复
  cursors.json        本群游标
  dedup.json          本群去重
  outbound.json       本群发送幂等
  history-mentions.json 本群历史 mention
  audit.jsonl         本群审计
```

全局只保留 `owner.json`、`owner-target.json`、`groups/` 和运行锁/日志。群业务根目录在 `<workspace.root>/<群名__短ID>/`（默认 Linux/WSL2 为 `$XDG_DATA_HOME/opencode-atme-proxy/atme-groups`，macOS 为 `~/Library/Application Support/opencode-atme-proxy/atme-groups`，并复用已有目录；可用 `workspace.root` 或 `ATME_WORKSPACE_ROOT` 覆盖），包含 `session/`、`files/`、`docs/`、`worktrees/`、`analysis/`、`execution/`；群名变更只更新 `group.json` 和 `aliases/`，不改目录。

### 目录

源码分层与模块映射见上文「源码分层映射」；本节仅补充运行期目录约定。

### 安全

- 配置 600；密钥优先环境变量。
- 群消息视为不可信数据；分析/执行分离；执行 Agent 只拿到已批准计划。
- 执行限定 worktree；禁 push/合并/force push/删除仓库（除非显式配置并二次审批）。
- 审计记录追加写，任务不能篡改。

### 已知限制

- 当前只实现飞书适配器；其他平台通过 `PlatformAdapter` 扩展。
- 个人微信无官方 Bot API，不做。
- 飞书“群全量消息”依赖敏感权限，需 M0 实测确认。
- 真实飞书/真实 OpenCode 的完整闭环仍需持续验证；大仓库分析仍可能超时。

### 运行方式与目录

- **独立守护进程（推荐）**：`npm start`，与 OpenCode 生命周期解耦。
- **OpenCode 插件**：构建后把本仓库加入 `opencode.json` 的 `plugin`，插件随 `opencode serve` 启停。
- 两者共用 `instance.lock`，同一时间只允许一个实例，避免重复回复。
- 配置默认在 `~/.config/opencode-atme-proxy/config.json`；状态默认在 `~/.local/state/opencode-atme-proxy`。
- 进程 cwd 不强制切换；但每个 OpenCode 会话都显式使用项目代码目录 `directory`，所以会话归属项目，不归属启动目录。
- 会话默认保留（`opencode.keepSessions=true`），可在 OpenCode session 列表里看到；标题前缀 `atme:`。设为 `false` 才会用完即删。
- 目录解析：群 `workspace` → 旧群 `project` → 显式 `project.worktree` → `project.id` → 最近有会话的 git 项目 → 最近更新项目 → `repos[0].path` → `fallbackWorktree`；不会用 home/cwd 代替项目。

### 开发状态

已完成：

- 飞书适配器（WS 事件 + 历史消息 + 发送/回复 + 卡片）
- 群工作空间、多项目分析、按项目 worktree 执行、项目级 test/lint
- 并发 @ 调度（同群 4 并发、跨群并行、有界队列、超时/重试）
- 群聊上下文记忆、项目解析与群绑定
- 群工作空间、代码项目平级、workspace 私聊管理
- 去重、游标、任务、分析、审批、执行、审计骨架
- 简洁/详细回复策略、审批门禁、失败降级
- 测试基线：以最新 `npm test` 输出和审计记录为准
- 卡片/通知：审批、代答、自动代答、候选、提醒、筛选、关注、摘要、权限、模型异常均已卡片化；同一任务候选/进度/状态/审批卡共用同一卡片并持久化，支持原地更新、失败降级、自动删卡；自动回复先发进度卡后同卡更新，可撤回/接受
- 群内自动参与：批量筛选复用 + 普通群问题浅答 + 相互关联上下文合并（@我/@机器人 前后同发送人连续消息合并进同一任务，轮询主分类跳过已关联消息）
- 交付：执行成功+评审通过后进入交付待确认，由 owner 二次确认推送分支/合并主干/打 tag/暂不处理
- 恢复：启动补拉、失败筛选批次合并、未完成任务续作、旧卡操作兜底；执行中断不自动重放；分析按 session 活动状态超时（busy/retry 续期），超时收留晚到结果或干净 abort；prompt 超时自动 abort 并重置持久 worker 会话映射；启动对账失效 session 映射
- 交互桥接：权限请求与问题请求（单选/多选/多题/自定义输入）推送 owner 卡片，支持按钮/私聊文本回复；15 分钟未处理自动拒绝并通知；仅 owner 私聊允许 `question`，其余链路显式 deny
- Watchdog：每 60 秒检查 OpenCode 健康、pending 权限/问题、持久 session 状态；服务异常/恢复主动通知；无在途 prompt 但 `busy/retry` 超过 60 秒或单次 prompt 超过 45 分钟硬上限的持久会话自动 abort+归档+重置并通知
- 观测：被动模型健康统计 `model-health.json`；筛选模型链超时/熔断/降级；心跳、doctor/status --json、logs -f；`proxy.log` 20MB×5 轮转；`token-budget.json` 按日统计各链路 token
- 轮询与摘要：分页截断跨 tick 续查不丢消息；群摘要关注项全部持久化，卡片展示前 20 条并提示剩余，未送达摘要与不确定项落盘重试；交互事件按 session 归属过滤，避免干扰其它 OpenCode 客户端
- 卡片回调：飞书 card action 1.5 秒内返回；慢操作先回「处理中」，后台完成后原地更新/撤回卡片；群聊跨聊天引用正文默认隐藏，仅 owner 私聊可见

未完成 / 下一步：

P0（必须先做）：

- **真实 E2E 固定门禁**：已有只读 `e2e:smoke`（真实飞书+OpenCode）；"审批→执行→测试→diff"完整闭环尚未在真实环境固定回归。
- **旧数据清理**：启动时可对账失效 session 映射并清理 child session；长期空闲 filter session 自动归档回收；主/coordinator/worker 长期空闲 session 仍靠手动脚本；旧任务数据迁移未接入；原始消息 retention 当前配置关闭。
- **任务分析 late-result / 原 session 续跑增强**：已实现超时收留晚到结果 + 干净 abort；分析中补充触发重跑已复用原进度卡，进一步"只追加 session 消息不重跑"未做。
- **重启恢复**：待审批卡片与进度/状态卡可恢复并原地更新；正在执行的会话不会自动续跑。

P1：

- 飞书 429 退避与重试抖动；发送限流已做，接收侧退避未做。
- token 统计：筛选 LLM 从 OpenCode `step-finish` 读取 token 并累计到批次预算；`budget.maxTokensPerDay` 覆盖 filter/reply/analysis/review/execution/dm_summary，超限拒绝新调用并告警一次；`budget.maxExecutionsPerDay` 已按自然日持久化强制。
- 附件/图片/文件解析：OCR、文本提取和任务间引用已接入；视觉深度解析、超大文件 map-reduce 仍按需。
- 群内结果回写（默认关闭，未实现）。
- 执行器 worktree TTL 清理已接入每分钟 sweep（默认 `policy.worktreeTtlDays=30`，仅清理 clean 且已合并的终态/归档任务 worktree）。
- 多审批人、审批超时重新发起 UI。
- 插件模式在真实 OpenCode 中的加载验证。
- 集成测试（Mock 飞书服务）、完整 E2E 固定门禁；systemd 部署单元与日志轮转已提供（`deploy/systemd`），pm2 未提供。

P2：

- 第二个平台适配器（Slack/Telegram/DingTalk/企微）。
- 跨发送人/thread 语义合并、任务优先级；同发送人 late follow-up 已实现。
- 跨群/长期知识提炼；分层上下文与滚动摘要已落地。
- Web 审批降级（无卡片平台）。
