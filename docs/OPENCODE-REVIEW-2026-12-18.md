# 给 opencode 的审核清单（2026-12-18）

> Updated: 2026-12-18
> Baseline: `d9f8b1e`（工作区有未提交改动，审核时 opencode 正在修改）
> Status: review request（只读审核结果，待 opencode 复核与处理）
> Reviewer: Rocky（只读审核，未改动任何已有文件）
> Scope: 当前仓库代码 + 文档 + 运行状态；对比 `opencode-feishu.git` 后的结论已收敛为下述清单。

## 审核快照

- HEAD：`d9f8b1e`（领先 `origin/main` 11 个提交）
- 工作区：审核时约有 39~42 个未提交文件（`src/`、`dist/`、`tests/`、`docs/`），opencode 正在编辑中；审核期间测试数量从 363 变成 364，以下数字只代表审核时刻
- `npm run typecheck`：通过
- `npm test`：364 个用例，363 通过，**1 失败**：
  - `tests/model-health-alert.test.ts:251`
  - 用例：`model alert card updates in place, exposes close button, and finalizes after restart`
  - 断言：`false !== true`

## 项目定位约束（审核时请遵守）

- 这是 owner 个人使用的飞书机器人后端：主战场是**同事沟通、需求跟进、群内协作沟通**，自动分析与自动开发是辅助
- 不新增需要额外租户权限的飞书能力；不代 owner 向同事派活；不在企业里自动建文档/建任务/操作他人
- 保留审批门禁（owner 私聊/群内 ownerDirect 路径除外）与安全边界
- 只读审核阶段不要改代码；复核后按项给出结论再决定是否修复

## 已确认落地（不需要再作为 gap 上报）

- 任务分析 late-result / 超时收留与干净 abort（`f05d193`）
- push / PR / merge / tag 二次审批与交付动作（`ddf1cbf`）
- 工作空间根目录按平台自动解析（`377120c` / `383da9d`）
- 模型异常卡带「忽略」；报错私聊 owner 不刷群（`c216e59` / `e390830`）
- 群内自动参与 / 浅答 / 同卡更新 / 关联上下文合并（`6cfb06f` / `d47fef0` / `328bd94`）
- 同一任务一张卡：候选/进度/状态/审批卡共用并跨重启持久化；告警冷却持久化（`dab12f7` / `3d28bed` / `cd28969`）
- 卡片原地更新、失败降级、14 天过期降级、5 秒节流（`card-lifecycle.ts`）
- 权限请求卡片 + owner 允许/拒绝（`permission-bridge.ts` + `cards.ts`）
- 扫码 setup / doctor / status / logs / heartbeat / instance lock / CI（typecheck + test + build）

---

## P0 / 交互正确性

### P0-1 `question.asked` / `question.replied` / `question.rejected` 未桥接

- 证据：
  - 唯一事件订阅入口在 `src/core/permission-bridge.ts:108`（`client.event.subscribe()`）
  - 事件过滤在 `src/core/permission-bridge.ts:131`，只处理 `permission.asked` / `permission.v2.asked`
  - 全仓库没有 `replyQuestion` / `question.asked` / `question.replied`
- 影响：OpenCode agent 中途反问用户（选择/确认）时，飞书侧无感知，会话可能挂到超时。
- 建议：
  - 增加问题事件处理：收到 `question.asked` 渲染选项卡片（支持单选/多选/自定义输入），点击按钮调用 `question.reply`
  - 支持 owner 文本回复解析（如 `1`、`1,3`、选项 label）
  - `question.replied` / `question.rejected` 清 pending 状态并更新卡片
  - 增加单测：单选、多选、文本回复、重复点击、超时/拒绝
- 验收：模拟 `question.asked` 后卡片出现且可回复，OpenCode 收到答案；超时不会让会话卡死。

### P0-2 执行阶段进度卡没有取消/中断入口

- 证据：
  - 分析进度卡有「取消任务 / 删除」动作（`src/core/runtime.ts:1993`）
  - 执行进度卡 `updateExecutionProgress`（`src/core/runtime.ts:2064-2079`）构造的 `NotificationView` 没有任何 `actions`
- 影响：执行过程中 owner 无法从卡片中断，只能等超时或去别的卡上找操作。
- 建议：
  - 给执行进度卡增加「取消任务」按钮（复用 `task_cancel` 入口）
  - 明确执行取消语义：中止关联 OpenCode session、标记 run 结束、保留/清理 worktree 的策略、发送结果卡
  - 补测试：执行阶段取消后不继续发进度卡、最终状态可预期
- 验收：执行阶段卡片带可点击取消按钮，点击后卡片原地更新，后台执行干净停止。

### P0-3 `updateCardOrSend` 任意更新失败都发新卡

- 证据：`src/core/card-lifecycle.ts:77-84`，`update` 抛任何错误都 `warn` 并降级为 `send` 新卡。
- 影响：飞书 230020（限流）或瞬时网络错误会被当成“卡片不可用”，导致同一任务出现重复卡、旧卡停留在旧状态。
- 建议：
  - 按错误类型区分：230020 / 5xx / 网络错误 → 退避重试（不超过 N 次），不立刻发新卡
  - 200340（message not persisted）/ 14 天过期 / 卡片已撤回 → 才降级发新卡
  - 记录错误码到日志字段，方便排查
  - 补测试覆盖分类与重试路径
- 验收：模拟 230020 不产生新卡；模拟 200340/过期才产生新卡。

### P0-4 WIP：模型切换自动重启与失败用例

- 证据：
  - `src/cli.ts:80` 的 `restart` 实现是 `process.kill(process.pid, "SIGTERM")`，依赖 systemd `Restart=always`
  - 插件模式（`src/index.ts`）没有 `restart` 回调
  - `tests/model-health-alert.test.ts:251` 当前失败（`model alert card updates in place, exposes close button, and finalizes after restart`）
- 待 opencode 复核：
  - 先修上述失败用例
  - 确认非 systemd / 插件模式下“写入 config 并重启”的文案与兜底正确
  - 确认 `writeJsonAtomic` 保持 600 权限、保留其它配置字段（当前实现看起来已满足）
  - 重启失败时有明确提示，不丢原配置
- 验收：测试全绿；非 systemd 场景提示清楚。

---

## P1 / 可靠性与资源清理

### P1-1 worktree 清理是死代码

- 证据：
  - `Executor.cleanup`（`src/core/executor.ts:218`）全仓库没有任何调用方（`grep ".cleanup("` 无命中）
  - worktree 创建在 `stateDir/worktrees`（`src/core/execution-service.ts:448`）
- 影响：每次执行都会留下 worktree + 分支，永久累积磁盘与 git worktree 元数据。
- 建议：
  - 接入 `sweepTaskArchive` / 独立 TTL sweep，或交付完成后按策略清理
  - 不要删除未交付/未归档任务还有改动的 worktree；保护 dirty worktree
  - 清理时同步 `git worktree remove` 与分支清理
- 验收：对终态/归档任务按 TTL 清理；未交付任务保留。

### P1-2 日志无轮转

- 证据：
  - `src/core/logger.ts:87` 使用 `appendFileSync` 持续追加，无大小/数量限制
  - 当前 `~/.local/state/opencode-atme-proxy/proxy.log` 已约 9.9MB
- 建议：
  - 内置按大小轮转（例如 20MB × 5 份），或提供 deploy 用 logrotate 配置并写入 `docs/OPS.md`
  - 轮转不能影响现有 `logs -f` 行为
- 验收：日志超过阈值自动滚动；文档说明保留策略。

### P1-3 预算配置未强制

- 证据：
  - `budget.maxExecutionsPerDay`（`src/core/config.ts:463`）只有定义，代码无引用
  - `budget.maxTokensPerRun` 仅在筛选统计中使用（`src/core/scan-service.ts:719`），分析/回复/执行未计入
- 建议：
  - 要么真正强制：每日执行次数计数落盘/可重置；各链路 token 记账（至少 analysis/reply/execution）
  - 要么删除误导性配置并同步 `docs/CONFIG.md` / `docs/OPEN-ISSUES.md`
- 验收：配置项与行为一致，并有测试。

### P1-4 旧 OpenCode session 自动清理不完整

- 证据：
  - `sweepSessions`（`src/core/session-manager.ts:892`）仅在 `subagents.enabled` 时清理 child session
  - 主/filter/分析 session 依赖手动脚本 `scripts/session-cleanup.mjs`、`scripts/session-stale-audit.mjs`
  - 启动时没有用 `session.exists` 对账失效映射
- 建议：
  - 启动对账：清理/重建已失效的 session 映射
  - 扩展 sweep 覆盖长期空闲/已结束任务关联的持久 session（保持保护规则：同标题最新 session 不删）
- 验收：重启后失效映射被清理；空闲 session 按策略回收。

### P1-5 真实 E2E 仍无门禁

- 证据：`.github/workflows/ci.yml` 只运行 typecheck / test / build；`e2e:smoke` 仅手动执行。
- 建议：
  - 增加手动触发 workflow（使用仓库 secrets）跑 `npm run e2e:smoke`，或
  - 增加基于录制/回放的 OpenCode 集成测试，覆盖“审批 → 执行 → 测试 → diff”完整链路
- 验收：至少有一条可重复执行的端到端验证路径，失败可定位。

### P1-6 实际部署 `messageRetention.enabled=false`

- 证据：当前部署配置（非仓库文件）关闭了原始消息保留清理；state 目录当前约 11MB。
- 建议：确认是否有意长期保留群原文；如需开启，评估磁盘/隐私影响并写入运维说明。此项仅提醒确认。

---

## P2 / 工程、文档与体验

### P2-1 文档基线与测试数漂移

- 证据：
  - `README.md:147`、`docs/ARCHITECTURE.md:206` 写 350/350，实际已 364
  - `docs/OPEN-ISSUES.md` 文首 baseline 为 `a91a14b`（HEAD 已是 `d9f8b1e`）
  - `docs/INDEX.md`、`docs/FEATURES.md` baseline 仍是 `0e655a1`
  - `docs/INDEX.md` 维护约定写明“测试数量只写在审计文档”，但 README/ARCHITECTURE 仍写死
- 建议：当前 WIP 提交后统一刷新 baseline；README/ARCHITECTURE 去掉硬编码测试数或改为引用审计文档。

### P2-2 `dist/` 被跟踪且需手工同步

- 证据：`git ls-files dist` 共 354 个文件；当前 `dist/` 与 `src/` 同时在未提交改动里；CI 只跑 build 不校验产物是否同步。
- 建议：CI 增加 `npm run build && git diff --exit-code -- dist`，或停止跟踪 dist 改走发布产物。

### P2-3 插件模式真实加载未验证

- 证据：`src/index.ts` 有 plugin 入口；没有真实加载 smoke 或测试覆盖。
- 建议：补一个手动验证步骤（写入 `docs/QUICKSTART.md` 或 `docs/OPS.md`）并实际跑一次。

### P2-4 已知上下文/文档设计债

- 证据：`docs/OPEN-ISSUES.md` 仍列：
  - 文档 map-reduce 摘要、无目录大文档选章、扫描件 OCR/视觉兜底未完成
  - 跨聊天来源元数据与 owner-only 隐私门控部分实现
  - i18n 外置债务（`docs/I18N-BACKLOG.md`）
- 建议：按实际使用频率排期，不阻塞当前交互类修复。

### P2-5 群内自动回复默认值确认

- 证据：`src/core/auto-reply.ts:10` `DEFAULT_GROUP_AUTO_REPLY.enabled = true`。
- 建议：确认“群里简单问题默认自动答”符合预期；确保关闭开关、冷却、置信度门槛行为与文档一致，并有测试。

### P2-6 仓库卫生

- `.rockycode/`（rockycode 的项目记忆目录）目前 untracked；不需要提交时建议加入 `.gitignore`
- `.opencode/MEMORY.md`、`.opencode/memory/` 同样为本地文件

---

## 建议处理顺序（给 opencode）

1. 先修当前失败用例 `tests/model-health-alert.test.ts:251`，让基线恢复全绿
2. P0-1 `question.asked` 桥接
3. P0-2 执行进度卡取消按钮
4. P0-3 `updateCardOrSend` 错误分类与重试
5. P1-1 worktree 清理、P1-2 日志轮转、P1-3 预算强制、P1-4 session 对账
6. P1-5 E2E 门禁
7. P2 文档/基线/dist 收尾

## 回复要求

请逐项给出结论：`confirmed` / `fixed`（附提交与测试）/ `needs-info` / `won't-fix`（附理由），并说明任何与上述证据不一致的代码现状。

---

## opencode 复核补充（2026-12-18 晚）

> 状态：已按 rockycode 第二轮核实结论修正；当前代码已包含 question 桥接与 watchdog。

- **P0-1 question.asked 桥接：已实现（owner-only）**。新增 `QuestionBridge`，支持单选/多选/多题/自定义输入、私聊文本回复、`question.replied/rejected` 去重、启动与周期 `question.list` 对账、15 分钟超时自动拒绝并通知 owner。`permission-bridge` 与 `question-bridge` 目前各自订阅 SSE（未合并为单一 InteractionBridge，作为后续清理项，不影响功能）。
- **权限事实复核**：运行中的 OpenCode 1.19.6 `atme-analyst/atme-executor/atme-reviewer/atme-filter/explore` 默认 `question=deny`；`build/plan` 为 allow。已显式在 `READ_ONLY_PERMISSION`、`WEB_SEARCH_PERMISSION`、`WEB_FETCH_PERMISSION`、`EXECUTION_PERMISSION` 中 deny `question`，仅在 `OWNER_DM_PERMISSION` 允许 `question`，所以群回复/浅答/视觉/分析/执行/评审不会反问，owner 私聊可由 question 卡片交互。
- **agent md 权限语法**：`.opencode/agents/*.md` 原先的 V2 `permissions:` 数组在当前 OpenCode 1.19.6 下未生效（`/agent` 仍显示全局 edit/bash allow）；已改为 V1 `permission:` 映射并补充 `question: deny`。实际兜底仍以插件创建 session 时传入的 permission 为准。
- **P1-2 日志轮转、P1-3 执行预算、P1-4 session 对账/child sweep、P1-1 worktree TTL 清理、P1-5 只读 E2E 手动 workflow、P2 文档/dist 校验、P2-6 仓库卫生**：已在前述提交中处理；P1-4 主/filter 长期空闲 session 仍建议后续加 TTL。
