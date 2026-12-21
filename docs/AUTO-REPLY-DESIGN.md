# 群内自动回复设计

> Updated: 2026-12-21
> Baseline: `fc80786` + 本轮修复
> Status: design（已实现，边界与默认值见下）

说明何时允许机器人不经 owner 逐条审批就直接回复、如何兜底与留痕。

## 定位与边界

- 只做**低风险、高置信度、短文本**的直接回复；涉及深度分析、改代码、承诺排期、外部/其它平台归属、带附件或线程/引用的问题一律不直答。
- **审批门禁不变**：普通成员触发的开发任务仍需审批；修复/根因/性能/设计/重构等深度问题回到审批或人工。
- **群内不刷屏**：群回复不带按钮；owner 只收到聚合后的通知卡，可撤回/接受。
- **只有 owner 私聊允许 `question`**；群回复、浅答、分析、执行、评审、筛选 session 均显式 deny。
- 设计参考：`AUTO-REPLY-DESIGN.md`（本文）、`FEATURES.md`、`CONFIG.md`。

## 触发路径

| 路径 | 入口 | 条件 | 默认 |
|---|---|---|---|
| owner 私聊直答 | `handleDirectMessage` | owner DM、`directChat.enabled` | 开启 |
| @我 快速代答 | `MeMentionFlow`（`isFastReplyEligible`） | 短问题、高置信、无承诺/排期、非深度、无附件 | `reply.fastReply` 缺失时兜底启用（`maxChars=160, minConfidence=0.85`） |
| 群普通问题浅答 | `ScanService` → `autoReplyToGroupQuestion` | 批量筛选 reuse，`isGroupQuestionAutoReplyEligible` | `reply.groupAutoReply` 默认启用（每批 1 条、60s 冷却、`minConfidence=0.85`、`maxChars=160`） |
| @机器人 | `BotMentionFlow` | 由必要性判断决定 `answer/need_decision/notify_owner/no_reply` | 不直答改代码/承诺/深度问题；需 owner 决策时私聊通知 |

带图片或文件的 @我 代答必须走详细草稿审批，附件只影响分析深度，不授予自动发送许可。

## 资格判定（`src/core/auto-reply.ts`）

`isGroupQuestionAutoReplyEligible` 全部满足才允许：

1. `policy.enabled`；
2. 分类 `relevant && actionability === "question"`，且 `ownerAction !== true`；
3. 非 `external`（或归属置信度 < 0.6）；
4. `confidence >= minConfidence`；
5. 文本非空且长度 ≤ `maxChars`；
6. 无附件/文档；
7. 非引用/线程回复、非 @ 他人；
8. 非寒暄/致谢/表情（`isCasualChatter`）；
9. 非深度问题（`isDeepQuestion`：根因/排查/性能/架构/重构/改代码/bug/上线等）；
10. 无承诺词（`hasCommitmentWord`）。

生成后再经过安全守卫：

- `isUncertainAutoReply`：出现“不确定/需要确认/需要看代码”等直接放弃直答，回退审批；
- `isSafeAutoReply` / `checkDirectReplySafety`：不泄露隐私、不攻击、不冒充用户；
- 群消息回复带身份标注 `（自动回复 · 置信度 xx%）`（`formatAutoReplyBody`；`reply.autoReplyNotify.showConfidence` 可关）。

## 上下文与限制

普通群问题浅答在生成前、生成后及发送限流结束后核对原消息。取消、原消息已撤回/删除或 owner 已直接引用该消息回复时不再发送。不将同群晚于提问的任意发言视为回答；暂不推断无引用的语义关联。已交给飞书的发送请求无法靠本地取消保证撤销。

- 群浅答使用**一次性只读会话**（`runEphemeral`，角色 `shallow`），不继承持久 worker 上下文；允许最小范围只读 `grep/glob/read`，禁止命令/写入/联网。
- 群自动回复不传附件/文档，避免高成本提取和误答。
- 浅答有单条超时（`concurrency.replyTimeoutMs`，默认 120s）和发送者冷却；失败不重试直答，走审批/忽略。
- owner DM 回复走持久 worker（或浅答临时会话），长回答按流式卡片节流显示；超长时卡片截断并补发完整文本分片。

## 通知卡与可撤回

- 所有自动回复（owner 代答、@机器人回复、群浅答、revision）共用 `AutoReplyNotifier` 聚合卡片：
  - 生成中（超过约 1.5s）先发进度卡；完成后原地更新为结果卡（带 `撤回`/`接受`）；
  - 按 `reply.autoReplyNotify.batchMs`（默认 15s）和 `maxItems`（默认 5）聚合；
  - 撤回会撤回群/私聊回复；@我 代答撤回后恢复待审批草稿；
  - 状态持久化在 `auto-reply-notices.json`，重启后仍可更新/撤回，启动时清理已处理完历史卡；
  - 发送失败进入重试/取消流程，不静默失败。

## 安全与审计

- 自动回复写入审计（`mention_auto_replied` / 群自动回复记录）和 `sent-replies.json`，可撤销。
- 群回复默认不泄露跨聊天引用正文（仅 owner 私聊可见）。
- owner 私聊安全策略独立；自动回复路径不扩大权限。
- 撤回源消息会 abort 处理并脱敏上下文/证据中正文。

## 配置

```json
{
  "reply": {
    "fastReply": { "enabled": true, "maxChars": 160, "minConfidence": 0.85 },
    "groupAutoReply": {
      "enabled": true,
      "maxPerBatch": 1,
      "minConfidence": 0.85,
      "maxChars": 160,
      "cooldownSeconds": 60
    },
    "autoReplyNotify": {
      "batchMs": 15000,
      "maxItems": 5,
      "showConfidence": true,
      "progressMs": 1500
    }
  }
}
```

- 关闭群内自动浅答：`reply.groupAutoReply.enabled=false`。
- 关闭 @我 快速代答：`reply.fastReply.enabled=false`。
- 需要更保守可调高 `minConfidence`、调低 `maxChars`/`maxPerBatch`、增大 `cooldownSeconds`。

## 测试覆盖

- `tests/auto-reply.test.ts`：资格判定、寒暄/深度/承诺/附件/引用拒绝、安全守卫；
- `tests/auto-reply` 通知卡聚合、持久化、撤回恢复（相关 `runtime`/`direct-chat` 测试）；
- `tests/dm-streaming.test.ts`：私聊流式卡与超长文本分片；
- 新增行为需同时补单测与 `FEATURES.md`/`CONFIG.md` 同步。
