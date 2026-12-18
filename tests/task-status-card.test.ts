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
  NotificationView,
  OutboundMessage,
  OutboundTarget,
  PlatformAction,
  PlatformActionResult,
  TaskRecord,
} from "../src/core/types.js";
import { resetCardUpdateThrottle } from "../src/core/card-lifecycle.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

function cfg(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "chat", name: "产品群", enabled: true }], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme" },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: false, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: false, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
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
  sent: OutboundMessage[] = [];
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  handlers?: Parameters<PlatformAdapter["start"]>[0];
  async start(handlers?: Parameters<PlatformAdapter["start"]>[0]) { this.handlers = handlers; }
  async stop(): Promise<void> {}
  async act(action: PlatformAction): Promise<PlatformActionResult> {
    return this.handlers!.onAction(action);
  }
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) {
    this.sent.push(message);
    return { messageId: `s${this.sent.length}` };
  }
  async updateMessage(messageId: string, message: OutboundMessage) {
    this.updates.push({ messageId, message });
  }
  async reply() { return { messageId: "r" }; }
  renderNotification(view: NotificationView): OutboundMessage {
    return { kind: "card", card: { title: view.title } };
  }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
    };
  }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

function view(title: string): NotificationView {
  return {
    title,
    sections: [{ title: "任务", detail: "detail" }],
    actions: [{ label: "删除", action: "task_delete_request", taskId: "task_status", type: "danger" }],
  };
}

test("task status cards update in place instead of sending new cards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-status-card-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task: TaskRecord = {
      id: "task_status",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m1"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1" },
      title: "确认/完成服务部署到 118",
      excerpt: "确认/完成服务部署到 118",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "status-card",
      actionability: "task",
      state: "analyzing",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await anyRuntime.tasks.save(task);

    const first = await anyRuntime.sendTaskStatusCard(task.id, view("任务 · 产品群"));
    assert.equal(first.ok, true);
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.updates.length, 0);
    const saved = await anyRuntime.tasks.get(task.id);
    assert.equal(saved?.statusCardMessageId, "s1");

    const second = await anyRuntime.sendTaskStatusCard(task.id, view("任务分析超时 · 产品群"));
    assert.equal(second.ok, true);
    assert.equal(second.messageId, "s1");
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.updates.length, 1);
    assert.equal(adapter.updates[0]?.messageId, "s1");

    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function statusTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task_status",
    platform: "feishu",
    chatId: "chat",
    chatName: "产品群",
    messageIds: ["m1"],
    source: "mention_me",
    requester: { platform: "feishu", id: "u1" },
    title: "确认/完成服务部署到 118",
    excerpt: "确认/完成服务部署到 118",
    keywords: [],
    relevance: { reason: "", confidence: 1 },
    dedupKey: "status-card",
    actionability: "task",
    state: "analyzing",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("status card survives a runtime restart and updates in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-status-restart-"));
  try {
    const firstAdapter = new Adapter();
    const first = new ProxyRuntime({ platform: firstAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await first.start();
    const firstRuntime = first as any;
    await firstRuntime.tasks.save(statusTask());
    const sent = await firstRuntime.sendTaskStatusCard("task_status", view("任务 · 产品群"));
    assert.equal(sent.messageId, "s1");
    await first.stop();

    const secondAdapter = new Adapter();
    const second = new ProxyRuntime({ platform: secondAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await second.start();
    const secondRuntime = second as any;
    const updated = await secondRuntime.sendTaskStatusCard("task_status", view("任务分析超时 · 产品群"));
    assert.equal(updated.messageId, "s1");
    assert.equal(secondAdapter.sent.length, 0);
    assert.equal(secondAdapter.updates.length, 1);
    assert.equal(secondAdapter.updates[0]?.messageId, "s1");
    await second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("analysis progress card survives a runtime restart and updates in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-progress-restart-"));
  try {
    const firstAdapter = new Adapter();
    const first = new ProxyRuntime({ platform: firstAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await first.start();
    const firstRuntime = first as any;
    const task = statusTask();
    await firstRuntime.tasks.save(task);
    await firstRuntime.updateAnalysisProgress(task, "读取上下文", "正在整理");
    assert.equal(firstAdapter.sent.length, 1);
    await first.stop();

    resetCardUpdateThrottle();
    const secondAdapter = new Adapter();
    const second = new ProxyRuntime({ platform: secondAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await second.start();
    const secondRuntime = second as any;
    const reloaded = await secondRuntime.tasks.get("task_status");
    await secondRuntime.updateAnalysisProgress(reloaded, "核实分析", "正在核实");
    assert.equal(secondAdapter.sent.length, 0);
    assert.equal(secondAdapter.updates.length, 1);
    assert.equal(secondAdapter.updates[0]?.messageId, "s1");
    await second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("delete cancel restores the original card even after a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delete-restart-"));
  try {
    const firstAdapter = new Adapter();
    const first = new ProxyRuntime({ platform: firstAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await first.start();
    const firstRuntime = first as any;
    await firstRuntime.tasks.save(statusTask());
    await firstRuntime.sendTaskStatusCard("task_status", view("任务完成 · 产品群"));
    const request = await firstAdapter.act({
      platform: "feishu",
      actionId: "del-req",
      taskId: "task_status",
      action: "task_delete_request",
      chatId: "dm",
      messageId: "s1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(request.ok, true);
    await first.stop();

    const secondAdapter = new Adapter();
    const second = new ProxyRuntime({ platform: secondAdapter, bridge: new Bridge(), loaded: cfg(dir) });
    await second.start();
    const cancel = await secondAdapter.act({
      platform: "feishu",
      actionId: "del-cancel",
      taskId: "task_status",
      action: "task_delete_cancel",
      chatId: "dm",
      messageId: "s1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(cancel.ok, true);
    const rendered = cancel.card as { title?: string } | undefined;
    assert.equal(rendered?.title, "任务完成 · 产品群");
    await second.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("status card reuses the analysis progress card in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-status-reuse-progress-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = statusTask({ statusCardMessageId: undefined });
    await anyRuntime.tasks.save(task);
    anyRuntime.taskLinks.upsertNotification({
      taskId: task.id,
      chatId: task.chatId,
      kind: "progress",
      title: "正在分析 · 产品群",
      summary: task.title,
      cardMessageId: "progress_card_1",
    });

    const updated = await anyRuntime.sendTaskStatusCard(task.id, view("任务分析超时 · 产品群"));
    assert.equal(updated.messageId, "progress_card_1");
    assert.equal(adapter.sent.length, 0);
    assert.equal(adapter.updates.length, 1);
    assert.equal(adapter.updates[0]?.messageId, "progress_card_1");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("canceling a task updates the task card to canceled in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-status-cancel-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const cancelTask = statusTask({ id: "task_abc123def456", state: "analyzing" });
    await anyRuntime.tasks.save(cancelTask);
    anyRuntime.taskLinks.upsertNotification({
      taskId: cancelTask.id,
      chatId: "chat",
      kind: "progress",
      title: "正在分析 · 产品群",
      summary: "确认/完成服务部署到 118",
      cardMessageId: "progress_card_cancel",
    });
    const result = await adapter.act({
      platform: "feishu",
      actionId: "cancel1",
      taskId: cancelTask.id,
      action: "task_cancel",
      chatId: "dm",
      messageId: "progress_card_cancel",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(result.ok, true);
    const saved = await anyRuntime.tasks.get(cancelTask.id);
    assert.equal(saved?.state, "canceled");
    assert.equal(adapter.updates.length, 1);
    assert.equal(adapter.updates[0]?.messageId, "progress_card_cancel");
    const card = adapter.updates[0]?.message as { card?: { title?: string } };
    assert.match(JSON.stringify(card), /任务已取消/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
