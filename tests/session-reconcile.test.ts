import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "../src/core/session-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

test("startup session reconcile removes mappings for missing OpenCode sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-"));
  try {
    const file = join(dir, "sessions.json");
    const store = new SessionStore(file, logger);
    await store.load();
    store.set("filter:chat", "ses_missing", "/repo", { kind: "filter", chatId: "chat" });
    store.set("filter:chat2", "ses_alive", "/repo", { kind: "filter", chatId: "chat2" });
    await store.flush();
    const bridge = {
      getSession: async (sessionId: string) => (sessionId === "ses_alive" ? { id: "ses_alive", title: "", directory: "/repo" } : undefined),
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    const removed = await manager.reconcileSessions();
    assert.equal(removed, 1);
    assert.equal(store.get("filter:chat"), undefined);
    assert.equal(store.get("filter:chat2")?.sessionId, "ses_alive");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("child session sweep runs even when subagents are disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-sweep-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    store.set("child:old", "ses_old", "/repo", { kind: "child", taskId: "task_1", createdAt: Date.now() - 40 * 86400_000 });
    const deleted: string[] = [];
    const bridge = {
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.sweepSessions();
    assert.deepEqual(deleted, ["ses_old"]);
    assert.equal(store.list("child").length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fixed per-chat filter sessions are never retired by idle sweep", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-filter-sweep-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    store.set("filter:old", "ses_old", "/repo", { kind: "filter", chatId: "chat" });
    store.set("filter:busy", "ses_busy", "/repo", { kind: "filter", chatId: "chat" });
    store.set("filter:new", "ses_new", "/repo", { kind: "filter", chatId: "chat" });
    const old = Date.now() - 40 * 86400_000;
    const map: Map<string, any> = (store as any).sessions;
    map.get("filter:old").updatedAt = old;
    map.get("filter:busy").updatedAt = old;
    await store.flush();
    const archived: string[] = [];
    const deleted: string[] = [];
    const bridge = {
      sessionStatus: async (sessionId: string) =>
        sessionId === "ses_busy" ? "busy" : "idle",
      archiveSession: async (sessionId: string) => {
        archived.push(sessionId);
      },
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.sweepSessions();
    assert.deepEqual(archived, []);
    assert.deepEqual(deleted, []);
    assert.equal(store.get("filter:old")?.sessionId, "ses_old");
    assert.equal(store.get("filter:busy")?.sessionId, "ses_busy");
    assert.equal(store.get("filter:new")?.sessionId, "ses_new");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker prompt timeout aborts but keeps the persistent session mapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-reset-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const key = "worker:reply:feishu:chat";
    store.set(key, "ses_stuck", "/repo", { kind: "worker", chatId: "chat" });
    await store.flush();
    const calls: string[] = [];
    const bridge = {
      getSession: async () => ({ id: "ses_stuck", title: "", directory: "/repo" }),
      sessionStatus: async () => "idle",
      prompt: async () => {
        throw new Error("job timed out after 240000ms");
      },
      abort: async (sessionId: string) => {
        calls.push(`abort:${sessionId}`);
      },
      archiveSession: async (sessionId: string) => {
        calls.push(`archive:${sessionId}`);
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: true,
          analyst: "atme-analyst",
          executor: "atme-executor",
          reviewer: "atme-reviewer",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
        opencode: { sessionTitlePrefix: "atme" },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await assert.rejects(
      manager.runWorker(
        {
          platform: "feishu",
          chatId: "chat",
          directory: "/repo",
          title: "atme:worker:reply:chat",
          role: "reply",
        },
        "hello",
      ),
      /timed out/,
    );
    assert.deepEqual(calls, ["abort:ses_stuck"]);
    assert.equal(store.get(key)?.sessionId, "ses_stuck");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("disabled subagents still track and clean up child sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-disabled-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const created: string[] = [];
    const deleted: string[] = [];
    const links: Array<{ taskId: string; role: string; sessionId: string }> = [];
    const bridge = {
      createSession: async () => {
        const id = `ses_${created.length + 1}`;
        created.push(id);
        return id;
      },
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
      archiveSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
        opencode: { keepSessions: false },
      } as never,
      logger,
      readOnlyPermission: [],
      linkTaskSession: async (input: { taskId: string; role: string; sessionId: string }) => {
        links.push(input);
      },
    });
    const child = await manager.createChildSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "t",
      role: "execution",
      taskId: "task_1",
    });
    child.release();
    assert.equal(store.get("child:ses_1")?.taskId, "task_1");
    assert.equal(links[0]?.sessionId, "ses_1");
    await manager.finishSession("ses_1", "t", "/repo", "task_execution");
    assert.deepEqual(deleted, ["ses_1"]);
    assert.equal(store.get("child:ses_1"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persistent coordinator/group/worker/filter sessions are never retired by idle sweep", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-persistent-sweep-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const old = Date.now() - 400 * 86400_000;
    store.set("worker:old", "ses_old", "/repo", { kind: "worker", chatId: "chat", createdAt: old });
    store.set("coordinator:old", "ses_coord", "/repo", { kind: "coordinator", chatId: "chat", createdAt: old });
    store.set("group:old", "ses_group", "/repo", { kind: "group", chatId: "chat", createdAt: old });
    store.set("filter:old", "ses_filter", "/repo", { kind: "filter", chatId: "chat", createdAt: old });
    const map: Map<string, any> = (store as any).sessions;
    for (const key of ["worker:old", "coordinator:old", "group:old", "filter:old"]) {
      map.get(key).updatedAt = old;
    }
    const archived: string[] = [];
    const bridge = {
      sessionStatus: async () => "idle",
      archiveSession: async (sessionId: string) => {
        archived.push(sessionId);
      },
      deleteSession: async () => {},
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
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
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.sweepSessions();
    assert.deepEqual(archived, []);
    assert.equal(store.get("worker:old")?.sessionId, "ses_old");
    assert.equal(store.get("coordinator:old")?.sessionId, "ses_coord");
    assert.equal(store.get("group:old")?.sessionId, "ses_group");
    assert.equal(store.get("filter:old")?.sessionId, "ses_filter");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startup migration adopts the newest legacy per-chat mapping and archives duplicates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-legacy-migrate-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const now = Date.now();
    const map: Map<string, any> = (store as any).sessions;
    store.set(
      "filter:explore:v3:old-model:member-profile:oc_chat",
      "ses_old_member",
      "/repo",
      { kind: "filter", chatId: "member-profile:oc_chat" },
    );
    store.set(
      "filter:explore:v3:new-model:file-gate:oc_chat",
      "ses_new_file",
      "/repo",
      { kind: "filter", chatId: "oc_chat" },
    );
    store.set(
      "filter:explore:v3:old-model:default",
      "ses_default",
      "/repo",
      { kind: "filter", chatId: "default" },
    );
    store.set(
      "filter:compaction:v3:old-model:oc_chat",
      "ses_old_core",
      "/repo",
      { kind: "filter", chatId: "oc_chat" },
    );
    map.get("filter:explore:v3:old-model:member-profile:oc_chat").updatedAt = now - 1000;
    map.get("filter:explore:v3:new-model:file-gate:oc_chat").updatedAt = now - 100;
    map.get("filter:compaction:v3:old-model:oc_chat").updatedAt = now - 50;
    await store.flush();
    const archived: string[] = [];
    const renamed: Array<{ id: string; title: string }> = [];
    const bridge = {
      getSession: async (sessionId: string) => ({ id: sessionId, title: "", directory: "/repo" }),
      archiveSession: async (sessionId: string) => {
        archived.push(sessionId);
      },
      renameSession: async (sessionId: string, title: string) => {
        renamed.push({ id: sessionId, title });
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.reconcileSessions();
    assert.equal(store.get("filter:oc_chat")?.sessionId, "ses_new_file");
    assert.equal(store.get("filter:oc_chat")?.chatId, "oc_chat");
    assert.equal(store.get("filter:oc_chat")?.kind, "filter");
    assert.equal(store.get("core:oc_chat")?.sessionId, "ses_old_core");
    assert.equal(store.get("core:oc_chat")?.chatId, "oc_chat");
    assert.equal(store.get("core:oc_chat")?.kind, "core");
    assert.equal(store.get("filter:explore:v3:old-model:member-profile:oc_chat"), undefined);
    assert.equal(store.get("filter:explore:v3:new-model:file-gate:oc_chat"), undefined);
    assert.equal(store.get("filter:explore:v3:old-model:default"), undefined);
    assert.equal(store.get("filter:compaction:v3:old-model:oc_chat"), undefined);
    assert.deepEqual(new Set(archived), new Set(["ses_old_member", "ses_default"]));
    assert.deepEqual(renamed, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startup migration flushes removal of legacy duplicates when clean mapping is newer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-legacy-migrate-flush-"));
  try {
    const file = join(dir, "sessions.json");
    const store = new SessionStore(file, logger);
    await store.load();
    const own = (store as any).sessions as Map<string, any>;
    store.set("filter:oc_chat", "ses_clean", "/repo", {
      kind: "filter",
      chatId: "oc_chat",
    });
    const now = Date.now();
    own.get("filter:oc_chat").updatedAt = now;
    store.set("filter:explore:v3:old-model:oc_chat", "ses_legacy", "/repo", {
      kind: "filter",
      chatId: "oc_chat",
    });
    own.get("filter:explore:v3:old-model:oc_chat").updatedAt = now - 1000;
    await store.flush();
    const archived: string[] = [];
    const manager = new SessionManager({
      bridge: {
        getSession: async (sessionId: string) => ({
          id: sessionId,
          title: "",
          directory: "/repo",
        }),
        archiveSession: async (sessionId: string) => {
          archived.push(sessionId);
        },
      } as unknown as OpenCodeBridge,
      sessions: store,
      config: {
        subagents: {
          enabled: false,
          analyst: "a",
          executor: "e",
          reviewer: "r",
          maxChildrenPerTask: 3,
          maxChildrenGlobal: 8,
          archiveAfterDays: 7,
          deleteAfterDays: 30,
        },
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.reconcileSessions();
    assert.equal(store.get("filter:oc_chat")?.sessionId, "ses_clean");
    assert.equal(store.get("filter:explore:v3:old-model:oc_chat"), undefined);
    assert.deepEqual(archived, ["ses_legacy"]);
    const saved = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8")) as {
      sessions: Record<string, unknown>;
    };
    assert.equal(saved.sessions["filter:explore:v3:old-model:oc_chat"], undefined);
    assert.ok(saved.sessions["filter:oc_chat"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session store touch refreshes activity timestamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-touch-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const old = Date.now() - 10 * 86400_000;
    store.set("worker:foo", "ses_touch", "/repo", { kind: "worker", createdAt: old });
    const map: Map<string, any> = (store as any).sessions;
    map.get("worker:foo").updatedAt = old;
    assert.equal(store.touch("ses_touch"), true);
    assert.ok((store.get("worker:foo")?.updatedAt ?? 0) > old);
    assert.equal(store.touch("ses_missing"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy one-off filter sessions are archived or deleted while active ones are kept", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-legacy-filter-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    store.set("filter:keep", "ses_stored", "/repo", { kind: "filter", chatId: "chat" });
    const now = Date.now();
    const sessions = [
      { id: "ses_core", title: "atme:core:1700000000001", directory: "/repo", time: { updated: now - 2 * 86400_000 } },
      { id: "ses_filter", title: "atme:filter:1700000000002", directory: "/repo", time: { updated: now - 2 * 86400_000 } },
      { id: "fixed_core", title: "atme:core:oc_a", directory: "/repo", time: { updated: now - 40 * 86400_000 } },
      { id: "fixed_filter", title: "atme:filter:oc_a", directory: "/repo", time: { updated: now - 40 * 86400_000 } },
      { id: "ses_old_delete", title: "atme:filter:explore:v3:model:1700000000000", directory: "/repo", time: { created: now - 40 * 86400_000, updated: now - 40 * 86400_000 } },
      { id: "ses_old_archive", title: "atme:filter:explore:v3:model:1700000000001", directory: "/repo", time: { created: now - 2 * 86400_000, updated: now - 2 * 86400_000 } },
      { id: "ses_recent", title: "atme:filter:explore:v3:model:1700000000002", directory: "/repo", time: { created: now, updated: now } },
      { id: "ses_busy", title: "atme:filter:explore:v3:model:1700000000003", directory: "/repo", time: { created: now - 2 * 86400_000, updated: now - 2 * 86400_000 } },
      { id: "ses_stored", title: "atme:filter:explore:v3:model:1700000000004", directory: "/repo", time: { created: now - 2 * 86400_000, updated: now - 2 * 86400_000 } },
      { id: "ses_other", title: "other:filter:explore:v3:model:1700000000005", directory: "/repo", time: { created: now - 2 * 86400_000, updated: now - 2 * 86400_000 } },
      { id: "ses_archived", title: "atme:filter:explore:v3:model:1700000000006", directory: "/repo", time: { created: now - 2 * 86400_000, updated: now - 2 * 86400_000, archived: now - 86400_000 } },
      { id: "ses_no_title_time", title: "atme:filter:explore:v3:model:1700000000007", directory: "/repo", time: {} },
    ];
    const archived: string[] = [];
    const deleted: string[] = [];
    const bridge = {
      getClient: () => ({
        experimental: { session: { list: async () => ({ data: sessions }) } },
      }),
      sessionStatuses: async () => ({ ses_busy: "busy" }),
      activePrompts: () => [{ sessionId: "ses_active", startedAt: now }],
      archiveSession: async (sessionId: string) => {
        archived.push(sessionId);
      },
      deleteSession: async (sessionId: string) => {
        deleted.push(sessionId);
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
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
        opencode: { sessionTitlePrefix: "atme" },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    await manager.sweepSessions();
    assert.deepEqual(deleted, ["ses_old_delete"]);
    assert.deepEqual(archived, ["ses_core", "ses_filter", "ses_old_archive"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker session reuse persists refreshed activity timestamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sessions-touch-flush-"));
  try {
    const file = join(dir, "sessions.json");
    const store = new SessionStore(file, logger);
    await store.load();
    let created = 0;
    const bridge = {
      createSession: async () => {
        created += 1;
        return `ses_${created}`;
      },
      getSession: async (sessionId: string) => ({
        id: sessionId,
        title: "",
        directory: "/repo",
      }),
      sessionStatus: async () => "idle",
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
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
        opencode: { sessionTitlePrefix: "atme" },
      } as never,
      logger,
      readOnlyPermission: [],
    });
    const input = {
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "reply",
      role: "reply" as const,
    };
    const first = await manager.createWorkerSession(input);
    const old = Date.now() - 20 * 86400_000;
    const map = (store as unknown as { sessions: Map<string, { updatedAt: number }> }).sessions;
    for (const record of map.values()) record.updatedAt = old;
    await store.flush();
    const second = await manager.createWorkerSession(input);
    assert.equal(second, first);
    assert.equal(created, 2);
    const persisted = JSON.parse(await readFile(file, "utf8")) as {
      sessions: Record<string, { sessionId: string; updatedAt: number }>;
    };
    const refreshed = Object.values(persisted.sessions).filter(
      (record) => record.sessionId === first,
    );
    assert.ok(refreshed.length > 0);
    assert.ok(refreshed.every((record) => record.updatedAt > old));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
