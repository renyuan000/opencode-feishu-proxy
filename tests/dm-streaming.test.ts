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
  IncomingMessage,
  NotificationView,
  OutboundMessage,
  OutboundTarget,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      subagents: { enabled: true, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: true, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 200, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      cards: { deleteAfterAction: [], streaming: true, streamIntervalMs: 1000 },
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
  replies: string[] = [];
  cardReplies: NotificationView[] = [];
  updates: Array<{ messageId: string; view: NotificationView }> = [];
  recalled: string[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, _m: OutboundMessage) { return { messageId: "s" }; }
  async reply(_t: { chatId: string; messageId: string }, message: OutboundMessage) {
    if (message.kind === "card") {
      const view = (message as { card?: { view?: NotificationView } }).card?.view;
      if (view) this.cardReplies.push(view);
      return { messageId: "card_1" };
    }
    this.replies.push(message.kind === "text" ? message.text : "[card]");
    return { messageId: "r" };
  }
  renderNotification(view: NotificationView): OutboundMessage {
    return { kind: "card", card: { view } };
  }
  async updateMessage(messageId: string, message: OutboundMessage) {
    const view = (message as { card?: { view?: NotificationView } }).card?.view;
    if (view) this.updates.push({ messageId, view });
  }
  async recallMessage(_chatId: string, messageId: string) {
    this.recalled.push(messageId);
  }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  private counter = 0;
  private runtime?: ProxyRuntime;
  response = "最终完整回答";
  setRuntime(runtime: ProxyRuntime): void {
    this.runtime = runtime;
  }
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
    };
  }
  async createSession() {
    this.counter += 1;
    return `ses_${this.counter}`;
  }
  async prompt(sessionId: string, _input: any) {
    const hub = (this.runtime as unknown as { streamHub: { handleEvent(event: unknown): void } }).streamHub;
    setTimeout(() => {
      hub.handleEvent({
        type: "message.part.delta",
        properties: { sessionID: sessionId, messageID: "msg_1", partID: "p1", field: "text", delta: "第一段" },
      });
    }, 20);
    setTimeout(() => {
      hub.handleEvent({
        type: "message.part.delta",
        properties: { sessionID: sessionId, messageID: "msg_1", partID: "p1", field: "text", delta: "第二段" },
      });
    }, 60);
    await sleep(1150);
    return this.response;
  }
  async deleteSession() {}
}

test("owner direct reply streams into one card and finalizes without duplicate text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-stream-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    bridge.setRuntime(runtime);
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "m1",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "帮我详细分析这个问题",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    } as IncomingMessage);
    await sleep(1500);
    assert.deepEqual(adapter.replies, []);
    assert.equal(adapter.cardReplies.length, 1);
    assert.match(JSON.stringify(adapter.cardReplies[0]), /第一段第二段/);
    assert.ok(adapter.updates.length >= 1);
    const last = adapter.updates.at(-1)!;
    assert.equal(last.messageId, "card_1");
    assert.equal(last.view.title, "回复");
    assert.match(JSON.stringify(last.view), /最终完整回答/);
    assert.deepEqual(adapter.recalled, []);
    await runtime.stop();
    const sentReplies = JSON.parse(
      await readFile(join(dir, "groups", "私聊__p2p", "sent-replies.json"), "utf8"),
    ) as { replies: Array<{ chatId: string; senderLabel: string; text: string; sentMessageId: string }> };
    assert.equal(sentReplies.replies[0]?.chatId, "p2p");
    assert.equal(sentReplies.replies[0]?.senderLabel, "owner");
    assert.equal(sentReplies.replies[0]?.text, "最终完整回答");
    assert.equal(sentReplies.replies[0]?.sentMessageId, "card_1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("long streamed reply delivers full text as follow-up messages when card is clipped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-stream-long-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.response = "甲".repeat(2_000) + "乙".repeat(2_000);
    const loaded = config(dir);
    loaded.config.reply.maxChars = 5_000;
    loaded.config.reply.detailMaxChars = 5_000;
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    bridge.setRuntime(runtime);
    await runtime.start();
    await runtime.ingest({
      platform: "feishu",
      messageId: "m1",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "给我一份很长的分析",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    } as IncomingMessage);
    await sleep(1500);
    assert.equal(adapter.cardReplies.length, 1);
    assert.ok(adapter.replies.length >= 2);
    const joined = adapter.replies.join("");
    assert.match(joined, /甲/);
    assert.match(joined, /乙/);
    assert.ok(joined.includes("长回复"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
