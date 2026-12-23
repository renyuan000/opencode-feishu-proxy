import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppConfig, LoadedConfig } from "../src/core/config.js";
import { TaskService } from "../src/core/task-service.js";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type {
  CapabilitySet,
  IncomingMessage,
  NotificationView,
  OutboundMessage,
  OutboundTarget,
  TaskRecord,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

function message(id: string, text: string, at = Date.now()): IncomingMessage {
  return {
    platform: "feishu",
    messageId: id,
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "cary", displayName: "cary" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: at,
    rawType: "text",
  };
}

function taskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = Date.now();
  return {
    id: "task_related",
    platform: "feishu",
    chatId: "chat",
    chatName: "产品群",
    messageIds: ["m1"],
    source: "mention_me",
    requester: { platform: "feishu", id: "cary", displayName: "cary" },
    title: "调试 asd-transform 超时",
    excerpt: "元哥, 现在空吗 调试一下",
    keywords: [],
    relevance: { reason: "test", confidence: 9 },
    dedupKey: "related",
    actionability: "task",
    state: "analyzing",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("ensureTask merges related same-sender block into new task", async () => {
  const saved = new Map<string, TaskRecord>();
  const block = [message("m1", "元哥, 现在空吗 调试一下", 1000), message("m2", "看看log", 2000)];
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: {} as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async () => true,
    sendApproval: async () => {},
    relatedMergeMessages: async () => block,
  } as any);

  const task = await service.ensureTask(message("m2", "看看log", 2000), undefined, "group_scan", {
    autoAnalyze: false,
  });
  assert.ok(task);
  assert.deepEqual(task?.messageIds.sort(), ["m1", "m2"]);
  assert.match(task?.excerpt ?? "", /看看log/);
  assert.match(task?.excerpt ?? "", /调试一下/);
});

test("ensureTask attaches related followup to an existing active task", async () => {
  const saved = new Map<string, TaskRecord>();
  const existing = taskRecord({ state: "candidate" });
  saved.set(existing.id, existing);
  const block = [message("m1", "元哥, 现在空吗 调试一下", 1000), message("m2", "看看log", 2000)];
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: {} as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async () => true,
    sendApproval: async () => {},
    relatedMergeMessages: async () => block,
  } as any);

  const returned = await service.ensureTask(message("m2", "看看log", 2000), undefined, "group_scan", {
    autoAnalyze: false,
  });
  assert.equal(returned?.id, existing.id);
  assert.equal(saved.size, 1);
  assert.ok(returned?.messageIds.includes("m1"));
  assert.ok(returned?.messageIds.includes("m2"));
  assert.match(returned?.excerpt ?? "", /看看log/);
});

class Adapter implements PlatformAdapter {
  readonly platform = "feishu";
  sent: OutboundMessage[] = [];
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet { return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }; }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) { this.sent.push(message); return { messageId: `s${this.sent.length}` }; }
  async updateMessage(messageId: string, message: OutboundMessage) { this.updates.push({ messageId, message }); }
  async reply() { return { messageId: "r" }; }
  renderNotification(view: NotificationView): OutboundMessage { return { kind: "card", card: { title: view.title } }; }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any { return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } }; }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

function runtimeConfig(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "chat", name: "产品群", enabled: true }], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 24 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme" },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: false, onlyOwner: true },
      context: { enabled: true, maxMessagesPerChat: 50, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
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

test("runtime merges related group followup into active task and updates card in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-related-"));
  try {
    const adapter = new Adapter();
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const user = JSON.parse(messages.find((item) => item.role === "user")?.content ?? "{}");
        return {
          text: JSON.stringify({
            results: (user.followups ?? []).map((item: { message_id?: string }) => ({
              message_id: item.message_id,
              same_matter: true,
              reason: "补充同一调试事项",
            })),
          }),
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded: runtimeConfig(dir),
      llm: llm as never,
    });
    await runtime.start();
    const anyRuntime = runtime as any;
    const firstAt = Date.now() - 5000;
    const secondAt = Date.now();
    const first = message("m1", "元哥, 现在空吗 调试一下", firstAt);
    const second = message("m2", "看看log", secondAt);
    for (const item of [first, second]) {
      anyRuntime.chatContext.append(
        "feishu:chat",
        {
          messageId: item.messageId,
          senderId: item.sender.id,
          ...(item.sender.displayName ? { senderName: item.sender.displayName } : {}),
          text: item.text,
          at: item.createdAt,
          mentionMe: false,
          mentionBot: false,
          origin: "group_all",
        },
        { platform: "feishu", chatId: "chat", chatName: "产品群" },
      );
    }
    const task = taskRecord({ id: "task_active", messageIds: ["m1"], candidateMessageId: "card1" });
    await anyRuntime.tasks.save(task);

    const attached = await anyRuntime.attachRelatedGroupFollowup(second);
    assert.equal(attached, true);
    const saved = await anyRuntime.tasks.get("task_active");
    assert.ok(saved?.messageIds.includes("m1"));
    assert.ok(saved?.messageIds.includes("m2"));
    assert.ok(saved?.supplements?.some((item: any) => item.messageId === "m2"));
    assert.equal(saved?.analysisPendingAt !== undefined, true);
    assert.equal(adapter.updates.length, 1);
    assert.equal(adapter.updates[0]?.messageId, "card1");
    assert.equal(adapter.sent.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
