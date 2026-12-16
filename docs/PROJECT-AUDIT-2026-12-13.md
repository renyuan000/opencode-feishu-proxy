# opencode-atme-proxy 审计与未完成事项

> Updated: 2026-12-13
> Baseline: see document body / commit history
> Status: history
> Note: 历史审计快照，当前基线请以最新审计和 docs/INDEX.md 为准。


> 日期：2026-12-13
> 基线：`bd6c5a0 fix: use free model for group scans and harden cards`
> 工作区：还有超时、模型 enabled、回放脚本等待提交改动。
> 验证：typecheck pass，测试 260/260，build pass，atme-proxy active。
> 说明：本文是当前审计快照，不替代代码和测试。

---

## 1. 当前状态

已提交：

```text
bd6c5a0 fix: use free model for group scans and harden cards
```

关键行为：

- @我/@机器人：`filterModel` 链，当前 `free -> opencode-go -> big-model`
- 非 @ 群扫描：`scanModel` 链，当前 `free -> opencode-go -> big-model`
- `ultra-fast` 已作为可配置 fallback，实际 `enabled=false`。
- 超时：primary 35s，final 70s，scan job 160s；模型层支持 `enabled:false`。
- 候选卡、审批卡、任务提醒卡被撤回时，按卡片消息 ID 归档任务并删除 pending。
- 任务提醒卡写入 `task_notifications`，支持按 `cardMessageId` 反查。
- 交互卡片补 `update_multi: true`，卡片回调兼容扁平/嵌套结构，回调异常返回错误 toast。
- `cards.deleteAfterAction` 默认让候选/attention/filter/reminder 卡操作后撤回消失；自动删卡不会触发任务归档。
- 文件门控已改为：先 12k 预览/目录/质量分 + 上下文；有疑问再看便宜模型；`read` 才提取全文。

已知边界：

- 飞书只有 `im.message.recalled_v1`（撤回）事件。
- 用户在客户端“本地删除”卡片不一定发事件；服务端无法可靠感知。
- 真实飞书点卡、真实 OpenCode E2E 尚未在当前基线重新验证。

---

## 2. 历史记录与全局记录

### 项目记忆

`.opencode/MEMORY.md` 与 `.opencode/memory/` 是本地未跟踪文件。

最新项目状态记忆停在 2026-12-01：

- 记录 HEAD `8b931ec`
- 记录测试 `232/232`
- 当前 HEAD `bd6c5a0`
- 当前测试 `260/260`

结论：项目记忆已过期，不能当当前事实；需要后续更新。

### 全局记忆

`/root/.config/opencode/MEMORY.md` 主要是跨项目索引，缺少本项目当前状态条目。
`AGENT_LEARNINGS.md` 的通用纪律仍有效，但与当前实现无关。

### 文档状态

- `docs/BACKLOG.md` 是 2026-11-24 旧快照，多个 P0/P1 状态已过期。
- `docs/OPEN-ISSUES.md` 更新到 2026-12-08，但已落后于 2026-12-13 代码。
- `docs/OPEN-ISSUES.md` 存在矛盾：
  - `:29-32` 说 final filter session 超时后保留。
  - `:163-166` 说 final filter session 超时后丢弃。
  - 代码 `src/core/runtime.ts:5513` 实际为 `discardOnTimeout=false`，且 `src/core/opencode-llm.ts` 未使用该参数。
- `docs/ARCHITECTURE.md` 的未完成列表部分已过时；真实 M0 历史做过，但最新基线未完整回归。
- `docs/HANDOFF-2026-11-27.md` 是历史快照，不应作为当前实现状态。

---

## 3. 未完成事项

### P0：真实闭环与信任

| 事项 | 当前状态 | 风险 |
|------|----------|------|
| 真实飞书卡片点击验证 | 未验证 | 按钮置灰、返回审批、取消草稿、删除/撤回候选卡都只有单测 |
| 真实 OpenCode E2E | 未验证 | 审批 → 执行 → 测试 → diff 全链路未在当前基线跑通 |
| push / PR / merge 二次审批 | 未实现 | 不能安全交付代码 |
| 群内结果回写 | 未实现，默认关闭 | 任务结果只能私聊查看 |
| 任务分析 late result / 原 session 继续 | 未完成 | 超时后可能重复分析、重复注入、无法续跑 |
| 旧任务清理 | 未完成 | 旧 `needs_info/group_scan` 可能继续提醒 |
| 旧 OpenCode session 清理 | 未完成 | session 膨胀，排查困难 |

### P1：上下文与文档

| 事项 | 当前状态 | 风险 |
|------|----------|------|
| 跨聊天来源元数据 | 部分 | prompt 多数只有 chatId + 文本，缺 messageId/time/link |
| 跨聊天隐私门控 | 未实现 | 文档说默认 owner-only，代码未强制 |
| 文档 map-reduce 摘要 | 未完成 | 大文档仍可能只覆盖部分章节 |
| 文件页级/扫描件 | 未完整实现 | 预览门控已有；PDF 页级、扫描页 OCR/视觉兜底仍待做 |
| 无目录大文档选章 | 未完成 | 只能按预算截取，相关性不足 |
| 扫描件 OCR/视觉兜底 | 未完成 | 低文本 PDF 可能分析不可靠 |
| 事件单元持久化 | 未完成 | 私聊多话题、跨群 block 仍可能串台 |
| 私聊多 anchor | 未完成 | 单个 DM anchor 可能误绑定旧话题 |
| 方向自动跟踪 | 部分 | 缺持续分析、衰减、证据、冲突处理 |
| i18n | 未完成 | 中英文硬编码继续累积 |

### P1：可靠性与运维

| 事项 | 当前状态 | 风险 |
|------|----------|------|
| 筛选超时/降级 | 部分 | free/paid/final 仍可能超时；final circuit 和 compact 可能掩盖质量下降 |
| LLM 连接/质量持续检测 | 被动统计已实现 | 真实请求记录 success/timeout/error/耗时/token，写入 `model-health.json`；无主动探活 |
| 模型健康动态管理 | 未实现 | 有被动指标，但不会按质量/延迟自动排序、降级或恢复；需先定义质量标签和阈值 |
| token 硬预算 | 部分 | 筛选有统计；回复/分析/摘要未完整计入；每日执行次数未强制 |
| 飞书 429 退避 | 部分 | 发送限流有，入站退避不完整 |
| 多审批人/超时重发 | 未完成 | 审批超时只能重新发起或手动处理 |
| worktree 清理 | 未接入定时任务 | 执行后目录可能累积 |
| 插件模式验证 | 未完成 | OpenCode 1.19.x 真实加载未验证 |
| CI / Mock 飞书 | 未完成 | 目前主要靠单测，无真实集成门禁 |
| 日志轮转 | 未完成 | 长期运行日志会增长 |

### P2：结构

- `src/core/runtime.ts` 约 5k 行，后续继续堆逻辑会难维护。
- 不建议无边界硬拆 mention/scan 热路径；先定 session/OpenCode/project 边界。
- 多平台、persona、Web 审批、多账号属于后续目标，不应阻塞当前闭环。

---

## 4. 不合理 / 容易误导的点

1. **final filter session 文档自相矛盾**
   - 一处说保留，一处说丢弃。
   - `discardOnTimeout` 目前基本是死配置。
   - 应统一代码和文档，删除无效说明。

2. **“删除卡片自动停止提醒”受飞书事件限制**
   - 撤回事件可处理。
   - 本地删除无可靠事件。
   - 不能对用户承诺“任何删除都自动停提醒”。

3. **状态源太多**
   - `tasks`
   - `pending`
   - `task_links`
   - `task_notifications`
   - `candidateMessageId` / `approvalMessageId`
   - 卡片删除、任务归档、恢复、purge 都跨多源，容易漏清理。

4. **跨聊天隐私文档超前于实现**
   - 文档写“默认只对 owner 可见”。
   - 代码没有统一门控。

5. **filter final health circuit + compact context 可能掩盖故障**
   - 系统看起来恢复，实际模型质量下降或错误被藏住。
   - 需要重新评估是否默认启用。

6. **旧 BACKLOG / OPEN-ISSUES / MEMORY 混用当前态**
   - 容易让后续开发按旧状态做决策。
   - 应标历史快照或更新到当前基线。

---

## 5. 体验影响排序

### 非常影响体验（优先修）

1. 真实飞书卡片回调：按钮置灰、返回审批、取消草稿、删除卡片。
2. 真实 OpenCode 审批 → 执行闭环；否则“能分析但不能交付”。
3. 任务分析超时后的 late result / resume；直接影响是否重复、卡死、重复注入。
4. 旧任务/旧 session 继续提醒或占资源。
5. 筛选超时/无响应；free 无余额时的降级体验。
6. LLM/provider 连接抖动没有持续探活；只有真正失败后才被动降级。

### 值得修（中高）

6. 跨聊天来源元数据：群、消息 ID、时间、链接。
7. 卡片删除后的 pending 清理和 TTL 兜底。
8. 文档大文件 map-reduce / 扫描件 OCR。
9. token/执行预算、429、worktree 清理。
10. 多审批人、审批超时重发。

### 可延后（低）

- i18n 全量外置。
- runtime.ts 大重构。
- 多平台适配。
- persona / AgentSoul。
- 事件单元强制持久化。
- 精确定价/成本面板。

---

## 6. 建议修复顺序

1. 真实飞书卡片 + OpenCode E2E。
2. 任务分析 late result / resume。
3. 卡片删除与旧任务/旧 session 清理。
4. 筛选链超时和 final circuit/compact 复审。
5. 跨聊天来源元数据 + owner-only 门控。
6. 文档 map-reduce / OCR。
7. 预算、429、CI、worktree、日志轮转。
8. 文档和项目记忆同步到当前基线。

---

## 7. 结论

当前代码不是“功能没做”，而是：

- 单测覆盖不差。
- 真实交付链和真实卡片体验还没完全验收。
- 文档/记忆比代码落后。
- 最影响体验的是卡片、任务续跑、筛选超时、旧任务提醒，不是 runtime 拆分。
