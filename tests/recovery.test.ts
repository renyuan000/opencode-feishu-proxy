import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import { TaskStore } from "../src/core/task-store.js";
import { SentReplyStore } from "../src/core/sent-reply-store.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type {
  ApprovalView,
  CapabilitySet,
  IncomingMessage,
  OutboundMessage,
  OutboundTarget,
  TaskRecord,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import { ensureTestGroup, testGroupDir } from "./group-state.js";

function taskStore(stateDir: string): TaskStore {
  const groupDir = testGroupDir(stateDir, "chat");
  return new TaskStore(groupDir, undefined, join(groupDir, "cache", "state.db"));
}

function config(stateDir: string, resume = true): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: {
        feishu: {
          enabled: true,
          appId: "cli",
          appSecretEnv: "X",
          domain: "feishu",
          botOpenId: "bot",
          me: { openId: "owner" },
          approvers: [],
          bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 },
          groups: [{ chatId: "chat", enabled: true }],
          receiveAllGroupMessages: false,
          rateLimit: { sendPerSecond: 1000, burst: 1000 },
        },
      },
      recovery: {
        enabled: true,
        onStartup: false,
        lookbackSeconds: 3600,
        maxMessages: 100,
        maxPlainMessagesPerGroup: 20,
        includeMentions: true,
        includeRelevantPlain: true,
        resumeTasks: resume,
        resumeMaxAgeDays: 7,
        staleRunningMinutes: 1,
        nudgeHours: 0,
      },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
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
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15,
        burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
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
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      project: { mode: "explicit", worktree: "/repo/demo", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as LoadedConfig;
}

class Adapter implements PlatformAdapter {
  readonly platform = "feishu";
  sent: string[] = [];
  messages: IncomingMessage[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: true, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: this.messages }; }
  async send(_t: OutboundTarget, m: OutboundMessage) {
    this.sent.push(m.kind === "text" ? m.text : "[card]");
    return { messageId: "s" };
  }
  async reply() { return { messageId: "r" }; }
  renderApproval(_v: ApprovalView): OutboundMessage { return { kind: "text", text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession() { return "s"; }
  async prompt() { return "analysis"; }
  async deleteSession() {}
}

function task(state: TaskRecord["state"], updatedAt = Date.now()): TaskRecord {
  return {
    id: "task_open",
    platform: "feishu",
    chatId: "chat",
    messageIds: ["m1"],
    source: "mention_me",
    requester: { platform: "feishu", id: "u1" },
    title: "补支付灰度文档",
    excerpt: "补支付灰度文档",
    keywords: [],
    relevance: { reason: "test", confidence: 1 },
    dedupKey: "dedup_open",
    state,
    createdAt: updatedAt,
    updatedAt,
  };
}

test("resume re-analyzes running tasks and nudges stale approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save(task("analyzing"));
    await store.save({
      ...task("awaiting_approval", Date.now() - 2 * 3600_000),
      id: "task_wait",
      dedupKey: "dedup_wait",
    });
    await store.close();
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 150));
    const reloaded = taskStore(dir);
    await reloaded.load();
    const open = await reloaded.get("task_open");
    const wait = await reloaded.get("task_wait");
    assert.ok(open);
    assert.ok(wait);
    assert.notEqual(open?.state, "analyzing");
    assert.ok(wait?.lastNudgeAt);
    assert.ok(
      adapter.sent.some(
        (text) =>
          text.includes("未完成任务提醒 · chat") && text.includes("awaiting_approval · 1 条"),
      ),
    );
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not nudge a question that already has a sent reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-answered-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save({
      ...task("awaiting_approval", Date.now() - 2 * 3600_000),
      actionability: "question",
    });
    await store.close();
    const sent = new SentReplyStore(join(testGroupDir(dir, "chat"), "sent-replies.json"));
    await sent.add({
      platform: "feishu",
      chatId: "chat",
      senderLabel: "member",
      sourceMessageId: "m1",
      sentMessageId: "sent1",
      text: "answer",
      sourceText: "question",
      sentAt: Date.now(),
    });
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    const reloaded = taskStore(dir);
    await reloaded.load();
    assert.equal((await reloaded.get("task_open"))?.state, "done");
    assert.equal(adapter.sent.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("groups pending task reminders by chat into one card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save({
      ...task("needs_info", Date.now() - 2 * 3600_000),
      id: "task_needs_a",
      dedupKey: "dedup_needs_a",
      title: "任务 A",
      messageLink: "https://applink.feishu.cn/client/chat/open?openChatId=chat&position=7",
    });
    await store.save({
      ...task("needs_info", Date.now() - 3600_000),
      id: "task_needs_b",
      dedupKey: "dedup_needs_b",
      title: "任务 B",
    });
    await store.close();
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 150));
    const reminders = adapter.sent.filter((text) => text.includes("未完成任务提醒"));
    assert.equal(reminders.length, 1);
    assert.match(reminders[0]!, /未完成任务提醒 · chat/);
    assert.match(reminders[0]!, /needs_info · 2 条/);
    assert.match(reminders[0]!, /任务 A/);
    assert.match(reminders[0]!, /任务 B/);
    assert.match(reminders[0]!, /打开原消息/);
    assert.match(reminders[0]!, /position=7/);
    assert.equal(adapter.sent.filter((text) => text.startsWith("启动恢复：")).length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recent nudge timestamp suppresses duplicate pending reminder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save({
      ...task("needs_info", Date.now() - 2 * 3600_000),
      id: "task_nudged",
      dedupKey: "dedup_nudged",
      lastNudgeAt: Date.now(),
    });
    await store.close();
    const cfg = config(dir);
    cfg.config.recovery.nudgeHours = 24;
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!adapter.sent.some((text) => text.includes("未完成任务提醒")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fresh awaiting approval task is not nudged immediately on startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save({
      ...task("awaiting_approval", Date.now()),
      id: "task_fresh",
      dedupKey: "dedup_fresh",
    });
    await store.close();
    const cfg = config(dir);
    cfg.config.recovery.nudgeHours = 24;
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!adapter.sent.some((text) => text.includes("未完成任务提醒")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resume pauses stale executing tasks instead of replaying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    await store.save(task("executing", Date.now() - 10 * 60_000));
    await store.close();
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 100));
    const reloaded = taskStore(dir);
    await reloaded.load();
    const executing = await reloaded.get("task_open");
    assert.equal(executing?.state, "awaiting_approval");
    assert.ok(adapter.sent.some((text) => text.includes("执行被中断")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recovery pull skips already processed messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-"));
  try {
    const adapter = new Adapter();
    adapter.messages = [
      {
        platform: "feishu",
        messageId: "old",
        chat: { id: "chat", kind: "group" },
        sender: { platform: "feishu", id: "u1" },
        senderType: "user",
        text: "@机器人 支付灰度怎么配",
        mentions: [{ platform: "feishu", id: "bot" }],
        createdAt: Date.now(),
        rawType: "text",
      },
    ];
    const cfg = config(dir);
    cfg.config.recovery.onStartup = false;
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg });
    await runtime.start();
    await (runtime as any).markProcessed(adapter.messages[0]);
    (runtime as any).historyMentions.add("feishu:old", "chat");
    await (runtime as any).historyMentions.flush();
    cfg.config.recovery.onStartup = true;
    const before = adapter.sent.length;
    await runtime.recoverOnStartup();
    assert.equal(adapter.sent.length, before);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("needs_info task notification suppresses immediate recovery duplicate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-nudge-"));
  try {
    await ensureTestGroup(dir, "chat");
    const cfg = config(dir);
    cfg.config.recovery.nudgeHours = 24;
    const store = taskStore(dir);
    await store.load();
    await store.save({
      ...task("needs_info", Date.now() - 3600_000),
      id: "task_needs_done",
      dedupKey: "dedup_needs_done",
      lastNudgeAt: Date.now(),
    });
    await store.close();
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg });
    await runtime.start();
    await runtime.recoverOnStartup();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!adapter.sent.some((text) => text.includes("未完成任务提醒")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resumes interrupted verifying tasks when a successful execution record exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-resume-"));
  try {
    const groupDir = await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    const staleAt = Date.now() - 10 * 60_000;
    await store.save({
      ...task("verifying", staleAt),
      id: "task_resume",
      dedupKey: "dedup_resume",
      createdAt: staleAt,
      updatedAt: staleAt,
    });
    await store.close();
    await mkdir(join(groupDir, "analyses", "task_resume"), { recursive: true });
    await writeFile(join(groupDir, "analyses", "task_resume", "index.json"), JSON.stringify({ version: 1 }));
    await writeFile(
      join(groupDir, "analyses", "task_resume", "1.json"),
      JSON.stringify({
        taskId: "task_resume",
        version: 1,
        needsInfo: false,
        deliverable: "code",
        goal: "test",
        scope: [],
        outOfScope: [],
        repos: ["repo"],
        files: [],
        plan: [],
        commands: [],
        risks: [],
        openQuestions: [],
        acceptanceCriteria: [],
        model: "test",
        createdAt: staleAt,
        planHash: "hash",
      }),
    );
    await mkdir(join(groupDir, "executions"), { recursive: true });
    await writeFile(
      join(groupDir, "executions", "task_resume.json"),
      JSON.stringify({
        taskId: "task_resume",
        approvalPlanHash: "hash",
        repoId: "repo",
        worktree: "/tmp/wt-resume",
        branch: "atme/task_resume",
        baseCommit: "abc",
        status: "succeeded",
        commands: [],
        testResult: { passed: true, summary: "passed" },
        diffStat: "M feature.txt",
        deliveries: [
          {
            repoId: "repo",
            repoPath: "/tmp/repo",
            defaultBranch: "main",
            worktree: "/tmp/wt-resume",
            branch: "atme/task_resume",
            baseCommit: "abc",
            allowPush: false,
            allowMerge: false,
            allowTag: false,
          },
        ],
        startedAt: staleAt,
        finishedAt: staleAt + 1000,
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    const reloaded = taskStore(dir);
    await reloaded.load();
    const resumed = await reloaded.get("task_resume");
    assert.equal(resumed?.state, "done");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("interrupted executing task without successful execution record still waits for re-approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recovery-noresume-"));
  try {
    await ensureTestGroup(dir, "chat");
    const store = taskStore(dir);
    await store.load();
    const staleAt = Date.now() - 10 * 60_000;
    await store.save({
      ...task("executing", staleAt),
      id: "task_stuck",
      dedupKey: "dedup_stuck",
      createdAt: staleAt,
      updatedAt: staleAt,
    });
    await store.close();
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.recoverOnStartup();
    const reloaded = taskStore(dir);
    await reloaded.load();
    assert.equal((await reloaded.get("task_stuck"))?.state, "awaiting_approval");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startup recovery does not commit a partial history window", async () => {
  const { RecoveryService } = await import("../src/core/recovery-service.js");
  const cfg = config("unused", false).config;
  cfg.recovery.onStartup = true;
  cfg.recovery.maxPlainMessagesPerGroup = 2;
  const end = Date.now();
  const messages = Array.from({ length: 4 }, (_, i) => ({
    platform: "feishu", messageId: `m${i}`, createdAt: end - 300000 + i,
  }));
  const seen: string[] = [];
  const { CursorStore } = await import("../src/core/cursor.js");
  const cursors = new CursorStore({ file: "unused" });
  cursors.flush = async () => {};
  cursors.set("chat", end - 600000);
  const tokens: Array<string | undefined> = [];
  const recovery = new RecoveryService({
    config: cfg, groupIds: new Set(["chat"]), logger: { info() {}, error() {}, warn() {} },
    platform: {
      capabilities: () => ({ groupHistory: true }),
      listMessages: async ({ cursor }: { cursor?: string }) => {
        tokens.push(cursor);
        return cursor === "next"
          ? { messages: [{ ...messages[0], messageId: "m4" }] }
          : { messages, nextCursor: "next" };
      },
    },
    dedup: { has: (key: string) => seen.includes(key) }, historyMentions: { flush: async () => {} },
    cursors,
    isMention: () => false,
    ingestBatch: async (batch: IncomingMessage[]) => seen.push(...batch.map(m => `feishu:${m.messageId}`)),
  } as never);
  await recovery.recoverOnStartup();
  assert.equal(cursors.get("chat"), end - 600000);
  assert.equal(seen.length, 2);
  await recovery.recoverOnStartup();
  assert.equal(new Set(seen).size, 4);
  assert.equal(cursors.get("chat"), end - 600000);
  await recovery.recoverOnStartup();
  assert.deepEqual(tokens, [undefined, undefined, "next"]);
  assert.equal(new Set(seen).size, 5);
  assert.ok(cursors.get("chat")! >= end);
  assert.equal(cursors.getPendingPage("chat"), undefined);
});
