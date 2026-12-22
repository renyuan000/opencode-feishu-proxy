import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GroupStateLayout, ScopedSessions } from "../src/core/group-state.js";
import { OpenCodeLlmClient } from "../src/core/opencode-llm.js";
import { SessionStore } from "../src/core/session-store.js";
import { SessionManager } from "../src/core/session-manager.js";
import { selectBurstExtensions, selectLateFollowups, selectMentionContext } from "../src/core/burst.js";
import { selectMediaCluster } from "../src/core/media-cluster.js";
import type { LlmClient } from "../src/core/relevance.js";
import type { IncomingMessage } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

class Bridge {
  created: string[] = [];
  deleted: string[] = [];
  cleared: string[] = [];
  prompts: string[] = [];
  inflight = 0;
  maxInflight = 0;
  promptDelayMs = 0;
  missing = new Set<string>();
  archived = new Set<string>();
  getClient(): any {
    return {
      project: { list: async () => ({ data: [] }) },
      experimental: { session: { list: async () => ({ data: [] }) } },
      session: { status: async () => ({ data: {} }) },
    };
  }
  async createSession(input: { title?: string }) {
    const id = `ses_${this.created.length + 1}`;
    this.created.push(input.title ?? "");
    return id;
  }
  async prompt(id: string) {
    this.inflight += 1;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    this.prompts.push(id);
    if (this.promptDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.promptDelayMs));
    }
    this.inflight -= 1;
    return "{}";
  }
  async deleteSession(id: string) {
    this.deleted.push(id);
  }
  async clearSessionMessages(id: string) {
    this.cleared.push(id);
  }
  async getSession(id: string) {
    if (this.missing.has(id)) return undefined;
    if (this.archived.has(id)) {
      return { id, title: "", directory: "/tmp/x", timeArchived: 1 };
    }
    return { id, title: "", directory: "/tmp/x" };
  }
  async archiveSession(id: string) {
    this.archived.add(id);
  }
}

async function scopedSessions(dir: string, chats: string[]) {
  const layout = new GroupStateLayout(join(dir, "groups"), logger);
  await layout.load();
  for (const chatId of chats) await layout.ensure(chatId, `群_${chatId}`);
  const sessions = new ScopedSessions(layout, logger);
  await sessions.load();
  return { layout, sessions };
}

function filterClient(bridge: Bridge, sessions: ScopedSessions, agent = "explore") {
  return new OpenCodeLlmClient({
    bridge: bridge as unknown as OpenCodeBridge,
    directory: "/tmp/x",
    titlePrefix: "atme",
    agent,
    persistentSession: true,
    sessionStore: sessions,
  });
}

test("concurrent filter calls for the same scope create and use one serialized session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-lock-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_a"]);
    const bridge = new Bridge();
    bridge.promptDelayMs = 25;
    const client = filterClient(bridge, sessions);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        client.complete([{ role: "user", content: "x" }], undefined, {
          sessionKey: "oc_a",
          chatId: "oc_a",
        }),
      ),
    );
    assert.equal(bridge.created.length, 1);
    assert.equal(bridge.created[0], "atme:filter:oc_a");
    assert.equal(bridge.maxInflight, 1);
    assert.deepEqual([...new Set(bridge.prompts)], ["ses_1"]);
    assert.equal(sessions.list("filter").length, 1);
    assert.equal(bridge.deleted.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("different chats use different filter sessions and run in parallel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-parallel-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_a", "oc_b"]);
    const bridge = new Bridge();
    bridge.promptDelayMs = 40;
    const client = filterClient(bridge, sessions);
    await Promise.all([
      client.complete([{ role: "user", content: "a" }], undefined, {
        sessionKey: "oc_a",
        chatId: "oc_a",
      }),
      client.complete([{ role: "user", content: "b" }], undefined, {
        sessionKey: "oc_b",
        chatId: "oc_b",
      }),
    ]);
    assert.equal(bridge.created.length, 2);
    assert.equal(bridge.maxInflight, 2);
    assert.equal(new Set(bridge.prompts).size, 2);
    assert.equal(sessions.list("filter").length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent filter without a scope is ephemeral and never shares a default session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-noscope-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_a"]);
    const bridge = new Bridge();
    const client = filterClient(bridge, sessions);
    await client.complete([{ role: "user", content: "a" }]);
    await client.complete([{ role: "user", content: "b" }]);
    assert.equal(bridge.created.length, 2);
    assert.equal(bridge.deleted.length, 2);
    assert.equal(sessions.list("filter").length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filter session is flushed on create, restored on restart, and touched on reuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-persist-"));
  try {
    const first = await scopedSessions(dir, ["oc_1"]);
    const bridge = new Bridge();
    const client = filterClient(bridge, first.sessions);
    await client.complete([{ role: "user", content: "a" }], undefined, {
      sessionKey: "oc_1",
      chatId: "oc_1",
    });
    assert.equal(bridge.created.length, 1);
    const file = join(first.layout.dirFor("oc_1"), "sessions.json");
    const saved = JSON.parse(await readFile(file, "utf8")) as {
      sessions: Record<string, { sessionId: string; chatId?: string; updatedAt: number }>;
    };
    const key = Object.keys(saved.sessions).find((item) => item.startsWith("filter:"));
    assert.equal(key, "filter:oc_1");
    assert.equal(saved.sessions[key!]?.sessionId, "ses_1");
    assert.equal(saved.sessions[key!]?.chatId, "oc_1");

    const old = Date.now() - 10 * 86_400_000;
    saved.sessions[key!]!.updatedAt = old;
    await writeFile(file, JSON.stringify(saved));

    const layout2 = new GroupStateLayout(join(dir, "groups"), logger);
    await layout2.load();
    const sessions2 = new ScopedSessions(layout2, logger);
    await sessions2.load();
    const client2 = filterClient(bridge, sessions2);
    await client2.complete([{ role: "user", content: "b" }], undefined, {
      sessionKey: "oc_1",
      chatId: "oc_1",
    });
    assert.equal(bridge.created.length, 1);
    assert.equal(bridge.prompts.at(-1), "ses_1");
    const reloaded = JSON.parse(await readFile(file, "utf8")) as {
      sessions: Record<string, { updatedAt: number }>;
    };
    assert.ok((reloaded.sessions[key!]?.updatedAt ?? 0) > old + 60_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("confirmed missing or archived filter session is recreated and remapped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-filter-missing-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_1"]);
    const bridge = new Bridge();
    const client = filterClient(bridge, sessions);
    const options = { sessionKey: "oc_1", chatId: "oc_1" };
    await client.complete([{ role: "user", content: "a" }], undefined, options);
    assert.equal(bridge.created.length, 1);

    bridge.missing.add("ses_1");
    await client.complete([{ role: "user", content: "b" }], undefined, options);
    assert.equal(bridge.created.length, 2);
    assert.equal(bridge.prompts.at(-1), "ses_2");
    assert.equal(sessions.get("filter:oc_1")?.sessionId, "ses_2");

    bridge.archived.add("ses_2");
    await client.complete([{ role: "user", content: "c" }], undefined, options);
    assert.equal(bridge.created.length, 3);
    assert.equal(bridge.prompts.at(-1), "ses_3");
    assert.equal(sessions.get("filter:oc_1")?.sessionId, "ses_3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy per-chat filter mappings with model/role segments are adopted instead of creating new", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-legacy-adopt-"));
  try {
    const first = await scopedSessions(dir, ["oc_a"]);
    const store = first.sessions as unknown as {
      store(chatId: string): SessionStore;
    };
    const chatStore = store.store("oc_a");
    chatStore.set(
      "filter:explore:v3:old-model:member-profile:oc_a",
      "ses_legacy",
      "/tmp/x",
      { kind: "filter", chatId: "oc_a" },
    );
    chatStore.set(
      "filter:explore:v3:old-model:default",
      "ses_default",
      "/tmp/x",
      { kind: "filter", chatId: "default" },
    );
    await chatStore.flush();
    const bridge = new Bridge();
    const client = filterClient(bridge, first.sessions);
    await client.complete([{ role: "user", content: "a" }], undefined, {
      sessionKey: "oc_a",
      chatId: "oc_a",
    });
    assert.equal(bridge.created.length, 0);
    assert.equal(bridge.prompts.at(-1), "ses_legacy");
    assert.equal(first.sessions.get("filter:oc_a")?.sessionId, "ses_legacy");
    assert.equal(first.sessions.get("filter:explore:v3:old-model:member-profile:oc_a"), undefined);
    assert.equal(first.sessions.get("filter:explore:v3:old-model:default"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicit default scope is treated as one-off and never creates a shared session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-default-scope-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_a"]);
    const bridge = new Bridge();
    const client = filterClient(bridge, sessions);
    await client.complete([{ role: "user", content: "a" }], undefined, { sessionKey: "default" });
    await client.complete([{ role: "user", content: "b" }], undefined, { chatId: "default" });
    assert.equal(bridge.created.length, 2);
    assert.equal(bridge.deleted.length, 2);
    assert.equal(sessions.list("filter").length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy global default filter mapping is removed and archived when used or reconciled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-default-cleanup-"));
  try {
    const first = await scopedSessions(dir, ["oc_a"]);
    const store = first.sessions as unknown as { store(chatId: string): SessionStore };
    const chatStore = store.store("oc_a");
    chatStore.set("filter:explore:v3:old-model:default", "ses_default_old", "/tmp/x", {
      kind: "filter",
      chatId: "default",
    });
    chatStore.set("filter:explore:v3:oc_a", "ses_chat", "/tmp/x", {
      kind: "filter",
      chatId: "oc_a",
    });
    await chatStore.flush();

    const bridge = new Bridge();
    const client = filterClient(bridge, first.sessions);
    await client.complete([{ role: "user", content: "a" }], undefined, {
      sessionKey: "oc_a",
      chatId: "oc_a",
    });
    assert.equal(bridge.created.length, 0);
    assert.equal(bridge.prompts.at(-1), "ses_chat");
    assert.ok(bridge.archived.has("ses_default_old"));
    assert.equal(first.sessions.get("filter:explore:v3:old-model:default"), undefined);
    assert.equal(first.sessions.get("filter:oc_a")?.sessionId, "ses_chat");
    const saved = JSON.parse(
      await readFile(join(first.layout.dirFor("oc_a"), "sessions.json"), "utf8"),
    ) as { sessions: Record<string, unknown> };
    assert.equal(saved.sessions["filter:explore:v3:old-model:default"], undefined);
    assert.ok(saved.sessions["filter:oc_a"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("core session uses its own clean key and title and adopts legacy compaction mappings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-core-"));
  try {
    const { sessions } = await scopedSessions(dir, ["oc_a"]);
    const bridge = new Bridge();
    const core = new OpenCodeLlmClient({
      bridge: bridge as unknown as OpenCodeBridge,
      directory: "/tmp/x",
      titlePrefix: "atme",
      agent: "compaction",
      sessionRole: "core",
      persistentSession: true,
      sessionStore: sessions,
    });
    await core.complete([{ role: "user", content: "a" }], undefined, {
      sessionKey: "oc_a",
      chatId: "oc_a",
    });
    assert.equal(bridge.created[0], "atme:core:oc_a");
    assert.equal(sessions.get("core:oc_a")?.sessionId, "ses_1");
    assert.equal(sessions.get("core:oc_a")?.kind, "core");
    assert.equal(sessions.get("filter:oc_a"), undefined);

    const layout2 = await (async () => {
      const l = new GroupStateLayout(join(dir, "groups"), logger);
      await l.load();
      return l;
    })();
    const sessions2 = new ScopedSessions(layout2, logger);
    await sessions2.load();
    const chatStore = (sessions2 as unknown as { store(chatId: string): SessionStore }).store("oc_b");
    chatStore.set("filter:compaction:v3:old-model:oc_b", "ses_old_core", "/tmp/x", {
      kind: "filter",
      chatId: "oc_b",
    });
    await chatStore.flush();
    const bridge2 = new Bridge();
    const core2 = new OpenCodeLlmClient({
      bridge: bridge2 as unknown as OpenCodeBridge,
      directory: "/tmp/x",
      titlePrefix: "atme",
      agent: "compaction",
      sessionRole: "core",
      persistentSession: true,
      sessionStore: sessions2,
    });
    await core2.complete([{ role: "user", content: "b" }], undefined, {
      sessionKey: "oc_b",
      chatId: "oc_b",
    });
    assert.equal(bridge2.created.length, 0);
    assert.equal(bridge2.prompts.at(-1), "ses_old_core");
    assert.equal(sessions2.get("core:oc_b")?.sessionId, "ses_old_core");
    assert.equal(sessions2.get("core:oc_b")?.kind, "core");
    assert.equal(sessions2.get("filter:compaction:v3:old-model:oc_b"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent group conversation consolidates memory before compacting in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-compact-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    let created = 0;
    const summarized: string[] = [];
    const prompts: Array<{ id: string; text: string; tools?: Record<string, boolean> }> = [];
    const order: string[] = [];
    const memoryInputs: Array<{
      role: string;
      chatId?: string;
      messages: Array<{ id: string; role: string; text: string; at: number }>;
    }> = [];
    const bridge = {
      createSession: async () => {
        created += 1;
        return `ses_${created}`;
      },
      prompt: async (id: string, input: { text: string; tools?: Record<string, boolean> }) => {
        prompts.push({ id, text: input.text, ...(input.tools ? { tools: input.tools } : {}) });
        return "ok";
      },
      readSessionContext: async () => [
        { id: "m1", role: "user", text: "我们决定灰度 10%", at: 1000 },
        { id: "m2", role: "assistant", text: "已记录", at: 1001 },
      ],
      summarizeSession: async (id: string) => {
        summarized.push(id);
        order.push("summarize");
      },
      getSession: async (id: string) => ({ id, title: "", directory: "/repo" }),
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", compactEveryPrompts: 2 },
        subagents: {
          enabled: true,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
      } as never,
      logger,
      readOnlyPermission: [],
      onSessionMemory: async (input) => {
        order.push("memory");
        memoryInputs.push({
          role: input.role,
          ...(input.chatId ? { chatId: input.chatId } : {}),
          messages: input.messages,
        });
      },
    });
    const sessionId = await manager.createGroupSession(
      "feishu",
      "chat",
      "/repo",
      "feishu:chat",
      "atme:group:chat",
    );
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "first" },
      { role: "group", chatId: "chat" },
    );
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "second" },
      { role: "group", chatId: "chat" },
    );
    assert.equal(created, 1);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.text, "first");
    assert.equal(prompts[1]?.text, "second");
    assert.deepEqual(prompts.map((item) => item.id), ["ses_1", "ses_1"]);
    assert.deepEqual(order, ["memory", "summarize"]);
    assert.equal(memoryInputs[0]?.role, "group");
    assert.equal(memoryInputs[0]?.chatId, "chat");
    assert.deepEqual(
      memoryInputs[0]?.messages.map((item) => item.id),
      ["m1", "m2"],
    );
    assert.deepEqual(summarized, ["ses_1"]);
    assert.equal(sessions.get("group:feishu:chat")?.sessionId, "ses_1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compaction triggers on context window ratio instead of a hardcoded prompt count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-token-compact-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    let summarized = 0;
    const bridge = {
      createSession: async () => "ses_1",
      promptWithUsage: async () => ({
        text: "ok",
        usage: {
          promptTokens: 80000,
          completionTokens: 100,
          totalTokens: 80100,
          contextTokens: 80000,
        },
      }),
      summarizeSession: async () => {
        summarized += 1;
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "m" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: { m: { id: "m", limit: { context: 100000, output: 10000 } } },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme" },
        subagents: {
          enabled: true,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    const sessionId = await manager.createGroupSession(
      "feishu",
      "chat",
      "/repo",
      "feishu:chat",
      "atme:group:chat",
    );
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "first" },
      { role: "group", chatId: "chat" },
    );
    assert.equal(summarized, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("direction change triggers compaction on the next conversation prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-direction-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    const summarized: string[] = [];
    const bridge = {
      createSession: async () => "ses_1",
      prompt: async (id: string, input: { text: string }) =>
        input.text.includes("整理值得长期保留的记忆") ? '{"summary":"方向调整"}' : "ok",
      summarizeSession: async (id: string) => {
        summarized.push(id);
      },
      getSession: async (id: string) => ({ id, title: "", directory: "/repo" }),
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme" },
        subagents: {
          enabled: true,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
      } as never,
      logger,
      readOnlyPermission: [],
      onSessionMemory: async () => {},
    });
    const sessionId = await manager.createGroupSession(
      "feishu",
      "chat",
      "/repo",
      "feishu:chat",
      "atme:group:chat",
    );
    manager.requestCompaction("chat", "direction_changed:direction");
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "新方向怎么安排？" },
      { role: "reply", chatId: "chat" },
    );
    assert.deepEqual(summarized, ["ses_1"]);
    assert.equal(sessions.get("group:feishu:chat")?.sessionId, "ses_1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SessionStore flush keeps mappings added while a write is in flight", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-flush-"));
  try {
    const file = join(dir, "sessions.json");
    const store = new SessionStore(file, logger);
    await store.load();
    store.set("worker:reply:feishu:chat", "ses_1", "/repo", { kind: "worker", chatId: "chat" });
    const flushing = store.flush();
    store.set("worker:analysis:feishu:chat", "ses_2", "/repo", { kind: "worker", chatId: "chat" });
    await flushing;
    const reloaded = new SessionStore(file, logger);
    await reloaded.load();
    assert.equal(reloaded.get("worker:reply:feishu:chat")?.sessionId, "ses_1");
    assert.equal(reloaded.get("worker:analysis:feishu:chat")?.sessionId, "ses_2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("burst and media classifiers pass the chat scope to the persistent llm", async () => {
  const seen: Array<{ sessionKey?: string; chatId?: string }> = [];
  const llm: LlmClient = {
    async complete(_messages, _signal, options) {
      seen.push(options ?? {});
      return {
        text: "{}",
        model: "test",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
  const base: IncomingMessage = {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "oc_a", kind: "group" },
    sender: { platform: "feishu", id: "u1" },
    senderType: "user",
    text: "问题",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const followup: IncomingMessage = {
    ...base,
    messageId: "m2",
    text: "补充",
    createdAt: base.createdAt + 1000,
  };
  await selectBurstExtensions(llm, base, [followup]);
  await selectLateFollowups(llm, base, [followup], []);
  await selectMentionContext(llm, base, [followup], []);
  await selectMediaCluster(
    llm,
    base,
    [
      {
        messageId: "m2",
        senderId: "u1",
        text: "图",
        at: base.createdAt,
        attachments: [{ kind: "image" }],
        interleavedSenders: [],
      },
    ],
    { windowSeconds: 60, maxCandidates: 4 },
  );
  assert.equal(seen.length, 4);
  assert.ok(seen.every((item) => item.sessionKey === "oc_a" && item.chatId === "oc_a"));
});

function lifecycleManager(sessions: ScopedSessions, bridge: object, keepSessions = true) {
  return new SessionManager({
    sessions: sessions as unknown as SessionStore,
    bridge: bridge as OpenCodeBridge,
    logger,
    config: {
      project: { worktree: "/tmp/x" },
      opencode: { keepSessions, compactEveryPrompts: 2 },
      subagents: { enabled: keepSessions, maxChildrenGlobal: 2 },
    } as never,
    readOnlyPermission: [],
  });
}

test("migration isolates old document batches and does not guess task ownership", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-document-migrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a", "oc_b"]);
  const bridge = new Bridge();
  for (const chatId of ["oc_a", "oc_b"]) {
    sessions.set(`filter:explore:v3:doc-summary:${chatId}:1`, chatId, "/tmp/x", { kind: "filter", chatId });
  }
  sessions.set("filter:explore:v3:model:doc-select:task_42", "task", "/tmp/x", { kind: "filter" });
  sessions.set("filter:explore:v3:model:doc-summary:oc_c:reduce", "reduce", "/tmp/x", { kind: "filter", chatId: "oc_c" });
  await lifecycleManager(sessions, bridge).reconcileSessions();
  assert.equal(sessions.get("filter:oc_a")?.sessionId, "oc_a");
  assert.equal(sessions.get("filter:oc_b")?.sessionId, "oc_b");
  assert.equal(sessions.get("filter:oc_c")?.sessionId, "reduce");
  assert.equal(sessions.get("filter:explore:v3:model:doc-select:task_42")?.sessionId, "task");
  assert.equal(bridge.archived.size, 0);
});

test("reconcile never retires a good mapping for a missing, archived, foreign or unknown candidate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-winner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a"]);
  const bridge = new Bridge();
  bridge.missing.add("missing");
  bridge.archived.add("archived");
  const probe = bridge.getSession.bind(bridge);
  bridge.getSession = async id => {
    if (id === "unknown") throw new Error("timeout");
    return probe(id);
  };
  sessions.set("filter:oc_a", "good", "/tmp/x", { kind: "filter", chatId: "oc_a" });
  sessions.get("filter:oc_a")!.updatedAt = 1;
  for (const id of ["missing", "archived", "foreign", "unknown"]) {
    sessions.set(`filter:explore:v3:${id}:oc_a`, id, id === "foreign" ? "/other" : "/tmp/x", { kind: "filter", chatId: "oc_a" });
  }
  await lifecycleManager(sessions, bridge).reconcileSessions();
  assert.equal(sessions.get("filter:oc_a")?.sessionId, "good");
  assert.ok(sessions.get("filter:explore:v3:unknown:oc_a"));
  assert.deepEqual([...bridge.archived], ["archived"]);
});

test("removing a missing duplicate in _unassigned preserves the live group mapping after restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-duplicate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { layout, sessions } = await scopedSessions(dir, ["oc_a"]);
  const key = "worker:reply:feishu:oc_a";
  sessions.set(key, "good", "/tmp/x", { kind: "worker", chatId: "oc_a" });
  await sessions.flush();
  const other = new SessionStore(join(layout.unassignedPath(), "sessions.json"), logger);
  other.set(key, "missing", "/tmp/x", { kind: "worker", chatId: "oc_a" });
  await other.flush();
  const bridge = new Bridge();
  bridge.missing.add("missing");
  const second = await scopedSessions(dir, ["oc_a"]);
  await lifecycleManager(second.sessions, bridge).reconcileSessions();
  const third = await scopedSessions(dir, ["oc_a"]);
  assert.deepEqual(third.sessions.list().map(([, item]) => item.sessionId), ["good"]);
});

test("a cancelled queue tail cannot unlock another client while a prompt is running", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a"]);
  const bridge = new Bridge();
  sessions.flush = async () => {};
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  bridge.prompt = async () => {
    calls.push("begin");
    start();
    await gate;
    calls.push("end");
    return "{}";
  };
  const call = (signal?: AbortSignal) => filterClient(bridge, sessions).complete([], signal, { chatId: "oc_a" });
  const a = call();
  await started;
  const controller = new AbortController();
  const b = call(controller.signal);
  controller.abort();
  await assert.rejects(b);
  const c = call();
  await new Promise(resolve => setImmediate(resolve));
  const cleared = bridge.cleared.length;
  release();
  await Promise.all([a, c]);
  assert.equal(cleared, 0);
  assert.deepEqual(calls, ["begin", "end", "begin", "end"]);
});

test("queued requests check the budget on dispatch", async () => {
  let allowed = true;
  const bridge = new Bridge();
  bridge.prompt = async () => { allowed = false; return "{}"; };
  const client = new OpenCodeLlmClient({ bridge: bridge as never, directory: "/repo", titlePrefix: "atme",
    persistentSession: true, canSpendTokens: () => allowed, logger });
  const call = () => client.complete([], undefined, { chatId: "oc_a" });
  await Promise.all([call(), assert.rejects(call(), /budget/)]);
});

test("worker cleanup errors do not mask a successful prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a"]);
  const bridge = new Bridge();
  bridge.deleteSession = async () => { throw new Error("unavailable"); };
  const result = await lifecycleManager(sessions, bridge, false).runWorker({
    role: "reply", chatId: "oc_a", platform: "feishu", directory: "/tmp/x", title: "worker",
  }, "ok");
  assert.equal(result, "{}");
  assert.equal(sessions.list("child").length, 1);
});

test("compaction cannot be undone by the worker saving its context key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-hydrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a"]);
  const bridge = Object.assign(new Bridge(), {
    summarizeSession: async (id: string) => { sessions.markContextDirty(id); },
  });
  const manager = lifecycleManager(sessions, bridge);
  const hydrated: boolean[] = [];
  for (let i = 0; i < 3; i++) {
    await manager.runWorker({ role: "reply", chatId: "oc_a", platform: "feishu", directory: "/tmp/x", title: "worker", contextKey: "ctx" },
      ({ hydrate }) => { hydrated.push(hydrate); return "ok"; });
  }
  assert.deepEqual(hydrated, [true, false, true]);
});

test("legacy migration persists before retiring duplicates and leaves a retry path on archive failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-migration-commit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a"]);
  const old = "filter:explore:v3:old:oc_a";
  const latest = "filter:explore:v3:member-profile:oc_a";
  sessions.set(old, "old", "/tmp/x", { kind: "filter", chatId: "oc_a" });
  sessions.get(old)!.updatedAt = 1;
  sessions.set(latest, "latest", "/tmp/x", { kind: "filter", chatId: "oc_a" });
  await sessions.flush();
  const bridge = new Bridge();
  const manager = lifecycleManager(sessions, bridge);
  const flush = sessions.flush.bind(sessions);
  sessions.flush = async () => { throw new Error("disk full"); };
  await assert.rejects(manager.reconcileSessions(), /disk full/);
  assert.equal(bridge.archived.size, 0);
  sessions.flush = flush;
  const archive = bridge.archiveSession.bind(bridge);
  bridge.archiveSession = async () => { throw new Error("retry"); };
  await manager.reconcileSessions();
  assert.equal(sessions.get(old)?.sessionId, "old");
  bridge.archiveSession = archive;
  const second = await scopedSessions(dir, ["oc_a"]);
  await lifecycleManager(second.sessions, bridge).reconcileSessions();
  await filterClient(bridge, second.sessions).complete([], undefined, { chatId: "oc_a" });
  assert.deepEqual(bridge.prompts, ["latest"]);
  assert.deepEqual(bridge.cleared, []);
  assert.deepEqual([...bridge.archived], ["old"]);
  assert.equal(second.sessions.get(old), undefined);
});

test("a verified task lookup can migrate document selection without guessing the chat", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-lookup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessions = new SessionStore(join(dir, "sessions.json"), logger);
  sessions.set("filter:explore:v3:doc-select:task_42", "old", "/tmp/x", { kind: "filter", chatId: "doc-select:task_42" });
  const manager = new SessionManager({
    sessions, bridge: new Bridge() as never, logger,
    config: { subagents: { maxChildrenGlobal: 2 } } as never, readOnlyPermission: [],
    taskChatId: async id => id === "task_42" ? "oc_a" : undefined,
  });
  await manager.reconcileSessions();
  assert.equal(sessions.get("filter:oc_a")?.sessionId, "old");
});

test("foreign mappings are not cleared, overwritten or retired by a local request", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-foreign-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions } = await scopedSessions(dir, ["oc_a", "oc_b"]);
  const bridge = new Bridge();
  sessions.set("filter:oc_a", "other-chat", "/tmp/x", { kind: "filter", chatId: "oc_b" });
  sessions.set("filter:oc_b", "other-dir", "/other", { kind: "filter", chatId: "oc_b" });
  sessions.set("filter:explore:v3:default", "foreign-default", "/other", { kind: "filter", chatId: "default" });
  await lifecycleManager(sessions, bridge).reconcileSessions();
  const client = filterClient(bridge, sessions);
  for (const chatId of ["oc_a", "oc_b"]) await assert.rejects(client.complete([], undefined, { chatId }), /scope/);
  assert.equal(bridge.archived.size, 0);
  assert.deepEqual(bridge.cleared, []);
  assert.deepEqual(bridge.created, []);
  assert.deepEqual(bridge.prompts, []);
});

test("relocating a mapping retains the source until the destination is durable", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-move-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions, layout } = await scopedSessions(dir, ["oc_a"]);
  const key = "filter:oc_a";
  const source = new SessionStore(join(layout.unassignedPath(), "sessions.json"), logger);
  source.set(key, "live", "/tmp/x", { kind: "filter", chatId: "oc_a", preserveHistory: true });
  await source.flush();
  await sessions.load();
  const target = (sessions as any).store("oc_a") as SessionStore;
  const flush = target.flush.bind(target);
  target.flush = async () => { throw new Error("write failed"); };
  sessions.set(key, "live", "/tmp/x", { kind: "filter", chatId: "oc_a" });
  await assert.rejects(sessions.flush(), /write failed/);
  assert.equal(sessions.storageEntries().find(item => item.dir === layout.unassignedPath())?.sessions.length, 1);
  target.flush = flush;
  await sessions.flush();
  const restored = await scopedSessions(dir, ["oc_a"]);
  assert.equal(restored.sessions.get(key)?.preserveHistory, true);
  assert.equal(restored.sessions.list().length, 1);
});

test("replacing an orphan mapping moves the replacement and never resurrects the missing ID", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-move-replaced-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { sessions, layout } = await scopedSessions(dir, []);
  const source = new SessionStore(join(layout.unassignedPath(), "sessions.json"), logger);
  source.set("filter:oc_a", "missing", "/tmp/x", { kind: "filter", chatId: "oc_a" });
  await source.flush();
  await sessions.load();
  await layout.ensure("oc_a");
  const bridge = new Bridge();
  bridge.missing.add("missing");
  const client = filterClient(bridge, sessions);
  await client.complete([], undefined, { chatId: "oc_a" });
  await client.complete([], undefined, { chatId: "oc_a" });
  assert.equal(bridge.created.length, 1);
  assert.deepEqual(sessions.list().map(([, record]) => record.sessionId), ["ses_1"]);
});


function compactionConfig(overrides: Record<string, unknown> = {}) {
  return {
    opencode: { sessionTitlePrefix: "atme", ...((overrides.opencode as object) ?? {}) },
    analysis: overrides.analysis ?? { model: { providerID: "p", modelID: "small" } },
    subagents: {
      enabled: true,
      analyst: "a",
      executor: "e",
      reviewer: "r",
      maxChildrenPerTask: 3,
      maxChildrenGlobal: 8,
      archiveAfterDays: 7,
      deleteAfterDays: 30,
    },
    ...overrides,
  } as never;
}

test("pre-prompt compaction uses recorded context usage before the window fills", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-precompact-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    const order: string[] = [];
    let prompts = 0;
    const bridge = {
      createSession: async () => "ses_1",
      promptWithUsage: async () => {
        prompts += 1;
        order.push("prompt");
        return {
          text: "ok",
          usage: {
            promptTokens: 100,
            completionTokens: 10,
            totalTokens: 110,
            contextTokens: prompts === 1 ? 140000 : 1000,
          },
        };
      },
      readSessionContext: async () => [],
      summarizeSession: async () => {
        order.push("summarize");
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "m" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: { m: { id: "m", limit: { context: 200000, output: 32000 } } },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: compactionConfig(),
      logger,
      readOnlyPermission: [],
      onSessionMemory: async () => {
        order.push("memory");
      },
    });
    const sessionId = await manager.createGroupSession(
      "feishu",
      "chat",
      "/repo",
      "feishu:chat",
      "atme:group:chat",
    );
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "first" },
      { role: "group", chatId: "chat" },
    );
    assert.equal(sessions.get("group:feishu:chat")?.contextTokens, 140000);
    order.length = 0;
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "字".repeat(12000) },
      { role: "group", chatId: "chat" },
    );
    assert.deepEqual(order, ["memory", "summarize", "prompt"]);
    assert.equal(sessions.get("group:feishu:chat")?.sessionId, "ses_1");
    assert.equal(sessions.get("group:feishu:chat")?.contextTokens, 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pre-prompt compaction estimates legacy session context when usage was never recorded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-precompact-estimate-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    const order: string[] = [];
    const bridge = {
      createSession: async () => "ses_1",
      promptWithUsage: async () => {
        order.push("prompt");
        return {
          text: "ok",
          usage: {
            promptTokens: 100,
            completionTokens: 10,
            totalTokens: 110,
            contextTokens: 1000,
          },
        };
      },
      readSessionContext: async () => [
        { id: "m1", role: "user", text: "字".repeat(120000), at: 1 },
      ],
      summarizeSession: async () => {
        order.push("summarize");
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "m" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: { m: { id: "m", limit: { context: 100000, output: 10000 } } },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: compactionConfig(),
      logger,
      readOnlyPermission: [],
      onSessionMemory: async () => {
        order.push("memory");
      },
    });
    const sessionId = await manager.createGroupSession(
      "feishu",
      "chat",
      "/repo",
      "feishu:chat",
      "atme:group:chat",
    );
    await manager.prompt(
      sessionId,
      { directory: "/repo", title: "atme:group:chat", text: "hello" },
      { role: "group", chatId: "chat" },
    );
    assert.deepEqual(order, ["memory", "summarize", "prompt"]);
    assert.equal(sessions.get("group:feishu:chat")?.contextTokens, 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("context overflow remembers memory, compacts with a larger configured model and retries once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-overflow-compact-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "ses_reply", "/repo", {
      kind: "worker",
      chatId: "chat",
      contextTokens: 0,
    });
    await sessions.flush();
    const order: string[] = [];
    let prompts = 0;
    const bridge = {
      createSession: async () => "ses_other",
      promptWithUsage: async () => {
        prompts += 1;
        order.push(`prompt:${prompts}`);
        if (prompts === 1) {
          throw new Error(
            "OpenCode provider error: Conversation history too large to compact - exceeds model context limit",
          );
        }
        return {
          text: "ok",
          usage: {
            promptTokens: 10,
            completionTokens: 2,
            totalTokens: 12,
            contextTokens: 4000,
          },
        };
      },
      readSessionContext: async () => [
        { id: "m1", role: "user", text: "需要记住的事实", at: 1 },
      ],
      summarizeSession: async (_id: string, model?: { providerID: string; modelID: string }) => {
        order.push(`summarize:${model?.modelID ?? "none"}`);
        if (model?.modelID === "small") {
          throw new Error(
            "OpenCode provider error: Conversation history too large to compact - exceeds model context limit",
          );
        }
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "small" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: {
                    small: { id: "small", limit: { context: 200000, output: 32000 } },
                    big: { id: "big", limit: { context: 1000000, output: 384000 } },
                  },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {
        order.push("delete");
      },
      archiveSession: async () => {
        order.push("archive");
      },
      clearSessionMessages: async () => {
        order.push("clear");
      },
    } as unknown as OpenCodeBridge;
    const memoryMessages: unknown[] = [];
    const manager = new SessionManager({
      bridge,
      sessions,
      config: compactionConfig({
        opencode: {
          replyModel: { providerID: "p", modelID: "small" },
          filterFallbackModels: [{ providerID: "p", modelID: "big", enabled: true }],
        },
      }),
      logger,
      readOnlyPermission: [],
      onSessionMemory: async (input) => {
        order.push("memory");
        memoryMessages.push(...input.messages);
      },
    });
    await manager.prompt(
      "ses_reply",
      { directory: "/repo", title: "worker", text: "hi" },
      { role: "reply", chatId: "chat" },
    );
    assert.deepEqual(order, [
      "prompt:1",
      "memory",
      "summarize:small",
      "summarize:big",
      "prompt:2",
    ]);
    assert.equal(memoryMessages.length, 1);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "ses_reply");
    assert.equal(sessions.get("worker:reply:feishu:chat")?.contextTokens, 4000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("context overflow trims old messages in place when compaction also fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-overflow-trim-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "ses_reply", "/repo", {
      kind: "worker",
      chatId: "chat",
      contextTokens: 0,
    });
    await sessions.flush();
    const order: string[] = [];
    const clearedKeep: number[] = [];
    let prompts = 0;
    const context = Array.from({ length: 8 }, (_, index) => ({
      id: `m${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: "字".repeat(20000),
      at: index + 1,
    }));
    const bridge = {
      createSession: async () => "ses_other",
      promptWithUsage: async () => {
        prompts += 1;
        order.push(`prompt:${prompts}`);
        if (prompts === 1) {
          throw new Error(
            "OpenCode provider error: Session too large to compact - context exceeds model limit even after stripping media",
          );
        }
        return {
          text: "ok",
          usage: {
            promptTokens: 10,
            completionTokens: 2,
            totalTokens: 12,
            contextTokens: 2000,
          },
        };
      },
      readSessionContext: async () => context,
      summarizeSession: async (_id: string, model?: { modelID: string }) => {
        order.push(`summarize:${model?.modelID ?? "none"}`);
        throw new Error("provider unavailable");
      },
      clearSessionMessages: async (
        _id: string,
        _directory?: string,
        keepRecent = 0,
      ) => {
        order.push(`clear:${keepRecent}`);
        clearedKeep.push(keepRecent);
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "small" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: {
                    small: { id: "small", limit: { context: 200000, output: 32000 } },
                  },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {
        order.push("delete");
      },
      archiveSession: async () => {
        order.push("archive");
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: compactionConfig(),
      logger,
      readOnlyPermission: [],
      onSessionMemory: async () => {
        order.push("memory");
      },
    });
    await manager.prompt(
      "ses_reply",
      { directory: "/repo", title: "worker", text: "hi" },
      { role: "reply", chatId: "chat" },
    );
    assert.deepEqual(order, [
      "prompt:1",
      "memory",
      "summarize:small",
      "clear:2",
      "prompt:2",
    ]);
    assert.deepEqual(clearedKeep, [2]);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "ses_reply");
    assert.equal(sessions.get("worker:reply:feishu:chat")?.contextTokens, 2000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("context overflow does not compact or trim when memory consolidation fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-overflow-memory-fail-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"), logger);
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "ses_reply", "/repo", {
      kind: "worker",
      chatId: "chat",
      contextTokens: 0,
    });
    await sessions.flush();
    const order: string[] = [];
    let prompts = 0;
    const bridge = {
      createSession: async () => "ses_other",
      promptWithUsage: async () => {
        prompts += 1;
        order.push(`prompt:${prompts}`);
        throw new Error(
          "OpenCode provider error: Conversation history too large to compact - exceeds model context limit",
        );
      },
      readSessionContext: async () => [
        { id: "m1", role: "user", text: "事实", at: 1 },
      ],
      summarizeSession: async () => {
        order.push("summarize");
      },
      clearSessionMessages: async () => {
        order.push("clear");
      },
      getSession: async (id: string) => ({
        id,
        title: "",
        directory: "/repo",
        model: { providerID: "p", modelID: "small" },
      }),
      getClient: () => ({
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: {
                    small: { id: "small", limit: { context: 200000, output: 32000 } },
                  },
                },
              ],
            },
          }),
        },
      }),
      deleteSession: async () => {
        order.push("delete");
      },
      archiveSession: async () => {
        order.push("archive");
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions,
      config: compactionConfig(),
      logger,
      readOnlyPermission: [],
      onSessionMemory: async () => {
        order.push("memory");
        throw new Error("memory extraction failed");
      },
    });
    await assert.rejects(
      manager.prompt(
        "ses_reply",
        { directory: "/repo", title: "worker", text: "hi" },
        { role: "reply", chatId: "chat" },
      ),
      /exceeds model context limit/,
    );
    assert.deepEqual(order, ["prompt:1", "memory"]);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "ses_reply");
    assert.equal(sessions.get("worker:reply:feishu:chat")?.contextTokens, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
