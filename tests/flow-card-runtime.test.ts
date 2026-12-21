import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await sleep(10);
  }
}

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
      cards: { deleteAfterAction: [], streaming: true, streamIntervalMs: 1000, streamPreviewChars: 80 },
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
  sent: NotificationView[] = [];
  cardReplies: NotificationView[] = [];
  textReplies: string[] = [];
  updates: Array<{ messageId: string; view: NotificationView }> = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) {
    const view = message.kind === "card" ? (message.card as { view?: NotificationView }).view : undefined;
    if (view) this.sent.push(view);
    return { messageId: `sent_${this.sent.length}` };
  }
  async reply(_t: { chatId: string; messageId: string }, message: OutboundMessage) {
    if (message.kind === "card") {
      const view = (message as { card?: { view?: NotificationView } }).card?.view;
      if (view) this.cardReplies.push(view);
      return { messageId: "flow_card_1" };
    }
    this.textReplies.push(message.kind === "text" ? message.text : "");
    return { messageId: `reply_${this.textReplies.length}` };
  }
  renderNotification(view: NotificationView): OutboundMessage {
    return { kind: "card", card: { view } };
  }
  async updateMessage(messageId: string, message: OutboundMessage) {
    const view = (message as { card?: { view?: NotificationView } }).card?.view;
    if (view) this.updates.push({ messageId, view });
  }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  created = 0;
  sessionId = "";
  releasePrompt?: () => void;
  replies: Array<{ requestID: string; reply: string }> = [];
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; reply: string }) => {
          this.replies.push(input);
          return { data: true };
        },
      },
    };
  }
  async createSession() {
    this.created += 1;
    return `ses_${this.created}`;
  }
  async prompt(sessionId: string) {
    this.sessionId = sessionId;
    await new Promise<void>((resolve) => {
      this.releasePrompt = resolve;
    });
    return "最终完整回答";
  }
  async deleteSession() {}
}

test("permission requests render inside the active owner DM flow card without a new card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-flow-runtime-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    const job = runtime.ingest({
      platform: "feishu",
      messageId: "m1",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "帮我处理一个任务",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    } as IncomingMessage);
    await waitFor(() => Boolean(bridge.sessionId));
    await (runtime as any).permissionBridge.handleRequest({
      type: "permission.asked",
      data: {
        id: "perm_flow",
        permission: "bash",
        patterns: ["rm -rf /tmp/x"],
        sessionID: bridge.sessionId,
      },
    });
    await waitFor(() =>
      adapter.cardReplies.some((view) => JSON.stringify(view).includes("授权请求 · bash")),
    );
    assert.equal(adapter.cardReplies.length, 1);
    assert.equal(
      adapter.sent.some((view) => JSON.stringify(view).includes("OpenCode 权限请求")),
      false,
    );
    const waiting = adapter.cardReplies.find((view) =>
      JSON.stringify(view).includes("授权请求 · bash"),
    )!;
    assert.equal(waiting.title, "等待授权");
    assert.ok(
      waiting.sections.some((section) =>
        section.actions?.some(
          (action) => action.action === "permission_always" && action.taskId === "perm_flow",
        ),
      ),
    );
    const allowed = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "allow_1",
      taskId: "perm_flow",
      action: "permission_allow",
      chatId: "p2p",
      messageId: "flow_card_1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.card, undefined);
    assert.deepEqual(bridge.replies, [{ requestID: "perm_flow", reply: "once", directory: "/repo/demo" }]);
    await waitFor(() =>
      adapter.updates.some((item) => item.view.title === "正在处理"),
    );
    const cleared = adapter.updates.at(-1)!;
    assert.equal(cleared.messageId, "flow_card_1");
    assert.equal(JSON.stringify(cleared.view).includes("授权请求 · bash"), false);
    bridge.releasePrompt?.();
    await job;
    const final = adapter.updates.at(-1)!;
    assert.equal(final.messageId, "flow_card_1");
    assert.equal(final.view.title, "回复");
    assert.match(JSON.stringify(final.view), /最终完整回答/);
    assert.equal(adapter.textReplies.length, 0);
    const flowId = final.view.sections
      .flatMap((section) => section.actions ?? [])
      .find((action) => action.taskId?.startsWith("flow_"))?.taskId;
    assert.ok(flowId);
    const anyRuntime = runtime as any;
    assert.equal(anyRuntime.flowCardsById.has(flowId), true);
    const dismissed = await anyRuntime.onAction({
      platform: "feishu",
      actionId: "close_1",
      taskId: flowId,
      action: "card_dismiss",
      chatId: "p2p",
      messageId: "flow_card_1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.deleteMessage, true);
    assert.equal(anyRuntime.flowCardsById.has(flowId), false);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("short owner DM replies release unsent flow card mappings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-flow-short-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.prompt = async () => "短回答";
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    for (let index = 0; index < 5; index += 1) {
      await runtime.ingest({
        platform: "feishu",
        messageId: `short_${index}`,
        chat: { id: "p2p", kind: "direct" },
        sender: { platform: "feishu", id: "owner" },
        senderType: "user",
        text: `短问题 ${index}`,
        mentions: [],
        createdAt: Date.now(),
        rawType: "text",
      } as IncomingMessage);
    }
    const anyRuntime = runtime as any;
    assert.equal(anyRuntime.flowCardsById.size, 0);
    assert.equal(anyRuntime.flowCardsBySession.size, 0);
    assert.equal(adapter.textReplies.length, 5);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("finished flow cards are bounded without evicting active requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "flow-bounded-"));
  const runtime = new ProxyRuntime({ platform: new Adapter(), bridge: new Bridge(), loaded: config(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    const makeCard = (messageId: string) => rt.createOwnerDmFlowCard({chat: {id: "p2p"}, text: "short", messageId});
    const active = makeCard("active");
    for (let i = 0; i < 310; i++) {
      const card = makeCard(`m${i}`);
      card.push("test");
      await card.flushNow();
      await card.finalize("done");
      rt.forgetOwnerFlowCard(card, "p2p");
    }
    assert.ok(rt.flowCardsById.size <= 301);
    assert.ok([...rt.flowCardsById.values()].includes(active));
    active.push("last");
    await active.flushNow();
    await active.finalize("late result");
    rt.forgetOwnerFlowCard(active, "p2p");
    assert.equal(rt.flowCardsById.size, 300);
    assert.ok([...rt.flowCardsById.values()].includes(active));
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
