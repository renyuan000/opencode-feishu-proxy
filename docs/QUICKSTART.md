# 快速开始

> Updated: 2026-12-21
> Baseline: `d347db8` + 本轮修复
> Status: current


从零安装、配置飞书应用、启动和验证。完整配置项见 [CONFIG.md](CONFIG.md)，能力列表见 [FEATURES.md](FEATURES.md)。

### 环境要求

- Node.js ≥ 20.11（已在 24.x 验证），npm ≥ 10
- OpenCode 1.x，且 `opencode serve --port 19876` 已启动
- 飞书自建应用，已开通所需权限与长连接事件。扫码创建时表格默认只读；可选写入权限与协作者要求见 [CONFIG.md](CONFIG.md)。
- Git（开发执行需要）
- WSL2 下无需入站端口；机器人只主动连飞书和 localhost OpenCode

启用记忆后，可在机器人私聊发送 `/记忆` 查看决策和截止日期。要置顶某条，请复制当前编号并发送 `/记忆 置顶 <编号>`；撤销用 `/记忆 取消置顶 <编号>`。

### 1. 安装

未发布到 npm registry；在线安装走 GitHub，不要用 `npm install -g opencode-atme-proxy`（会 404）。

临时试用，不装到全局：

```bash
npm exec --yes --package=github:renyuan000/opencode-feishu-proxy atme-proxy -- version
```

把 `version` 换成 `setup`、`agents`、`doctor` 即可。

全局安装（推荐）：

```bash
npm install -g github:renyuan000/opencode-feishu-proxy
```

安装后一键初始化（配置 + agent + 群同步 + 检查）：

```bash
atme-proxy init
# 或临时试用：npm exec --yes --package=github:renyuan000/opencode-feishu-proxy atme-proxy -- init
```

`init` 会复用已有配置；要重跑向导加 `--force`。

或安装到本地项目：

```bash
npm install github:renyuan000/opencode-feishu-proxy
npx atme-proxy version
```

安装脚本说明：

- 仓库已带预构建 `dist/`，`prepare` 找不到 `tsc` 或构建失败时会直接使用 `dist`，不会因缺开发依赖失败。
- npm 11 仍可能提示 `install-scripts ... allowScripts`；这是安全提示，不是错误。
- `npm exec` 的安装目录是缓存，可能被清理；**长期运行/配置 systemd 请用全局安装或 clone**，不要把 systemd 指向 `_npx` 路径。
- `deploy/systemd/*.service` 是示例；`install.sh` 会按当前环境重新生成 unit。
- 如果公司 npm 策略禁止 `prepare`，直接克隆安装：

```bash
git clone https://github.com/renyuan000/opencode-feishu-proxy.git
cd opencode-feishu-proxy
npm ci
npm run build
npm link
```

手动构建（一般不需要）：

```bash
git clone https://github.com/renyuan000/opencode-feishu-proxy.git
cd opencode-feishu-proxy
npm ci
npm run build
npm link          # 可选，让 atme-proxy 进入 PATH
```

安装 agent 定义（子会话需要）：

```bash
atme-proxy agents
# 或 npx atme-proxy agents
```

这会把 `atme-analyst.md`、`atme-executor.md`、`atme-reviewer.md` 复制到 `~/.config/opencode/agents/`。

`node_modules/`、`dist/`、`.env`、`*.tgz` 已在 `.gitignore` 中，不会提交。

## 启动与验证

### 启动

独立守护进程（推荐）：

```bash
npm start
```

后台运行示例：

```bash
nohup npm start >> ~/.local/state/opencode-atme-proxy/daemon.log 2>&1 &
```

### 3.1 开机自启（WSL2 + systemd）

WSL2 已启用 systemd 时，用仓库自带安装脚本：

```bash
sudo bash deploy/systemd/install.sh
```

脚本会按当前环境**生成**两个 unit，而不是复制固定路径；`deploy/systemd/*.service` 仅作示例。长期服务请用全局安装或 clone，不要用 `npm exec` 的临时缓存路径。

- `opencode-serve.service`：`opencode serve --port 19876`
- `atme-proxy.service`：`node <repo>/dist/cli.js start`，依赖前者

默认使用 `sudo` 前的用户、当前仓库路径、当前 `node`/`opencode`；需要覆盖时：

```bash
sudo ATME_SERVICE_USER=myuser ATME_REPO_DIR=/path/to/repo \
  ATME_NODE_BIN=/path/to/node ATME_OPENCODE_BIN=/path/to/opencode \
  bash deploy/systemd/install.sh
```

`atme-proxy init` / `setup` 结束时会提示这条自启命令。服务读取该用户的默认配置（`~/.config/opencode-atme-proxy/config.json`），所以请用运行机器人服务的同一用户执行 init/setup。

日志用 journald：

```bash
journalctl -u opencode-serve -f
journalctl -u atme-proxy -f
```

如果 WSL 没启用 systemd，先在 `/etc/wsl.conf` 加：

```ini
[boot]
systemd=true
```

然后在 Windows PowerShell 执行 `wsl --shutdown`，重开 WSL。

Windows 登录时自动拉起 WSL：任务计划程序 → 创建任务 → 触发器“登录时” → 操作 `C:\Windows\System32\wsl.exe`，参数：

```text
-d <发行版名> -u root --exec /bin/true
```

发行版名用 `wsl.exe -l -v` 查看。安装脚本会按当前用户、仓库路径和可执行文件位置生成 unit；换环境时重新运行脚本或用上面的 `ATME_*` 变量覆盖。

开发模式：

```bash
npm run dev
```

OpenCode 插件模式：

```bash
npm run build
```

在 `~/.config/opencode/opencode.json` 中加入绝对路径（需先 `npm run build`）：

```json
{
  "plugin": ["/absolute/path/to/opencode-atme-proxy"]
}
```

然后重启 `opencode serve`。插件与独立进程共用 `instance.lock`，同一时间只能启动一个。

> 插件模式尚未在真实 OpenCode 1.19.x 上验证。如果本地目录未被识别，可先用 `npm link` 或发布为包；独立守护进程模式已验证可编译、可测试。

### 4. 验证

先跑本地模拟（无需飞书凭据）：

```bash
npm run demo
```

再跑真实飞书最小流程：

```bash
npm run probe      # 只拉历史消息并打印，不回复
npm run check      # typecheck + 全部测试
```

完整步骤见 `docs/DEMO.md`。

启动成功的日志应包含：

```text
runtime started
project resolved
websocket ready
```

最小链路验收：

1. 群里 @机器人：应收到机器人引用回复。
2. 群里 @我：应收到私聊审批卡。
3. 点「代答」：群里出现带「（助手代答）」的引用回复。
4. 非 @ 相关消息：只收到私聊汇总，群里无动静。
