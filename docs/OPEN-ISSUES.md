# Open Issues

Updated: 2026-12-21
Baseline: `d347db8` + 本轮修复
Status: current (issues / gaps only)

This file tracks known open issues and current gaps. **Historical issues already
fixed should not remain as current blockers.** Current behavior reference:
`README.md`, `docs/FEATURES.md`, `docs/ARCHITECTURE.md`, `docs/CONFIG.md`.

## 2026-12-21 复审项处理状态

- F1 共享表格写后校验：fixed —— 回读失败标 `unknown`、内容不一致标 `conflict`，均不自动覆盖；公式读取失败中止写入。
- F2 重发/公式/首次覆盖确认：fixed —— 首发与重发按表格互斥；写前拒绝标 `not_written`，写后未知或冲突保持防重；超时与取消分开反馈。 `formula` 解析时生成 values；仅超时可重发，同一私聊重发互斥。覆盖/公式使用独立快照，读取失败即中止；写入锁内复核目标、原值和公式。
- F3 实际追加末行未知：fixed —— 最后数据行读取失败或扫描不完整时拒绝写入。
- F4 群回复取消/源消息变化：fixed —— 生成前后检查取消信号，限流等待中取消不发；限流结束后、调用平台前再次核对源消息撤回与 owner 直接引用回复，不按无关发言判定。
- F5 未决问题置顶召回：fixed —— `open_question` 不置顶且需匹配词召回；重分析清空/任务关闭清理；旧置顶问题加载时降级；终态、清理、源消息撤回时移除对应记忆并等待落盘；失败、过期和可恢复归档仅暂停。自动提取的决策/截止不再默认置顶，owner 私聊 `/记忆` 管理。
- F6 跨群记忆汇总顺序：fixed —— 跨群候选统一评分排序、去重后裁剪；普通群查询不跨群。
- F7 未发送短答流程卡残留：fixed —— 未真正发卡或最终更新失败立即释放映射，完成态按完成顺序保留至多 300 张。
- F8 问题卡首发与快速作答竞态：fixed —— `refresh` 等待首发结果再更新或降级新卡。
- 剩余限制：飞书平台不支持条件写入，无法彻底消除第三人同时编辑窗口；结果未知时需 owner 先核对表格；已交给平台的发送无法本地撤销。

## P0 Reliability

### Filter latency / fallback

- Current chain:
  `opencode/deepseek-v4.1-flash-free` -> `opencode-go/deepseek-v4.1-flash` -> `big-model/deepseek-v4.1-flash-1017`
- Observed on 2026-12-05:
  - free and paid levels still time out at 15s intermittently
  - filters eventually complete through the final fallback
  - one 17-message poll reached the 120s job timeout before retry
- Current mitigation:
  - primary levels: 35s
  - final level: 70s (configurable via `filter.finalTimeoutMs`)
  - primary circuit breaker: two failures -> 5m cooldown
  - scan job cap: 160s; model-chain outer fallback cap: 120s (inner primary 35s + final 70s)
  - session creation is now inside the timeout and accepts abort
  - filter prompts use `tools:{}`
  - filter system prompt now overrides OpenCode base prompt instead of merging it
  - probe input dropped from ~35.7k to ~6.4k tokens
  - each chat scope keeps one persistent filter session shared by the filter
    chain and the lighter filter roles (scan/burst/media/reply-intent/file-gate/
    doc-select/doc-summary/member-profile); session IDs are stored in the
    per-chat `sessions.json` (`kind=filter`); no global `default` session is
    created, and legacy default mappings are archived/removed on startup or first use
  - all persistent session operations are serialized per chat scope with a
    lock shared across fallback/scan clients (create, reuse, clear, model
    switch, prompt); different chats still run in parallel
  - new or changed mappings are flushed immediately and touched on every reuse;
    startup loads group, unassigned and orphan session directories
  - confirmed missing/archived sessions are recreated once at runtime; transient
    probe failures keep the existing mapping
  - fixed per-chat sessions (coordinator/group/worker/filter/core) are never
    retired by idle sweep; only task children and legacy one-off timestamp
    filter sessions are cleaned
  - before compaction the plugin reads the OpenCode session context (v2
    session context) and extracts durable memory into plugin chat `memory.json`;
    no memory or extra prompt is written back into the session context; compaction
    is skipped if consolidation fails
  - context usage counts `input + cache.read + cache.write` and is persisted in
    session metadata; the compaction threshold is
    `min(context * 75%, context - output)` with a conservative 128k fallback
  - persistent sessions run a pre-prompt check using stored usage plus the new
    prompt estimate (legacy sessions without usage estimate from session
    context), and a post-prompt check using actual usage; explicit
    `compactEveryPrompts` is an additional trigger, and direction/workspace
    changes trigger compaction on the next conversation prompt; the old
    hardcoded 12 is removed
  - compaction tries the session model first, then configured models ordered by
    context window; on prompt context overflow the plugin saves memory first,
    compacts in place with a larger configured model, then trims old messages
    (keeping a recent budget) and retries once; it never archives or replaces
    the session for overflow recovery
  - independent daily memory consolidation (`memory.consolidateEveryHours`,
    default 24h) reads persistent OpenCode session context for chats with new
    context and sends the owner a "记忆整理情况" card with pending/consolidated
    counts and last run time
  - primary timeouts are kept for recovery; the final filter session is also
    kept by default so provider/session cache is not destroyed on a transient
    timeout
  - non-timeout cleanup failures still delete ephemeral sessions to avoid
    cross-topic contamination
  - filter sessions are reused after restart through `ScopedSessions`
  - persistent core (compaction) sessions use the same per-chat scoping and
    locking as filter sessions
  - registry keys are plain role+chat (`filter:<chatId>`, `core:<chatId>`),
    titles are `atme:filter:<chatId>` / `atme:core:<chatId>`; model is stored in
    `modelKey` metadata and switched in place, not encoded in the name
  - legacy per-chat mappings with model/role/version segments are recognized and
    migrated at startup or first use. A verified canonical mapping takes priority,
    otherwise use the newest live candidate for the same chat, role and directory.
    Preserve remote titles and existing messages. Persist the winner before
    retiring duplicates; retain uncertain mappings for a later retry.
- Still needed:
  - observe real poll latency and provider cache usage after the prompt override
  - avoid concurrent free-provider calls with member/summary jobs
- Legacy one-off `atme:filter:<timestamp>` / `atme:core:<timestamp>` sessions are
  cleaned in the session sweep (every 6h, skipping stored/active/busy/recent/
  archived and other-prefix sessions: older than `deleteAfterDays` deleted,
  otherwise archived).

### Candidate card actions

- Candidate cards now record the result and remove their buttons after
  `开始分析`/`暂不分析`, matching attention/mention/filter cards.

### Handled card buttons

- Attention and mention-decision cards now update the original card after a
  button action: the section records the result and removes its action buttons.
- Previously the backend removed the pending item but left the card unchanged,
  so `仅知会`/`忽略` could be clicked again and only returned an expired toast.

### Image annotations

- OCR extracts text, but red boxes, arrows, highlights, and callouts are not
  reliable OCR signals.
- Image messages with only a placeholder, or explicit visual questions like
  red box/arrow/highlight, now always keep the image for vision analysis even
  when OCR text is long enough.
- Vision prompt explicitly asks what the annotations point to and to say
  "uncertain" instead of guessing.
- Remaining: annotation mapping is still model-dependent; add a focused vision
  eval set for screenshots with boxes/arrows.

### Owner low-risk direct replies

- Direct `@owner` questions can auto-reply when they are short,
  high-confidence, non-task, and contain no commitment/deadline language.
- `fastReply` is enabled by default for this path; `fyi`/task/noise never
  auto-reply. Attachments are handled by the separate forced-detail path.

### Owner direct mentions with attachments

- A direct owner mention that contains an image/file must not be skipped just
  because classification says `fyi`.
- `MeMentionFlow` prepares a detailed draft for owner mentions with
  attachments, even when the reply-necessity check declines. The draft
  requires owner approval before sending.

### Filter agent and @other suppression

- Filter sessions must not use the `compaction` agent; that agent is a
  summarizer and can return a context summary instead of classification JSON.
- Filter now uses the native `explore` agent with a strong system override and
  `tools:{}`; the explicit system tells it to ignore its default file-search role.
  Old contaminated sessions from the `compaction`-agent era are migrated by
  role-aware legacy key adoption; the fixed per-chat filter session is separate
  from the core (compaction) session. A custom `atme-filter` agent exists but carries ~40k base context,
  so it is not used for the latency-sensitive filter path.
- The `compaction` agent remains for summary/core jobs only.
- Messages whose only mentions are other members are suppressed for
  `ownerAction`/`ownerAttention` unless a same-block no-mention continuation
  is found; @other messages can still be context for a later non-mention
  supplement.

### Filter final health circuit

- After two consecutive final-filter timeouts, the final circuit opens for
  10 minutes and fails fast instead of waiting another 80 seconds.
- A successful final call resets the circuit.
- This preserves messages for the next poll while avoiding repeated stalls.

### Timeout classification

- OpenCode often reports a timeout as `prompt failed: 筛选模型请求超时...`,
  which does not contain the English word `timeout`.
- Timeout classification now checks Chinese `超时` and the abort state, so final
  session discard, compact mode and the health circuit actually engage.

### Automatic task retry after provider errors

- Critical provider errors during task analysis mark the task `failed` and set
  `analysisRetryAt` with short backoff (30s → 5m, max 4 attempts).
- The runtime sweep checks due retries every minute and starts analysis without
  requiring a service restart or manual click.
- Owner supplements that fail during intent classification are recorded and
  queued for automatic retry as well.

### Model errors are visible

- Provider billing/auth failures during owner instruction classification are now
  returned to the owner instead of silently degrading to a generic reply.
- Supplementing a completed task with an analysis request can reopen and
  reanalyze it; previously `done` tasks only recorded the supplement.

### Member profile session isolation

- Member-profile LLM calls now pass the real `chatId` separately from the
  composite `sessionKey`, so their sessions are stored in the correct per-chat
  `sessions.json` and reused instead of creating duplicate sessions.

### Member profile model

- Member profile refresh now uses the filter model chain first
  (`deepseek-v4.1-flash-ultra-fast`), with the core model only as fallback.
- This avoids waiting 60s for the slow big-model before falling back.

### Session busy guard

- Persistent session operations are serialized per chat scope; another request
  for the same scope waits instead of sending a concurrent prompt.
- Before reusing a filter session, the client checks OpenCode session status
  and existence; `busy`/`retry` sessions are aborted and waited idle, confirmed
  missing/archived sessions are recreated once, and transient probe failures
  keep the existing mapping.

### Filter attempt observability

- Structured logs now record per attempt: model, sessionId, durationMs, timeout,
  prompt/completion/total tokens, cacheRead/cacheWrite, and success/failure kind.
- Batch logs record the same aggregate token/cache data, so primary timeouts can
  be separated from final-model latency instead of inferred from failure cards.

### Cross-round filter retry

- Failed filter messages are stored for one hour. When the next poll for the
  same chat has new messages, the failed batch is merged into that poll instead
  of waiting for a manual retry card action.
- The merge is deduplicated by `messageId` and keeps chronological order.

### Filter timeout degradation

- After a filter timeout, the next 10 minutes use a compact context window
  (8 messages / 600 chars, no 50-message candidate pool) to reduce latency.
- A successful filter call clears the compact state.

### Filter final timeout isolation (historical note; superseded)

- Earlier behavior discarded a timed-out final filter session. Current behavior keeps the
  session even on preparation errors; the failed attempt can be retried.

### Filter output parse failures

- A malformed model response previously surfaced as `model_error`
  (`Expected ':' after property name ...`). It is an output-parse failure, not a
  transport error.
- `parseJsonLoose` now retries common repairs (unquoted keys, trailing commas),
  tags unrecoverable output as `output_parse`, and logs a bounded raw sample.
- Retry on `output_parse` now sends a strict JSON repair follow-up containing
  the previous output sample, instead of retrying the original prompt blindly.

### Rolling summary refresh

- Observed malformed JSON from the summary model:
  `Expected ',' or '}' after property value`
- Result: rolling-context refresh aborted and the previous summary remains.
- `parseJsonLoose` now repairs common malformed JSON; refresh retries once on
  a non-timeout parse/model failure and logs the failed attempt.
- Malformed output retry now sends a strict JSON repair follow-up with the
  previous output sample (same as filter classification).
- Remaining: add a dedicated summary eval for repeated malformed output.

## P1 Context

### DM anchor topic switching

- Owner DM prompts only include the previous anchor when the LLM confirms the
  new message continues the same task/topic; topic switches no longer inject a
  stale anchor.

### Direction tracking

- Implemented: `initialDirection`, `currentDirection`, `directionHistory`, `auxiliaryDirections`.
- Current direction changes only on explicit owner responsibility changes.
- Missing:
  - sustained-topic promotion from rolling summaries/tasks/topics
  - demotion/merge rules
  - evidence IDs, confidence, decay
  - group rename rebasing
  - conflict detection and expiry
- Groups can still be explicitly bound through `project` / `workspace`.

### Old group summary residue

- Old group summary implementation was removed as dead code.
- `groupContext` is still loaded/flushed and `ContextService` still declares it, but it is no longer a fact source.
- Decide whether to remove the compatibility file path entirely or keep read-only migration.

## P1 Mixed-context blocks

- The filter previously used only the last 4 short history messages. That was a
  deliberate token optimization, but it is too weak for blocks where an
  `@someone-else` message is followed by non-mention supplements.
- Current state: classify-one and polling read up to 50 prior messages; the
  filter selects up to 20 short messages (~1200 chars) by structural links
  (reply/quote/thread, including cross-chat hops), recency, then lexical
  continuity, and keeps original chronological order. For referential or
  no-structure messages it also passes the latest 50 candidates for LLM
  semantic selection. The payload carries `message_id`, `context_role`,
  `reply_to`, `thread_id`, mention roles and `addressed_to_other`.
- Persistent filter sessions keep their last prompt/assistant messages after a
  run so the owner can inspect them. Messages are cleared before the next
  reuse, excluding protected pre-migration IDs. Empty sessions are no longer expected
  immediately after filtering.
- Default polling interval is now 300s (5 minutes).
- Block-lite now checks same-batch/same-sender/short-window/term continuity and
  structural reply/thread links. Remaining gap: semantic topic selection when
  there is no structure and no lexical overlap.

## 保留策略决策（2026-12-19）

- 设计默认：证据/原文按 720 天滚动保留（`MEMORY-DESIGN.md`、`evidence.retentionDays=720`）。
- 当前部署配置：`messageRetention.enabled=false`（原始消息归档不做自动清理），与设计默认不同属于**部署决策**，不是代码冲突；如需清理，显式改为 `true` 并设置 `days`。

## P1 Documents / context hygiene

- Extracted document text must not live in `chat-context.json`.
- New flow: scan extracts the document and writes it under
  `groups/<chat>/documents/`; chat context keeps only the message/attachment
  reference.
- Analysis loads recent document text from the document store and combines it
  with the workspace project directories.
- Legacy `chat-context.json` entries may still contain old full document text.
  A one-time migration/trim is still needed; do not delete raw messages.

## P1 Multilingual

- Full i18n is not implemented; see `docs/I18N-BACKLOG.md`.
- Do not add new inline Chinese/English user-facing strings.

## P2 Code structure

- `runtime.ts` is still the largest file (about 5.1k lines).
- Remaining useful boundary: session/OpenCode and project resolution.
- Do not split mention/scan hot paths without a clear ownership boundary and tests.
- Event units are intentionally not a mandatory persistence layer; prefer on-demand reconstruction. See `docs/CONTEXT-ASSEMBLY-DESIGN.md`.
- Raw-message retention is independent; this deployment has `messageRetention.enabled=false`.

## P2 Operations / E2E

- Real Feishu + OpenCode E2E: manual read-only workflow (`.github/workflows/e2e-smoke.yml`); local "approval→execution→test→diff" gate is in CI (`npm run e2e:execution`).
- Existing old candidate/`needs_info` tasks are not automatically cleaned; owner actions are still needed.
- `.opencode/MEMORY.md` and `.opencode/memory/` are local-only and intentionally untracked.
- API keys are not committed; real config lives outside the repository.
- Old approval cards already sent to Feishu will not gain a source link retroactively.

## P1 Filter context overhead (2026-12-05)

Measured:

```text
normal OpenCode run                  ~40.5k input tokens
filter with tools:{}                 ~35.7k input tokens
filter system override + tools:{}    ~6.4k input tokens
```

Conclusions:

- MCP is not the main source of the 40k context.
- `tools:{}` removes tool schemas and is worth keeping for the filter.
- The remaining baseline was OpenCode system/agent context.
- Passing the filter instructions as the session system prompt removes that
  baseline; a measured probe is now ~6.4k input tokens.
- Persistent sessions or direct provider calls are optional optimizations now.
- Direct provider mode already exists as `filter.mode=external`, but needs an
  explicit baseUrl/model/apiKeyEnv; provider credentials must not be copied into
  the repository.

## P1 Documents / context hygiene 更新（2026-12-09）

- 已实现 `DocumentStore` 的 `txt + meta + chunks` 持久化；分析复用提取结果。
- 已加入本地提取质量分与 flags，不调用模型。
- 任务分析只加载源消息/回复链明确相关的文档，避免无关最近文件注入。
- 文档先给目录，再在预算内给章节；大文档且有目录时用便宜模型选章节，小文档不额外调用模型。
- 扫描件 PDF 在 `pdftotext` 无文本/过少时，会渲染前若干页（默认 5 页）为 PNG 并走本地 OCR（`extractDocument` 返回 `extractor=pdf-ocr`、`pagesProcessed`）；大文档即使没有目录也会进入模型选块（展示分块预览供选择）；超大文档（超过本次预算）会生成并缓存 map-reduce 摘要（分片要点合并，缓存于 `.summary.json`，Reduce 失败回退拼接分片要点）；扫描件逐页视觉兜底暂缓实现（成本与评测成本高）。

## P1 Card deletion / reminder cleanup（2026-12-13 / 2026-12-16 更新）

- 候选任务/审批卡/任务提醒卡被撤回（`im.message.recalled_v1`）时，会按卡片消息 ID 找到任务并归档，删除 pending，后续不再提醒。
- 任务提醒卡会写入 `task_notifications`，用于按 cardMessageId 反查任务。
- 飞书没有“用户本地删除消息”事件；如果客户端删除不触发撤回事件，服务端无法可靠感知，仍需按钮归档或 TTL 兜底。
- 已开始执行/验证/已批准的任务不会因卡片撤回而归档，避免误停执行。
- 代答审批忽略/完成/自动代答接受/撤回会按语义删卡；已代答卡提供撤销/完成，撤销会恢复待审批草稿。
- 筛选失败卡手动删除按 `cardMessageId` 跳过批次；旧批次无 `cardMessageId` 的迁移仍未完成。
- 生产 `HybridFeishuAdapter` 已转发 `updateMessage`，进度卡/最终卡/旧卡复用可以原地更新；更新失败才降级发新卡。


## Current gaps (2026-12-19)

### P0 / Harness reliability（剩余）

- 真实飞书 + 真实 OpenCode 的完整闭环仍需手动/专用环境回归（本地“审批→执行→测试→diff”门禁已进 CI：`npm run e2e:execution`；真实环境只读 `e2e:smoke` 与手动 workflow 已提供）。
- 旧任务（`needs_info/group_scan`）仍需按需清理/归档；旧 OpenCode session 已对账/清理（失效映射、child、长期空闲 filter session、一次性 filter session）；coordinator/group/worker 持久会话不参与空闲清理；原始消息 retention 当前部署 `enabled=false`（部署决策）。
- 旧筛选失败批次（无 `cardMessageId`）的兼容迁移：基本已 moot（`loadFailedBatches` 超过 1 小时即丢弃，旧批次早已过期）。

### 已完成（2026-12-19 校准）

- 任务分析 late-result / 超时收留与干净 abort（`f05d193`）。
- push / PR / merge / tag 二次审批与交付动作（`ddf1cbf`）；执行阶段禁止 push/merge/tag。
- 工作空间根目录按平台自动解析（Linux/WSL2 XDG、macOS Application Support），setup/doctor 提示，去硬编码路径（`377120c`/`383da9d`）。
- 模型异常卡带「忽略」；报错改私聊通知 owner 不刷群（`c216e59`/`e390830`）。
- 群内自动参与：批量筛选复用 + 普通群问题浅答 + 自动代答/自动回复进度卡同卡更新 + 相互关联上下文合并（`6cfb06f`/`d47fef0`/`328bd94`）。
- 同一任务一张卡：候选/进度/状态/审批卡共用并跨重启持久化；删除确认原卡视图持久化；告警冷却持久化（`dab12f7`/`3d28bed`/`cd28969`）。
- 卡片生命周期加固：回复管理取消不再复活历史草稿；失效审批卡鉴权后关闭；自动回复卡持久化/串行更新/超时关闭；模型告警/切换同一张卡原地更新并在重启后回写结果；卡片 PATCH 错误分类与重试（`0a0e263`）。
- Question 桥接（owner-only）与权限 SSE `properties` 兼容修复（`0a0e263`/`72e5935`）。
- OpenCode watchdog：健康异常/恢复通知、pending 权限/问题周期对账、孤立 busy session 自动 abort 并复用原会话（`f6b898d`，后续改为不归档/不重建）。
- 每日执行预算、session 启动对账、安全 worktree TTL 清理、日志轮转（`0a0e263`）。
- 2026-12-19：私聊流式回复卡（默认 5s 节流，超长补发文本分片）、推送并创建 PR、OCR 扫描件兜底与 map-reduce 摘要、无目录大文档选块、session 空闲 TTL 与历史 filter session 清理、多仓库交付幂等与 `gh` 预检、快速回调后台失败通知、SSE 回放测试与 `probe:events`、插件 smoke、Mock 飞书集成测试、本地执行 E2E 门禁、分页状态持久化、pending/审批迁入 `state.db`、`replaces_message_id`、`verifying` 中断安全恢复、筛选/摘要 JSON 修复重试。

### P1 / 通知与卡片生命周期（已落地 + 收尾）

已落地（2026-12-19 校准）：

- `card-lifecycle.ts` 统一：原地更新 / 失败降级新卡 / 14 天过期降级 / 5 秒节流 / 删卡策略 / 动作类型映射；所有更新调用走 `updateCardOrSend`。
- 分析阶段进度卡 + 执行阶段进度卡；进度卡在最终任务卡发送前自动清理。
- 代答审批卡显示 owner 名字、`@我` 替换 `@用户xxx`；卡片内可编辑草稿；纯致谢/确认类 @我 跳过；已处理卡片带「关闭」。
- 自动回复通知卡生成中→完成同卡原地更新，撤回/接受/失败取消均更新同卡，更新失败降级新卡；状态持久化。
- 私聊流式回复卡（默认 5 秒节流，超长补发分片文本）；飞书卡片回调 1.5 秒快返 + 后台失败通知。
- 多仓库交付幂等（按目标记录 push/merge/tag/PR 进度）；PR 前检查 `gh auth status`，已存在 PR 复用链接，写 push 审批记录。
- 私聊 `/xxx` 命令回复改为可关闭的引用卡片，不写入记忆/归档。
- `HybridFeishuAdapter` 全方法契约测试；CI 门禁（typecheck/test/build/e2e:execution/plugin:smoke）。

剩余：

- 仍有少量有意保留的纯文本通知（安全告警/claim/报告正文/卡片失败兜底），未强制 CI 断言“业务通知必须用卡片”；群摘要未送达通知已持久化重试。

### P1 / 上下文、文档与运维（已落地 + 剩余）

已落地（2026-12-19 校准）：

- 在线文档按问题关键词选章（含无目录大文档）；任务分析大文档无目录时按分块预览选块；超大文档生成并缓存 map-reduce 摘要；扫描件 PDF 本地 OCR 兜底（前 5 页可配置）。
- 每日 token/执行预算（`maxTokensPerDay` / `maxExecutionsPerDay`）已生效；worktree TTL 清理、日志轮转。
- 轮询分页状态持久化到 `cursors.json`（重启续拉），完成后才推进游标；单发送人消息上限不再丢消息；群摘要关注项全部持久化并显示前 20 条；权限/问题事件只处理已知 session；question 文本回复不再吞掉普通私聊；watchdog 恢复前跳过待处理交互会话；群自动回复透传取消信号。
- Question 桥接、OpenCode watchdog、跨聊天引用隐私门控、群摘要失败重试与关注项持久化已实现。
- Mock 飞书集成测试（`tests/feishu-mock-integration.test.ts`）、插件结构 smoke（`npm run plugin:smoke`）与真实加载脚本（`--live`）、OpenCode SSE 回放 fixture 测试与 `probe:events` 脚本均已提供；`replaces_message_id` 与 pending/审批迁入 `state.db` 已完成；`verifying` 中断可安全恢复评审/交付；私聊命令回复卡片化且不污染记忆。

剩余：

- 扫描件逐页视觉兜底**暂缓**（成本高、需多模态模型与人工评测，先观察本地 OCR 覆盖率）。
- i18n 最小骨架未实现（`docs/I18N-BACKLOG.md`）；用户可见文案与 prompt 仍以中文为主。
- 跨聊天来源元数据与 owner-only 隐私门控仍待补齐更多来源场景。
- 单轮 `maxTokensPerRun` 仍仅覆盖批量筛选。
- `docs/INDEX.md` 已建，历史快照（`BACKLOG`/`HANDOFF`/旧审计）仍需定期归档清理。
- 旧数据：私聊历史回填、跨群任务/审批全局索引、跨季度引用远程补链仍未实现。
