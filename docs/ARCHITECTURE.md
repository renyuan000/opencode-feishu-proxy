# 架构与会话

> Updated: 2026-12-21
> Baseline: `d347db8` + 本轮修复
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

### 一张图看懂

```text
飞书云 ──WebSocket 事件──▶  opencode-atme-proxy  ──HTTP + SSE──▶  opencode serve ──▶ LLM
  ▲                              │
  └──────── HTTPS REST ──────────┘
     （发消息/卡片/拉历史/下载文件）
```

- **飞书 → 插件**：用 WebSocket 长连接接收事件（消息、卡片回调、撤回、进群）；出站消息和资源走 HTTPS REST。
- **插件 → OpenCode**：用 HTTP 创建 session、发 prompt、回复权限/问题；用 SSE 接收 OpenCode 的实时事件。
- **OpenCode → LLM**：模型、密钥、工具执行、权限判定都在 `opencode serve` 内。

### 分层

| 层 | 做什么 | 代码位置 |
|---|---|---|
| 平台接入 | 飞书事件接入、消息/卡片收发、历史拉取、资源下载、在线文档读取 | `src/adapters/feishu/` |
| 桥接 | OpenCode 会话/事件客户端；可选外部筛选模型客户端 | `src/core/opencode.ts`、`opencode-llm.ts`、`relevance.ts` |
| Harness 编排 | 消息入库、筛选、任务状态机、审批、执行/评审/交付、上下文、会话、恢复、watchdog、预算 | `src/core/` |
| 交互与呈现 | 审批/权限/问题/自动回复卡片、卡片原地更新、私聊流式回复卡 | `src/core/card-lifecycle.ts`、`*-bridge.ts`、`stream-*.ts`、`src/adapters/feishu/cards.ts` |
| 持久化 | 每群隔离的 `state.db`/JSON/JSONL/消息库；全局 owner、预算、模型健康 | `src/core/*-store.ts`、`task-state-db.ts`、`group-state.ts` |
| 观测 | 日志轮转、审计、心跳、token/执行预算、`doctor/status/logs` | `src/core/logger.ts`、`audit.ts`、`token-budget.ts`、`src/cli.ts` |

### 连接与协议

| 连接 | 协议 | 用途 |
|---|---|---|
| 飞书事件 | WebSocket（双向长连接） | 实时事件：消息、@、卡片回调、撤回、进群 |
| 飞书 API | HTTPS REST | 发/回复消息、更新/撤回卡片、拉历史、下载资源、读文档；owner 私聊显式请求时读写在线表格范围/公式 |
| OpenCode API | HTTP | session 管理、prompt、权限/问题作答、健康检查 |
| OpenCode 事件 | SSE（单向推送） | 权限请求、question 请求、session 状态、流式文本增量 |
| 外部筛选模型（可选） | HTTPS | 仅 `filter.mode="external"` 且允许外部模型时直连 |

**Webhook 是什么**：平台把事件通过 HTTP POST 推到你提供的公网回调地址。飞书支持“WebSocket 长连接”或“Webhook 回调”两种接入方式。**本项目只用 WebSocket，没有 webhook**，因此不需要公网地址或回调服务。

**SSE 怎么用**：`client.global.event()`（回退 `client.event.subscribe()`）建立 HTTP 流，服务端持续推送**所有实例/目录**的事件（如 `message.part.delta`、`permission.asked`、`question.asked`），全局事件包装在 `payload` 中并带 `directory`；`for await (event of stream)` 消费时会解包并保留 `directory`。SSE 是单向下行，作答仍走独立 HTTP 请求（`permission.reply`、`question.reply`、`session.prompt`，均带对应 `directory`）。当前有 3 个订阅者（权限、问题、文本流），断线 3 秒重连，事件字段兼容 `data`/`properties`，并且只处理已知 session 的事件；权限/问题对账也会按已知 session 的目录逐一查询。

### 关键数据流

1. **群消息**：飞书 WS → `ProxyRuntime.onMessage` → 去重/入库；@ 消息直接触发回复/任务；普通消息由轮询拉取后批量筛选。
2. **任务**：识别 → 分析 → 审批卡 → 执行（worktree + 测试）→ 只读评审 → 交付确认（推送/PR/合并/tag/暂不处理）→ 完成。
3. **交互**：SSE 收到权限/问题 → 推 owner 卡片 → 用户点击或私聊回复 → HTTP 作答给 OpenCode。
4. **私聊回复**：OpenCode 生成时，SSE 文本增量 → 超过 5 秒（可配）创建回复卡并原地更新 → 完成同卡收尾；短回复直接用文本。
5. **卡片回调**：飞书 action → 1.5 秒内先返回「处理中」→ 后台处理 → 原地更新/撤回卡片。owner 私聊 slash 命令的输出作为引用命令消息的 `命令结果` 卡片发送，带「关闭」按钮，不写入记忆/归档。
6. **恢复巡检**：启动补拉 + session 对账；每分钟清理过期审批/任务/session/worktree；每 60 秒检查 OpenCode 健康与卡住会话。

### 源码与扩展点

```text
src/
  adapters/feishu/   平台接入
  core/              Harness、桥接、交互、持久化、观测
  index.ts           OpenCode 插件入口
  cli.ts             守护进程与运维 CLI
  scripts/           probe-history、demo、e2e-smoke
.opencode/agents/    内置 agent 定义
```

- 换平台：实现 `PlatformAdapter`（`src/core/ports.ts`）。
- 换 OpenCode 连接：实现 `OpenCodeBridge`（`src/core/opencode.ts`），现有 HTTP 和注入两种。
- 换筛选/摘要模型：实现 `LlmClient`（`src/core/relevance.ts`）。

目标设计与未实现边界见 `docs/INDEX.md` 中各 Design/Audit 文档；本文件只写当前实现。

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
- 关键信息在 @ 消息处理、任务分析后主动提取；回答和任务分析会注入相关记忆。任务状态控制有效召回，决策和截止日期仅由 owner 私聊显式置顶，见 [记忆设计](MEMORY-DESIGN.md)。
- 热上下文只保留最近 50 条/7 天；历史证据按月 JSONL 保存并维护 active pointer，日志只记最多 80 字脱敏预览，不写全文。

### 重启恢复与不重复

WSL2 可能随时重启，插件启动时会做四件事：

1. **同步机器人所在群**：启动时调用飞书群列表，把新加入的群补进本次白名单（`autoSyncGroups` 默认 `true`）。
2. **补拉最近的 @我 / @机器人 消息**：`recovery.lookbackSeconds` 默认 6 小时。
3. **少量补拉非 @ 的群消息**：每次恢复每群最多 `maxPlainMessagesPerGroup` 条（默认 50）。启用轮询时仅轮询器推进游标；没有检查点时首次轮询覆盖普通消息恢复窗口。关闭轮询且同时补拉 @ 和普通消息时，截断页保留原时间窗口及分页位置，下一次启动或重连续拉。
4. **续作未完成任务**：`analyzing` 重新分析；`candidate` 保留待 owner 按需整理，不自动分析；`awaiting_approval/needs_info` 到期提醒；`executing/verifying` 若超过 `staleRunningMinutes`：已有成功执行记录的（代码已在 worktree 完成，仅评审/交付被打断）自动恢复只读评审与交付确认；没有成功执行记录的标记中断并等你重新批准，**不会自动重放代码修改**。

去重记录的是什么：

- `dedup.json`：`platform:message_id -> 成功处理时间`，只记消息级，不存正文。
- `cursors.json`：每个群的 `lastEndTime`（上一轮成功窗口结束时间）+ 该窗口最后一条消息的 `lastMessageId / lastMessageTime`。
- 拉取从 `游标 - overlap` 开始；整批消息（含 @消息）全部处理成功后才推进游标，失败则保持原位。
- `outbound.json`：出站消息幂等键，防止重复发送；表格写入也使用按消息和操作 ID 隔离的预留及完成标记。确认按解析后的文档 token 互斥；预留不等于已提交 PUT，确定未写入时释放占位。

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
  cache/state.db      本群任务、事件、通知、消息索引、pending 卡与审批记录（SQLite 事实源）
  messages/           本群消息，按年/季拆分（YYYY/qN.db）
  jobs/               本群持久任务记录
  analyses/           本群分析
  approvals/          本群审批 JSON 镜像（旧数据首次读取时导入 state.db）
  executions/         本群执行
  reviews/            本群评审
  pending.json        本群待审批卡 JSON 镜像（SQLite pending_cards 为事实源）
  sessions.json       本群 coordinator/group/worker/child 映射
  sent-replies.json   本群已发送回复
  cursors.json        本群游标与未完成分页状态
  dedup.json          本群去重
  outbound.json       本群发送幂等
  history-mentions.json 本群历史 mention
  audit.jsonl         本群审计
```

全局只保留 `owner.json`、`owner-target.json`、`groups/` 和运行锁/日志。群业务根目录在 `<workspace.root>/<群名__短ID>/`（默认 Linux/WSL2 为 `$XDG_DATA_HOME/opencode-atme-proxy/atme-groups`，macOS 为 `~/Library/Application Support/opencode-atme-proxy/atme-groups`，并复用已有目录；可用 `workspace.root` 或 `ATME_WORKSPACE_ROOT` 覆盖），包含 `session/`、`files/`、`docs/`、`worktrees/`、`analysis/`、`execution/`。根目录和群目录按需创建：启动、插件加载、同步群列表、群改名都不会提前建目录；首次被拉进群时创建该群目录，首次收到私聊消息时创建私聊目录，显式操作也会创建；群名变更只更新 `group.json` 和 `aliases/`，不改目录，已有目录通过 `group.json`/chatId（目录后缀短 ID）关联。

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
- 恢复：启动补拉、失败筛选批次合并、未完成任务续作、旧卡操作兜底；已有成功执行记录的 `verifying` 任务自动恢复评审/交付，未完成执行的不会自动重放；轮询未完成分页状态持久化在 `cursors.json`；分析按 session 活动状态超时（busy/retry 续期），超时收留晚到结果或干净 abort；prompt 超时只 abort 并保留持久 worker 会话映射，后续复用同一 session；启动对账失效 session 映射
- 交互桥接：权限请求优先内联到 owner 私聊流程卡（允许本次/本会话始终允许/拒绝），无流程卡时推送独立权限卡；问题请求（单选/多选/多题/自定义输入）推送 owner 卡片；均支持按钮/私聊文本回复，15 分钟未处理自动拒绝并通知；仅 owner 私聊允许 `question`，其余链路显式 deny
- Watchdog：每 60 秒检查 OpenCode 健康、pending 权限/问题、持久 session 状态；服务异常/恢复主动通知；无在途 prompt 但 `busy/retry` 超过 60 秒或单次 prompt 超过 45 分钟硬上限的持久会话自动 abort 并通知，保留会话映射继续复用
- 观测：被动模型健康统计 `model-health.json`；筛选模型链超时/熔断/降级；心跳、doctor/status --json、logs -f；`proxy.log` 20MB×5 轮转；`token-budget.json` 按日统计各链路 token
- 轮询与摘要：分页截断跨 tick 续查不丢消息；群摘要关注项全部持久化，卡片展示前 20 条并提示剩余，未送达摘要与不确定项落盘重试；交互事件按 session 归属过滤，避免干扰其它 OpenCode 客户端
- 卡片回调：飞书 card action 1.5 秒内返回；慢操作先回「处理中」，后台完成后原地更新/撤回卡片；群聊跨聊天引用正文默认隐藏，仅 owner 私聊可见

未完成 / 下一步：

P0（剩余）：

- **真实环境闭环**：本地“审批→执行→测试→diff”固定门禁已进 CI（`npm run e2e:execution`）；真实飞书 + 真实 OpenCode 的完整闭环仍需手动/专用环境回归（只读 `e2e:smoke` 与手动 workflow 已提供）。
- **旧数据处理**：旧 `needs_info/group_scan` 任务仍需按需清理；原始消息 retention 当前部署 `enabled=false`；旧 pending/审批 JSON 已首次导入 `state.db`。

P1：

- 飞书 429 退避与重试抖动；发送限流已做，接收侧退避未做。
- 单轮 `maxTokensPerRun` 仍只覆盖批量筛选；每日 token/执行预算已生效。
- 扫描件逐页视觉兜底暂缓（本地 OCR 前 5 页已实现，视觉兜底成本高）；在线文档与任务大文档选章/摘要已实现。
- 群内结果回写（默认关闭，未实现）。
- 跨聊天来源元数据与 owner-only 隐私门控仍待补齐更多来源场景。
- 多审批人、审批超时重新发起 UI。
- 插件模式真实 OpenCode 加载验证仍需人工执行（`npm run plugin:smoke -- --live` 已提供）；Mock 飞书集成测试与本地 E2E 门禁已提供；systemd 部署单元与日志轮转已提供（`deploy/systemd`），pm2 未提供。
- 私聊历史回填、跨群任务/审批全局索引、跨季度引用远程补链。

P2：

- 第二个平台适配器（Slack/Telegram/DingTalk/企微）。
- 跨发送人/thread 语义合并、任务优先级；同发送人 late follow-up 已实现。
- 跨群/长期知识提炼；分层上下文与滚动摘要已落地。
- Web 审批降级（无卡片平台）。
- i18n 最小骨架（`docs/I18N-BACKLOG.md`）。
