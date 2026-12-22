import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import { OpenCodeLlmClient } from "../src/core/opencode-llm.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { ApprovalView, CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import type { SessionMeta, SessionRecord } from "../src/core/session-store.js";

function config(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "oc_1", enabled: true }], receiveAllGroupMessages: true, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 10, maxPlainMessagesPerGroup: 5, includeMentions: false, includeRelevantPlain: false, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "opencode", enabled: true, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "x", maxQuestionChars: 160, perSenderPerMinute: 60, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "x", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:1", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      subagents: { enabled: true, analyst: "a", executor: "e", reviewer: "r", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: false, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: false, storeRelevantScan: false, storeOwnerDm: false, burstWindowSeconds: 15,
        burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 100, ttlDays: 90, pinnedKinds: [], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: [], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "x" },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      project: { mode: "explicit", worktree: "/tmp/x", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as unknown as LoadedConfig;
}

class Bridge implements OpenCodeBridge {
  created: string[] = [];
  deleted: string[] = [];
  archived: string[] = [];
  cleared: string[] = [];
  clearKeep: number[] = [];
  prompts: string[] = [];
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession(input: { title: string }) {
    const id = `ses_${this.created.length + 1}`;
    this.created.push(input.title);
    return id;
  }
  async prompt(id: string) { this.prompts.push(id); return "{}"; }
  async deleteSession(id: string) { this.deleted.push(id); }
  async clearSessionMessages(id: string, _directory?: string, keepRecent = 0) {
    this.cleared.push(id);
    this.clearKeep.push(keepRecent);
  }
  async archiveSession(id: string) { this.archived.push(id); }
  async getSession() { return { id: "x", title: "x", directory: "/tmp/x" }; }
}

function adapter(): PlatformAdapter {
  return {
    platform: "feishu",
    capabilities: () => ({ realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }),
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

test("filter client retries failed ephemeral cleanup", async () => {
  const bridge = new Bridge();
  let attempts = 0;
  const originalDelete = bridge.deleteSession.bind(bridge);
  bridge.deleteSession = async (id: string) => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary delete failure");
    await originalDelete(id);
  };
  const client = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
  });
  await client.complete([{ role: "user", content: "x" }]);
  assert.equal(attempts, 2);
  assert.equal(bridge.deleted.length, 1);
});

test("filter client deletes its session every time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-growth-"));
  try {
    const bridge = new Bridge();
    const client = new OpenCodeLlmClient({
      bridge,
      directory: "/tmp/x",
      titlePrefix: "atme",
    });
    await client.complete([{ role: "user", content: "x" }]);
    await client.complete([{ role: "user", content: "y" }]);
    assert.equal(bridge.created.length, 2);
    assert.equal(bridge.deleted.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent filter client rehydrates from the session registry", async () => {
  const bridge = new Bridge();
  const records = new Map<string, SessionRecord>();
  const store = {
    get: (key: string) => records.get(key),
    set: (key: string, sessionId: string, directory: string, meta?: SessionMeta) => {
      const now = Date.now();
      records.set(key, {
        sessionId,
        directory,
        updatedAt: now,
        createdAt: now,
        ...meta,
        kind: meta?.kind ?? "filter",
      });
    },
    delete: (key: string) => { records.delete(key); },
  };
  const first = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
    sessionStore: store,
  });
  await first.complete([{ role: "user", content: "a" }], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  const key = [...records.keys()][0]!;
  assert.equal(records.get(key)?.kind, "filter");
  assert.equal(records.get(key)?.chatId, "oc_1");
  const second = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
    sessionStore: store,
  });
  await second.complete([{ role: "user", content: "b" }], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  assert.equal(bridge.cleared.at(-1), "ses_1");
  assert.equal(bridge.clearKeep.at(-1), 0);
});

test("persistent filter client reuses one session per chat and clears messages", async () => {
  const bridge = new Bridge();
  const client = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
  });
  await client.complete([{ role: "user", content: "a" }], undefined, { sessionKey: "oc_1" });
  await client.complete([{ role: "user", content: "b" }], undefined, { sessionKey: "oc_1" });
  await client.complete([{ role: "user", content: "c" }], undefined, { sessionKey: "oc_2" });
  assert.equal(bridge.created.length, 2);
  assert.deepEqual(bridge.cleared, ["ses_1"]);
  assert.equal(bridge.deleted.length, 0);
});

test("permissions allow configured projects, keep unknown dirs restricted and guard sensitive paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-permissions-"));
  try {
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter(), bridge, loaded: config(dir) });
    const anyRuntime = runtime as any;
    const owner = anyRuntime.ownerDmPermission as Array<{ permission: string; pattern: string; action: string }>;
    const readOnly = anyRuntime.readOnlyPermission as Array<{ permission: string; pattern: string; action: string }>;
    const execution = anyRuntime.executionPermission as Array<{ permission: string; pattern: string; action: string }>;
    const has = (rules: typeof owner, permission: string, pattern: string, action: string) =>
      rules.some((rule) => rule.permission === permission && rule.pattern === pattern && rule.action === action);
    assert.equal(has(owner, "edit", "*", "allow"), true);
    assert.equal(has(owner, "bash", "*", "allow"), true);
    assert.equal(has(owner, "external_directory", "*", "ask"), true);
    assert.equal(has(owner, "external_directory", "/tmp/x", "allow"), true);
    assert.equal(has(owner, "external_directory", "/tmp/x/**", "allow"), true);
    assert.equal(has(owner, "bash", "*rm -rf /tmp/x*", "deny"), true);
    assert.equal(has(owner, "bash", "*git reset --hard*", "ask"), true);
    assert.equal(has(owner, "read", "**/.env", "ask"), true);
    assert.equal(has(owner, "read", "**/.ssh/**", "ask"), true);
    assert.equal(has(owner, "bash", "*cat*.ssh*", "ask"), true);
    assert.equal(has(owner, "bash", "*.ssh*", "ask"), false);
    assert.equal(has(readOnly, "edit", "*", "deny"), true);
    assert.equal(has(readOnly, "bash", "*", "deny"), true);
    assert.equal(has(readOnly, "external_directory", "*", "deny"), true);
    assert.equal(has(readOnly, "external_directory", "/tmp/x", "allow"), true);
    assert.equal(has(readOnly, "read", "**/.env", "deny"), true);
    assert.equal(has(execution, "edit", "*", "allow"), true);
    assert.equal(has(execution, "bash", "*", "allow"), true);
    assert.equal(has(execution, "external_directory", "*", "ask"), true);
    assert.equal(has(execution, "external_directory", "/tmp/x", "allow"), true);
    assert.equal(has(execution, "bash", "*git reset --hard*", "ask"), true);
    assert.equal(has(execution, "read", "**/auth.json", "ask"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("remembered owner project is persisted and added to allowed permission paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-known-project-"));
  const project = join(dir, "extra-project");
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(project, { recursive: true });
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter(), bridge, loaded: config(dir) });
    const anyRuntime = runtime as any;
    await anyRuntime.rememberProjectsFromMessage(`看看 ${project} 里有什么`);
    assert.equal(anyRuntime.allowedProjectPaths.has(project), true);
    await anyRuntime.rememberProjectsFromMessage(`上 ${project}里检查一下`);
    assert.equal(anyRuntime.allowedProjectPaths.has(project), true);
    const hasRule = (rules: Array<{ permission: string; pattern: string; action: string }>) =>
      rules.some(
        (rule) =>
          rule.permission === "external_directory" &&
          rule.pattern === project &&
          rule.action === "allow",
      );
    assert.equal(hasRule(anyRuntime.ownerDmPermission), true);
    assert.equal(hasRule(anyRuntime.readOnlyPermission), true);
    assert.equal(hasRule(anyRuntime.executionPermission), true);
    await anyRuntime.knownProjects.flush();
    const saved = JSON.parse(
      await (await import("node:fs/promises")).readFile(join(dir, "known-projects.json"), "utf8"),
    ) as { projects: Array<{ path: string }> };
    assert.ok(saved.projects.some((item) => item.path === project));
    await anyRuntime.rememberProjectsFromMessage(`敏感目录 ${join(dir, ".env")}`);
    assert.equal(anyRuntime.allowedProjectPaths.has(join(dir, ".env")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("coordinator is reused and children are capped per task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-growth-"));
  try {
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter(), bridge, loaded: config(dir) });
    const anyRuntime = runtime as unknown as {
      createChildSession(input: Record<string, unknown>): Promise<{ sessionId: string; release: () => void }>;
    };
    const a = await anyRuntime.createChildSession({ platform: "feishu", chatId: "oc_1", directory: "/tmp/x", title: "r1", role: "reply", taskId: "t1" });
    const b = await anyRuntime.createChildSession({ platform: "feishu", chatId: "oc_1", directory: "/tmp/x", title: "r2", role: "reply", taskId: "t1" });
    const c = await anyRuntime.createChildSession({ platform: "feishu", chatId: "oc_1", directory: "/tmp/x", title: "r3", role: "reply", taskId: "t1" });
    await assert.rejects(
      anyRuntime.createChildSession({ platform: "feishu", chatId: "oc_1", directory: "/tmp/x", title: "r4", role: "reply", taskId: "t1" }),
      /max 3/,
    );
    const coordinators = bridge.created.filter((title) => title === "atme:chat:oc_1");
    assert.equal(coordinators.length, 1);
    a.release();
    b.release();
    c.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent filter client aborts a busy session and reuses it instead of recreating", async () => {
  const bridge = new Bridge();
  let busy = true;
  const aborted: string[] = [];
  const switched: Array<{ id: string; model: string }> = [];
  bridge.getClient = () => ({
    project: { list: async () => ({ data: [] }) },
    experimental: { session: { list: async () => ({ data: [] }) } },
    session: {
      status: async () => ({ data: busy ? { ses_1: { type: "busy" } } : {} }),
    },
  });
  (bridge as any).abort = async (id: string) => {
    aborted.push(id);
    busy = false;
  };
  (bridge as any).switchModel = async (
    id: string,
    model: { providerID: string; modelID: string },
  ) => {
    switched.push({ id, model: `${model.providerID}/${model.modelID}` });
  };
  const records = new Map<string, SessionRecord>();
  const store = {
    get: (key: string) => records.get(key),
    set: (key: string, sessionId: string, directory: string, meta?: SessionMeta) => {
      const now = Date.now();
      records.set(key, {
        sessionId,
        directory,
        updatedAt: now,
        createdAt: now,
        ...meta,
        kind: meta?.kind ?? "filter",
      });
    },
    delete: (key: string) => { records.delete(key); },
  };
  const client = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
    sessionStore: store,
    model: { providerID: "p1", modelID: "m1" },
  });
  await client.complete([{ role: "user", content: "a" }], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  busy = true;
  await client.complete([{ role: "user", content: "b" }], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  assert.deepEqual(aborted, ["ses_1"]);
  assert.equal(bridge.deleted.length, 0);
  assert.equal(switched.length, 0);

  const secondClient = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
    sessionStore: store,
    model: { providerID: "p2", modelID: "m2" },
  });
  busy = false;
  await secondClient.complete([{ role: "user", content: "c" }], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  assert.deepEqual(switched, [{ id: "ses_1", model: "p2/m2" }]);
  assert.equal(bridge.deleted.length, 0);
});

test("persistent filter client defers a prompt when clearing messages fails", async () => {
  const bridge = new Bridge();
  let failClear = false;
  const originalClear = bridge.clearSessionMessages.bind(bridge);
  bridge.clearSessionMessages = async (id: string, directory?: string, keepRecent = 0) => {
    if (failClear) throw new Error("delete session message failed");
    await originalClear(id, directory, keepRecent);
  };
  const client = new OpenCodeLlmClient({
    bridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    persistentSession: true,
  });
  await client.complete([{ role: "user", content: "a" }], undefined, { sessionKey: "oc_1" });
  failClear = true;
  await assert.rejects(client.complete([{ role: "user", content: "b" }], undefined, { sessionKey: "oc_1" }), /delete session message failed/);
  assert.deepEqual(bridge.prompts, ["ses_1"]);
  failClear = false;
  await client.complete([], undefined, { sessionKey: "oc_1" });
  assert.equal(bridge.created.length, 1);
  assert.deepEqual(bridge.archived, []);
  assert.deepEqual(bridge.deleted, []);
  assert.deepEqual(bridge.prompts, ["ses_1", "ses_1"]);
});

test("OpenCode default model still shares one chat filter session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-default-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter(), bridge, loaded: config(dir) });
  const { llm } = runtime as unknown as { llm: OpenCodeLlmClient };
  await llm.complete([], undefined, { chatId: "oc_1" });
  await llm.complete([], undefined, { chatId: "oc_1" });
  assert.deepEqual(bridge.created, ["atme:filter:oc_1"]);
  assert.deepEqual(bridge.deleted, []);
});
