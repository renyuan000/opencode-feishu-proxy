# 群聊 / 私聊上下文语义与事项关联设计

Updated: 2026-12-23
Baseline: `ab8e889` + 事项索引与复判（[原始基线评审](CONTEXT-SEMANTICS-REVIEW.md)）
Status: 部分实现（已实现边界见第 9 节）

本文规范聊天上下文（多人群聊多话题交织、话题漂移、私聊分段、@ 与未 @ 混合）的语义识别、事项关联与路由规则，是后续开发/评审/测试该模块的约束。

---

## 1. 目标与非目标

**目标**
1. 从混合上下文中识别“具体事项”（thread / matter），支持同一事项的消息**不连续**、跨发送人、跨 @ 关系。
2. 正确判断每个事项是否与 owner 相关、是否需要 owner 执行/回答/关注。
3. 不同事项能分别产出任务、提醒或摘要；不能把多件事强行挤进一个任务。
4. 模型失败/不确定时**宁可分开、不强行合并**，不能静默丢弃消息。
5. 对话题漂移、后知后觉（先 @ 别人、后 #发现与 owner 相关）有明确处理规则。
6. 与轮询/周期分析不互相打架：@ 路径并入或拆出的消息必须 markProcessed；被 LLM 判定为无关且未处理的消息不 mark，留给周期性分析按普通消息处理。

**非目标**
- 不做通用聊天机器人式长期闲聊；不改变既有审批/安全/表格写入边界。
- 不把整个群历史无限塞进 prompt；候选窗口只决定发给模型的范围，不决定语义归属。
- 不追求单条消息的每个子句都成为任务；只拆分“互不相关且各自需要 owner 处理/回答”的独立事项。

---

## 2. 核心概念

| 概念 | 定义 |
|------|------|
| Message | 一条入站消息（飞书 messageId）；可带 replyTo/thread/mentions/attachments |
| Candidate | 进入语义判断的近期消息集合（含 @ 消息前后、同线程、回复链、引用来源） |
| Thread / Matter | 同一具体问题、同一项工作、同一个故障、同一个决策的消息集合；成员可不连续、可跨发送人 |
| Base | 当前触发处理的消息（@我/@机器人/轮询批次中的一条或一组） |
| Owner-related | 该事项中存在需要 owner 处理、回答、确认或关注的内容，或明确指向 owner 负责的项目/链路 |
| Topic | 事项的稳定短标识，用于去重与跨消息合并；不能用群名/产品名/泛词代替 |
| Drift | 同一线程/连续讨论里话题转向新事项；旧事项保留、新事项单独归类 |

---

## 3. 关联信号与裁决优先级

| 信号 | 用途 | 是否可直接决定合并 |
|------|------|--------------------|
| 语义（LLM 分段/分类） | 判断是否同一具体事项、是否 owner 相关、actionability | ✅ 最终裁决 |
| 回复链（replyTo 指向 base/同线程） | 强关联证据；作为候选并提示 `linked_to_base=true` | ⚠️ 强证据但不无条件；语义仍可拆分话题漂移 |
| 引用链（quote/fetchMessage） | 组装回复/分析上下文，补全被回复消息与引用链 | ❌ 不直接决定任务归属 |
| 时间紧密 | 圈定候选范围（burst/taskMerge window） | ❌ 不作为语义依据 |
| 同发送人 | 圈定候选范围 | ❌ 不作为语义依据 |
| 同群/同产品/服务名/同人 | 仅上下文提示 | ❌ 禁止据此合并 |
| @关系 | `@owner/@bot` 为 owner 相关证据；`@别人` 是弱负信号，可被同块语义补充或高置信模型判断推翻 | ⚠️ 弱信号 |

**硬规则**
- 候选窗口（前后 N 条、时间窗、字符上限）只限制发给模型的 payload；**绝不能**写成“窗口内即同一事项”。
- 同群其他讨论、其他任务、其他 issue、其他产品/服务，即使与 owner 相关，也必须是不同 thread，不得并入 base thread。
- 模型失败时的回退一律“分开/保留显式回复链”，禁止“全部合并”。

---

**@我/@机器人反馈契约**：@owner（含 @机器人）的每条消息在流程结束时（无论 relevant/无关、跳过、失败）都要通过 `notifyMention` 私聊 owner：判断（相关/不相关、actionability、置信度、ownerAction/Attention/Uncertain、ownership）、理由、分析/回复摘要、同事项/拆出事项、证据 messageIds、处理结果。不能静默丢弃。

## 4. 处理流水线

### 4.1 @我 / @机器人（mention 路径）

1. `prepare`：等待 burst → `selectBurstExtensions` 只保留同事项的同发送人连续消息（模型失败则分开）。
2. `collectMentionThreads`：
   - 候选 = base 前后近期消息 + 同线程/回复链消息；base 自身不在候选。
   - 调用 `segmentContextThreads`，输出 threads（含 `owner_related`、`same_as_base`、`actionability`）。
   - `same_as_base=true` / 包含 base 的 thread → 并入 base（followups）。
   - 其他 `owner_related=true` 的 thread → `handleExtraMentionThreads`：合并该 thread 消息后独立分类：
     - 命中 task + ownerAction + 阈值 → `ensureTask(..., { isolated: true })`；
     - 需要关注/不确定/question+ownerAction → 发送关注通知；
      - 顶层无关或 external → 留给轮询；相关段展开 `tasks[]`，逐项建任务、提醒或暂存。关注卡和备用文本均失败时先保存重试记录。
   - 与 base 无关且不 owner-related 的消息保持未 mark，留给轮询/后续处理。
3. 单条消息多事项：分类 `tasks[]` → `expandClassification` → 每个 task 单独 `ensureTask`（`isolated`，仅首项绑定原消息，避免链接冲突）。
4. @机器人主消息可返回 2～8 个 `parts`，每项须有原文 `source`。逐项通知或请求 owner 判断；仅顶层允许公开回答且没有待决项时才合并公开答案，统一经过原有发送校验。私聊要求优先。片段无效转人工判断。每张拆分卡单独确认后才建任务，使用独立去重标识，不覆盖共享原消息的任务链接。

### 4.2 轮询（非 @ 消息路径）

1. `handlePolledBatchJob` 先做文件/图片过滤与 `attachRelatedFollowup`（已并入现有任务的消息不重复处理）。
2. 批次语义分组 `groupByThreads` → `segmentPolledThreads` 按事项分组（可跨发送人、非连续）。
3. 逐组处理：
   - 对组内每个可分类消息取 classification；组内合并为一个 `merged` 消息（文本带发送人前缀、messageIds 汇总）。
   - 任务：组内所有 `tasks[]`/分类中 task+ownerAction+阈值 → 按 `topic+title` 去重后分别建任务；多任务/多消息组用 `isolated`，避免把组内其他消息再次链入。
   - 普通关注项走摘要；任务组或拆分消息中剩余关注项单独提醒。默认 `ownerUncertain` 在 [0.65, 0.75) 暂存，按群内消息 ID 独立计时，满 15 分钟后由 sweep 升级；同群无关批次不提前触发。同一条消息的多个不确定子项合并理由，共用计时。
   - 组内消息全部 markProcessed；模型失败/无分组时退化为逐条处理（不是强行合并）。
4. 同组相同 `topic + title` 的任务只创建一次；标题漂移仍可能导致重复，见 §9。

### 4.3 群内非 @ 即时扫描（`handleGroupScan`）

- 单条消息分类；`expandClassification` 拆分多事项；task+ownerAction → 建任务（多事项 isolated）；`ownerAttention` → 发送关注卡；其余走自动回复/忽略。
- 不依赖历史分段（下一阶段接入 `groupByThreads`）。

### 4.4 私聊（owner DM）

- 私聊和群聊的 owner 任务补充共用 `isMessageRelatedToTask`；仅回复候选/审批卡或明确有效任务 ID 豁免。无效、归档或多个 ID 不回落到锚点。群名、产品名、普通回复仅召回候选。
- 锚点关系：`shouldContinueDmAnchor` 语义判断是否延续上一轮；话题切换不绑定旧任务。
- 文档/表格写入：明确链接或文档类请求优先走文档工具分支，不被任务补充截胡；不再用关键词硬绑任务。
- 工具失败/服务重启：不静默中止（见 OPEN-ISSUES）。

---

### 4.5 跨批次事项与到期复判

- **职责分工**：`MatterService` 按群目录保存 `matters.json`。它是可淘汰的证据索引，任务状态和审批仍以任务库为准。滚动摘要只供参考，不作为任务身份。
- **私聊**：普通非引用补充最多召回 8 个有效任务，锚点优先，显式群名限制候选。多候选必须返回候选内唯一 ID 且置信度 ≥ 0.8，再走原任务相关性检查。歧义时询问，模型失败不绑定。显式任务 ID、任务卡和独立文档请求仍走原入口。
- **群聊**：对未被已有补充流程消费的轮询消息，分段时提供最近 8 个事项及各自最近 3 条证据；有历史时单条消息也分段。`prior_id` 必须来自本轮候选且 `relation_confidence ≥ 0.85`。`same_task_id` 还须属于该事项，且当前只有一个达标任务，才尝试续接。任务服务再次检查群、平台、状态与 ownerDirect，媒体沿用原审批路径。无有效关联时沿用普通任务去重。
- **保留范围**：每群最多 50 个事项，每项最多 24 条短证据、5 个任务引用。超过 7 天未更新的事项读取时过滤，下次写入淘汰。撤回消息移除相关索引项与该消息的待判断记录。不同群独立写；同群写入串行。索引保存的是裁剪后的消息正文，不是长期事实库。
- **到期复判**：每群每次最多 20 条到期消息，合并一次请求，每条只提供同一事项中时间更晚的最多 4 条证据。仅在模型置信度 ≥ 0.8、理由非空、引用有效后续证据且判定全部解决或归别人时取消提醒。模型不可用、输出异常或仍不确定时保留到期提醒。复判不直接执行任务。
- **入口**：启用上下文后，`storeMentions` 控制群内 @ 主事项与额外线程记录；`storeRelevantScan` 控制即时扫描、轮询及媒体审批任务索引。媒体仍禁止自动分析；纯图片仅保留原有占位流程。即时扫描只关联历史事项，不等待下一条。@ 记录证据和任务引用，不凭历史候选自动批准操作。
- **边界**：沿用消息级计时；新消息并不直接改写另一条消息的计时。阈值为工程初值，不是标注集上的准确率。

## 5. 数据结构与契约

### 5.1 分段器（`src/core/thread-segmenter.ts`）

输入：`{ base?, messages[], context[], ownerOpenId?, botOpenId? }`；`messages` 是候选，`context` 只作参考不成为 thread 成员。

输出 JSON：
```json
{
  "threads": [
    {
      "thread_id": "t1",
      "title": "简短事项标题",
      "message_ids": ["..."],
      "owner_related": true,
      "same_as_base": true,
      "actionability": "task|question|fyi|noise",
      "reason": "..."
    }
  ]
}
```
约束：
- 每条候选最多属于一个 thread；模型重复/不存在的 id 被忽略。
- 未被模型归类的候选自动成为独立 `unassigned_*` thread，避免丢失。
- 已由其他路径处理过的消息（dedup 命中）只可作为 `context` 参考，不进入候选/不重复合并到新任务或通知。
- `linked_to_base=true` 是强证据提示，不是强制归属。
- 模型异常 → fallback：每条候选独立，保留原始引用证据，直接回复也不归入 base。

### 5.2 分类与多事项（`src/core/relevance.ts` / `src/core/types.ts`）

单条消息分类对象可带：
```json
{
  "relevant": true,
  "actionability": "task|question|fyi|noise",
  "owner_attention": false,
  "owner_action": false,
  "owner_uncertain": false,
  "reason": "...",
  "confidence": 0.9,
  "task": {"title":"...","topic":"...","project":"...","acceptance_hint":"..."},
  "tasks": [
    {"title":"...","topic":"...","project":"...","acceptance_hint":"...","actionability":"task","owner_action":true,"confidence":0.9}
  ]
}
```
- `tasks[]` 用于单条消息多个互不相关独立事项；每个事项必须有稳定 `topic`。
- `expandClassification`：`tasks[]` 非空则逐项展开；空则保留原分类；单任务也以 split 为主体。
- `makeDedupKey` 包含平台、群、项目、请求人、规范化标题与 topic。另有近期同群同请求人同 topic 的匹配逻辑。
- `addressedToOther` 抑制条件：无同块补充且模型不是高置信（≥0.8 且 ownerAction/ownerAttention）时才降级为 fyi；否则保留语义判断。

### 5.3 路由表

| 条件 | 动作 |
|------|------|
| relevant + task + ownerAction 达标 | 建任务（多事项/多消息隔离，仅首项绑原消息） |
| relevant + (ownerAttention 或 ownerAction) 且 confidence ≥ minAttentionConfidence | 关注通知 / OwnerDigest 卡片 |
| ownerUncertain 且 confidence ≥ minUncertainConfidence 且 < minAttentionConfidence | 按消息暂存；到期升级展示 |
| ownerUncertain 但 confidence < minUncertainConfidence | 忽略，不暂存不通知 |
| 产品/前端界面/PM 需求讨论且未指向 owner 负责链路 | 不相关或 external，不提醒 |
| external ownership ≥0.6 | 忽略并记录日志 |
| mention 路径拆出的 owner 相关 thread | 独立分类 → 任务或关注通知 |
| 模型失败 | 分开处理/保留显式回复链，不合并 |

---

## 6. 话题漂移与转向

- **群聊**：每次处理重新按语义分段，不依赖“上次是什么话题”；漂移后的新事项归入新 thread。固定 session 不清空，但上下文压缩前先存记忆；方向/职责/关键词/工作空间变更标记下一次对话紧凑。
- **私聊**：通过 LLM 判断是否延续锚点/任务；新话题不绑定旧任务；旧任务仅保留锚点参考。
- **回复链漂移**：只有同线程或直接回复候选时也执行语义分段；失败保留引用，不合并。

---

## 7. 防混台风控清单（评审必查）

1. 是否有任何按位置/时间/同发送人/同群名直接合并的代码路径？→ 不允许。
2. 模型失败回退是否“全部合并”？→ 不允许，必须分开。
3. 单条消息多事项是否走 `tasks[]` + `isolated`？→ 必须。
4. `@别人` 降级是否可能压掉后来明确属于 owner 的事项？→ 高置信语义/同块补充应保留。
5. 轮询分组是否按 thread 合并跨发送人、又不会把同批不同 thread 建重复任务？→ 必须。
6. 拆出的额外 thread 是否 markProcessed 且不影响 base thread 的 mark？→ 必须分开。
7. 未归类/未 mark 消息是否会被后续轮询接手（不丢）？→ 必须验证。
8. `topic` 是否稳定参与去重键？→ 必须。
9. 私聊群名/产品名是否还会硬绑任务？→ 不允许。
10. 日志是否记录分段/拒绝/拆分结果便于复盘？→ `mention context split into extra threads`、`split mention thread handled`、`polled thread segmentation fell back` 等。

---

## 8. 可观测性与测试

**日志字段**
- `mention context split into extra threads`：base、threads（各 thread messageIds）。
- `split mention thread handled`：messageIds、actionability、chatId。
- `mention thread segmentation fell back ...`：base、candidates。
- `polled thread segmentation fell back ...`：chatId、candidates。
- `burst grouping rejected unrelated followups` / `related message grouping rejected unrelated messages`。
- `ignored external ownership`。

**必须覆盖的回归场景**
1. 多人交错：A 事 / B 事 / A 事（不连续）→ 分属不同 thread。
2. 先 @ 别人、后文本/后 @owner 指向同一事 → 同一 thread 且 owner 相关。
3. 同群两个都与 owner 相关但不同的事 → 两个 thread、两个任务/通知。
4. 单条消息多事项 → 多任务、各自 topic、不串 messageLink。
5. 模型失败 → 不合并；显式回复链保留，其余独立；不丢消息。
6. 轮询批次跨发送人同事项 → 合成一个任务；不同事项分开。
7. 私聊出现群名/工作日志请求 → 不绑任务，走文档流程。
8. 回复链里话题漂移 → 可拆分（非 fallback 时）。

---

## 9. 当前实现边界与待办

**已实现**
- 分段器 `thread-segmenter.ts` 与 @我/@机器人 接入（拆出 extra threads）。
- 单条消息 `tasks[]` 多事项拆分、`topic` 去重。
- 轮询批次 `groupByThreads` 分组处理（跨发送人同事项合并）。
- `addressedToOther` 高置信 owner 信号不被硬压。
- OwnerDigest：ownerAction 纳入关注；ownerUncertain 15 分钟升级；`filter.minAttentionConfidence`/`minUncertainConfidence` 阈值过滤；低置信不通知。
- 筛选提示词：产品/前端界面/PM 讨论默认不相关；不确定时倾向不相关，减少噪声。
- 模型失败禁止强制合并；未归类消息独立保留。

**仍在完善**
- `handleGroupScan`（非轮询即时单条扫描）尚未接 `groupByThreads`（单条本身无法跨消息分组）。
- @机器人单轮 `replyService.respond` 未输出 `parts` 时保留原处理；部分通知失败不标记完成，但已送达的卡片在整条重放时仍可能重复。
- 分段候选窗口仍有限（`maxCandidates` 默认 8、12k 字符）；更远的非 @ 讨论依赖轮询接手。
- 分段器未识别为任何 thread 的候选：@ 路径不 mark，留给轮询；若轮询关闭则不会处理（需按配置/优先级评估）。
- 同一事项两条消息由不同发送人发出且 LLM 给出不同 title/topic 时，仍可能建两个任务（topic 不稳定时）；后续可加“同 thread 已存在任务”的强制去重。

---

## 10. 开发规范（修改本模块时必须遵守）

1. 任何“自动合并/关联”逻辑必须能回答：依据是语义、回复链还是仅候选窗口；仅候选窗口不得直接合并。
2. 新增关联信号（引用、@、文件、时间等）只能作为提示或候选范围，必须由 LLM 语义或明确硬证据（显式任务 ID/任务卡回复）裁决。
3. 模型输出解析必须容错并写回归测试：缺字段、重复 id、越界 id、空 threads、解析失败。
4. 单条消息多事项、跨发送人同事项、@别人后属 owner 三类场景必须各至少一个测试。
5. 失败路径不得产生“全部合并”或静默丢弃；至少保留显式链接消息并让其余消息可被后续轮询处理。
6. 文档同步：改动规则时同步本文与 `docs/FEATURES.md`、`docs/CONFIG.md`，并在 `docs/INDEX.md` 保持入口。
7. 日志必须携带 messageIds/thread 信息，便于按真实聊天复盘；不得打印凭据/密钥。
