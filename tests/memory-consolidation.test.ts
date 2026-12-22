import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { ApprovalView, OutboundMessage } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

function config(stateDir: string): LoadedConfig {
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
          bootstrap: {
            claimCodeEnv: "C",
            allowPrivateClaim: false,
            maxClaimAttemptsPer10Min: 5,
          },
          groups: [{ chatId: "oc_1", enabled: true }],
          receiveAllGroupMessages: true,
          rateLimit: { sendPerSecond: 1000, burst: 1000 },
        },
      },
      recovery: {
        enabled: false,
        onStartup: false,
        lookbackSeconds: 3600,
        maxMessages: 10,
        maxPlainMessagesPerGroup: 5,
        includeMentions: false,
        includeRelevantPlain: false,
        resumeTasks: false,
        resumeMaxAgeDays: 7,
        staleRunningMinutes: 30,
        nudgeHours: 0,
      },
      polling: {
        enabled: false,
        intervalSeconds: 180,
        pageSize: 50,
        maxPages: 20,
        lookbackSeconds: 3600,
        overlapSeconds: 60,
      },
      filter: {
        mode: "opencode",
        enabled: true,
        keywordPrefilter: true,
        apiKeyEnv: "K",
        model: "",
        maxMessagesPerBatch: 50,
        maxCharsPerMessage: 800,
        timeoutMs: 1000,
        minTaskConfidence: 0.7,
        minReviewConfidence: 0.5,
        profile: {
          name: "",
          role: "",
          keywords: [],
          excludeKeywords: [],
          projects: [],
          tasks: [],
        },
      },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: {
        enabled: false,
        allowNoReply: true,
        escalateWhenUnsure: true,
        analyzeBeforeEscalate: false,
        minAnswerConfidence: 0.6,
        decisionMentionText: "x",
        maxQuestionChars: 160,
        perSenderPerMinute: 60,
        perSenderConcurrent: 1,
        cooldownSeconds: 0,
        ownerBypass: true,
        overloadReply: "x",
        maxMessagesPerSenderPerRun: 20,
      },
      opencode: {
        baseUrl: "http://127.0.0.1:1",
        passwordEnv: "P",
        sessionTitlePrefix: "atme",
        keepSessions: true,
        sessionListVisible: true,
      },
      subagents: {
        enabled: true,
        analyst: "a",
        executor: "e",
        reviewer: "r",
        maxChildrenPerTask: 3,
        maxChildrenGlobal: 8,
        depth: 1,
        archiveAfterDays: 7,
        deleteAfterDays: 30,
      },
      directChat: { enabled: false, onlyOwner: true },
      context: {
        enabled: false,
        maxMessagesPerChat: 20,
        maxCharsPerMessage: 300,
        ttlDays: 7,
        maxChats: 100,
        includeInAnalysis: false,
        storeAnalysisSnippets: false,
        storeMentions: false,
        storeRelevantScan: false,
        storeOwnerDm: false,
        burstWindowSeconds: 15,
        burstWaitMs: 0,
        burstMaxMessages: 5,
        burstMaxChars: 4000,
        burstGrouping: false,
      },
      memory: {
        enabled: false,
        extract: false,
        maxEntries: 100,
        ttlDays: 90,
        pinnedKinds: [],
        injectLimit: 8,
        injectMaxChars: 2000,
        includeInAnalysis: false,
        autoExtractFromMentions: false,
        autoExtractFromAnalysis: false,
      },
      reply: {
        defaultStyle: "concise",
        maxChars: 80,
        detailMaxChars: 300,
        detailTriggers: [],
        requireApprovalForMentionMe: true,
        acknowledgeLongTasks: false,
        ackDelayMs: 0,
        ackText: "x",
      },
      concurrency: {
        global: 8,
        mentionConcurrency: 4,
        scanConcurrency: 1,
        perChat: 1,
        maxQueue: 100,
        mentionTimeoutMs: 5000,
        scanTimeoutMs: 5000,
        analysisTimeoutMs: 5000,
        maxRetries: 0,
        retryDelayMs: 1,
      },
      repos: [],
      policy: {
        defaultDenyGroups: true,
        autoReplyOnMention: false,
        groupWriteBack: false,
        requireMergeApproval: true,
        allowExternalModel: false,
        autoAnalyzeTasks: false,
        maxConcurrentExecutions: 2,
        approvalTimeoutHours: 24,
        executionTimeoutMinutes: 60,
        maxExecutionRetries: 0,
      },
      budget: {
        maxMessagesPerRun: 500,
        maxTokensPerRun: 50000,
        maxExecutionsPerDay: 10,
      },
      project: {
        mode: "explicit",
        worktree: "/tmp/x",
        allowlist: [],
        recentSessions: 20,
        maxAgeDays: 30,
        cacheSeconds: 60,
        bindChat: false,
        includeRecentSessionTitles: 5,
      },
    },
  } as unknown as LoadedConfig;
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
    };
  }
  async createSession() {
    return "ses_memory";
  }
  async prompt() {
    return "{}";
  }
  async deleteSession() {}
  async getSession() {
    return { id: "ses_memory", title: "", directory: "/tmp/x" };
  }
}

function adapter(): PlatformAdapter {
  return {
    platform: "feishu",
    capabilities: () => ({
      realtimeMentions: true,
      allGroupMessages: true,
      groupHistory: false,
      directMessage: true,
      reply: true,
      interactiveCard: true,
      buttons: true,
      threads: false,
      attachmentsInbound: true,
      identityVerify: true,
    }),
    start: async () => {},
    stop: async () => {},
    healthCheck: async () => ({ ok: true }),
    listMessages: async () => ({ messages: [] }),
    send: async () => ({ messageId: "s" }),
    reply: async () => ({ messageId: "r" }),
    renderApproval: (_v: ApprovalView): OutboundMessage => ({ kind: "text", text: "a" }),
    verifyActor: async () => true,
  };
}

test("pre-compaction memory consolidation stores durable items in chat memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-compact-memory-"));
  try {
    const loaded = config(dir);
    loaded.config.memory.enabled = true;
    loaded.config.memory.extract = true;
    const runtime = new ProxyRuntime({ platform: adapter(), bridge: new Bridge(), loaded });
    const rt = runtime as any;
    try {
      await runtime.start();
      rt.chatContext.append(
        "feishu:oc_1",
        {
          messageId: "m1",
          senderId: "u1",
          text: "我们决定灰度 10%",
          at: Date.now(),
          mentionMe: false,
          mentionBot: false,
        },
        { platform: "feishu", chatId: "oc_1" },
      );
      await rt.consolidateSessionMemory({
        sessionId: "ses_memory",
        role: "reply",
        chatId: "oc_1",
        sourceMessageIds: ["m1"],
        text: JSON.stringify({
          summary: "灰度方案已确认",
          facts: ["接口地址在配置里"],
          decisions: ["灰度 10%"],
          preferences: [],
          deadlines: [],
          open_questions: ["上线时间待确认"],
        }),
      });
      const records = rt.memory.query({ platform: "feishu", chatId: "oc_1", limit: 20 });
      assert.ok(records.some((item: any) => item.value === "灰度方案已确认" && item.kind === "outcome"));
      assert.ok(records.some((item: any) => item.value === "接口地址在配置里" && item.kind === "fact"));
      const decision = records.find((item: any) => item.value === "灰度 10%");
      assert.equal(decision?.kind, "decision");
      assert.equal(decision?.pinned, false);
      assert.deepEqual(decision?.sourceMessageIds, ["m1"]);
      const open = rt.memory
        .query({ platform: "feishu", chatId: "oc_1", text: "上线时间", limit: 20 })
        .find((item: any) => item.value === "上线时间待确认");
      assert.equal(open?.pinned, false);
      assert.ok(open?.tags.includes("open_question"));
    } finally {
      await runtime.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("periodic memory consolidation runs daily and writes chat memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-periodic-memory-"));
  try {
    const loaded = config(dir);
    loaded.config.memory.enabled = true;
    loaded.config.memory.extract = true;
    loaded.config.memory.consolidateEveryHours = 24;
    const calls: Array<{ sessionKey?: string; chatId?: string }> = [];
    const llm = {
      async complete(_messages: unknown[], _signal?: AbortSignal, options?: any) {
        calls.push({ sessionKey: options?.sessionKey, chatId: options?.chatId });
        return {
          text: JSON.stringify({
            summary: "日报流程已梳理",
            facts: ["日志表在 D3Afs"],
            decisions: ["每天下班前写日志"],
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
      { id: "m_periodic_0", role: "user", text: "今天开始整理日报", at: Date.now() - 3000 },
      { id: "m_periodic_1", role: "assistant", text: "日志表已经建好", at: Date.now() - 2000 },
      { id: "m_periodic_2", role: "user", text: "以后每天下班前写", at: Date.now() - 1000 },
    ];
    const runtime = new ProxyRuntime({ platform: adapter(), bridge, loaded, llm: llm as never });
    const rt = runtime as any;
    try {
      await runtime.start();
      rt.sessions.set("worker:reply:feishu:oc_1", "ses_periodic", "/tmp/x", {
        kind: "worker",
        chatId: "oc_1",
      });
      await rt.sweepMemoryConsolidation();
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.sessionKey, "oc_1");
      assert.equal(calls[0]?.chatId, "oc_1");
      const records = rt.memory.query({ platform: "feishu", chatId: "oc_1", limit: 20 });
      assert.ok(records.some((item: any) => item.value === "日志表在 D3Afs" && item.kind === "fact"));
      assert.ok(records.some((item: any) => item.value === "每天下班前写日志" && item.kind === "decision"));
      const state = JSON.parse(await readFile(join(dir, "memory-consolidation.json"), "utf8"));
      assert.ok(state.chats.oc_1.lastConsolidatedAt > 0);
      assert.ok(state.chats.oc_1.lastMessageAt > 0);
    } finally {
      await runtime.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const validMemory = {
  summary: "summary", facts: ["durable fact"], decisions: [], preferences: [], deadlines: [], open_questions: [],
};

test("periodic consolidation rejects foreign JSON and processes all same-time messages exactly once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-cursor-"));
  const loaded = config(dir);
  Object.assign(loaded.config.memory, { enabled: true, extract: true });
  const context = Array.from({ length: 61 }, (_, i) => ({ id: `msg_${i}`, role: "user", text: "note", at: 123 }));
  let reads = 0;
  const bridge = Object.assign(new Bridge(), { readSessionContext: async () => { reads++; return context; } });
  const seen: string[] = [];
  let invalid = true;
  const llm = { async complete(messages: { content: string }[]) {
    if (!invalid) seen.push(...JSON.parse(messages[1]!.content).messages.map((m: { id: string }) => m.id));
    return { text: JSON.stringify(invalid ? { unexpected: true } : validMemory) };
  } };
  const rt = new ProxyRuntime({ platform: adapter(), bridge: bridge as never, loaded, llm: llm as never }) as any;
  await rt.start();
  t.after(async () => { await rt.stop(); await rm(dir, { recursive: true, force: true }); });
  rt.sessions.set("worker:reply:feishu:oc_1", "ses_a", "/tmp/x", { kind: "worker", chatId: "oc_1" });
  await rt.sweepMemoryConsolidation();
  assert.equal(rt.memoryConsolidationState.get("oc_1")?.lastMessageAt ?? 0, 0);
  invalid = false;
  rt.memoryRetry.get("ses_a").after = 0;
  rt.lastMemoryConsolidationSweepAt = 0;
  await rt.sweepMemoryConsolidation();
  assert.equal(seen.length, 61);
  assert.equal(new Set(seen).size, 61);
  rt.lastMemoryConsolidationSweepAt = 0;
  await rt.sweepMemoryConsolidation();
  assert.equal(reads, 2);
  await rt.loadMemoryConsolidationState();
  rt.memoryConsolidationState.get("oc_1").lastConsolidatedAt = 0;
  rt.lastMemoryConsolidationSweepAt = 0;
  context.push({ id: "msg_new", role: "assistant", text: "more", at: 124 });
  await rt.sweepMemoryConsolidation();
  assert.equal(seen.length, 62);
});

test("prompt provenance survives reload, invalidates derived memory and excludes recalled turns", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-recall-memory-"));
  const loaded = config(dir);
  Object.assign(loaded.config.memory, { enabled: true, extract: true });
  const bridge = Object.assign(new Bridge(), {
    promptWithUsage: async () => ({ text: "ok", messageIds: ["msg_user", "msg_assistant"],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }),
    readSessionContext: async () => [
      { id: "msg_user", role: "user", text: "fact", at: 1 },
      { id: "msg_assistant", role: "assistant", text: "ack", at: 2 },
    ],
  });
  const rt = new ProxyRuntime({ platform: adapter(), bridge: bridge as never, loaded,
    llm: { complete: async () => ({ text: JSON.stringify(validMemory) }) } as never }) as any;
  await rt.start();
  t.after(async () => { await rt.stop(); await rm(dir, { recursive: true, force: true }); });
  const meta = { role: "dm_summary", chatId: "oc_1", sourceMessageIds: ["om_source"] };
  rt.sessions.set("group:feishu:oc_1", "ses_a", "/tmp/x", { kind: "group", chatId: "oc_1" });
  await rt.sessionManager.prompt("ses_a", { title: "test", directory: "/tmp/x", text: "fact" }, meta);
  const messages = await rt.sessionManager.readSessionContext("ses_a");
  await rt.consolidateSessionFromContext({ ...meta, sessionId: "ses_a", messages });
  const query = () => rt.memory.query({ platform: "feishu", chatId: "oc_1", limit: 20 });
  assert.ok(query().some((item: any) => item.sourceMessageIds.includes("om_source")));
  await rt.onMessageRecalled({ chatId: "oc_1", platform: "feishu", messageId: "om_source" });
  assert.equal(query().length, 0);
  const saved = JSON.parse(await readFile(join(rt.groupState.dirFor("oc_1"), "sessions.json"), "utf8"));
  assert.deepEqual(saved.sessions["group:feishu:oc_1"].messageSources.msg_user, []);
  assert.deepEqual(await rt.sessionManager.readSessionContext("ses_a"), []);
});
