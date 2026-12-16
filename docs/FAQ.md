# 常见问题

> Updated: 2026-12-16
> Baseline: `0e655a1`
> Status: current


| 现象                           | 排查                                                |
|--------------------------------|-----------------------------------------------------|
| `Feishu app secret is missing` | `.env` 或 `FEISHU_APP_SECRET` 未设置                |
| `Invalid config`               | 字段缺失/类型错误；按报错路径修                      |
| `no active project resolved`   | 配置 `project.worktree` 或 `project.allowlist`      |
| `another instance is running`  | 已有进程；先停掉或删陈旧 `instance.lock`             |
| `queue is full`                | 突发消息过多；提高 `concurrency.maxQueue` 或降低并发 |
| 429 / 限流                     | 降低 `rateLimit.sendPerSecond`，检查多实例           |
| 卡片按钮无响应                 | 检查 `card.action.trigger` 事件与回调时限           |
| OpenCode 不可用                | 确认 `opencode serve` 与 `opencode.baseUrl`         |
