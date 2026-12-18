import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter, PlatformAdapter as Adapter } from "../src/core/ports.js";
import type { CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget, NotificationView } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

function cfg(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "me" }, approvers: [{ openId: "me" }], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "chat", enabled: true }], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: false, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      project: { mode: "explicit", worktree: "/repo/demo", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as unknown as LoadedConfig;
}

class Fake implements PlatformAdapter {
  readonly platform = "feishu";
  sent: OutboundMessage[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet { return { realtimeMentions: true, allGroupMessages: true, groupHistory: true, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }; }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, m: OutboundMessage) { this.sent.push(m); return { messageId: `s${this.sent.length}` }; }
  async reply() { return { messageId: "r" }; }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any { return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } }; }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

test("model billing card retry wakes failed tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-card-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = {
      id: "task_failed_model",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m1"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1" },
      title: "分析任务",
      excerpt: "分析任务",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "failed-model",
      state: "failed",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);
    anyRuntime.ownerTaskAdmin.reanalyzeTasks = async () => {
      task.state = "analyzing";
      await anyRuntime.tasks.save(task);
      return "已启动重新分析：1 条\n任务：task_failed_model";
    };
    const result = await anyRuntime.onAction({
      platform: "feishu",
      actionId: "model-retry-test",
      taskId: "__failed__",
      action: "model_retry_failed",
      chatId: "dm",
      messageId: "model_card",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleteMessage, true);
    assert.match(result.toast ?? "", /已启动重新分析/);
    assert.equal((await anyRuntime.tasks.get("task_failed_model"))?.state, "analyzing");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model error card dismiss closes the card without waking tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-card-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    let woke = 0;
    const originalRetry = anyRuntime.ownerTaskAdmin.reanalyzeTasks.bind(anyRuntime.ownerTaskAdmin);
    anyRuntime.ownerTaskAdmin.reanalyzeTasks = async (...args: unknown[]) => {
      woke += 1;
      return originalRetry(...args);
    };
    const result = await anyRuntime.onAction({
      platform: "feishu",
      actionId: "model-dismiss-test",
      taskId: "__notice__",
      action: "model_error_dismiss",
      chatId: "dm",
      messageId: "model_card",
      actor: { platform: "feishu", id: "me" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleteMessage, true);
    assert.equal(woke, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model error card includes a dismiss action next to the retry action", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-card-"));
  try {
    const adapter = new Fake();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    let view: NotificationView | undefined;
    anyRuntime.options.platform.send = async (_t: OutboundTarget, m: OutboundMessage) => {
      adapter.sent.push(m);
      return { messageId: "s1" };
    };
    anyRuntime.sendOwnerNotification = async (input: NotificationView) => {
      view = input;
      return true;
    };
    anyRuntime.notifyCriticalLlmError(new Error("OpenCode provider error: 没钱了，没钱了"), {
      model: "big-model/deepseek-v4.1-flash-1017",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(view);
    assert.match(view.title, /模型服务异常/);
    assert.deepEqual(
      view.actions?.map((item) => item.action),
      ["model_retry_failed", "model_error_dismiss"],
    );
    assert.equal(view.actions?.[1]?.label, "忽略");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
