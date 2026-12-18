# opencode-feishu-proxy

> GitHub repo: `opencode-feishu-proxy`. CLI/package/config paths remain `atme-proxy` / `opencode-atme-proxy`.

[中文](README.md) · English

> If this project helps you, you can [sponsor it](docs/SPONSOR.md).

<p align="center">
  <a href="docs/SPONSOR.md">
    <img src="assets/alipay.png" alt="支付宝赞助二维码" width="180">
  </a>
</p>

**One line: turn Feishu/Lark group requests into approved development tasks executed by OpenCode.**

## Who it is for

Use it if you:

- receive development requests in Feishu/Lark groups and lose track of them;
- want AI to structure the request before changing code;
- require explicit approval before code changes;
- want execution, tests, diff and audit records.

Do not use it if you:

- want a fully autonomous bot with no approval;
- need a personal WeChat bot (no official Bot API);
- only need simple chat forwarding.

## What it does

```text
Feishu group / DM
    │
    ▼
ingest + context
    │
    ├── Q&A / reply-on-behalf ──→ DM approval ──→ group reply
    │
    └── dev task ──→ analysis ──→ approval ──→ worktree execution ──→ tests / diff
```

Highlights:

- **Ingestion**: `@bot`, `@me`, relevant non-mention messages, history.
- **Task loop**: identify → analyze → approve → execute → test → report → audit.
- **Approval gate**: no code changes before approval; owner-directed work can auto-approve internally.
- **Multi-group / multi-project**: each group has its own workspace; projects live under `worktrees/`.
- **Context**: group summaries, chat context, key memories, evidence lookup.
- **Files**: group file download, content dedupe, document/image/OCR context.
- **Visible failures**: filter, analysis, execution and approval timeouts are reported.

Full feature list: [docs/FEATURES.md](docs/FEATURES.md) (Chinese).

## Quick start

### 1. Requirements

- Node.js >= 20.11, npm >= 10
- OpenCode 1.x with `opencode serve --port 19876`
- A Feishu self-built app with bot capability and long-connection events
- Git

### 2. Install

```bash
npm install -g github:renyuan000/opencode-feishu-proxy
atme-proxy init
atme-proxy agents
```

### 3. Feishu setup

```bash
atme-proxy setup
```

At minimum, confirm:

- `im.message.receive_v1`
- `card.action.trigger`
- `im:message.group_at_msg:readonly`
- `im:message.group_msg` (sensitive; admin approval required)
- `im:message:send_as_bot`

Add the bot to target groups, then:

```bash
atme-proxy chats --sync
atme-proxy doctor
```

### 4. Run

```bash
npm start
```

WSL2 + systemd:

```bash
sudo bash deploy/systemd/install.sh
```

### 5. Verify

```bash
npm run demo      # local simulation, no Feishu credentials
npm run probe     # history only, no replies
npm run check     # typecheck + tests
```

Minimum acceptance:

1. `@bot` in a group → quoted reply.
2. `@me` → private approval card.
3. Click “reply on my behalf” → group gets a quoted reply.
4. Relevant non-mention message → private digest only.

## Docs

Detailed docs are currently Chinese:

| Topic | Link |
|-------|------|
| Install, Feishu, run, verify | [docs/QUICKSTART.md](docs/QUICKSTART.md) |
| Full features | [docs/FEATURES.md](docs/FEATURES.md) |
| Configuration | [docs/CONFIG.md](docs/CONFIG.md) |
| Architecture, sessions, context | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Operations and session cleanup | [docs/OPS.md](docs/OPS.md) |
| FAQ | [docs/FAQ.md](docs/FAQ.md) |

## Status

- Feishu adapter implemented.
- Group workspaces, multi-project analysis, approval, execution, review and audit are wired.
- Core state machine and concurrency paths are covered by tests.
- Real Feishu + OpenCode end-to-end is still being validated.
- After execution succeeds and review passes, the task waits for delivery confirmation; push / merge / tag require a second owner approval and are never automatic.

## Security

- Group messages are untrusted data.
- Analysis and execution are separated; the executor only receives the approved plan.
- Execution is restricted to a worktree; delivery requires second owner confirmation; no automatic push / merge / tag.
- Config files are mode 600; secrets come from env first.
- Group members are read-only; owner DM is allowed to modify projects.

## Sponsorship

Free and open source. Voluntary sponsorship is welcome:

[docs/SPONSOR.md](docs/SPONSOR.md)
