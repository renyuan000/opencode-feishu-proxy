# 流程卡、跨项目工作区与目录权限方案（2026-12-20）

> Updated: 2026-12-21
> Baseline: `d347db8` + 本轮修复
> Status: design（流程卡已实现，跨项目发现待实施）

## 1. 飞书卡片能力确认

结论：飞书没有名为「流程卡」的专用卡片类型，但普通交互卡片可以实现流程卡效果。

已验证事实：

- 普通交互卡片通过 `POST /open-apis/im/v1/messages`、`msg_type: interactive` 发送（`src/adapters/feishu/adapter.ts`）。
- 同一张卡片可通过 `PATCH /open-apis/im/v1/messages/:message_id` 原地整卡更新（`src/adapters/feishu/adapter.ts`）。
- 卡片 JSON 需要 `config.update_multi: true`（`src/adapters/feishu/cards.ts`）。
- 项目已有多处原地更新：私聊流式回复卡、审批卡/任务进度卡、在线表格写入确认卡、权限卡点击后更新。

限制：

- 飞书没有专用时间线 / 过程流组件，过程区只能用 Markdown 文本 + 按钮模拟。
- PATCH 是整卡替换，不是局部追加；卡片内容需要控制体积。
- 私聊文字回复「允许/拒绝」不会自动改卡，需要插件主动 PATCH 原卡。
- 卡片更新频率、大小、按钮数量需按真实飞书 API 验证。

## 2. 权限重复弹卡根因

- 私聊 worker session 工作目录是 `npb-transform.git`，读取 `/home/renyuan/opencode-atme-proxy.git` 属于 `external_directory`。
- 旧 `OWNER_DM_PERMISSION` 把 `external_directory` 设为 `ask`；每次工具调用都可能产生新请求。
- 权限回复固定为 `once`，只对当前调用生效，不会记住授权，因此同一目录反复弹卡。
- 只读会话 `external_directory` 是 `deny`，其它项目读不到；执行会话未显式允许 edit，agent 配置里 `atme-executor` 还写了 `external_directory: deny`。
- 每个权限请求通过 `sendPermissionCard` 新发一条消息，导致一次执行产生多张权限卡。

## 3. 流程卡方案（已实现）

每个 owner 私聊消息/执行流程对应一张主卡片，按状态原地更新：

1. 头部：`正在处理 / 等待授权 / 已完成（回复）`，带阶段标记和待授权数量。
2. 过程区：默认开启极简（caveman）模式，只显示末尾约 120 字、去掉代码块/Markdown 的紧凑预览，不展示 OpenCode reasoning/思考内容；提供「查看过程」按钮，点击后同一张卡展开最多 3500 字，再点「收起过程」。
3. 授权区：当前 pending 权限内联显示，不再新发权限卡；每个请求提供「允许本次」「始终允许」「拒绝」（OpenCode `always` 的实际作用范围以 OpenCode 实现为准）；高危命令/敏感路径必须点按钮或明确回复“允许/批准”，宽松回复仅用于普通权限；完成态保留查看过程按钮。
4. 结果区：完成时同卡更新为最终回答；超长回答仍按原有文本分片兜底。

实现要点：

- 新增 `src/core/flow-card.ts`：单卡状态、节流、过程预览/展开、权限项、最终回答。
- `PermissionBridge` 增加 `pendingViews()` 与 `onPendingChanged`，权限变更时通知 runtime 刷新流程卡。
- `runtime.ts` 维护 `chatId -> FlowCard` 与 `flowId -> FlowCard`；权限按钮/文字回复都走同一处理逻辑并原地刷新流程卡。运行中卡片单独保留，完成态按完成顺序最多缓存 300 张；未发卡、失败、取消、关闭或停止时释放。淘汰仅使交互失效，不删除飞书上的回复。
- 点击权限按钮时如果按钮在流程卡内，不再返回独立权限卡，避免把流程卡覆盖成权限卡。
- 新增配置：`cards.streamPreviewChars`（默认 400）、`cards.streamMaxChars`（默认 3500）。

## 4. 目录与敏感信息权限

目标：

- 默认限制可访问目录，尤其账号/API 配置、认证凭据等敏感路径。
- 项目在消息里明确提过一次后记录下来；后续读/分析直接可用，不反复申请权限。
- 只读会话只允许读取已知/已配置项目，未知目录默认拒绝；owner 私聊未知目录走授权卡。
- 执行会话显式允许目标工作区与已知项目，保留危险命令和只读参考项目保护。

实现要点：

- 新增 `src/core/known-projects.ts`：
  - `known-projects.json` 持久化已知项目（路径、来源、时间）。
  - 仅从 owner 私聊消息中提取绝对路径/`~/` 路径；确认是真实目录且非敏感凭据目录后记录；不整体排除 `/home`、`/root`、`/var` 等目录。
  - 配置中的项目、工作空间、仓库路径启动时同步进已知项目。
- 权限默认值调整：
  - `READ_ONLY_PERMISSION`：`edit/bash/联网` 拒绝，`external_directory` 默认拒绝，仅配置/已知项目追加 allow。
  - `OWNER_DM_PERMISSION`：`edit/bash/联网` 允许，`external_directory` 默认 ask，配置/已知项目 allow；owner 消息里的新项目路径在调用前记录并放行。
  - `EXECUTION_PERMISSION`：显式允许 `edit/bash`，`external_directory` 默认 ask，目标与已知项目 allow。
- 表格确认按解析后的文档 token 互斥；首发或重发遇到同表已有待确认卡时不创建第二张。写前拒绝是 `not_written`，不等同于已发出 PUT 后结果未知。
- 表格安全写入补充：写前按公式保留方式读取旧值并备份，读取（含公式读取）或备份失败即中止；同一表格写入/追加串行执行；整行快照 + 目标区域原始值/公式备份；追加定位最后数据行时读取失败或扫描不完整即拒绝，目标行非空拒绝；write 校验维度，任何与合并单元格相交的写入/追加都拒绝；确认卡显示旧值→新值差异，重发时重新读取并沿用同一写入操作 ID；确认后写前检测并发修改；写后回读校验（公式按公式校验）：回读失败标记 `unknown`、内容不一致标记 `conflict`，均不自动回滚，保留备份并提示 owner 核对。

- 敏感路径规则（`src/core/safety.ts`）：
  - 覆盖 `.env*`、`auth.json`、`.credentials*`、`.netrc`、`.git-credentials`、`.ssh/**`、OpenCode/atme 配置与状态目录等。
  - 只读会话对敏感路径为 `deny`，群内执行会话为 `ask`；owner 私聊允许 `ssh/scp/rsync` 使用凭据（不读取内容），但通过 `read/glob/grep/list/edit` 或 `cat/head/tail/grep/sed/awk/cp` 等读取敏感文件仍为 `ask`。
  - 相关 `bash` 模式同样进入 ask/deny；保留原有危险命令 ask 与主源码目录 `rm -rf` deny。
- 已知项目目录提取跳过敏感目录；敏感路径不会被记录为可访问项目。

## 5. 跨项目任务工作区发现（待实施）

现状：

- 私聊 OpenCode 主目录仍是 `project.worktree`，但工具权限已按已知项目放开；这解决了访问，不等于任务会自动识别跨项目。
- 群聊 `resolveProject` 只从 `group.workspace` / `group.project` 取项目列表；未配置项目不会自动纳入分析/执行工作空间。
- 执行阶段按选定项目创建 worktree；未识别的项目不会建 worktree。

建议：

1. 聊天工作目录作为默认锚点，不再限制可访问项目。
2. 任务分析阶段从 owner 消息/AI 分析结果识别仓库路径，并写入任务项目列表。
3. 工作空间支持“显式配置项目 + 已记住项目”；执行时为每个涉及项目分别建 worktree；未记住项目必须 owner 明确给出路径才允许写入。
4. 只读参考项目继续禁止写入；危险删除命令继续保护。
5. 流程卡显示本次涉及项目和阶段进度。

## 6. 相关测试

- `tests/flow-card.test.ts`：预览裁剪、原地展开、权限区、最终回答。
- `tests/flow-card-runtime.test.ts`：权限请求内联到流程卡、无独立权限卡、按钮确认后更新同一张卡。
- `tests/known-projects.test.ts`：路径提取与敏感路径判断。
- `tests/session-growth.test.ts`：配置项目放行、未知目录限制、敏感路径保护、owner 项目记忆与持久化。
