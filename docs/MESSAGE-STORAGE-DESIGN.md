# 消息存储与消息管理设计

> Updated: 2026-12-19
> Baseline: `f4dd9ff`
> Status: design
> Note: 目标方案与当前实现差距见文内；`replaces_message_id` 已实现（消息库列 + 修正回复写入）；pending/审批记录已写入每群 `state.db` 并首次导入旧 JSON；当前运行事实以 FEATURES/ARCHITECTURE 为准。


| 项目 | 内容 |
|---|---|
| 日期 | 2026-12-03 |
| 状态 | 方案定稿，分阶段实现 |
| 范围 | 群聊/私聊消息归档、引用链、跨聊天来源、撤回/删除、修正、清理、任务/审批关联 |
| 基线 | `main`，测试 245/245 |

> 本文定义目标方案，并标注当前实现差距；当前运行事实以 `docs/FEATURES.md`、`docs/ARCHITECTURE.md` 和代码为准。

---

## 0. 边界原则

`chat_id` 只表示消息属于哪个会话，不代表项目/产品归属。

- 群可以有多个方向，但必须有初始主方向、当前主方向和方向历史
- 新方向先作为候选/分支，不能一两次聊天就替换初始主方向
- 当前方向按最近一段时间的聊天滑动，旧方向降权保留
- 群名和初始主方向始终作为辅助先验
- 私聊可以夹杂个人和多个群的事项
- 项目/方向由消息、文档、任务、仓库和画像共同推断
- 群画像只能作为弱先验，不能天然把群等同于项目

## 1. 决策摘要

```text
1. 每个群、每个私聊使用自己的 state 目录，不把不同聊天混进一个消息库。
2. 消息 DB 按聊天 + 年/季拆分：messages/<year>/<qn>.db。
3. state.db 每个聊天一个，不按季度拆，保存任务、审批、通知和运行状态。
4. 不建 message_index，也不建 message_events。
5. 跨聊天只存指针和必要快照，不建全局跨聊天消息 DB。
6. 任务/审批/通知仍按来源聊天保存；跨群汇总通过轻量全局索引或启动扫描。
```

核心原则：

- **消息归属清晰**：一条消息只属于一个聊天、一个季度。
- **正文只写一次**：修正和删除不覆盖历史正文。
- **跨聊天可追溯**：指针 + 快照 + 源聊天归档。
- **可清理**：按季度归档/删除，避免永久膨胀。
- **可恢复**：撤回、删除保留原文或 tombstone。

---

## 2. 目录结构

统一小写文件名：

```text
groups/<群名__短ID>/
  state.db
  messages/
    2026/
      q3.db
      q4.db
    2027/
      q1.db
```

私聊同样独立：

```text
groups/私聊__oc_xxx/
  state.db
  messages/
    2026/
      q4.db
```

说明：

- 目标是 `state.db` 位于聊天根目录；当前实现仍在 `cache/state.db`，后续统一。
- `state.db`：任务、审批、通知、运行状态；不存消息正文。
- `messages/YYYY/qN.db`：该聊天该季度的消息正文和引用关系。
- 不使用全局 `messages.db`，也不把多个群合并到一个消息库。

---

## 3. 季度消息库

每个 `qN.db` 只包含这个聊天、这个季度的消息。

```sql
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  direction TEXT NOT NULL,            -- inbound | outbound
  reply_to_message_id TEXT,
  reply_to_chat_id TEXT,
  thread_id TEXT,
  source_message_id TEXT,             -- 出站回复对应的入站消息
  mentions_json TEXT NOT NULL DEFAULT '[]',
  mention_names_json TEXT NOT NULL DEFAULT '[]',
  addressed_to_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  quote_message_id TEXT,
  quote_chat_id TEXT,
  quote_platform TEXT,
  quote_sender_id TEXT,
  quote_sender_name TEXT,
  quote_text TEXT,
  quote_at INTEGER,
  quote_invalidated_at INTEGER,
  trace_id TEXT,
  original_text TEXT,
  recalled_at INTEGER,
  deleted_at INTEGER,
  replaces_message_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_messages_at ON messages(at, seq);
CREATE INDEX idx_messages_reply ON messages(reply_to_message_id);
CREATE INDEX idx_messages_thread ON messages(thread_id);
CREATE INDEX idx_messages_trace ON messages(trace_id);
CREATE INDEX idx_messages_quote ON messages(quote_chat_id, quote_message_id);
```

约束：

- `message_id` 在单聊天内唯一；跨聊天用 `chat_id + message_id` 标识。
- 正文不重复写入。撤回/删除只做受控标记更新，并保留 `original_text`。
- 机器人回复也写入同一时间线，`direction=outbound`。
- 引用快照只保存副本；源消息仍以源聊天 DB 为准。

---

## 4. state.db

`state.db` 每个聊天一个，按聊天连续使用，不按季度拆。

### 4.1 表

```sql
tasks
task_events
task_links
task_runs
task_notifications
task_tombstones
outbox
approvals
pending_cards
migrations
```

不包含 `message_index` 或 `message_events`。

### 4.2 审批/通知

`approvals`、`pending_cards`、`task_notifications` 最终应收进 `state.db`，不再使用分散的 `pending.json`、`approvals/*.json` 作为唯一状态来源。

目标：

- 审批卡：一条记录，包含 taskId、planHash、状态、卡片消息 ID、来源消息、超时时间。
- 通知：一条记录，包含 target、类型、幂等键、重试次数、下次重试时间。
- 任务状态变更和审批状态变更在同一事务内完成。

---

## 5. 写入与分季

### 5.1 季度边界

固定使用 `Asia/Shanghai`（UTC+08:00，无夏令时）计算季度：

```text
Q1: 01-01 00:00:00 到 03-31 23:59:59.999
Q2: 04-01 00:00:00 到 06-30 23:59:59.999
Q3: 07-01 00:00:00 到 09-30 23:59:59.999
Q4: 10-01 00:00:00 到 12-31 23:59:59.999
```

存储仍用 epoch 毫秒；季度目录只由该时间决定，避免宿主时区变化。

### 5.2 写入路由

```text
收到消息
  -> 计算 message.at 所属季度
  -> 打开 groups/<chat>/messages/<year>/<qn>.db
  -> 分配该季度内的 seq
  -> 写 messages
```

注意：

- 回填旧消息时写入对应历史季度，不写当前季度。
- 机器人回复写当前季度。
- `seq` 在单个季度内单调递增；跨季度按 `at`、`received_at` 排序。

---

## 6. 读取与跨聊天

### 6.1 同聊天

```text
message_id / at
  -> 按 at 计算季度
  -> 对应季度 DB
  -> recent / find / replyChain
```

正常情况下消息都有 `at`。

只有平台撤回事件、旧引用缺 `quote_at` 等边界情况，可能只有 `message_id` 和事件时间；这时扫描当前季度 + 最近季度。旧 `cache/messages.db` 只用于迁移校验，不参与运行时读取。当前规模每个聊天一年只有 4 个季度库，扫描成本很低，不需要为此引入 `message_index`。

### 6.2 跨聊天引用

当前消息保存：

```text
quote_chat_id
quote_message_id
quote_at
quote_text
reply_to_chat_id
```

查询：

```text
当前消息
  -> quote_chat_id + quote_at
  -> 源聊天目录
  -> 源聊天 messages/<year>/<qn>.db
  -> 原始消息
  -> 源聊天 reply_to 链
```

补充规则：

- `quote_at` 缺失时，扫描源聊天最近季度 + legacy。
- 本地找不到时，调用平台 `fetchMessage(message_id)`。
- 仍找不到时，按 `chat_id + 时间窗口` 调平台历史接口。
- 查到后写入源聊天的季度 DB。
- 查不到写负缓存，避免反复 API 调用。
- 普通回复不会跨会话；只有转发、合并转发、分享或链接可能带入其他会话内容，出现时必须检查可见性，不能默认注入群上下文。

### 6.3 跨季度

```text
message.at
  -> 对应季度 DB
```

回复链跨季度时：

1. 当前季度找父消息
2. 找不到按父消息 `at` 找上一季度
3. 仍找不到扫描最近季度 + legacy
4. 仍找不到走远程补链
5. 超过限定季度数后停止，返回“链路不完整”

不允许无限向前扫描所有季度。

---

## 7. 撤回、删除、修正、清理

### 7.1 撤回/删除

```text
recalled / deleted
  -> 定位消息所在季度
  -> 更新 text / original_text / recalled_at / deleted_at
  -> 清空附件引用
  -> 跨聊天 quote 快照失效
```

默认策略：

- 平台撤回：正文标记 `[已撤回]`
- 平台删除：正文标记 `[已删除]`
- `original_text` 保留原文，供审计或清理
- 附件引用清空
- 跨聊天引用快照同步失效
- 机器人回复如果引用了该消息，按配置撤回或标记失效

不额外写 `message_events`；状态直接落在季度 DB 和现有审计日志里。

### 7.2 修正机器人回复

不覆盖旧回复：

```text
旧回复
  -> 标记 superseded_by = 新消息 ID
  -> 平台撤回旧回复（可选）

新回复
  -> replaces_message_id = 旧回复 ID
  -> 写入当前季度
```

审计可回答：

- 原回复是什么
- 为什么修正
- 谁触发
- 新回复是哪一条

### 7.3 清理

按聊天、按季度：

- 普通消息到期：清正文/附件，保留 `message_id + at + 季度 + 状态`
- 整个季度无引用：季度 DB 可归档或删除
- 被任务/审批引用：延迟到任务归档后再清理
- 跨聊天快照：源清理时同步置空或标记失效
- 清理后执行 `VACUUM` / WAL checkpoint

建议默认：

```text
普通消息：180 天
最小 tombstone：30 天
任务引用消息：任务归档后 30 天
季度 DB：按 retention 归档，不无限保留
```

---

## 8. 任务、通知、审批

任务和消息分库，不混在 `messages` 中。

当前状态：

- 任务：来源聊天的 `state.db`
- 通知：发到 owner 私聊
- 审批：pending/approval 仍部分在 JSON
- 跨群汇总：目前没有统一全局索引

目标：

- 审批、pending、通知全部进 `state.db`，以 DB 状态为准。
- 任务状态、审批状态、消息使用 `task_id`、`message_id`、`trace_id` 关联。
- owner 私聊需要跨群查询时，增加轻量全局控制索引（只存 id、chat、状态、时间），不复制正文。
- 不在 messages DB 中存任务状态。

---

## 9. 当前实现状态

已具备：

- 群/私聊消息归档
- 入站/出站方向
- 引用快照、跨聊天来源
- `reply_to` / `thread` / `mentions` / `addressed_to`
- `at`、`received_at`、`seq`、`trace_id`
- 撤回/删除保留原文
- 机器人回复进入消息时间线
- 跨聊天引用注入 reply/analysis prompt
- `messages/<year>/<qn>.db` 分季
- 季度消息库拆分与跨季度路由
- 消息清理/retention/purge
- legacy `cache/messages.db` 一次性迁移并停止读取
- 不依赖 `message_index` / `message_events`

尚未实现：

- 私聊历史回填
- 跨群任务/审批全局索引
- 跨季度引用远程补链

已实现（2026-12-19 校准）：

- 修正回复 `replaces_message_id`（消息库列 + 修正回复写入）
- 审批/pending 写入每群 `state.db`（`approvals` / `pending_cards` 表）；旧 JSON 首次读取导入，JSON 保留镜像

当前实际路径：

```text
groups/<群>/messages/<year>/qN.db   新消息（按年/季拆分）
groups/<群>/cache/messages.db       旧库文件保留，仅迁移校验，待删除
groups/<群>/cache/state.db          任务、事件、通知、pending_cards、approvals（事实源）
groups/<群>/pending.json            待审批 JSON 镜像（旧数据首次读取导入 state.db）
groups/<群>/approvals/*.json        审批 JSON 镜像（旧数据首次读取导入 state.db）
```

---

## 10. 季度 DB 写入规则

结论：**不做“过季只读”，也不做封存。**

- 季度只由消息 `at` 决定。
- 新消息进入当前季度，回填进入历史季度。
- 季度 DB 默认保持可写。
- 正文不重复写入；撤回/删除只做受控标记更新。
- 只有导出冷备份时才建议文件级只读。
- 不引入季度生命周期状态，不需要 `sealed_at`。

---

## 11. 最优性评估

### 11.1 对当前需求的匹配度

| 维度 | 评分 | 说明 |
|---|---:|---|
| 聊天归属隔离 | 9/10 | 每群/私聊独立 state，符合现有模型 |
| 清理/归档 | 9/10 | 按季度删除，避免单库膨胀 |
| 跨聊天追溯 | 7/10 | 指针 + 快照 + 源聊天，需要扫描/远程补链 |
| 查询复杂度 | 8/10 | 少量季度库扫描成本低，不需要额外索引 |
| 事务一致性 | 8/10 | 状态落在单一季度库；不引入跨库索引 |
| 备份/恢复 | 8/10 | 按聊天、按季度备份清晰 |
| 多群/多租户扩展 | 6/10 | 聊天数量多时文件数和扫描成本上升 |

### 11.2 结论

**对当前“单实例、少量群、强聊天归属、需要清理”的场景，这是接近最优的方案。**

不是所有场景的最优解：

- 如果群数量很多、需要全局全文搜索，单实例单季度 DB 更好。
- 如果需要跨群任务/审批强一致，必须有全局控制库或索引。
- 如果未来季度库非常多，再考虑可重建的派生索引，而不是现在的双写索引。

最终判断：

```text
每聊天独立 state：正确
消息按聊天 + 年季拆 DB：正确
不建 message_index / message_events：当前正确
跨聊天只存指针和快照：正确
任务/审批/通知独立于消息：正确
全局 messages DB：不需要
```

---

## 12. 实施顺序

P0：

1. 完成 legacy `cache/messages.db` 下线
2. ~~修正回复 `replaces_message_id`~~（已完成）
3. ~~审批/pending 迁入 `state.db`~~（已完成，JSON 保留镜像）
4. 跨季度/跨聊天远程补链
5. 私聊历史回填

P1：

6. 任务/审批全局轻量索引
7. 按季度 `VACUUM`
8. 画像来源、版本、可见性
9. 精确 token 预算
10. 真实飞书/OpenCode E2E

P2：

11. 季度 DB 冷归档
12. 全局搜索/管理界面
13. 多账号/多租户隔离

---

## 13. 验收标准

- 同一聊天跨季度仍能查回复链
- 跨聊天引用能找到源消息和源聊天上下文
- 撤回/删除后正文不可见，原文可审计
- 清理后 DB 文件可缩小，不残留正文
- 任务/审批不因消息清理丢失
- 无全局 messages DB
- 无 `message_index` / `message_events`
- 测试覆盖季度路由、跨季度引用、撤回/删除、清理、修正回复

---

## 14. 当前剩余风险

- legacy `cache/messages.db` 文件仍保留，需确认后删除
- `state.db` 仍在 `cache/state.db`
- 跨季度远程补链未实现
- 跨群任务/审批没有全局索引
- 私聊历史回填未做
- 清理后的来源上下文提示未做
- `replaces_message_id` 与 pending/审批迁入 `state.db` 已完成（2026-12-19）

---

## 2026-12-18 实现更新

已落地：

- 轮询分页不丢消息：单轮达到 `maxMessagesPerRun` 或 `maxPages` 截断时保留 `nextCursor`，下一 tick 继续拉取，全部取完后才推进时间游标；飞书分页大小使用 `pageSize`。
- 取消单发送人 20 条/轮的消息丢弃；群摘要关注项不再 slice 截断，全部持久化到 `attention-batches.json`，卡片展示前 20 条并提示剩余数量。
- 在线文档缓存与按问题关键词选章（文档正文 12k 上限内按相关性选段并保留目录）。
- 权限请求/question 事件只处理 session store 中的已知会话，避免接管其它 OpenCode 客户端会话。

仍未实现：

- 私聊历史回填、跨群任务/审批全局索引、跨季度引用远程补链。
- 已完成：`replaces_message_id`、pending/审批迁入 `state.db`（JSON 保留镜像）。
