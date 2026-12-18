# 插件审核简报（2026-12-18）

> Updated: 2026-12-18
> Audit snapshot: `a2a493f`
> Comparison: `opencode-feishu.git@23e7241`
> Status: reviewed（原审核结论保留；opencode 复核与处理见文末）
> Scope: 个人研发工作助手定位——群消息判断、同事沟通/代答、需求跟进、自动分析、辅助开发。

## 快照与验证

- 审核快照 `a2a493f`：typecheck 通过；`npm test` 394/394 通过；两个仓库工作区干净。
- 审核方式：读代码 + 定向复现脚本（未写入仓库）。
- 上轮问题已确认修复：question 交互桥接、执行进度卡取消、卡片限流分类重试、日志轮转、执行预算、OpenCode 健康监测、卡死会话恢复、SSE 权限事件解析、分角色 question 权限。

## 仍存在的问题

### P0-1 群消息量过大时会丢消息

- 位置：`src/adapters/feishu/adapter.ts:453-484`、`src/core/poller.ts:82-100`、`src/core/scan-service.ts:333-344`
- 问题：`listMessages` 达到 `maxMessages` 就截断，但轮询器不使用 `nextCursor`，仍把时间游标推进到本轮 `endTime`；重叠窗口默认只有 60s。
- 叠加：同一发送者每轮超过 `maxMessagesPerSenderPerRun`（默认 20）的消息被直接丢弃，之后游标照样前移。
- 模拟：同发送者 21 条 → 处理 20 条、游标推进、第 21 条丢失（可能是最终需求结论）。
- 建议：预算只限制本轮处理量，不丢待处理消息；持久化剩余队列或按 `nextCursor` 分页推进。

### P0-2 群摘要超过 8 条时截断且不留存

- 位置：`src/core/owner-digest-service.ts:65-84`
- 问题：`highlighted.slice(0, 8)` 同时截断展示和 `rememberAttention` 记录；模拟 9 条关注项 → 只记录 8 条，第 9 条无展示也无后续。
- 建议：先持久化全部关注项，再分页/折叠展示，提供「查看剩余 N 条」。

### P0-3 question 桥接未校验会话归属

- 位置：`src/core/question-bridge.ts:378-402, 466-485`、`src/core/permission-bridge.ts:273-292`
- 问题：订阅到的问题和 `question.list()` 返回的待处理问题全部接管；若同一 OpenCode 服务被其他客户端共用，可能误发确认卡，且 15 分钟自动拒绝。
- 对比：`opencode-feishu/src/opencode/event-handler.ts:408` 先通过 `getChatIdBySession` 过滤归属会话。
- 建议：只处理插件 session store 内的 session，未知 session 忽略。

### P0-4 question 文本回复会吞掉正常私聊

- 位置：`src/core/question-bridge.ts:116-126, 323-340`、`src/core/runtime.ts:5203-5209`
- 问题：有自定义选项的待回答问题存在时，「请总结昨天的群消息」被当成答案提交（模拟结果 `handled: true / 已提交答案`）；多个 pending 时普通私聊一律被拦截。
- 建议：优先卡片回答；文本回答需引用问题卡或明确命令；普通私聊继续走原流程。

## P1 可靠性

| 问题 | 证据 | 建议 |
|---|---|---|
| question 并发重复提交 | `question-bridge.ts:343`，模拟同时点击产生 2 次 `question.reply` | 提交中状态 + 幂等 |
| 自动拒绝失败仍显示成功 | `question-bridge.ts:225-247` | 失败时保留 pending 并重试/提示 |
| 群自动回复未传取消信号 | `runtime.ts:1506-1507` | 传入 `signal`，发送前二次检查 |
| 不确定关注项仅存内存 | `owner-digest-service.ts:17` | 持久化 + 定时汇总 |
| 摘要发送失败未检查 | `owner-digest-service.ts:180-183` | 失败进入重试队列 |
| 飞书分页大小写死 50 | `adapter.ts:466` | 使用配置 `pageSize` |
| 卡片回调等待网络操作完成 | `events.ts:113`、`runtime.ts:6372-6377` | 快速返回、后台执行后更新卡片 |
| watchdog 未显式排除待回答问题会话 | `runtime.ts:3976-3995` | 恢复孤立会话前检查 pending question/permission |

## 可从 opencode-feishu 吸收

| 优先级 | 能力 | 价值 |
|---|---|---|
| P0 | session 归属过滤 | 避免干扰其他 OpenCode 会话 |
| P0 | 交互回复与普通聊天分流 | 不吞正常指令 |
| P1 | 卡片快速响应 + 后台执行 | 避免回调超时/重复点击 |
| P1 | 模型重试状态展示（`session.status: retry`） | 用户知道在等重试而非卡死 |
| P1 | `interactionReplied` 保护 | 确认卡不被后续流式更新覆盖 |
| P1 | 私聊进度显示（工具/思考状态） | 研发任务可见性 |
| P2 | 私聊 `/session` 切换、`/compact`、中断 | 长期研发会话控制 |
| P2 | 文件/图片回传（在现有权限内） | 回传截图、报告、补丁 |

明确不吸收：autoApprove、企业任务/日历/审批服务、企业文档自动创建/分享、群内逐 token 流式刷屏、简单桥接直传架构。

## 方向建议（个人工作助手）

1. **个人跟进中心**：今日待处理 / 等同事反馈 / 待确认 / 已承诺未完成 / 需求变更，只存在本地与 owner 私聊。
2. **沟通关系识别**：区分要材料、给材料、通知、待确认、同事间讨论、已有人回答、本人已回复；明确谁欠谁一个回复。
3. **需求变更追踪**：维护当前有效需求，而不是多个独立任务。
4. **发送前二次检查**：本人是否已回、是否已解决、需求是否变化、消息是否撤回、是否有未经确认的承诺。
5. **私聊主动汇报**：早上待跟进、晚上未完成，不刷群、不加企业权限。

## 建议处理顺序

1. P0-1 轮询丢消息 / 单人上限丢弃
2. P0-2 摘要截断与关注项持久化
3. P0-3 / P0-4 question 归属与私聊分流
4. P1 取消信号、发送失败重试、卡片回调异步化
5. 吸收 opencode-feishu 的交互体验项
6. 产品方向：个人跟进与需求变更追踪

---

## opencode 复核与处理（2026-12-18）

复核基线：`0eaa053`；`typecheck` 通过，`npm test` 通过，`build` 通过。

| 项 | 结论 | 处理 |
|---|---|---|
| P0-1 轮询截断/单人上限丢消息 | fixed | 跨 tick 保留 `nextCursor` 续拉，取完才推进游标；取消单发送人上限丢消息；飞书分页使用 `pageSize`（`0eaa053`，另修 maxPages 截断 nextCursor 泄漏） |
| P0-2 摘要截断且不留存关注项 | fixed | 关注项全部持久化到 attention-batches，卡片展示前 20 条并提示剩余（`0eaa053`） |
| P0-3 question/权限未校验会话归属 | fixed | 两个 bridge 仅处理 session store 已知会话（`0eaa053`） |
| P0-4 question 文本回复吞私聊 | fixed | 多 pending 不再拦截；自定义文本只接受短文本且排除指令式/链接；优先卡片与选项精确匹配（`0eaa053`） |
| P1 question 并发重复提交 | fixed | `submitting` in-flight 保护 |
| P1 自动拒绝失败仍显示成功 | fixed | 失败保留 pending 并 60 秒重试 |
| P1 群自动回复未传取消信号 | fixed | 透传 classifier signal |
| P1 不确定关注项仅存内存 | fixed | 不确定项与关注项持久化到 `owner-digest.json`，跨重启保留 |
| P1 摘要发送失败未检查 | fixed | 发送失败进入持久化重试队列，每分钟与下次摘要触发时重试（24h 过期/最多 30 条） |
| P1 飞书分页大小写死 50 | fixed | 使用 `pageSize` |
| P1 卡片回调等待网络操作 | fixed | 1.5 秒快速返回「处理中」，后台完成原地更新/撤回卡片 |
| P1 watchdog 未排除待回答会话 | fixed | 恢复前跳过 pending permission/question 会话 |
| 额外修复 | fixed | 空闲 filter session 自动归档回收；filter session 复用刷新活跃时间；每日 token 预算覆盖各链路 |

补充（02:xx 复核）：跨聊天引用增加 owner-only 隐私门控（群聊/群任务仅显示来源会话，正文仅 owner 私聊可见）；修复 `maxPages` 截断时 `nextCursor` 丢失、filter session 缓存失效、watchdog 执行硬上限按 `executionTimeoutMinutes` 取值、非持久 LLM session 显式 deny `question`。剩余：PR 创建 hook、token 级流式卡片、map-reduce/扫描件 OCR 兜底、旧任务/审批迁入 state.db、`replaces_message_id`、插件真实加载验证。
