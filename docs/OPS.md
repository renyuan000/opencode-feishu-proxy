# 运维与 Session 清理

> Updated: 2026-12-18
> Baseline: `665f9a3`
> Status: current


### 真实 E2E 冒烟（只读）

连接真实飞书 + OpenCode 做只读验收，不发送任何消息：

```bash
npm run e2e:smoke --silent
```

输出结构化 JSON：`ok`、`checks`（配置/凭据/权限/owner/群/模型/项目）和 `groups`（每个群的近 5 分钟历史拉取结果）。任一失败返回非零退出码。

> 依赖真实凭据，不随常规 CI 自动运行；用于发版前的本地固定验收。
> 需要远程门禁时，在 GitHub 仓库 Secrets 配置 `ATME_CONFIG_JSON`（完整 config.json）、`FEISHU_APP_SECRET`（及可选 `ATME_OPENCODE_PASSWORD`），然后在 Actions 手动触发 `E2E Smoke (read-only)` 工作流（`.github/workflows/e2e-smoke.yml`）。
> 插件模式 smoke：
> - 结构检查（CI 使用）：`npm run plugin:smoke`，校验 `dist/index.js` 插件导出（`id=atme-proxy` + `server()`）。
> - 真实加载：`npm run plugin:smoke -- --live --config <config.json>`，以 plugin 方式启动真实配置、等待 `instance.lock` 出现，再 dispose 并确认锁释放；结合 `docs/QUICKSTART` 的私聊 `/状态`、`/模型` 验证。
>
> E2E 与 SSE 验证：
> - 本地固定门禁：`npm run e2e:execution`（真实临时 git 仓 + worktree + 测试命令 + diff 校验，CI 已执行）。
> - 真实 OpenCode SSE 回放/探针：`npm run probe:events -- --seconds 10 --out /tmp/events.jsonl`，只读订阅事件并输出事件类型、payload 字段与 JSONL 样本；可用于核对真实 `message.part.*`/`session.next.*`/`permission.*` 字段。
> - 真实飞书 + OpenCode 只读冒烟：`npm run e2e:smoke`（手动 workflow）。

### Session 清理脚本

仓库提供 `scripts/session-cleanup.mjs`。先做只读审计，确认哪些 session 空闲或异常：

```bash
# 只读审计 session store 与 task_links/task_runs 引用关系
node scripts/session-stale-audit.mjs \
  --state-dir /root/.local/state/opencode-atme-proxy \
  --days 7
```

`stale-review` 只是候选，active 未知时会明确标出；不会删除、不会归档。


```bash
node scripts/session-cleanup.mjs audit \
  --directory /mnt/d/Work/source/go-projects/net-inspect/npb-transform.git \
  --all
```

`audit` 只列清单，不写计划、不删除、不归档；加 `--json` 输出 JSON。需要生成删除计划时：

```bash
node scripts/session-cleanup.mjs plan \
  --directory /mnt/d/Work/source/go-projects/net-inspect/npb-transform.git \
  --min-age-minutes 60

node scripts/session-cleanup.mjs apply \
  --plan-file /tmp/opencode/atme-session-cleanup-plan.json
```

只有 `apply --yes` 才会真正删除；删除前会重新检查 session 标题、消息数、更新时间，并保护同标题最新持久 session。默认不会列出持久角色 session；如需把旧的非当前 `atme:chat` 等空 session 纳入候选，使用 `--include-old-protected`，仍会保护同标题最新 session。
交互模式：

```bash
node scripts/session-cleanup.mjs interactive \
  --directory /mnt/d/Work/source/go-projects/net-inspect/npb-transform.git \
  --all
```

操作：`↑/↓` 选择，`Enter` 打开详情/确认，`y` 或再次 `Enter` 删除候选，`Esc`/`n` 返回列表，`q`/`Ctrl+C` 退出。非候选 session 只能查看，不能从交互界面删除。列表包含标题、条数、字节数、首条 20 字和后续 user 20 字。

## 会话阻塞排查

- 私聊/群回复长时间 `job timed out after ...` 且 `opencode.log` 没有新的 `loop session.id=`：先查该 worker session 是否停在待处理权限（`opencode.log` 的 `asking id=... permission=...`）。
- 当前版本每 60 秒运行 watchdog：检查 OpenCode `healthCheck`、`/session/status`、pending 权限/问题；无在途 prompt 但 `busy/retry` 超过 60 秒（或单次 prompt 超过硬上限）的持久会话会自动 abort+归档+重置映射，并私聊通知 owner（10 分钟冷却）；服务不可用/恢复也会主动通知（15 分钟冷却）。
- prompt 超时后也会自动 abort 并重置持久 worker 会话映射；权限/问题请求 15 分钟未响应会自动拒绝并通知。历史卡死会话仍可手动解除：
  `curl --noproxy '*' -X POST http://127.0.0.1:19876/session/<sessionId>/abort`
- 排查时注意本机 shell 可能设置了 `HTTP_PROXY`，访问本地 OpenCode 需 `--noproxy '*'`。

## 自动清理与预算

- `execution-budget.json`：按天记录 `maxExecutionsPerDay` 已用次数，跨天自动归零。
- `token-budget.json`：按天记录各链路 token 用量，达到 `budget.maxTokensPerDay` 后拒绝新模型调用并告警一次。
- `owner-digest.json`：持久化不确定关注项与未送达的群摘要卡片，每分钟 sweep 重试发送（24h 过期）。
- PR 交付依赖本机 `gh` CLI 已登录并具备仓库权限；未安装/未登录时按钮会返回明确错误且任务保持在待交付状态。
- `policy.worktreeTtlDays`（默认 30）：每分钟 sweep 清理终态/归档任务中 clean 且已合并的 worktree；dirty、未合并、待交付分支保留。
- 启动时对账 session 映射（`session.get` 不存在则删除）；child session 按 `archiveAfterDays`/`deleteAfterDays` 归档/删除。

## 日志轮转

- 内置按大小轮转：默认单文件 20MB、最多保留 5 份（`proxy.log.1`…`proxy.log.5`），超过阈值自动滚动，不影响 `atme-proxy logs -f`。
