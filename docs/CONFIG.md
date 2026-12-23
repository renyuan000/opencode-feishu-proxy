# 配置参考

> Updated: 2026-12-21
> Baseline: `d347db8` + 本轮修复
> Status: current

包含安装向导、飞书权限、模型配置、关键并发/回复/卡片配置。

### 2. 配置（推荐用 setup）

```bash
atme-proxy setup
```

向导支持自动探测免费筛选模型：

```bash
atme-proxy setup --auto-filter-model
atme-proxy init --auto-filter-model
```

探测来源是本机 `opencode models --verbose`，优先选择
`opencode/deepseek-v4.1-flash-free`；找不到时保留 OpenCode 默认筛选模型。

向导支持两种方式：

1. **扫码自动创建机器人应用（推荐）**：调用飞书 `registerApp`，扫码后直接创建带机器人能力、权限、事件和卡片回调的应用，并返回 App ID / App Secret / 你的 open_id。
2. **手动输入**：已有应用时使用。

扫码会预填：

- 机器人能力（`preset: false` 的最小机器人模板）
- scopes：`im:message.group_at_msg:readonly`、`im:message.group_msg`、`im:message.p2p_msg:readonly`、`im:message:readonly`、`im:message:send_as_bot`、`im:chat:readonly`、`im:chat.members:bot_access`、`sheets:spreadsheet:readonly`、`docx:document:readonly`、`wiki:wiki:readonly`、`im:resource`
- 事件：`im.message.receive_v1`、`im.message.recalled_v1`、`im.chat.member.bot.added_v1`、`im.chat.member.bot.deleted_v1`、`im.chat.updated_v1`
- 回调：`card.action.trigger`

仍需你在飞书确认/完成：**敏感权限 `im:message.group_msg` 需要管理员审批**；发布应用、把机器人拉进群。

向导会写入：

- `~/.config/opencode-atme-proxy/config.json`（600）
- `~/.config/opencode-atme-proxy/.env`（600）

非交互模式（适合脚本）：

```bash
export FEISHU_APP_ID=cli_xxx
export FEISHU_APP_SECRET=xxx
export ATME_ME_OPEN_ID=ou_xxx
export ATME_APPROVER_OPEN_IDS=ou_xxx
# 可选：不填则筛选走 OpenCode；填写后切换为 external
export ATME_FILTER_BASE_URL=https://your-endpoint/v1
export ATME_FILTER_MODEL=your-low-cost-model
export ATME_FILTER_API_KEY=xxx
atme-proxy setup --yes
```

检查：

```bash
atme-proxy doctor
```

手动配置（不使用向导）：

填写 `.env`（不要提交）：

```text
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
ATME_ME_OPEN_ID=ou_xxx
ATME_APPROVER_OPEN_IDS=ou_xxx
ATME_FILTER_BASE_URL=https://your-openai-compatible-endpoint/v1
ATME_FILTER_API_KEY=xxx
ATME_FILTER_MODEL=your-low-cost-model
ATME_OPENCODE_URL=http://127.0.0.1:19876
```

`config.json` 必填项：

| 字段                                   | 说明                                     |
|----------------------------------------|------------------------------------------|
| `platforms.feishu.appId`               | 飞书 App ID（`cli_` 开头）                 |
| `platforms.feishu.me.openId`           | 我的 open_id（`ou_` 开头）                 |
| `platforms.feishu.approvers[0].openId` | 审批人 open_id，通常是我                  |
| `platforms.feishu.groups[].chatId`     | 群 chat_id（`oc_` 开头），可多个            |
| `platforms.feishu.groups[].mode`       | 群模式：`work`（默认，完整扫描/任务/自动回复）、`mention_only`（仅 @ 触发，不扫描普通消息）、`silent`（完全忽略）；自动发现的群默认 `mention_only` |
| `filter.baseUrl/model`                 | OpenAI 兼容的低成本模型                  |
| `filter.timeoutMs`                     | 筛选模型基础超时；模型链会与 primary/final 超时组合 |
| `filter.primaryTimeoutMs`              | 每个 primary 模型超时，默认 35000ms        |
| `filter.finalTimeoutMs`                | final 模型超时，默认 70000ms；外层 fallback 链上限 120000ms |
| `filter.primaryBlockAfter`             | primary 连续失败多少次后冷却，默认 2        |
| `filter.primaryCooldownMs`             | primary 冷却时间，默认 300000ms             |
| `cards.deleteAfterAction`              | 操作成功后自动删卡类型，默认 `["candidate","attention","filter","reminder"]` |
| `cards.noticeTtlMs`                    | 回复管理卡内成功提示停留时间（毫秒），默认 `3000` |
| `cards.streaming`                      | 私聊流程卡（流式 + 权限内联）开关，默认 `true` |
| `cards.streamIntervalMs`               | 私聊流程卡最小更新间隔（毫秒，1000–60000），默认 `5000` |
| `cards.streamPreviewChars`             | 流式过程预览字数（80–2000），默认 `400` |
| `cards.streamMaxChars`                 | 流程卡展开过程/最终回答上限字数（500–10000），默认 `3500` |
| `cards.streamCaveman`                  | 过程区默认极简预览（仅末尾约 120 字、去代码块/Markdown），默认 `true` |
| `reply.fastReply`                      | 极简高置信直接代答策略；见下文说明 |
| `messageRetention`                     | 原始消息保留策略；当前部署默认 `enabled=false` |
| `opencode.filterModel`                 | @我/@机器人筛选模型；不配则复用已有 OpenCode session 的模型 |
| `opencode.scanModel`                   | 非 @ 群扫描筛选模型；建议 free；不配则复用 `filterModel` |
| `opencode.baseUrl`                     | `http://127.0.0.1:19876`                 |
| `groups[].workspace`                   | 群工作空间：root/projects/docs；优先于 project |
| `project.worktree`                     | 旧模式主项目代码目录；不填则自动解析      |
| `repos[]`                              | 旧模式开发执行仓库白名单、测试/lint 命令  |
| `budget.maxExecutionsPerDay`           | 每日执行次数上限，按自然日计数持久化；超限拒绝执行 |
| `budget.maxTokensPerDay`               | 每日 token 预算上限（不填/0 表示不限）；按日统计 filter/reply/analysis/review/execution/dm_summary，超限后拒绝新的模型调用并私聊告警一次 |
| `policy.worktreeTtlDays`               | worktree TTL 清理天数，默认 30；仅清理 clean 且已合并的终态/归档任务 worktree |
| `context.storeMediaPlaceholders`       | 非 @ 的图片/文件等也存占位符，默认 true   |
| `evidence.retentionDays`               | 群证据保留天数，默认 720                  |
| `groupSession.summaryEveryMessages`    | 历史配置；旧群摘要已禁用，当前不再作为上下文来源 |
| `context.storeAllGroupMessages`        | 普通群文本也存上下文与证据，默认 true     |

**owner（“我”）怎么确定**

机器人绝不会猜“谁是我”，也不会因为有人在群里说“我是”就相信。三种方式，优先级从高到低：

1. **预配置**：`platforms.feishu.me.openId` 或 `approvers[0].openId`。
2. **私聊一次性绑定码**：配置 `ATME_CLAIM_CODE`（或 `bootstrap.claimCode`），在飞书私聊机器人发送该码。只能绑定一次；已有 owner 时不会被覆盖；错误尝试有频率限制。
3. 未配置 owner 时启动直接失败，不会进入“谁都能冒充”的状态。

绑定结果写入 `~/.local/state/opencode-atme-proxy/owner.json`，后续 @ 升级、审批私聊、代答推送都发给这个账号。

飞书后台配置：

1. 事件订阅选择「长连接」，添加 `im.message.receive_v1`、`card.action.trigger`。
2. 权限：`im:message.group_at_msg:readonly`、`im:message.group_msg`（敏感，需管理员审批）、`im:message:send_as_bot`；可选 `im:message.p2p_msg:readonly`（仅私聊 claim 需要）。发送人姓名优先从 `GET /im/v1/messages/:id?with_sender_name=true` 的 `sender_i18n_names` 读取（已有 `im:message:readonly` 即可，无需通讯录权限）；如仍需按 open_id 反查，再开 `contact:contact.base:readonly`。
3. 把机器人拉进目标群，然后运行 `atme-proxy chats --sync`，自动发现群 `chat_id` 和真实群名并写入配置。
4. 重启后，日志里的 `chatName` 会显示真实群名（首次收到消息时按 `chat_id` 查询并缓存）。

如果后台有 `im.chat.member.bot.added_v1` 事件，插件也会在加群时自动白名单并私聊通知；没有该事件不影响使用。
4. 以上 scope 名称以飞书开放平台后台实际可选项为准；`im:message.group_msg` 需管理员审批。

项目上下文：

- `workspace.root`：群工作空间根目录；未配置时按平台标准目录解析：Linux/WSL2 用 `$XDG_DATA_HOME/opencode-atme-proxy/atme-groups`（默认 `~/.local/share/opencode-atme-proxy/atme-groups`），macOS 用 `~/Library/Application Support/opencode-atme-proxy/atme-groups`。已有 `<stateDir>/atme-groups`、`~/atme-groups` 或 `/mnt/d/Work/atme-groups` 会被复用。**目录按需创建**：安装/启动阶段不建目录；首次被拉进群时创建该群目录，首次收到私聊消息时创建私聊目录，或执行 `/工作空间` 等显式操作时创建；同步群列表/群改名事件只记录名称不建目录。可用 `ATME_WORKSPACE_ROOT` 覆盖；`atme-proxy setup` 会说明默认路径并询问确认，`doctor` 也会提示当前来源。
- 推荐用群 `workspace` 指定工作空间和代码项目；旧模式可显式配置 `project.worktree`。
- 旧模式不配置时自动选择：最近有会话的 git 项目 → 最近更新项目 → `repos[0].path`；会忽略 `global`（`/` 或 home）。
- 旧模式建议配置 `project.allowlist`，限制只能在指定仓库下工作；workspace 模式由项目列表限定。

回复与并发：

- `reply.defaultStyle=concise`，默认 ≤320 字；对方说「详细/展开/步骤/why/how」才展开。
- `concurrency.mentionConcurrency=4`：同一群 @ 消息并发数。
- `concurrency.scanConcurrency=1`：同群批量筛选串行，避免上下文串台。
- `polling.intervalSeconds` 默认 300 秒；单群独立游标，上一轮未完成时跳过下一轮；单轮被 `maxMessagesPerRun`/`maxPages` 截断时把 `nextCursor/startTime/endTime` 持久化到 `cursors.json` 的 `pendingPages`，下个 tick（含重启后）继续分页，全部取完后才推进时间游标，不再丢消息；飞书分页大小使用 `pageSize`。
- `filter.primaryTimeoutMs` 默认 35 秒；`filter.finalTimeoutMs` 默认 70 秒；模型链外层 fallback 超时上限为 120 秒，避免外层过早截断内层真实错误。
- `filter.primaryCooldownMs` 默认 5 分钟；`filter.primaryBlockAfter` 默认 2，避免一次抖动就进入长时间冷却。
- `cards.deleteAfterAction` 默认 `["candidate","attention","filter","reminder"]`：这些卡片操作成功后回调返回并撤回原卡；审批卡、回复管理卡、删除确认卡按语义保留/替换；代答忽略、自动代答接受/撤回和 `reply_done` 会删卡。
- 回复管理卡撤回/取消成功提示显示在卡片内部（不弹顶部 toast），`cards.noticeTtlMs`（默认 3000ms，文案按该值动态显示）后自动清除提示；连续操作会重置清除计时器；回复管理不再从历史已撤回回复自动重建草稿，已取消/拒绝/完成/归档任务的残留草稿会自动清理，取消后不会循环出现。
- **记忆管理**：启用 `memory.enabled` 后，仅 owner 私聊可用 `/记忆 [第N页] [关键词]` 查看决策和截止日期（每页 10 条），使用 `/记忆 置顶 <编号>` 确认当前内容，或 `/记忆 取消置顶 <编号>`。编号同时绑定记录、内容及来源；内容或来源变化时需重新查看。未决问题不能置顶。
- **私聊命令回复卡片**：owner 私聊的 `/xxx` 命令结果以引用原命令消息的 `命令结果` 卡片回复，卡片带「关闭」按钮（`card_dismiss`，点击后撤回该卡片）；超长输出按约 3000 字分片为多张卡片。小命令输出、`/回复管理` 卡片和 owner 的 slash 命令文本不写入 `chat-context.json`、私聊长期摘要、`sent-replies.json`、消息归档或 evidence，避免污染记忆与私聊记录；普通私聊对话的回复仍按原逻辑记录。历史遗留的 slash 命令回复条目会在加载 `sent-replies.json` 时自动丢弃；私聊回复记录会带 `chatName="私聊"`，发送人无展示名时回退到 owner 配置名。
- 自动回复通知卡未发送/全部跳过时也提供「关闭」按钮；撤回后原地更新并自动关闭（失败退避重试 3 次）；卡片更新按群串行避免乱序。
- 卡片 PATCH 遇到限流（230020）/5xx/网络错误会退避重试，默认 3 次；仍失败时保留旧卡不再发新卡，仅 200340/卡片失效/过期才降级补发新卡。
- 自动回复通知卡原地更新：全部条目已撤回或未发送时标题改为「机器人已撤回回复」并取消操作按钮，`cards.noticeTtlMs` 后自动撤回卡片；若更新失败且已无待处理条目则直接撤回旧卡，不再发送新卡；卡片与条目状态持久化在 `auto-reply-notices.json`，重启后仍可更新/撤回，启动时清理历史已处理完的自动回复卡。
- 飞书卡片通过 `HybridFeishuAdapter` 走 `updateMessage` 原地更新；更新失败且无法复用旧卡时才发送新卡。
- 自动代答/自动回复在生成阶段会先发一张「机器人正在回复」进度卡（默认生成超过约 1.5 秒才出现，`reply.autoReplyNotify.progressMs` 可调），生成完成/发送后在**同一张卡片**原地更新为「机器人已自动回复」，带置信度、「撤回」「接受」；生成失败或转为审批会原地标记未发送。
- 轮询/实时群消息分析时，与已有 `@我`/`@机器人` 任务属于同一对话段落（同一发送人、时间相近、中间无他人插入）的无 @ 消息不会再单独进入主分类或创建重复候选任务，只作为该任务的补充/参考上下文。
- 在线文档超长时按问题关键词相关性选择章节（保留目录，优先含关键词的 chunk），不再只截取前部；owner 私聊中直接读取在线文档，不再弹“无法判断是否与本群职责相关”的确认通知。
- 超大文档（超过本次分析文档字符预算）会按分块做 map-reduce 摘要（复用筛选模型链、每批最多 8000 字符、最多 6 批），结果缓存到文档目录 `.summary.json`（`chars` 不匹配时视为失效）；文档重新保存会清除旧摘要。
- **私聊流程卡（流式 + 权限合并）**：owner 私聊由 OpenCode 生成回答时，使用一张流程卡原地更新。过程区默认开启极简模式（`cards.streamCaveman` 默认 `true`）：只显示末尾约 120 字、去掉代码块和 Markdown 的紧凑预览（不展示 OpenCode reasoning/思考内容），提供「查看过程」按钮原地展开到 `cards.streamMaxChars`（默认 3500 字）；完成后同卡更新为最终回答，若在首个间隔内就生成完成则不创建卡片、沿用原文本回复。回答超过卡片上限时卡片只显示末尾预览，并自动补发分片文本，避免截断丢内容。权限请求优先内联到当前流程卡的授权区，不再每次新发权限卡；每个请求提供「允许本次 / 始终允许 / 拒绝」（始终允许的 OpenCode 实际作用范围以 OpenCode 实现为准）。完成态仍保留「查看过程/收起过程」和「关闭」按钮；已完成卡按完成顺序最多缓存 300 张，不淘汰运行中的卡；已淘汰的卡无法再展开，飞书上的结果仍保留。未发卡、失败、关闭和服务停止会清理映射。高危命令或敏感路径的权限不能用“好/可以/行”等宽松回复批准，必须点击按钮或明确回复“允许/批准”。私聊中权限回复、重发确认卡优先于活跃任务补充处理；普通对话不再自动附带无关群聊上下文，只有消息提到群名或命中群画像关键词时才注入。流式期间拒绝迟到增量，最终更新失败重试一次后撤回卡片并降级文本回复；群聊不做逐 token 流式。
- **交付幂等**：每个目标仓库的 push/merge/tag/PR 进度写入执行记录，多仓库部分失败后重试只处理未完成仓库；`gh pr create` 前检查登录态，遇到已存在 PR 时复用链接。
- **在线文档读取**：识别 `/docx/`、`/wiki/`、`/sheets/`、`/docs/`。表格默认只注入工作表元数据。owner 私聊可用 `feishu_sheet` 的 `inspect`、`structure`、`read`。`read` 按 A1 范围读取（最多 5000 个单元格）；`structure` 在前 10 行识别表头，从表尾向前最多查询 12 段，遇到未读区间且无法确定最后数据行时省略 `lastDataRow`。
- **写入确认**：仅 owner 私聊可写。优先使用当前消息链接；没有时从 `owner-doc-links.json`（30 天内最多 5 个）和最近 500 条上下文（30 天内）取 owner 给出的最多 3 个链接；启动时会从私聊上下文回填遗漏的文档链接并按 30 天保留。`write`、`formula` 必须确认；`append`、`append_row` 遇到历史链接、多链接、多工作表或工作日志/汇报类请求也要确认。其余单链接单表追加可直接执行。确认卡显示工作表名称、ID 和内容预览；5 分钟未确认自动超时，等待不占用私聊调度队列。点击「确认写入」后不撤回卡片，而是原地更新为「正在写入在线表格」，写入完成后再原地更新为「在线表格写入成功」或「在线表格写入失败」并带「关闭」按钮；取消仍撤回卡片；超时不撤回卡片，而是原地更新为「在线表格写入确认已超时」并保留关闭按钮，之后回复「重发确认卡」会按上次内容重新发起确认。更新已有工作日志时模型应先读当天行，只改需要变化的列，不整行覆盖。写入/追加前会按公式保留方式读取目标区域旧值并保存 JSON 备份到 `<stateDir>/sheet-backups/`；确认卡对 append/append_row 会展示预计追加行号和表头列映射；每个私聊仅缓存最近 5 个已超时请求，首次超时后 30 分钟内可申请重发，重复超时不续期，重启后清空。「重发确认卡」重新读取目标并沿用原操作 ID；首发和重发按表格互斥（同一表格含不同页签），已有待确认操作时提示先处理，不阻塞普通聊天。不同表格可分别发起首次确认；私聊内已有确认卡时不再重发，明确取消后不能重发该操作。覆盖和公式预览保存原始值与公式快照，确认后读取失败（包括原先为空）或快照变化即中止，写入锁内再次校验。备份目录已配置但备份保存失败会中止写入；同一表格的写入/追加串行执行；追加按表头列宽计算最后数据行并考虑合并区域，不再使用飞书 `values_append` 自动定位，读取最后数据行失败或扫描不完整时拒绝写入，目标行非空或与任何合并单元格相交都拒绝；write 拒绝 values 维度与 range 不一致，也会拒绝与任何合并单元格相交的区域；确认卡显示旧值→新值差异。最终读取与飞书写入并非原子操作，仍存在并发编辑窗口；写入后回读校验（公式单元格按公式校验）：回读失败标记 `unknown`、内容不一致标记 `conflict`，两者都不自动覆盖他人修改，保留备份并提示 owner 先核对表格；公式读取失败中止写入。
- **写入与重试**：`append_row` 按表头映射，匹配不唯一或重复则拒绝；范围前缀必须与工作表 ID 一致。同一条消息最多执行一次写入，多行请合并提交。调用前在 `outbound.json` 记录占位，成功或取消后记录结果（沿用 7 天、每聊天 5 万条去重上限）。模型总结失败时返回写入回执；确定未发出 PUT 时报告 `not_written` 并释放本次占位；发出 PUT 后收到非预期结果、响应丢失或回读失败时保留占位，不自动重放，请先人工核对。
- **飞书开放平台权限（编辑在线表格必需）**：在「权限管理」开通并发布版本：`sheets:spreadsheet`（读+写，替代 `sheets:spreadsheet:readonly`）、新版文档读取用 `docx:document:readonly`、wiki 读取用 `wiki:wiki:readonly`。当前版本未实现修改 docx 段落，无需 `docx:document` 写权限（以后需要再开）。同时把机器人 `任元的研发助手 bot` 加为文档/表格协作者并给「可编辑」。只开只读 scope 时表格写入 API 会返回无权限；改完 scope 需重新发布应用并由管理员审批。若权限列表找不到可编辑表格项：确认在「应用身份权限」而不是「用户身份权限」页签下搜索 `sheets:spreadsheet`（不带 readonly，显示为“查看、评论、编辑和管理电子表格”）；开通后到「版本管理与发布」创建版本并发布，管理员审批后生效。
- **最小权限建议**：本项目不调用云空间文件管理接口，不要开通 `drive:drive`（“查看、评论、编辑和管理云空间中所有文件”，含删除文件能力）；`drive:drive:readonly` 也非必需（确认关闭后读写正常即可关）。当前只实现读取新版文档，未实现修改 docx，因此保持 `docx:document:readonly` 即可，**无需** `docx:document` 写权限（以后要改 docx 段落再开）。wiki 只读用 `wiki:wiki:readonly`，不要开 `wiki:wiki`。表格写入飞书只提供 `sheets:spreadsheet` 一个较宽 scope（没有只写不删的细分权限），仅在确需写表时申请，并把机器人只加为必要文档的「可编辑」协作者（不要加「可管理」），并避免放进无关文档/整个文件夹；覆盖与追加均使用 `PUT .../values` 写入显式范围，不提供删除工作表/文件操作，且每次调用写 `online_doc_tool` 审计。`im:chat` 写权限、通讯录写权限、审批/日历等未用权限一律关闭。
- 扫描件 PDF 在 `pdftotext` 文本为空或过少（<80 可见字符）时，用 `pdftoppm` 渲染前 5 页并走本地 OCR（`ocr.provider/language/timeoutMs/maxChars` 生效，结果 `extractor=pdf-ocr` 且 `pagesProcessed` 记录页号）；OCR 不可用时回退原始 `pdftotext` 结果。
- 同一任务只保留一张卡片：候选卡、分析/执行进度卡、任务状态卡与开发审批卡会原地复用同一 `messageId`，不再重复发新卡；分析中收到相关补充会原地更新进度卡，并在同一分析会话上下文里续跑。
- `context.taskMergeWindowSeconds` / `context.taskMergeMaxMessages`（默认 300 秒 / 8 条）：同一发送人在 `@我`/`@机器人` 前后连续、中间无他人打断的消息会合并进同一任务上下文；任务分析中后续相同发送人的关联消息会追加为补充并更新卡片，不再新建重复候选任务。
- 代答审批卡支持卡片内直接编辑：输入框修改后可点「保存草稿」，无需重新生成；已处理的卡片带「关闭」按钮可直接消失；过期/失效卡片点击「代答/忽略/我自己回」会自动撤回，若撤回失败则原地更新为无按钮的已关闭卡片；仅授权人员可触发关闭。
- 纯确认/致谢类 @我 消息（如“好的/收到/哦哦，我懂你意思了”）会被识别为致谢并跳过，不创建代答任务；草稿为空时也不发送空审批卡，改为私聊一句知会。
- `reply.fastReply`：默认在当前配置缺失时按 `enabled=true, maxChars=160, minConfidence=0.85` 兜底；只有 actionability=question、置信度达标、文本短且不含承诺/排期词时自动回复，否则走审批。若要显式配置对象，请写明 `enabled: true`。
- 分析中在进度卡点「取消任务」会立刻中止关联 OpenCode 会话、取消 run、把卡片原地更新为「任务已取消」，正在进行的分析返回后不再发进度/结果卡；「删除」同样先取消再走确认删除。
- `concurrency.analysisTimeoutMs`（默认 180000）是分析“无进展”超时：期间会查询 OpenCode session 状态，`busy`/`retry` 会刷新活动时间；只有长期没有进展才中止。`concurrency.analysisMaxTimeoutMs`（默认 30 分钟）是硬上限。超时后先收留晚到结果，仍无结果才 aborted+清空 session。
- **权限请求与超时**：OpenCode 权限请求事件（兼容 SSE `data`/`properties`、v1 `permission/patterns` 与 v2 `action/resources`；只处理 session store 中已知会话，忽略其它服务会话）优先内联到 owner 私聊流程卡，没有流程卡时推送独立权限卡并记录 `permission requested/resolved` 日志；`PermissionBridge` 默认 15 分钟未响应会自动拒绝并私聊通知，避免永久阻塞会话。权限策略：配置项目、工作空间和 owner 在私聊消息里明确提到过的目录（`known-projects.json`；`/home`、`/root`、`/var` 等目录可正常记录，敏感凭据子目录除外）会追加 `external_directory` allow；未知目录在 owner 私聊/执行会话为 ask、在只读会话为 deny。敏感路径（`.env*`、`auth.json`、`.credentials*`、`.netrc`、`.git-credentials`、`.ssh/**`、`.aws/**`、`.npmrc`、`.pypirc`、`.docker/config.json`、`.kube/**`、`.config/gh/**`、`.config/gcloud/**`、`*.pem`、`id_rsa*`、`id_ed25519*`、OpenCode/atme 配置与状态目录等）在只读会话为 deny、在群内执行会话为 ask；owner 私聊允许直接用 `ssh/scp/rsync` 登录或部署，但通过 read/glob/grep/list/edit 或 cat/head/tail/grep 等命令读取这些敏感文件仍为 ask。只读会话仍拒绝 edit/bash/联网；执行会话显式允许 edit/bash 并保留只读参考项目保护。危险命令（rm -rf 根目录、mkfs、dd、shutdown、force push、reset --hard、drop database 等）保留 ask。Worker 会话 prompt 超时或被取消时只调用服务端 abort 并保留原 session 映射，下一条消息复用同一会话（模型/agent/权限在复用时就地切换），不再归档重建 session。
- **Question 桥接**：订阅 OpenCode `question.asked/question.replied/question.rejected`（兼容 `question.v2.*`），把选择题渲染成 owner 卡片：单选点选项即提交，多选/多题点「提交」，也可私聊回复数字（`1`、`1,3`）、选项文字或短自定义文本；只接管 session store 中已知会话的事件，忽略其它通道的会话；多个待回答问题存在时普通私聊不拦截；`question.replied/rejected` 或重复事件会原地更新/去重，重复提交有 in-flight 保护；自动拒绝失败会保留 pending 并重试；卡片提供「拒绝/关闭」。启动时与 watchdog 周期调用 `question.list` 补齐离线/漏掉的问题，15 分钟未回答自动拒绝并私聊通知。只在 owner 私聊允许 `question`；群回复、浅答、视觉、分析、执行、评审与筛选 session 显式 deny `question`，不会在群里反问。
- **OpenCode 周期 watchdog**：每 60 秒执行一次主动检查：
  - `healthCheck` 连续 60 秒失败时私聊通知 owner（15 分钟冷却），恢复后再通知一次；
  - 周期对账 pending 权限/问题（补齐漏掉的 SSE 事件、清理外部已处理项）；
  - 检查持久 session 状态：`busy/retry` 且没有进行中的 runtime prompt 超过 60 秒（或单次 prompt 超过硬上限：45 分钟与 `executionTimeoutMinutes+1 分钟` 取大）时自动 abort 当前请求并通知 owner（同一会话 10 分钟冷却），保留原会话映射继续复用；存在待处理权限/问题请求的会话会被跳过，交给交互超时处理；
  - 审计写入 `opencode_session_recovered`。
- **执行预算**：`budget.maxExecutionsPerDay` 真正生效，按自然日计数持久化在 `stateDir/execution-budget.json`；超限时任务标记失败并说明，不会创建工作区或执行；`budget.maxTokensPerRun` 用于批量筛选单轮 token 上限。
- **Token 预算**：`budget.maxTokensPerDay`（不填/0 不限）按自然日记录 filter/reply/analysis/review/execution/bot_analysis/dm_summary 的 token 到 `stateDir/token-budget.json`，超限后拒绝新的 OpenCode prompt/筛选调用并私聊 owner 告警一次（次日自动归零）。
- **Worktree 清理**：`policy.worktreeTtlDays`（默认 30）配合每分钟 sweep，清理终态/归档且超过 TTL 的 worktree；仅当 worktree 无未提交改动且分支已合入主分支才移除，dirty/未合并/待交付（hold/push）一律保留。
- **执行中断恢复**：`recovery.resumeTasks=true` 时，超过 `staleRunningMinutes` 的 `executing/verifying` 任务若已有 `status=succeeded` 的执行记录，会自动恢复只读评审与交付卡（不重跑代码修改）；没有成功执行记录的仍回到待审批等待重新批准。
- **Task 状态与消息存储**：pending 卡与审批记录写入每群 `cache/state.db`（`pending_cards` / `approvals`），旧 `pending.json` / `approvals/*.json` 首次读取时导入，JSON 继续作为镜像写出；机器人修正回复写入 `messages.replaces_message_id`。
- **上下文分段与拆分**：群聊 @ 消息会把近期上下文（含点名前后的消息、同线程/回复链）交给 `thread-segmenter` 按“同一具体事项”分段，支持不连续消息归到同一事项；被判定为其他 owner 相关事项的段会单独分类并按任务/关注通知处理（不并入当前任务），无关段忽略。筛选模型支持为单条消息输出 `tasks` 数组（多个独立事项），每个事项带稳定 `topic`，任务去重键纳入 `topic`；模型失败时不再把候选强行合并，宁可分开处理。回复链/同线程仍是强关联证据。
- **群聊同发送人合并**：`context.taskMergeWindowSeconds` / `context.taskMergeMaxMessages` 只用于收集同一发送人附近的候选消息；候选会交给 LLM 判断是否与当前消息属于同一具体事项，前后不相关的内容不合并、单独处理。
- **群聊晚到补充**：`@我/@机器人` 的上下文合并会把 base 前后的近期群聊消息一起交给 LLM（数量和字符上限只用于限制 payload，不作为语义判断条件；同线程/回复链关系仍优先保留）。由 LLM 按上下文语义逐条判断是否与 base 指向同一具体事项；同一群里其他讨论、任务、issue、产品/服务即使与 owner 相关也不合并，base 很泛（如“我看看/好的”）时结合上下文判断，无法确认就拒绝。
- **私聊任务补充绑定**：owner 私聊的新消息只有 LLM 判断为同一任务（补充/回答/纠错/继续）时才写入任务补充；仅出现群名或产品名不再直接绑定该群任意活跃任务；回复任务卡本身（候选卡/审批卡）或明确给出任务 ID 仍直接绑定；回复普通机器人消息即使该消息曾关联任务也要过 LLM 关联判断，判为无关则继续走普通私聊流程（包括在线表格/工作日志工具）。
- **群消息通知阈值**：`filter.minAttentionConfidence`（默认 0.75）控制 `ownerAttention/ownerAction` 的关注提醒，`filter.minUncertainConfidence`（默认 0.65）控制 `owner_uncertain` 暂存/15 分钟升级；低于不确定阈值的消息直接忽略、不暂存也不通知；显式 @owner 仍直接提醒。筛选提示词要求：产品/前端界面、交互、样式、文案、原型、PM 需求等讨论若未明确涉及 owner 负责的引擎/流分/转发/协议/采集/数据链路，判不相关或 external，不设 `owner_attention/owner_uncertain/owner_action`；不确定时倾向不相关，避免为不漏报抬高噪声。
- **Session 对账**：启动时用 `session.get` 对账持久 session 映射，OpenCode 已不存在的映射自动删除；`ScopedSessions.load()` 同时加载所有群目录、`_unassigned` 及遗留子目录，写入时把 key 迁到正确归属目录。child session 清理不再受 `subagents.enabled` 限制（按 `archiveAfterDays`/`deleteAfterDays` 归档/删除）；每个群/私聊的固定持久会话（coordinator、group、worker、filter、core）都不参与空闲清理（复用时刷新 `updatedAt` 并落盘），但运行中探测到已删除或已归档时会重建一次并更新映射（启动对账继续删除已不存在映射）。历史一次性 `atme:filter:<timestamp>` / `atme:core:<timestamp>` session 每 6 小时清理一次（跳过登记/活跃/busy/近期/已归档，按 `deleteAfterDays` 删除或归档）。每个群/私聊作用域固定保留一个筛选 session（key `filter:<chatId>`，标题 `atme:filter:<chatId>`）和一个核心 session（key `core:<chatId>`，标题 `atme:core:<chatId>`），筛选链、扫描、burst、媒体聚类、回复意图、文件门控、文档选择/摘要、成员画像共用同一个按群筛选 session。名称只表示角色和对话，不包含模型或版本；模型变化记录在 session 元数据 `modelKey` 并原地切换模型。旧版 `filter:explore:v3:*:<chatId>`、`filter:compaction:v3:*:<chatId>` 映射在启动对账时自动认领迁移到新 key（优先保留有效的正式映射，否则选择同目录最新可用项；先落盘再归档冗余项；归属不明不自动处理）；未在启动迁移的残留也会在首次使用时兜底认领。同一作用域的创建/复用/清空/切换模型/prompt 通过共享锁串行（不同群并行）；未提供作用域或显式传 `default` 的持久调用降级为一次性 session；历史 `filter:*:default` / `chatId=default` 映射在启动对账或首次使用时自动归档并删除，不再使用或保留全局 `default` 会话。固定对话会话（coordinator/group/worker）保持同一 session，不因话题切换新建。上下文用量同时统计 `input + cache.read + cache.write` 并持久化到 session 元数据（重启后保留），避免缓存命中导致低估；触发 compaction 的阈值取 `min(上下文窗口×75%, 上下文窗口-output)`，OpenCode provider 列表缺失时使用保守的 128k 兜底窗口。持久对话 session 在 prompt 前按“已记录上下文 + 新 prompt 估算”预检（旧会话没有记录时先读取当前 session 上下文估算），达到阈值就先整理记忆再 compaction；prompt 成功后仍用实际用量再检查一次。`opencode.compactEveryPrompts` 仍作为额外触发条件。owner 修改群职责/方向/关键词/工作空间时标记该群在下一次对话 prompt 触发一次方向变更 compaction。触发后读取该 OpenCode session 的持久上下文（`v2 session context`），由核心模型提取长期记忆（JSON：summary/facts/decisions/preferences/deadlines/open_questions）并写入插件 `memory.json`，不向 session 上下文写入任何记忆或额外 prompt；整理失败则跳过 compaction。压缩优先使用会话模型，失败时按上下文窗口从大到小尝试已配置的模型（reply/filter/scan/analysis/filterFallbackModels）。若 prompt 直接报上下文超限（如 `too large to compact` / `exceeds model context limit`），先整理记忆，再用配置中更大的模型原地 compaction；仍失败则原地裁剪旧消息（保留最近且不超过预算的若干条），最后才清空旧消息并重试一次；全程保留同一个 session，不归档、不重建。另有独立的周期记忆整理：`memory.consolidateEveryHours`（默认 24 小时，设 0 关闭）每小时检查一次持久 session 有新增上下文的群/私聊，同样只读取 OpenCode session 上下文提取记忆，不读 messageArchives、不写回 session；每日整理记录在 `stateDir/memory-consolidation.json`。有群/私聊完成周期整理或整理失败时会向 owner 私聊发送「记忆整理情况」卡片，列出各群待整理消息数、本次已整理条数和上次整理时间。
- **Migration safety**: Existing titles and pre-migration messages are retained. `doc-summary` keys use the embedded chat ID; `doc-select` requires a task lookup. Conflicting chat or directory metadata blocks reuse instead of overwriting the mapping. A failed scratch-message cleanup fails that attempt, not the session. Default OpenCode models use the same registry as explicitly configured models.
- **Manual cleanup**: pass `--state-dir <app.stateDir>` to `scripts/session-cleanup.mjs` for a non-default registry, or set `ATME_STATE_DIR`. Registered IDs remain protected even with `--include-old-protected`.
- **日志轮转**：内置按大小轮转（默认 20MB × 5 份）。
- 模型质量告警：同一模型 10 分钟内失败达到阈值（默认 2 次），且距上次告警超过 15 分钟时，会私聊发送「模型质量告警」卡片，列出当前尝试模型、失败次数、筛选链/分析/扫描/回复模型配置和切换建议；卡片按钮点击后才会修改 `config.json` 对应模型字段（全部/分析+回复/仅筛选），保留其它字段与文件权限，无实际变化时不写盘也不重启；有变化时原地更新同一张卡片并自动重启 `atme-proxy`（仅 systemd 或设置 `ATME_SELF_RESTART=1` 时自动重启，插件/前台模式提示手动重启）；重启完成后原卡片自动更新为“模型切换已生效”并提供「关闭」按钮，更新失败重试最多 3 次并保留 pending（状态持久化在 `model-switch-pending.json`/`model-alert-card.json`）；`/模型` 可随时查看各模型成功率、超时次数与推荐切换。
- 卡片回调快速响应：`card.action.trigger` 最多等待 1.5 秒，超时先返回「处理中」toast，后台完成后通过 `updateMessage` 原地更新卡片或 `recallMessage` 删除卡片；避免飞书回调超时/重复点击。
- 群摘要失败重试与持久化：关注项/不确定项和未送达摘要保存在 `stateDir/owner-digest.json`，每分钟 sweep 与下一次摘要触发时重试未送达卡片（24 小时过期，最多 30 条）。
- 跨聊天引用隐私门控：群聊回复/群任务分析中，跨聊天引用的正文默认省略（仅显示来源会话），只有 owner 私聊可见完整内容。
- 交付动作：`推送分支`、`推送并创建 PR`（需仓库 `allowPush` 且本机 `gh` 已登录，PR 链接写入执行记录 `prUrl`）、`合并主干`、`打 tag`、`暂不处理`。
- 飞书 PATCH 有 14 天限制；旧卡更新失败应标记/降级为新卡，不要假设可永久更新。

### 2.1 关于“配置 LLM”

- **OpenCode 已配置的模型**用于：群回复、任务分析、开发执行、评审。这部分不用重复配置，只要 `opencode serve` 在跑。
- **批量筛选**默认用 OpenCode 的主模型（`filter.mode="opencode"`），不需要额外配置 baseUrl/API Key。
- OpenCode 模式可以显式指定筛选模型：`opencode.filterModel`；再配置 `opencode.filterFallbackModels` 做多级降级，最后回退到 `analysis.model`。
- 非 @ 群扫描使用 `opencode.scanModel`，优先免费模型；未配置时复用 `filterModel`。@我/@机器人仍使用 `filterModel`。
- `opencode.filterModel`、`scanModel`、`filterFallbackModels` 支持 `enabled:false`；禁用后自动跳过该层。
- 免费模型不是安装时自动写死的默认值：默认不设置 `filterModel`，而是复用已有 OpenCode session/默认模型。需要免费模型时显式配置，避免在没装该模型的机器上启动即失败。
- 想省钱也可改成独立低成本模型：`filter.mode="external"`，再配 `baseUrl/model`。
- 外部模型的 key 支持三种写法，按优先级：
  1. 环境变量：`filter.apiKeyEnv`，默认 `ATME_FILTER_API_KEY`
  2. 配置内联：`filter.apiKey`（配置文件本身必须是 600）
  3. 密钥文件：`filter.apiKeyFile`，相对路径按 config 所在目录解析（文件建议 600）
- 不要求一定用环境变量；本地单机用 `apiKeyFile` 通常更直观。
- 如果你想先用起来、不想单独配筛选模型：把 `filter.enabled` 设为 `false`，@ 消息仍会走 OpenCode 主模型，但周期筛选会关闭。
- OpenCode 模式下筛选超时由 `filter.timeoutMs` 控制；超时会快速失败并保留消息待重试，不再等满整个扫描任务。
- 你的 OpenCode 已配好，**不需要再配一遍模型**；`setup` 里的“低成本模型”是可选项。
### 2.1.1 模型配置总览

插件里显式配置模型的位置有四类：

| 用途 | 配置 | 说明 |
|------|------|------|
| 筛选（OpenCode） | `opencode.filterModel` | 不配时复用最近直接 OpenCode session 的模型；再不行才用 OpenCode 默认模型 |
| 筛选降级链 | `opencode.filterFallbackModels` | 主模型失败后按顺序降级；最后追加 `analysis.model` 作为最终兜底 |
| 筛选（独立网关） | `filter.model` + `filter.baseUrl` | `filter.mode=external` 时使用 |
| 群回复/代答 | `opencode.replyModel` | reply worker 的模型；不配则用 OpenCode/agent 默认模型 |
| 任务分析/核实 | `analysis.model` | analysis 与 analysis-check worker 的模型；不配则用 OpenCode/agent 默认模型 |

执行/评审如果未显式配置模型，最终由 OpenCode 的 `executionAgent`/`reviewer` 或 OpenCode 默认模型决定。

筛选失败告警会带上实际使用的 `provider/model`、失败原因和日志路径。

#### 免费筛选模型与 3 级 fallback 示例

当前 OpenCode 模型列表可通过：

```bash
opencode models --verbose
```

按 `cost.input=0 && cost.output=0` 找免费模型。示例配置：

```json
{
  "opencode": {
    "filterModel": {
      "providerID": "opencode",
      "modelID": "deepseek-v4.1-flash-free"
    },
    "filterFallbackModels": [
      {
        "providerID": "opencode-go",
        "modelID": "deepseek-v4.1-flash"
      }
    ]
  },
  "analysis": {
    "model": {
      "providerID": "big-model",
      "modelID": "deepseek-v4.1-flash-1017"
    }
  }
}
```

实际顺序：

```text
opencode/deepseek-v4.1-flash-free
  -> opencode-go/deepseek-v4.1-flash
  -> big-model/deepseek-v4.1-flash-1017
```

说明：

- 免费模型失败两次后进入 5 分钟冷却，再尝试下一级。
- 最后一级固定使用 `analysis.model` 兜底。
- 默认安装**不会**自动探测并写入免费模型；需要显式配置，避免不同机器模型列表不一致导致启动失败。

### 关键配置

```json
{
  "concurrency": {
    "global": 8,
    "mentionConcurrency": 4,
    "scanConcurrency": 1,
    "perChat": 1
  },
  "reply": {
    "defaultStyle": "concise",
    "maxChars": 320,
    "detailMaxChars": 2000,
    "ackDelayMs": 2000,
    "ackReaction": "OK",
    "fastReply": {
      "enabled": false,
      "maxChars": 160,
      "minConfidence": 0.85
    }
  },
  "policy": {
    "autoReplyOnMention": false,
    "requireMergeApproval": true
  }
}
```

- `concurrency.mentionConcurrency`：同一群内 @ 消息的并发数。
- `botReply.perSenderPerMinute` / `perSenderConcurrent` / `cooldownSeconds`：单个同事的刷屏保护。
- `concurrency.scanConcurrency`：同一群批量筛选的并发数，默认 1，避免重复上下文。
- `reply.defaultStyle`：默认极简；检测到“详细”等触发词才展开。
- `policy.autoReplyOnMention`：默认关闭；快速代答另由 `reply.fastReply` 控制。@我 带附件的代答始终先请示。
- `reply.groupAutoReply`：群聊普通消息（未 @ 我/机器人）的浅答策略；默认 `enabled=true, maxPerBatch=1, minConfidence=0.85, maxChars=160, cooldownSeconds=60`。只复用批量筛选结果，不新增逐条筛选调用；仅 related + question + 非 task + 非他人对话 + 高置信度 + 短文本 + 无承诺词 + 无深度词 + 非寒暄/致谢 + 安全校验通过才回答，回答走浅答模式：一次性只读会话，允许在工作空间内做最小范围只读查证（优先 grep/glob 定位后读相关片段），禁止命令/写入/联网，不做根因、性能、方案、重构等深度分析；每批最多 1 条；深度问题在筛选阶段拦截，不进入浅答。
- `reply.autoReplyNotify`：自动回复给 owner 的聚合通知卡；默认 `batchMs=15000, maxItems=5, showConfidence=true, progressMs=1500`。生成超过 `progressMs` 先发「机器人正在回复」进度卡，完成后同卡原地更新为「机器人已自动回复」；多条回复合并成一张卡，带「撤回」和「接受」，群里回复不带按钮；更新失败降级新卡，全部未发送时标题为「机器人未发送」。
- `reply.fastReply`：简短问题直接回复策略；未显式配置时默认 `enabled=true, maxChars=160, minConfidence=0.85`（显式写了 fastReply 对象但没写 `enabled` 时为关闭）。只有 actionability=question、短文本、高置信度且不含承诺/排期/上线/修改等承诺词时才直接回复，且群回复先过隐私与礼貌安全校验，命中则回退审批，其余仍走审批。
