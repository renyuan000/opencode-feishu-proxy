# 运维与 Session 清理

> Updated: 2026-12-16
> Baseline: `0e655a1`
> Status: current


### 真实 E2E 冒烟（只读）

连接真实飞书 + OpenCode 做只读验收，不发送任何消息：

```bash
npm run e2e:smoke --silent
```

输出结构化 JSON：`ok`、`checks`（配置/凭据/权限/owner/群/模型/项目）和 `groups`（每个群的近 5 分钟历史拉取结果）。任一失败返回非零退出码。

> 依赖真实凭据，不入 CI；用于发版前的本地固定验收。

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
