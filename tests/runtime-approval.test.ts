import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget, ApprovalView, PlatformAction, PlatformActionResult } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import { ensureTestGroup, readGroupStateFile, writeGroupStateFile } from "./group-state.js";

function cfg(stateDir: string, autoReply = false, filterEnabled = false): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "me" }, approvers: [{ openId: "me" }], bootstrap: { claimCodeEnv: "ATME_CLAIM_CODE", allowPrivateClaim: true, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "chat", enabled: true }], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      recovery: {
        enabled: false,
        onStartup: false,
        lookbackSeconds: 21600,
        maxMessages: 200,
        maxPlainMessagesPerGroup: 50,
        includeMentions: true,
        includeRelevantPlain: true,
        resumeTasks: false,
        resumeMaxAgeDays: 7,
        staleRunningMinutes: 30,
        nudgeHours: 24,
      },
      filter: { mode: "external", enabled: filterEnabled, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: {
        enabled: true,
        allowNoReply: true,
        escalateWhenUnsure: true,
        analyzeBeforeEscalate: false,
        minAnswerConfidence: 0.6,
        decisionMentionText: "需要你确认",
        maxQuestionChars: 160,
        perSenderPerMinute: 6,
        perSenderConcurrent: 1,
        cooldownSeconds: 0,
        ownerBypass: true,
        overloadReply: "请求有点多，先排队",
        maxMessagesPerSenderPerRun: 20,
      },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      reply: { defaultStyle: "concise", maxChars: 40, detailMaxChars: 200, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: autoReply, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: filterEnabled, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      subagents: {
        enabled: false,
        analyst: "atme-analyst",
        executor: "atme-executor",
        reviewer: "atme-reviewer",
        maxChildrenPerTask: 3,
        maxChildrenGlobal: 8,
        depth: 1,
        archiveAfterDays: 7,
        deleteAfterDays: 30,
      },
      directChat: { enabled: false, onlyOwner: true },
      context: {
        enabled: true,
        maxMessagesPerChat: 20,
        maxCharsPerMessage: 300,
        ttlDays: 7,
        maxChats: 100,
        includeInAnalysis: true,
        storeAnalysisSnippets: false,
        storeMentions: true,
        storeRelevantScan: true,
        storeOwnerDm: true,
        burstWindowSeconds: 15,
      burstWaitMs: 0,
        burstMaxMessages: 5,
        burstMaxChars: 4000,
        burstGrouping: false,
      },
      memory: {
        enabled: false,
        extract: false,
        maxEntries: 2000,
        ttlDays: 90,
        pinnedKinds: ["task", "decision", "deadline"],
        injectLimit: 8,
        injectMaxChars: 2000,
        includeInAnalysis: false,
        autoExtractFromMentions: false,
        autoExtractFromAnalysis: false,
      },
      project: {
        mode: "auto",
        allowlist: [],
        recentSessions: 20,
        maxAgeDays: 30,
        cacheSeconds: 60,
        bindChat: true,
        includeRecentSessionTitles: 5,
      },
    },
  } as LoadedConfig;
}

class Fake implements PlatformAdapter {
  readonly platform = "feishu";
  sent: Array<{ target: OutboundTarget; message: OutboundMessage }> = [];
  replies: string[] = [];
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  recalled: Array<{ chatId: string; messageId: string }> = [];
  handlers?: Parameters<PlatformAdapter["start"]>[0];
  async start(h: Parameters<PlatformAdapter["start"]>[0]) { this.handlers = h; }
  async stop() {}
  capabilities(): CapabilitySet { return { realtimeMentions: true, allGroupMessages: true, groupHistory: true, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }; }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(target: OutboundTarget, message: OutboundMessage) { this.sent.push({ target, message }); return { messageId: `s${this.sent.length}` }; }
  async updateMessage(messageId: string, message: OutboundMessage) { this.updates.push({ messageId, message }); }
  async recallMessage(chatId: string, messageId: string) { this.recalled.push({ chatId, messageId }); }
  async reply(_t: { chatId: string; messageId: string }, message: OutboundMessage) { this.replies.push(message.kind === "text" ? message.text : "[card]"); return { messageId: `r${this.replies.length}` }; }
  renderApproval(view: ApprovalView): OutboundMessage { return { kind: "text", text: `approval:${view.draft ?? ""}` }; }
  async verifyActor(actor: { platform: string; id: string }) { return actor.id === "me"; }
  async act(a: PlatformAction): Promise<PlatformActionResult> { return this.handlers!.onAction(a); }
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
    };
  }
  async createSession(input?: { title?: string; permission?: Array<{ permission: string; action: string }> }) {
    this.created.push(input ?? {});
    return "s";
  }
  created: Array<{ title?: string; permission?: Array<{ permission: string; action: string }> }> = [];
  prompts = 0;
  texts: string[] = [];
  async prompt(_sessionId?: string, input?: { text?: string }) {
    this.prompts += 1;
    const text = input?.text ?? "";
    this.texts.push(text);
    if (text.includes("群聊记录员")) {
      return JSON.stringify({
        summary: "第 3 步要确定过滤 IP 是否入库",
        decisions: ["入库但标记排除"],
        assumptions: [],
        open_questions: [],
      });
    }
    return "短回复";
  }
  async deleteSession() {}
}

function mention(id: string, text = "支付灰度什么时候上？"): IncomingMessage {
  return { platform: "feishu", messageId: id, chat: { id: "chat", kind: "group" }, sender: { platform: "feishu", id: "u1", displayName: "李四" }, senderType: "user", text, mentions: [{ platform: "feishu", id: "me" }], createdAt: Date.now(), rawType: "text" };
}

test("bot splits owner decisions, keeps approval scopes independent and never publishes private analysis", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-bot-parts-"));
  const adapter = new Fake();
  const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    const message = mention("m-parts", "修复更新；修改脚本");
    message.mentions = [{ platform: "feishu", id: "bot" }];
    rt.replyService.draft = async () => JSON.stringify({ action: "need_decision", reason: "两件事",
      parts: ["修复更新", "修改脚本"].map((source) => ({ source, action: "need_decision", kind: "task", analysis: "仅给主人" })) });
    await rt.botMentionFlow.handle(message, new AbortController().signal);
    assert.equal(adapter.replies.length, 0);
    const entries = [...rt.mentionDecisions.values()] as any[];
    assert.deepEqual(entries.map((e) => e.message.text), ["修复更新", "修改脚本"]);
    assert.equal((await rt.tasks.list()).length, 0);
    const inputs: any[] = [];
    rt.taskService.ensureTask = async (...args: any[]) => { inputs.push(args); return undefined; };
    for (const entry of entries) {
      await rt.onMentionDecisionAction({ platform: "feishu", taskId: entry.id, action: "mention_task",
        actor: { platform: "feishu", id: "me" } });
    }
    assert.equal(inputs.length, 2);
    assert.notEqual(inputs[0][1].task.topic, inputs[1][1].task.topic);
    assert.ok(inputs.every((args) => args[3].isolated && args[3].noMessageLink));
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("bot publishes only answer parts and routes invalid split output to owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-bot-answer-"));
  const adapter = new Fake();
  const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    const parts = [
      { source: "端口是多少", action: "answer", reply: "端口为 8080" },
      { source: "通知负责人", action: "notify_owner", analysis: "内部信息" },
    ];
    rt.replyService.draft = async () => JSON.stringify({ action: "answer", reason: "分流", parts });
    const message = mention("m-answer", "端口是多少？通知负责人");
    message.mentions = [{ platform: "feishu", id: "bot" }];
    await rt.botMentionFlow.handle(message, new AbortController().signal);
    assert.equal(adapter.replies.length, 1);
    assert.match(adapter.replies[0]!, /8080/);
    assert.doesNotMatch(adapter.replies[0]!, /内部信息/);
    assert.equal(rt.mentionDecisions.size, 1);
    parts[1]!.source = "不存在的片段";
    const invalid = await rt.replyService.respond(message, new AbortController().signal);
    assert.equal(invalid.action, "need_decision");
    assert.equal(invalid.reply, undefined);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("@me creates approval card, approval replies with label, wrong actor rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    await runtime.ingest(mention("m1"));
    await new Promise((r) => setTimeout(r, 100));
    const notices = adapter.sent.filter((item) => JSON.stringify(item.message).includes("@我消息分析"));
    assert.equal(notices.length, 1);
    assert.match(JSON.stringify(notices[0]), /判断：|理由：|证据：/);
    assert.equal(adapter.sent.length, 2);
    // find task id via pending file
    const { readFile } = await import("node:fs/promises");
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json"));
    const key = Object.keys(pending.cards)[0]!;
    const card = pending.cards[key];
    const denied = await adapter.act({ platform: "feishu", actionId: "a1", taskId: card.taskId, action: "approve", actor: { platform: "feishu", id: "stranger" } });
    assert.equal(denied.ok, false);
    assert.equal(adapter.replies.length, 0);
    const ok = await adapter.act({ platform: "feishu", actionId: "a2", taskId: card.taskId, action: "approve", actor: { platform: "feishu", id: "me" } });
    assert.equal(ok.ok, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.replies.length, 1);
    assert.match(adapter.replies[0]!, /助手代答/);
    assert.match(adapter.replies[0]!, /短回复/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("simple confirmation gets an ack draft without a model call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg(dir) });
    await runtime.start();
    await runtime.ingest(mention("m1", "可以，30 秒够用。"));
    await new Promise((r) => setTimeout(r, 100));
    const ackMessages = adapter.sent.filter((item) => !JSON.stringify(item.message).includes("@我消息分析"));
    assert.equal(ackMessages.length, 1);
    const sent = ackMessages[0]?.message;
    assert.equal(sent?.kind, "text");
    if (sent?.kind === "text") assert.match(sent.text, /收到/);
    assert.ok(adapter.sent.some((item) => JSON.stringify(item.message).includes("@我消息分析")));
    assert.equal(bridge.prompts, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("quoted reply includes the referenced message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    await writeGroupStateFile(
      dir,
      "chat",
      "chat-context.json",
      JSON.stringify({
        version: 1,
        chats: {
          "feishu:chat": {
            platform: "feishu",
            chatId: "chat",
            messages: [
              {
                messageId: "om_owner",
                senderId: "me",
                senderName: "任元",
                text: "@杨丰印 这个你看看：但第 3 步有个语义要定：被过滤掉的 IP 是“不入库”还是“入库但标记排除”？",
                at: Date.now() - 1000,
                mentionMe: false,
                mentionBot: false,
                origin: "owner_group",
              },
            ],
            updatedAt: Date.now(),
          },
        },
      }),
    );
    const adapter = new Fake();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg(dir) });
    await runtime.start();
    await runtime.ingest({ ...mention("m1", "哪个？"), replyToMessageId: "om_owner" });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(bridge.texts.some((text) => text.includes("被回复的消息")));
    assert.ok(bridge.texts.some((text) => text.includes("第 3 步")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("group summaries are disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const loaded = cfg(dir);
    (loaded.config as any).groupSession = {
      enabled: true,
      summaryEveryMessages: 1,
      summaryMaxChars: 500,
      timeoutMs: 5000,
    };
    const adapter = new Fake();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "m-owner",
      chat: { id: "chat", kind: "group" },
      sender: { platform: "feishu", id: "me", displayName: "任元" },
      senderType: "user",
      text: "第 3 步：过滤掉的 IP 是不入库还是入库标记排除？",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bridge.created.some((item) => item.title?.includes(":group:")), false);
    await runtime.ingest(mention("m1", "接下来呢？"));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bridge.texts.some((text) => text.includes("群摘要（长期")), false);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reply necessity can skip a mention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const bridge = new Bridge();
    const llm = {
      async complete() {
        return {
          text: JSON.stringify({ reply: false, reason: "通知，无需代答" }),
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: "test",
        };
      },
    };
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg(dir), llm });
    await runtime.start();
    await runtime.ingest(mention("m1", "通知：今晚 10 点升级"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.sent.length, 1);
    assert.ok(JSON.stringify(adapter.sent[0]).includes("@我消息分析"));
    assert.match(JSON.stringify(adapter.sent[0]), /未代答|不相关|通知/);
    assert.equal(bridge.prompts, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("answer replying to owner does not create a reply approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const bridge = new Bridge();
    const loaded = cfg(dir);
    (loaded.config.context as any).storeAllGroupMessages = true;
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    await runtime.start();
    const owner = mention("m-owner", "代码刚写完，平台还是135吗？是否我自己创建topic？");
    owner.sender = { platform: "feishu", id: "me", displayName: "任元" };
    owner.mentions = [];
    await runtime.ingest(owner);
    const answer = mention("m-answer", "@用户912037 对135，密码看群公告");
    answer.replyToMessageId = "m-owner";
    await runtime.ingest(answer);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.sent.length, 1);
    assert.ok(JSON.stringify(adapter.sent[0]).includes("@我消息分析"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("late same-sender followups are collectable for mention grouping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const llm = {
      async complete() {
        return {
          text: JSON.stringify({
            threads: [
              {
                thread_id: "t1",
                title: "同一事项",
                message_ids: ["m-base", "m-followup"],
                owner_related: true,
                same_as_base: true,
                actionability: "task",
              },
            ],
          }),
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: "test",
        };
      },
    };
    const runtime = new ProxyRuntime({ platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir), llm });
    await runtime.start();
    const base = mention("m-base", "第一行");
    base.mentions = [];
    await runtime.ingest(base);
    const followup = mention("m-followup", "第二行补充");
    followup.mentions = [];
    followup.createdAt = base.createdAt + 1000;
    await runtime.ingest(followup);
    await new Promise((r) => setTimeout(r, 50));
    const rows = await (runtime as any).collectLateFollowups(base, new Set([base.messageId]));
    assert.deepEqual(rows.map((item: IncomingMessage) => item.messageId), ["m-followup"]);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("late followups let the LLM classify surrounding messages by matter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const payloads: Array<{ messages?: Array<{ message_id?: string }> }> = [];
    const merges: Record<string, boolean> = {
      "m-related-before": true,
      "m-after": true,
      "m-old-topic": false,
      "m-unrelated-after": false,
    };
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const user = JSON.parse(messages.find((item) => item.role === "user")?.content ?? "{}");
        payloads.push(user);
        const ids = (user.messages ?? []).map((item: { message_id?: string }) => item.message_id ?? "");
        const related = ids.filter((id: string) => merges[id] === true);
        const unrelated = ids.filter((id: string) => merges[id] !== true);
        return {
          text: JSON.stringify({
            threads: [
              {
                thread_id: "base",
                title: "当前事项",
                message_ids: ["m-base", ...related],
                owner_related: true,
                same_as_base: true,
                actionability: "task",
              },
              ...unrelated.map((id: string, index: number) => ({
                thread_id: `other_${index}`,
                title: id,
                message_ids: [id],
                owner_related: false,
                same_as_base: false,
                actionability: "noise",
              })),
            ],
          }),
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: "test",
        };
      },
    };
    const runtime = new ProxyRuntime({ platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir), llm: llm as never });
    await runtime.start();
    const rt = runtime as any;
    const baseAt = Date.now();
    const append = (messageId: string, text: string, at: number, senderId = "u1") => {
      rt.chatContext.append("feishu:chat", {
        messageId,
        senderId,
        text,
        at,
        mentionMe: false,
        mentionBot: false,
      }, { platform: "feishu", chatId: "chat" });
    };
    append("m-old-topic", "asd-forwarder 服务的问题", baseAt - 60_000, "u2");
    append("m-related-before", "脚本是从135上复制过来的", baseAt - 20_000, "u1");
    append("m-unrelated-after", "另一个事项", baseAt + 300_000, "u2");
    append("m-after", "对，先看 loader 的回调", baseAt + 30_000, "u1");
    const base = mention("m-base", "元哥，118上面变更指纹后调用这个卡死了");
    base.createdAt = baseAt;
    const rows = await rt.collectLateFollowups(base, new Set([base.messageId]));
    assert.deepEqual(
      rows.map((item: IncomingMessage) => item.messageId),
      ["m-related-before", "m-after"],
    );
    assert.deepEqual(
      payloads[0]?.messages?.map((item) => item.message_id)?.sort(),
      ["m-after", "m-old-topic", "m-related-before", "m-unrelated-after"],
    );
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("configured workspace project names keep project files relevant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-file-relevance-"));
  try {
    const loaded = cfg(dir);
    loaded.config.platforms.feishu.groups = [
      {
        chatId: "chat",
        name: "产品-资产测绘",
        enabled: true,
        workspace: {
          root: dir,
          projects: [
            { name: "asd-engine", path: "worktrees/asd-engine.git", description: "流量采集与协议解析" },
            { name: "asd-transform", path: "worktrees/asd-transform.git", description: "流分加工处理" },
            { name: "asd-forwarder", path: "worktrees/asd-forwarder.git", description: "主动探测与转发服务" },
          ],
          docs: [],
        },
      } as never,
    ];
    const runtime = new ProxyRuntime({ platform: new Fake(), bridge: new Bridge(), loaded });
    const rt = runtime as any;
    const message = mention("m-file", "[文件]");
    assert.equal(
      rt.isFileRelevant(
        message,
        "关于主动探测资产事件被 `asd-forwarder` 去重拦截导致台账为空.md",
        "第一次主动扫描完没有资产台账，再执行一次就有了",
      ),
      true,
    );
    assert.equal(rt.isFileRelevant(message, "其他团队前端页面截图.md", "登录页样式"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extra mention threads split tasks and persist undelivered attention before marking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-extra-retry-"));
  const runtime = new ProxyRuntime({ platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    const source = mention("extra", "修复 A；排查 B；注意明天升级");
    source.mentions = [];
    rt.intentService.classifyOne = async () => ({
      messageId: "extra", relevant: true, ownerAction: true, confidence: 1, actionability: "task",
      tasks: [{ title: "A" }, { title: "B" }, { title: "升级", actionability: "fyi", ownerAction: false, ownerAttention: true }],
    });
    const created: string[] = [];
    rt.taskService.ensureTask = async (_m: unknown, part: any, _s: string, options: any) => {
      created.push(`${part.task.title}:${options.noMessageLink}`);
      return { id: part.task.title };
    };
    rt.scanService.options.sendOwnerNotification = async () => false;
    rt.scanService.options.sendToApprover = async () => false;
    let queuedAtMark = 0;
    rt.markProcessed = async () => {
      const file = rt.scanService.ownerDigest.options.stateFile;
      queuedAtMark = JSON.parse(await readFile(file, "utf8")).retries.length;
    };
    await rt.handleExtraMentionThreads([[source]], new AbortController().signal);
    assert.deepEqual(created, ["A:false", "B:true"]);
    assert.equal(queuedAtMark, 1);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lone direct reply can drift to another matter", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-drift-"));
  let calls = 0;
  const runtime = new ProxyRuntime({
    platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir),
    llm: { async complete() {
      calls++;
      return { text: JSON.stringify({ threads: [{ thread_id: "other", title: "台账",
        message_ids: ["reply"], same_as_base: false, owner_related: true }] }) };
    } } as never,
  });
  try {
    await runtime.start();
    const rt = runtime as any;
    const base = mention("base", "更新规则卡死");
    rt.chatContext.append("feishu:chat", {
      messageId: "reply", replyToMessageId: "base", senderId: "u2", text: "另外台账为空",
      at: base.createdAt + 100, mentionMe: false, mentionBot: false,
    }, { platform: "feishu", chatId: "chat" });
    const result = await rt.collectMentionThreads(base, new Set([base.messageId]));
    assert.ok(calls > 0);
    assert.deepEqual(result.followups, []);
    assert.equal(result.extraThreads[0][0].messageId, "reply");
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mention thread candidates skip messages already processed by another path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-mention-dedup-"));
  try {
    const adapter = new Fake();
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const user = JSON.parse(messages.find((item) => item.role === "user")?.content ?? "{}");
        const ids = (user.messages ?? []).map((item: { message_id?: string }) => item.message_id ?? "");
        return {
          text: JSON.stringify({
            threads: [
              {
                thread_id: "base",
                title: "current",
                message_ids: ["m-base", ...ids],
                owner_related: true,
                same_as_base: true,
                actionability: "task",
              },
            ],
          }),
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded: cfg(dir),
      llm: llm as never,
    });
    await runtime.start();
    const rt = runtime as any;
    const baseAt = Date.now();
    rt.chatContext.append(
      "feishu:chat",
      {
        messageId: "m-old-processed",
        senderId: "u1",
        text: "旧消息已经由轮询处理过",
        at: baseAt - 1000,
        mentionMe: false,
        mentionBot: false,
      },
      { platform: "feishu", chatId: "chat" },
    );
    rt.chatContext.append(
      "feishu:chat",
      {
        messageId: "m-fresh",
        senderId: "u1",
        text: "这条还没处理",
        at: baseAt - 500,
        mentionMe: false,
        mentionBot: false,
      },
      { platform: "feishu", chatId: "chat" },
    );
    rt.dedup.add("feishu:m-old-processed", "chat");
    const base = mention("m-base", "元哥看下");
    base.createdAt = baseAt;
    const collected = await rt.collectMentionThreads(base, new Set([base.messageId]));
    assert.deepEqual(
      collected.followups.map((item: IncomingMessage) => item.messageId),
      ["m-fresh"],
    );
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mention context splits an interleaved owner-related thread into its own task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-mention-split-"));
  try {
    const adapter = new Fake();
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const system = messages.find((item) => item.role === "system")?.content ?? "";
        if (!system.includes("上下文分段器")) {
          return { text: "{}", model: "test", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
        }
        return {
          text: JSON.stringify({
            threads: [
              {
                thread_id: "base",
                title: "118 update.sh 卡死",
                message_ids: ["m-base", "m-base-detail"],
                owner_related: true,
                same_as_base: true,
                actionability: "task",
              },
              {
                thread_id: "ledger",
                title: "主动探测资产台账为空",
                message_ids: ["m-ledger-1", "m-ledger-2"],
                owner_related: true,
                same_as_base: false,
                actionability: "task",
              },
            ],
          }),
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded: cfg(dir),
      llm: llm as never,
    });
    await runtime.start();
    const rt = runtime as any;
    const baseAt = Date.now();
    const append = (messageId: string, text: string, at: number, senderId = "u1") => {
      rt.chatContext.append(
        "feishu:chat",
        { messageId, senderId, text, at, mentionMe: false, mentionBot: false },
        { platform: "feishu", chatId: "chat" },
      );
    };
    append("m-ledger-1", "第一次主动扫描完没有资产台账", baseAt - 20_000, "u2");
    append("m-base-detail", "脚本是从135上复制过来的", baseAt + 20_000, "u1");
    append("m-ledger-2", "再执行一次就有了", baseAt + 40_000, "u2");
    const base = mention("m-base", "元哥，118 上 update.sh 卡死");
    base.createdAt = baseAt;

    const collected = await rt.collectMentionThreads(base, new Set([base.messageId]));
    assert.deepEqual(
      collected.followups.map((item: IncomingMessage) => item.messageId),
      ["m-base-detail"],
    );
    assert.deepEqual(
      collected.extraThreads.map((thread: IncomingMessage[]) => thread.map((item) => item.messageId)),
      [["m-ledger-1", "m-ledger-2"]],
    );

    rt.intentService.classifyOne = async (message: IncomingMessage) => ({
      messageId: message.messageId,
      relevant: true,
      actionability: "task",
      reason: "主动探测资产台账为空，属于 owner 负责链路",
      confidence: 0.9,
      keywordHit: false,
      ownerAction: true,
      task: {
        title: "排查主动探测资产台账为空",
        topic: "asd-forwarder-dedup-ledger",
        project: "资产测绘",
        acceptanceHint: "确认去重是否拦截主动探测资产",
      },
    });
    await rt.handleExtraMentionThreads(collected.extraThreads, new AbortController().signal);
    const tasks = await rt.tasks.list();
    const created = tasks.find((task: any) => task.title === "排查主动探测资产台账为空");
    assert.ok(created);
    assert.deepEqual(created.messageIds, ["m-ledger-1", "m-ledger-2"]);
    assert.ok(adapter.sent.some((item) => JSON.stringify(item.message).includes("排查主动探测资产台账为空")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fyi mention does not create a reply approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg(dir, false, true) });
    (runtime as any).relevance = {
      classify: async (messages: IncomingMessage[]) => ({
        items: messages.map((message) => ({ messageId: message.messageId, relevant: true, actionability: "fyi", reason: "status update", confidence: 0.82, keywordHit: true })),
        stats: { messages: messages.length, batches: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0, model: "t", failures: 0, failedMessageIds: [] },
      }),
    };
    await runtime.start();
    await runtime.ingest(mention("m-fyi", "[图片] 设备主机指纹和端口服务指纹分成两个 topic"));
    await runtime.ingest(mention("m-fyi-ack", "好的"));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(adapter.sent.length >= 1);
    assert.ok(adapter.sent.every((item) => JSON.stringify(item.message).includes("@我消息分析")));
    assert.equal(adapter.replies.length, 0);
    assert.equal(bridge.prompts, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stale plan hash is rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    await runtime.ingest(mention("m1"));
    await new Promise((r) => setTimeout(r, 100));
    const { readFile } = await import("node:fs/promises");
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json"));
    const card = pending.cards[Object.keys(pending.cards)[0]!];
    const result = await adapter.act({ platform: "feishu", actionId: "a", taskId: card.taskId, planHash: "wrong", action: "approve", actor: { platform: "feishu", id: "me" } });
    assert.equal(result.ok, false);
    assert.match(result.toast ?? "", /计划已变更/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto reply on mention sends without approval when enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir, true, true) });
    (runtime as any).relevance = {
      classify: async (messages: IncomingMessage[]) => ({
        items: messages.map((message) => ({ messageId: message.messageId, relevant: true, actionability: "question", reason: "ask", confidence: 0.9, keywordHit: true })),
        stats: { messages: messages.length, batches: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0, model: "t", failures: 0, failedMessageIds: [] },
      }),
    };
    const anyRuntime = runtime as any;
    await runtime.start();
    await runtime.ingest(mention("m1"));
    await new Promise((r) => setTimeout(r, 150));
    await anyRuntime.autoReplyNotifier.flush();
    assert.ok(adapter.sent.some((item) => JSON.stringify(item.message).includes("@我消息分析")));
    const autoMessages = adapter.sent.filter((item) => !JSON.stringify(item.message).includes("@我消息分析"));
    assert.equal(autoMessages.length, 1);
    assert.equal(autoMessages[0]?.message.kind, "text");
    const autoCard = autoMessages[0]?.message.kind === "text" ? autoMessages[0].message.text : "";
    assert.match(autoCard, /机器人已自动回复/);
    assert.match(autoCard, /撤回/);
    assert.match(autoCard, /接受/);
    assert.equal(adapter.replies.length, 1);
    assert.match(adapter.replies[0]!, /代答/);
    assert.match(adapter.replies[0]!, /置信度/);

    const view = anyRuntime.notificationService.getNotificationView(`s${adapter.sent.length}`);
    assert.ok(view);
    const sectionAction = view.sections
      .flatMap((section: any) => section.actions ?? [])
      .find((a: any) => a.action === "auto_reply_recall");
    const replyId = sectionAction?.replyId;
    assert.ok(replyId);
    const cardRecord = anyRuntime.sentReplies.get(replyId);
    assert.ok(cardRecord?.sentMessageId);
    const recalled = await adapter.act({
      platform: "feishu",
      actionId: "auto-undo",
      taskId: sectionAction.taskId ?? "__notice__",
      action: "auto_reply_recall",
      replyId,
      chatId: "dm",
      messageId: "s1",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(recalled.ok, true);
    assert.equal(anyRuntime.sentReplies.get(replyId)?.status, "recalled");
    const pendingCards = anyRuntime.pending
      .snapshot()
      .filter(([key]: any) => key.endsWith(":reply"));
    assert.equal(pendingCards.length, 1);
    const restoredCard = pendingCards[0]![1];
    assert.equal(restoredCard.draft, "短回复");
    const reopenedTask = await anyRuntime.tasks.get(restoredCard.taskId);
    assert.equal(reopenedTask?.state, "awaiting_approval");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("owner dm injects durable context and reuses conversation-bound worker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-context-"));
  try {
    const groupDir = await ensureTestGroup(dir, "dm", "私聊");
    await writeFile(
      join(groupDir, "dm-context.json"),
      JSON.stringify({
        version: 1,
        conversations: {
          dm: {
            chatId: "dm",
            summary: "owner 偏好先给结论",
            preferences: ["先结论后展开"],
            decisions: ["默认不自动发群"],
            ongoingGoals: ["长期维护资产测绘群"],
            openQuestions: [],
            lastMessageAt: 0,
            updatedAt: 1,
            sessionEpoch: 2,
          },
        },
      }),
    );
    const loaded = cfg(dir);
    loaded.config.directChat = { enabled: true, onlyOwner: true };
    loaded.config.subagents.enabled = true;
    const adapter = new Fake();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "dm-1",
      chat: { id: "dm", kind: "direct" },
      sender: { platform: "feishu", id: "me", displayName: "任元" },
      senderType: "user",
      text: "以后先给结论",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(bridge.texts.some((text) => text.includes("私聊长期上下文")));
    assert.ok(bridge.texts.some((text) => text.includes("owner 偏好先给结论")));
    const sessions = JSON.parse(await readFile(join(groupDir, "sessions.json"), "utf8"));
    assert.ok(
      Object.keys(sessions.sessions).some((key) =>
        key.startsWith("worker:reply:feishu:cli:dm:dm"),
      ),
    );
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recalled candidate card archives task and clears reminders", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-card-delete-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = {
      id: "task_card",
      platform: "feishu",
      chatId: "chat",
      chatName: "chat",
      messageIds: ["m1"],
      sourceAt: Date.now(),
      source: "group_scan",
      requester: { platform: "feishu", id: "u1" },
      title: "候选任务",
      excerpt: "候选任务正文",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "card-delete",
      state: "candidate",
      candidateMessageId: "card_1",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    await anyRuntime.taskLinks.linkMessage("chat", "card_1", task.id);
    await anyRuntime.onMessageRecalled({
      platform: "feishu",
      messageId: "card_1",
      chatId: "chat",
      at: Date.now(),
    });
    const updated = await anyRuntime.tasks.get(task.id);
    assert.ok(updated?.archivedAt);
    assert.equal(updated?.archivedReason, "owner_card_deleted");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto-deleted candidate card recall does not archive task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-auto-delete-"));
  try {
    const loaded = cfg(dir);
    loaded.config.cards = { deleteAfterAction: ["candidate"] };
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = {
      id: "task_auto_delete",
      platform: "feishu",
      chatId: "chat",
      chatName: "chat",
      messageIds: ["m1"],
      sourceAt: Date.now(),
      source: "group_scan",
      requester: { platform: "feishu", id: "me" },
      title: "候选任务",
      excerpt: "候选任务正文",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "auto-delete",
      state: "candidate",
      candidateMessageId: "card_auto",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    await anyRuntime.taskLinks.linkMessage("chat", "card_auto", task.id);
    const action = {
      platform: "feishu",
      actionId: "auto-delete",
      taskId: task.id,
      action: "candidate_skip",
      chatId: "chat",
      messageId: "card_auto",
      actor: { platform: "feishu", id: "me" },
    };
    const result = await anyRuntime.onAction(action);
    assert.equal(result.deleteMessage, true);
    await anyRuntime.onMessageRecalled({
      platform: "feishu",
      messageId: "card_auto",
      chatId: "chat",
      at: Date.now(),
    });
    const updated = await anyRuntime.tasks.get(task.id);
    assert.equal(updated?.archivedAt, undefined);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("stale task reminder card is deleted when task no longer exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-stale-card-"));
  try {
    const loaded = cfg(dir);
    loaded.config.cards = { deleteAfterAction: ["reminder"] };
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const anyRuntime = runtime as any;
    const result = await anyRuntime.onAction({
      platform: "feishu",
      actionId: "stale-delete",
      taskId: "task_already_purged",
      action: "task_delete_request",
      chatId: "chat",
      messageId: "card_stale",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleteMessage, true);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model billing card retry action closes card when no failed tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-retry-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const result = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "model-retry",
      taskId: "__failed__",
      action: "model_retry_failed",
      chatId: "dm",
      messageId: "card_model",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleteMessage, true);
    assert.match(result.toast ?? "", /没有可重新分析/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ignoring a reply approval deletes the card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-ignore-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    await runtime.ingest(mention("m-ignore"));
    await new Promise((r) => setTimeout(r, 100));
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json"));
    const key = Object.keys(pending.cards)[0]!;
    const card = pending.cards[key];
    const result = await adapter.act({
      platform: "feishu",
      actionId: "ignore-1",
      taskId: card.taskId,
      planHash: card.planHash,
      action: "reject",
      chatId: "dm",
      messageId: "card_ignore",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleteMessage, true);
    assert.equal(adapter.replies.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reply approval cards update in place for progress, final, and old-card reuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-card-update-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    adapter.renderApproval = (view: ApprovalView): OutboundMessage => ({
      kind: "card",
      card: {
        header: { title: { content: view.analyzing ? "正在分析" : `需要你确认：是否代答${view.chatLabel ? ` · ${view.chatLabel}` : ""}` } },
        elements: [],
        view,
      },
    });
    const task = {
      id: "task_reply_card",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m-card"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1", displayName: "李四" },
      title: "支付灰度什么时候上",
      excerpt: "支付灰度什么时候上",
      keywords: [],
      relevance: { reason: "ask", confidence: 0.9 },
      dedupKey: "reply-card-test",
      actionability: "question",
      state: "awaiting_approval",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    anyRuntime.replyService.draft = async () => "今天先放 5%";
    const message = mention("m-card");
    await anyRuntime.replyService.sendReplyApproval(task, message);
    assert.equal(adapter.updates.length, 0);
    assert.equal(adapter.sent.length, 1);
    const firstCardId = "s1";

    task.messageIds = ["m-old"];
    const newer = mention("m-card-new");
    anyRuntime.replyService.draft = async () => "今天先放 10%";
    await anyRuntime.replyService.sendReplyApproval(task, newer);
    assert.equal(adapter.updates.length, 1);
    assert.equal(adapter.updates[0]?.messageId, firstCardId);
    assert.equal(adapter.sent.length, 1);
    // A later progress stage is throttled for five seconds.
    const later = mention("m-card-later");
    anyRuntime.replyService.draft = async () => "今天先放 15%";
    await anyRuntime.replyService.sendReplyApproval(task, later);
    assert.equal(adapter.updates.length, 2);
    assert.equal(adapter.updates[1]?.messageId, firstCardId);
    assert.equal(adapter.sent.length, 1);

    const updatedCard = (adapter.updates[1]?.message as any).card;
    assert.equal(updatedCard.header.title.content, "需要你确认：是否代答 · 产品群");
    assert.equal(updatedCard.view.draft, "今天先放 15%");
    assert.equal(updatedCard.view.updated, true);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("reply approval card falls back to new card when update fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-card-fallback-"));
  try {
    const adapter = new Fake();
    adapter.updateMessage = async () => { throw new Error("PATCH failed"); };
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    adapter.renderApproval = (view: ApprovalView): OutboundMessage => ({
      kind: "card",
      card: { header: { title: { content: view.analyzing ? "正在分析" : "需要你确认" } }, view },
    });
    const task = {
      id: "task_reply_fallback",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m-card"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1", displayName: "李四" },
      title: "支付灰度什么时候上",
      excerpt: "支付灰度什么时候上",
      keywords: [],
      relevance: { reason: "ask", confidence: 0.9 },
      dedupKey: "reply-card-fallback",
      actionability: "question",
      state: "awaiting_approval",
      approvalMessageId: "old_card",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    anyRuntime.replyService.draft = async () => "今天先放 5%";
    await anyRuntime.replyService.sendReplyApproval(task, mention("m-card"));
    assert.equal(adapter.updates.length, 0);
    assert.equal(adapter.sent.length, 1);
    const saved = await anyRuntime.tasks.get("task_reply_fallback");
    assert.equal(saved?.approvalMessageId, "s1");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reply approval summary shows owner name when configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-owner-name-"));
  try {
    const loaded = cfg(dir);
    loaded.config.platforms.feishu.me = { openId: "me", name: "元哥" };
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const anyRuntime = runtime as any;
    adapter.renderApproval = (view: ApprovalView): OutboundMessage => ({
      kind: "card",
      card: { header: { title: { content: "需要你确认" } }, view },
    });
    const task = {
      id: "task_owner_name",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m-card"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1", displayName: "cary" },
      title: "支付灰度什么时候上",
      excerpt: "支付灰度什么时候上",
      keywords: [],
      relevance: { reason: "ask", confidence: 0.9 },
      dedupKey: "owner-name-test",
      actionability: "question",
      state: "awaiting_approval",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    anyRuntime.replyService.draft = async () => "今天先放 5%";
    await anyRuntime.replyService.sendReplyApproval(task, mention("m-card"));
    const card = (adapter.sent[0]?.message as any).card;
    assert.match(card.view.summary, /提到元哥/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reply approval summary replaces owner mention with @我", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-owner-atme-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    adapter.renderApproval = (view: ApprovalView): OutboundMessage => ({
      kind: "card",
      card: { header: { title: { content: "需要你确认" } }, view },
    });
    const task = {
      id: "task_owner_atme",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m-card"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1", displayName: "cary" },
      title: "支付灰度什么时候上",
      excerpt: "支付灰度什么时候上",
      keywords: [],
      relevance: { reason: "ask", confidence: 0.9 },
      dedupKey: "owner-atme-test",
      actionability: "question",
      state: "awaiting_approval",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    anyRuntime.replyService.draft = async () => "今天先放 5%";
    const msg = mention("m-card", "@用户912037 稍等, 元哥, 这个我看看");
    msg.mentions = [{ platform: "feishu", id: "me", displayName: "用户912037" }];
    await anyRuntime.replyService.sendReplyApproval(task, msg);
    const card = (adapter.sent[0]?.message as any).card;
    assert.match(card.view.summary, /@我/);
    assert.doesNotMatch(card.view.summary, /@用户912037/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing or stale approval card actions close the card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-stale-card-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const missing = await adapter.act({
      platform: "feishu",
      actionId: "missing-approve",
      taskId: "task_missing",
      action: "approve",
      chatId: "dm",
      messageId: "card_missing",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(missing.ok, true);
    assert.equal(missing.deleteMessage, true);
    assert.match(missing.toast ?? "", /卡片已关闭/);

    await runtime.ingest(mention("m-stale-reject"));
    await new Promise((r) => setTimeout(r, 100));
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json"));
    const card = pending.cards[Object.keys(pending.cards)[0]!];
    const staleReject = await adapter.act({
      platform: "feishu",
      actionId: "stale-reject",
      taskId: card.taskId,
      planHash: "wrong",
      action: "reject",
      chatId: "dm",
      messageId: "card_stale_reject",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(staleReject.ok, true);
    assert.equal(staleReject.deleteMessage, true);
    assert.match(staleReject.toast ?? "", /旧卡片已关闭/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unauthorized actor cannot close a stale approval card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-appr-unauth-"));
  try {
    const loaded = cfg(dir);
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const result = await adapter.act({
      platform: "feishu",
      actionId: "unauth-stale",
      taskId: "task_missing",
      action: "approve",
      chatId: "dm",
      messageId: "card_missing",
      actor: { platform: "feishu", id: "stranger" },
    });
    assert.equal(result.ok, false);
    assert.match(result.toast ?? "", /无权操作/);
    assert.equal(result.deleteMessage, undefined);
    assert.equal(result.card, undefined);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancelled group auto reply does not send after the draft returns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-auto-cancel-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const controller = new AbortController();
    let draftCalls = 0;
    anyRuntime.replyService.draft = async () => {
      draftCalls += 1;
      controller.abort();
      return "这是字段说明。";
    };
    const message: IncomingMessage = {
      platform: "feishu",
      messageId: "auto_cancel",
      chat: { id: "chat", kind: "group", name: "产品群" },
      sender: { platform: "feishu", id: "u1", displayName: "李四" },
      senderType: "user",
      text: "这个字段是什么意思？",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    };
    const sent = await anyRuntime.autoReplyToGroupQuestion(
      message,
      {
        messageId: "auto_cancel",
        relevant: true,
        actionability: "question",
        reason: "simple question",
        confidence: 0.95,
        keywordHit: true,
        ownership: "ours",
      },
      controller.signal,
    );
    assert.equal(sent, false);
    assert.equal(draftCalls, 1);
    assert.equal(adapter.replies.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["unrelated", "owner-response", "recall"] as const) {
  test(`group auto reply checks the actual source after throttling: ${scenario}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "atme-auto-final-"));
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    try {
      await runtime.start();
      const rt = runtime as any;
      const source = { ...mention("q", "这个字段是什么意思？"), mentions: [] };
      const archive = rt.messageArchives.forChat("chat");
      archive.append(source);
      const ownerReply = { ...source, messageId: "owner-answer", sender: { platform: "feishu", id: "me" },
        createdAt: source.createdAt + 1, text: "已回复", replyToMessageId: scenario === "unrelated" ? "other" : "q" };
      if (scenario === "unrelated") archive.append(ownerReply);
      rt.replyService.draft = async () => "字段名为 status。";
      rt.sendLimiter.take = async () => {
        if (scenario === "owner-response") archive.append(ownerReply);
        if (scenario === "recall") archive.markRecalled("chat", "q");
      };
      await rt.autoReplyToGroupQuestion(source, { relevant: true, actionability: "question", confidence: 0.95 });
      assert.equal(adapter.replies.length, scenario === "unrelated" ? 1 : 0);
    } finally {
      await runtime.stop();
      await rm(dir, {recursive: true, force: true, maxRetries: 3});
    }
  });
}

test("canceling a task retires its task and open question, not other decisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-memory-"));
  const runtime = new ProxyRuntime({platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir)});
  try {
    await runtime.start();
    const rt = runtime as any;
    const id = "task_abc123";
    const base = { platform: "feishu", chatId: "chat", sourceMessageIds: ["m1"] };
    await rt.tasks.save({ ...base, id, state: "needs_info", messageIds: ["m1"], title: "task", updatedAt: Date.now(), dedupKey: id });
    rt.memory.upsert({ ...base, key: `task:${id}`, value: "pending", kind: "task" });
    rt.memory.upsert({ ...base, key: `task:${id}:open`, value: "pending", kind: "decision", tags: ["open_question"] });
    rt.memory.upsert({ ...base, key: "manual", value: "confirmed", kind: "decision", pinned: true });
    await rt.ownerTaskAdmin.cancelTasks(id);
    assert.equal((await rt.tasks.get(id)).state, "canceled");
    assert.deepEqual(rt.memory.query({ ...base, limit: 10 }).map((r: {key:string}) => r.key), ["manual"]);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("purged tasks and recalled sources are not recalled as active memories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-retire-"));
  const runtime = new ProxyRuntime({ platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    const base = { platform: "feishu", chatId: "chat", sourceMessageIds: ["m1"] };
    const record = rt.memory.upsert({ ...base, kind: "task", key: "task:task_abc123", value: "pending" });
    const note = rt.memory.upsert({ ...base, kind: "decision", key: "mention:m1", value: "pending" });
    await rt.tasks.forgetTask("chat", "task_abc123");
    assert.equal(rt.memory.get(record.id), undefined);
    assert.ok(rt.memory.get(note.id));
    await rt.onMessageRecalled({ platform: "feishu", chatId: "chat", messageId: "m1", at: Date.now() });
    assert.equal(rt.memory.get(note.id), undefined);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("recoverable task states suspend memory, and terminal cleanup is durable before stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-visibility-"));
  const runtime = new ProxyRuntime({platform: new Fake(), bridge: new Bridge(), loaded: cfg(dir)});
  const rt = runtime as any;
  try {
    await runtime.start();
    const id = "task_012345";
    const base = { platform: "feishu", chatId: "chat", sourceMessageIds: ["m1"] };
    const save = (state: string) => rt.tasks.save({ ...base, id, state, messageIds: ["m1"], title: "test", updatedAt: Date.now(), dedupKey: id });
    await save("needs_info");
    rt.memory.upsert({ ...base, key:`task:${id}:open`, value:"pending", kind:"decision", tags:["open_question"] });
    await rt.memory.flush();
    for (const [state, visible] of [["failed", false], ["analyzing", true], ["expired", false], ["awaiting_approval", true], ["done", false]] as const) {
      await save(state);
      assert.equal(rt.memory.query({...base,text:"pending",limit:10}).length, visible ? 1 : 0, state);
    }
    const file = join(rt.groupState.dirFor("chat"), "memory.json");
    assert.doesNotMatch(await readFile(file,"utf8"), /task_012345:open/);
    rt.memory.upsert({...base,kind:"fact",key:"recalled",value:"private"});
    await rt.memory.flush();
    await rt.onMessageRecalled({platform:"feishu",chatId:"chat",messageId:"m1",at:Date.now()});
    assert.doesNotMatch(await readFile(file,"utf8"), /recalled/);
  } finally {
    await runtime.stop();
    await rm(dir, {recursive:true,force:true,maxRetries:3});
  }
});

test("startup retires stale memories after a purge interrupted before memory cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-purge-"));
  const id = "task_bca123";
  const make = () => new ProxyRuntime({platform:new Fake(),bridge:new Bridge(),loaded:cfg(dir)});
  let runtime = make();
  try {
    await runtime.start();
    const rt = runtime as any;
    await rt.tasks.save({id,platform:"feishu",chatId:"chat",state:"needs_info",title:"test",updatedAt:Date.now(),dedupKey:id});
    const record = rt.memory.upsert({platform:"feishu",chatId:"chat",sourceMessageIds:["m1"],kind:"task",key:`task:${id}`,value:"old"});
    await rt.memory.flush();
    assert.equal(rt.taskLinks.purgeTaskIds([id], "test").length, 1);
    await runtime.stop();
    runtime = make();
    await runtime.start();
    assert.equal((runtime as any).memory.get(record.id), undefined);
  } finally {
    await runtime.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
});
