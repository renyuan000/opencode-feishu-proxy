import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type {
  CapabilitySet,
  NotificationView,
  OutboundMessage,
  OutboundTarget,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import { renderNotificationCard, renderReplyManagementCard } from "../src/adapters/feishu/adapter.js";
import { readGroupStateFile, writeGroupStateFile } from "./group-state.js";

function config(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: true, onlyOwner: true },
      context: { enabled: true, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      project: { mode: "explicit", worktree: "/repo/demo", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as unknown as LoadedConfig;
}

class Adapter implements PlatformAdapter {
  readonly platform = "feishu";
  replies: Array<{ target: { chatId: string; messageId: string }; message: OutboundMessage }> = [];
  sent: OutboundMessage[] = [];
  recalled: string[] = [];
  rendered = 0;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, m: OutboundMessage) {
    this.sent.push(m);
    return { messageId: `sent_${this.sent.length}` };
  }
  async reply(target: { chatId: string; messageId: string }, m: OutboundMessage) {
    this.replies.push({ target, message: m });
    return { messageId: `reply_${this.replies.length}` };
  }
  renderNotification(view: NotificationView): OutboundMessage {
    this.rendered += 1;
    return renderNotificationCard(view);
  }
  renderReplyManagement(view: Parameters<typeof renderReplyManagementCard>[0]): OutboundMessage {
    return renderReplyManagementCard(view);
  }
  async recallMessage(_chatId: string, messageId: string) {
    this.recalled.push(messageId);
  }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
  async fetchMessage(messageId: string) {
    return {
      platform: "feishu",
      messageId,
      chat: { id: "p2p", kind: "direct" as const },
      sender: { platform: "feishu", id: "ou_owner", displayName: "任元" },
      senderType: "user" as const,
      text: "原消息内容",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    };
  }
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("owner DM slash command replies as closeable card and does not store command or reply in memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-command-card-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "cmd_1",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "/帮助",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await sleep(80);
    assert.equal(adapter.replies.length, 1);
    assert.equal(adapter.rendered, 1);
    const sent = adapter.replies[0]!;
    assert.deepEqual(sent.target, { chatId: "p2p", messageId: "cmd_1" });
    assert.equal(sent.message.kind, "card");
    assert.match(JSON.stringify(sent.message), /可用命令/);
    assert.match(JSON.stringify(sent.message), /card_dismiss/);
    assert.equal(sent.message.uuid !== undefined, true);

    const actionResult = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "close_1",
      taskId: "__notice__",
      action: "card_dismiss",
      chatId: "p2p",
      messageId: "reply_1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(actionResult.ok, true);
    assert.equal(actionResult.deleteMessage, true);

    await runtime.stop();
    const context = await readFile(join(dir, "groups", "私聊__p2p", "chat-context.json"), "utf8").catch(() => "");
    assert.doesNotMatch(context, /\/帮助/);
    assert.equal(context.includes("可用命令"), false);
    await assert.rejects(() => readFile(join(dir, "groups", "私聊__p2p", "sent-replies.json"), "utf8"));
    await assert.rejects(() => readFile(join(dir, "groups", "私聊__p2p", "replies"), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/回复管理 command replies as card referencing the command message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-command-replies-card-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "cmd_2",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "/回复管理",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await sleep(80);
    assert.equal(adapter.sent.length, 0);
    assert.equal(adapter.replies.length, 1);
    const sent = adapter.replies[0]!;
    assert.deepEqual(sent.target, { chatId: "p2p", messageId: "cmd_2" });
    assert.equal(sent.message.kind, "card");
    const json = JSON.stringify(sent.message);
    assert.match(json, /待处理回复/);
    assert.match(json, /card_dismiss/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/回复管理 labels legacy DM sent replies with 私聊 and the resolved sender name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-command-reply-labels-"));
  try {
    await writeGroupStateFile(
      dir,
      "p2p",
      "sent-replies.json",
      JSON.stringify({
        version: 1,
        replies: [
          {
            id: "sent_legacy",
            platform: "feishu",
            chatId: "p2p",
            senderLabel: "ou_owner",
            sourceMessageId: "m_old",
            sentMessageId: "om_old",
            text: "回复内容",
            sourceText: "原消息内容",
            sentAt: Date.now(),
            status: "sent",
          },
        ],
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "cmd_labels",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "/回复管理",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await sleep(80);
    assert.equal(adapter.replies.length, 1);
    const json = JSON.stringify(adapter.replies[0]!.message);
    assert.match(json, /待处理回复 · 私聊/);
    assert.match(json, /发送人：任元/);
    assert.doesNotMatch(json, /未知群/);
    assert.doesNotMatch(json, /未知成员/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner DM /会话 lists all groups with session and storage paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-command-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const rt = runtime as any;
    rt.sessions.set("filter:oc_group_a", "ses_filter_a", "/repo/demo", {
      kind: "filter",
      chatId: "oc_group_a",
    });
    rt.sessions.set("core:oc_group_a", "ses_core_a", "/repo/demo", {
      kind: "core",
      chatId: "oc_group_a",
    });
    const all = await rt.ownerTaskAdmin.listSessions("");
    assert.match(all, /Session 共 2 条/);
    assert.match(all, /filter:oc_group_a → ses_filter_a/);
    assert.match(all, /core:oc_group_a → ses_core_a/);
    assert.match(all, /sessions\.json/);
    const storage = await rt.ownerTaskAdmin.listSessions("存储");
    assert.match(storage, /Session 存储/);
    assert.match(storage, /sessions\.json/);
    const filtered = await rt.ownerTaskAdmin.listSessions("oc_group_a");
    assert.match(filtered, /ses_filter_a/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("periodic memory consolidation sends an owner DM card summarizing pending memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-consolidation-card-"));
  try {
    const loaded = config(dir);
    loaded.config.memory.enabled = true;
    loaded.config.memory.extract = true;
    loaded.config.platforms.feishu.groups = [
      { chatId: "oc_1", name: "产品群", enabled: true } as never,
    ];
    const adapter = new Adapter();
    const llm = {
      async complete() {
        return {
          text: JSON.stringify({
            summary: "群内确认了日报流程",
            facts: ["日报表在 D3Afs"],
            decisions: [],
            preferences: [],
            deadlines: [],
            open_questions: [],
          }),
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const bridge = new Bridge();
    (bridge as any).readSessionContext = async () => [
      { id: "m_card_0", role: "user", text: "今天开始整理日报", at: Date.now() - 3000 },
      { id: "m_card_1", role: "assistant", text: "日报表已建好", at: Date.now() - 2000 },
      { id: "m_card_2", role: "user", text: "以后按这个来", at: Date.now() - 1000 },
    ];
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge,
      loaded,
      llm: llm as never,
    });
    const rt = runtime as any;
    try {
      await runtime.start();
      rt.sessions.set("worker:reply:feishu:oc_1", "ses_card", "/tmp/x", {
        kind: "worker",
        chatId: "oc_1",
      });
      await rt.sweepMemoryConsolidation();
      assert.ok(adapter.sent.some((message) => JSON.stringify(message).includes("记忆整理情况")));
      assert.ok(adapter.sent.some((message) => JSON.stringify(message).includes("产品群")));
      assert.ok(adapter.sent.some((message) => JSON.stringify(message).includes("本次已整理")));
    } finally {
      await runtime.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/重写 slash command is routed to command handler instead of draft correction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-command-rewrite-"));
  try {
    await writeGroupStateFile(
      dir,
      "chat",
      "pending.json",
      JSON.stringify({
        version: 1,
        cards: {
          "task_x:reply": {
            platform: "feishu",
            taskId: "task_x",
            analysisVersion: 1,
            planHash: "old",
            actorId: "owner",
            mode: "reply",
            chatId: "chat",
            sourceMessageId: "m0",
            style: "concise",
            draft: "旧草稿",
            createdAt: Date.now(),
          },
        },
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "cmd_rewrite",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "/重写 更简洁一点",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    await sleep(120);
    assert.equal(adapter.replies.length, 1);
    const sent = adapter.replies[0]!;
    assert.equal(sent.target.messageId, "cmd_rewrite");
    assert.equal(sent.message.kind, "card");
    assert.match(JSON.stringify(sent.message), /已重写并重发审批卡/);
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json")) as {
      cards: Record<string, { draft?: string }>;
    };
    assert.equal(pending.cards["task_x:reply"]?.draft, "ok");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can list, pin and unpin current decisions in DM only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-command-"));
  const adapter = new Adapter();
  const loaded = config(dir);
  loaded.config.memory.enabled = true;
  const runtime = new ProxyRuntime({platform:adapter,bridge:new Bridge(),loaded});
  const rt = runtime as any;
  try {
    await runtime.start();
    const entry = {platform:"feishu",chatId:"p2p",sourceMessageIds:["m"],kind:"decision",key:"mention:m",value:"灰度方案"};
    const record = rt.memory.upsert(entry);
    const send = async (text:string) => runtime.ingest({platform:"feishu",messageId:`cmd${adapter.replies.length}`,chat:{id:"p2p",kind:"direct"},sender:{platform:"feishu",id:"owner"},senderType:"user",text,mentions:[],createdAt:Date.now(),rawType:"text"});
    await send("/记忆");
    const token = JSON.stringify(adapter.replies.at(-1)).match(/[a-f0-9]{20}:[a-f0-9]{12}/)?.[0];
    assert.ok(token);
    await send(`/记忆 置顶 ${token}`);
    assert.equal(rt.memory.get(record.id).pinned, true);
    await send(`/记忆 取消置顶 ${token}`);
    assert.equal(rt.memory.get(record.id).pinned, false);
    rt.memory.upsert({...entry,value:"改版"});
    await send(`/记忆 置顶 ${token}`);
    assert.equal(rt.memory.get(record.id).pinned, false);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /变化|失效/);
    for (let i = 0; i < 11; i++) rt.memory.upsert({...entry, key:`mention:m${i}`});
    await send("/记忆 第2页 灰度方案");
    assert.match(JSON.stringify(adapter.replies.at(-1)), /第2页.*灰度方案/);
    rt.memory.upsert({...entry, key:"mention:en", value:"Gray Release"});
    await send("/记忆 gray");
    assert.match(JSON.stringify(adapter.replies.at(-1)), /Gray Release/);
    const command = { command: "memory", arg: "" };
    assert.match(await rt.handleOwnerCommand({chat:{kind:"group"},sender:{id:"owner"}},command), /私聊/);
    assert.match(await rt.handleOwnerCommand({chat:{kind:"direct"},sender:{id:"other"}},command), /无权/);
  } finally {
    await runtime.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
});
