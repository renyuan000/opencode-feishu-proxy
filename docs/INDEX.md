# 文档索引

Updated: 2026-12-21
Baseline: `9b398a7`（工作区差异见 12 月 21 日复审）
Status: current

本文是仓库文档总入口。文档分为 **Current / Design / History / Audit** 四类；实现状态以代码和测试为准。

## Current：当前行为与使用

| 文档 | 用途 |
|------|------|
| [README.md](../README.md) | 项目定位、安装、最小验收、安全边界 |
| [QUICKSTART.md](QUICKSTART.md) | 从零安装、飞书配置、启动、验证 |
| [FEATURES.md](FEATURES.md) | 完整功能与用户行为清单 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构、会话、上下文、恢复、目录结构、安全边界 |
| [CONFIG.md](CONFIG.md) | 配置字段、模型链、卡片删除策略、并发与超时 |
| [OPS.md](OPS.md) | 运维、session 清理、部署说明 |
| [FAQ.md](FAQ.md) | 常见问题 |

## Design：设计文档

| 文档 | 状态 | 说明 |
|------|------|------|
| [REQUIREMENTS.md](REQUIREMENTS.md) | 需求基线 | 产品目标、状态机、能力矩阵、验收标准 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 当前架构 | 飞书优先的插件专用 Agent Harness 架构 |
| [AUTO-REPLY-DESIGN.md](AUTO-REPLY-DESIGN.md) | 已实现 | 群内自动回复/浅答的触发、安全边界、通知卡与撤回 |
| [FLOW-CARD-PROJECTS.md](FLOW-CARD-PROJECTS.md) | 部分实现 | 私聊流程卡、目录权限与跨项目工作区发现方案 |
| [CONTEXT-ASSEMBLY-DESIGN.md](CONTEXT-ASSEMBLY-DESIGN.md) | 部分实现 | 上下文分层、画像、滚动摘要、预算 |
| [CONTEXT-SEMANTICS-DESIGN.md](CONTEXT-SEMANTICS-DESIGN.md) | 部分实现 | 多人/多话题群聊与私聊的语义分段、事项关联、@/未@ 混合、话题漂移、多任务拆分规范 |
| [MEMORY-DESIGN.md](MEMORY-DESIGN.md) | 设计/部分实现 | 证据、长期记忆、事件单元、会话设计 |
| [MESSAGE-STORAGE-DESIGN.md](MESSAGE-STORAGE-DESIGN.md) | 设计/部分实现 | 消息归档、引用链、跨聊天来源、清理 |
| [FILE-INGESTION-DESIGN.md](FILE-INGESTION-DESIGN.md) | 设计/部分实现 | 文件、图片、PDF、Office 预处理 |
| [OPTIMIZATION-DESIGN.md](OPTIMIZATION-DESIGN.md) | 设计稿 | 可靠性、队列、模型降级、文件处理、卡片提示 |
| [SESSION-ARCHITECTURE-REVIEW.md](SESSION-ARCHITECTURE-REVIEW.md) | 设计评审 | conversation 锚点、worker、子 agent 并发 |
| [I18N-BACKLOG.md](I18N-BACKLOG.md) | 待办 | 多语言外置债务清单 |

## History：历史快照（不代表当前状态）

| 文档 | 说明 |
|------|------|
| [HANDOFF-2026-11-27.md](HANDOFF-2026-11-27.md) | 2026-11-27 交接快照 |
| [BACKLOG.md](BACKLOG.md) | 2026-11-24 计划与决策历史快照 |
| [ARCHITECTURE-AUDIT.md](ARCHITECTURE-AUDIT.md) | 2026-11-23 架构评审快照 |
| [DEV-STORY.md](DEV-STORY.md) | 开发过程记录 |

## Audit：审计与问题跟踪

| 文档 | 说明 |
|------|------|
| [AUDIT-2026-12-21-PLUGIN-REVIEW.md](AUDIT-2026-12-21-PLUGIN-REVIEW.md) | 12 月 21 日复审：表格、群回复、记忆、流程卡的复现与验收清单，附分层记忆方案 |
| [AUDIT-2026-12-18-PLUGIN-REVIEW.md](AUDIT-2026-12-18-PLUGIN-REVIEW.md) | 历史：插件对比与第二轮审核，处理记录见文末 |
| [OPENCODE-REVIEW-2026-12-18.md](OPENCODE-REVIEW-2026-12-18.md) | 历史：首轮审核，OpenCode 复核补充见文末 |
| [PROJECT-AUDIT-2026-12-13.md](PROJECT-AUDIT-2026-12-13.md) | 2026-12-13 项目审计快照（历史基线） |
| [OPEN-ISSUES.md](OPEN-ISSUES.md) | 当前未解决风险、限制与后续工作（以文首 Updated 为准） |

## 文档维护约定

1. Current 文档改行为时必须同步：`FEATURES.md`、`CONFIG.md`、`ARCHITECTURE.md`、`QUICKSTART.md`。
2. Design 文档统一标注：日期、状态、基线、已实现/未实现边界。
3. 历史快照不要放在 Current 导航里；引用时必须注明“历史”。
4. 每份文档文首必须有 `Updated` / `Baseline` / `Status`。
5. 测试数量、commit 基线只在审计文档里写；Current 功能文档不写死测试数。
