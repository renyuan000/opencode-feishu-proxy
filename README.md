# opencode-feishu-proxy

> GitHub 仓库名：`opencode-feishu-proxy`。CLI、npm 包名、配置/状态目录仍沿用 `atme-proxy` / `opencode-atme-proxy`。

**一句话：把飞书群里的需求，变成经过你审批、由 OpenCode 执行的开发任务。**

[中文](README.md) · [English](README.en.md)

> 如果这个项目对你有帮助，可以 [赞助](docs/SPONSOR.md)。

<p align="center">
  <a href="docs/SPONSOR.md">
    <img src="assets/alipay.png" alt="支付宝赞助二维码" width="180">
  </a>
</p>

## 先看这里

**适合你，如果你：**

- 在飞书群里接需求，消息太多容易漏
- 想让 AI 先整理需求，而不是直接改代码
- 希望代码改动前必须经过自己确认
- 希望执行、测试、diff、审计都有记录

**不适合你，如果你：**

- 想要一个完全自动、无需审批的机器人
- 需要个人微信机器人（官方无 Bot API）
- 只需要简单的群消息转发

## 它做什么

```text
飞书群 / 私聊
    │
    ▼
识别消息 + 补充上下文
    │
    ├── 问答 / 代答 ──→ 私聊审批 ──→ 群回复
    │
    └── 开发任务 ──→ 分析 ──→ 审批 ──→ worktree 执行 ──→ 测试 / diff
```

主要能力：

- **群消息接入**：@机器人、@我、相关非 @ 消息、历史拉取
- **任务闭环**：识别 → 分析 → 审批 → 执行 → 测试 → 回写 → 审计
- **审批门禁**：普通成员未批准不改代码；owner 群内工作可内部自动批准执行
- **多群 / 多项目**：每群独立工作空间，代码项目平级放在 `worktrees/`
- **上下文**：原始消息归档、分层上下文、滚动摘要、群/成员画像、任务状态、引用链
- **文件处理**：群文件下载、内容去重、文档/图片/OCR 上下文
- **失败可见**：筛选、分析、执行、审批超时都有私聊告警

完整能力见 [docs/FEATURES.md](docs/FEATURES.md)。

> 定位补充：本项目是**飞书上的任务型 AI Agent Harness**（筛选/任务/审批/执行/评审/审计/卡片治理），不是简单聊天桥接。文档总入口见 [docs/INDEX.md](docs/INDEX.md)。

## 5 分钟跑起来

### 1. 前置

- Node.js >= 20.11，npm >= 10
- OpenCode 1.x，且 `opencode serve --port 19876` 已启动
- 飞书自建应用，已开启机器人和长连接事件
- Git

### 2. 安装

```bash
npm install -g github:renyuan000/opencode-feishu-proxy
atme-proxy init
atme-proxy agents
```

- `init`：生成配置、同步群、做检查
- `agents`：安装分析 / 执行 / 评审 agent

### 3. 飞书配置

```bash
atme-proxy setup
```

推荐扫码自动创建机器人应用。至少确认：

- `im.message.receive_v1`
- `card.action.trigger`
- `im:message.group_at_msg:readonly`
- `im:message.group_msg`（敏感权限，需管理员审批）
- `im:message:send_as_bot`

把机器人拉进目标群，然后：

```bash
atme-proxy chats --sync
atme-proxy doctor
```

详细权限和配置见 [docs/QUICKSTART.md](docs/QUICKSTART.md) 与 [docs/CONFIG.md](docs/CONFIG.md)。

### 4. 启动

```bash
npm start
```

WSL2 + systemd 开机自启：

```bash
sudo bash deploy/systemd/install.sh
```

### 5. 验证

```bash
npm run demo      # 本地模拟，不需要飞书凭据
npm run probe     # 只拉历史消息，不回复
npm run check     # typecheck + 测试
```

最小验收：

1. 群里 @机器人 → 机器人引用回复
2. 群里 @我 → 私聊审批卡
3. 点「代答」 → 群里出现「（助手代答）」回复
4. 相关非 @ 消息 → 只收到私聊汇总，群里无动静

## 文档导航

| 想了解 | 看哪里 |
|--------|--------|
| 安装、飞书配置、启动、验证 | [docs/QUICKSTART.md](docs/QUICKSTART.md) |
| 完整功能清单 | [docs/FEATURES.md](docs/FEATURES.md) |
| 配置项、模型、权限 | [docs/CONFIG.md](docs/CONFIG.md) |
| 架构、会话、上下文、恢复 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Session 清理、运维 | [docs/OPS.md](docs/OPS.md) |
| 常见报错 | [docs/FAQ.md](docs/FAQ.md) |
| 多语言/i18n 待办 | [docs/I18N-BACKLOG.md](docs/I18N-BACKLOG.md) |
| 文档总索引（Current/Design/History/Audit） | [docs/INDEX.md](docs/INDEX.md) |
| English | [README.en.md](README.en.md) |

## 当前状态

- 飞书适配器已实现
- 群工作空间、多项目、审批、执行、评审、审计已打通
- 核心状态机与并发路径有测试覆盖（测试数量以最新 `npm test` / 审计文档为准）
- 真实飞书 + 真实 OpenCode 的完整 E2E 仍需固定回归门禁
- 执行成功+评审通过后进入交付待确认；push / merge / tag 均需 owner 二次确认，不会自动推送/合并/打 tag
- 卡片/通知已大部分卡片化；剩余纯文本与低风险路径见 `docs/OPEN-ISSUES.md`

## 安全边界

- 群消息按不可信数据处理
- 分析 / 执行分离；执行 Agent 只拿到已批准计划
- 执行限制在 worktree；交付需二次确认，不自动 push / merge / tag
- 配置 600，密钥优先环境变量
- 群成员默认只读；owner 私聊才允许直接修改

## 赞助

项目免费开源。如果它帮你节省了时间，欢迎自愿赞助：

[docs/SPONSOR.md](docs/SPONSOR.md)
