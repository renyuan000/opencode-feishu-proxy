import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "../src/core/session-manager.js";
import { SessionStore } from "../src/core/session-store.js";

test("session keys stay fixed and reuse workers instead of creating new epochs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-epoch-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    const created: Array<{ id: string; title: string; parentID?: string }> = [];
    const logger = {
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const manager = new SessionManager({
      bridge: {
        createSession: async (input: { title: string; parentID?: string }) => {
          const id = `s${created.length + 1}`;
          created.push({ id, title: input.title, ...(input.parentID ? { parentID: input.parentID } : {}) });
          return id;
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger as never,
      readOnlyPermission: [],
    });

    const first = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
    });
    const second = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
    });
    assert.equal(second, first);

    await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
      conversationId: "feishu:cli_a:group:chat",
    });

    assert.equal(created.length, 4);
    assert.ok(sessions.list().some(([key]) => key === "coordinator:feishu:chat"));
    assert.ok(sessions.list().some(([key]) => key === "worker:reply:feishu:chat"));
    const conversationWorker = sessions
      .list()
      .find(([key]) => key === "worker:reply:feishu:cli_a:group:chat");
    assert.ok(conversationWorker);
    assert.equal(conversationWorker[1].conversationId, "feishu:cli_a:group:chat");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session store migrates permission-fingerprinted keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-migrate-"));
  try {
    const file = join(dir, "sessions.json");
    await writeFile(file, JSON.stringify({
      version: 1,
      sessions: {
        "group:feishu:chat:e2:pdeadbeef00": {
          sessionId: "old-group",
          directory: "/repo",
          updatedAt: 10,
          createdAt: 10,
          kind: "group",
        },
      },
    }));
    const store = new SessionStore(file);
    await store.load();
    assert.equal(store.get("group:feishu:chat")?.sessionId, "old-group");
    assert.equal(store.get("group:feishu:chat:web")?.sessionId, undefined);
    await store.flush();
    const reloaded = new SessionStore(file);
    await reloaded.load();
    assert.equal(reloaded.get("group:feishu:chat")?.sessionId, "old-group");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session store keeps the newest record when migrating multiple epochs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-epoch-migrate-"));
  try {
    const file = join(dir, "sessions.json");
    await writeFile(file, JSON.stringify({
      version: 1,
      sessions: {
        "worker:reply:feishu:chat:e1": {
          sessionId: "old-worker",
          directory: "/repo",
          updatedAt: 10,
          createdAt: 10,
          kind: "worker",
          chatId: "chat",
        },
        "worker:reply:feishu:chat:e2": {
          sessionId: "new-worker",
          directory: "/repo",
          updatedAt: 20,
          createdAt: 20,
          kind: "worker",
          chatId: "chat",
        },
        "worker:reply:feishu:chat:e2:web": {
          sessionId: "web-worker",
          directory: "/repo",
          updatedAt: 30,
          createdAt: 30,
          kind: "worker",
          chatId: "chat",
        },
      },
    }));
    const store = new SessionStore(file);
    await store.load();
    assert.equal(store.get("worker:reply:feishu:chat")?.sessionId, "new-worker");
    assert.equal(store.get("worker:reply:feishu:chat:web")?.sessionId, "web-worker");
    assert.equal(store.list().length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session store preserves group and worker kinds after reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-kinds-"));
  try {
    const file = join(dir, "sessions.json");
    const store = new SessionStore(file);
    await store.load();
    store.set("group:feishu:chat", "group-1", "/repo", { kind: "group", chatId: "chat" });
    store.set("worker:reply:feishu:chat", "worker-1", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    store.set("coordinator:feishu:chat", "coord-1", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    await store.flush();

    const reloaded = new SessionStore(file);
    await reloaded.load();
    assert.equal(reloaded.get("group:feishu:chat")?.kind, "group");
    assert.equal(reloaded.get("worker:reply:feishu:chat")?.kind, "worker");
    assert.equal(reloaded.get("coordinator:feishu:chat")?.kind, "coordinator");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker context hydrates once and rehydrates when the context key changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-context-hydration-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    const logger = {
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const manager = new SessionManager({
      bridge: {
        createSession: async () => "s1",
        prompt: async () => "ok",
        deleteSession: async () => {},
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger as never,
      readOnlyPermission: [],
    });
    const seen: boolean[] = [];
    const run = (contextKey: string) =>
      manager.runWorker(
        {
          platform: "feishu",
          chatId: "chat",
          directory: "/repo",
          title: "worker",
          role: "reply",
          contextKey,
        },
        ({ hydrate }) => {
          seen.push(hydrate);
          return "prompt";
        },
      );
    await run("v1");
    await run("v1");
    await run("v2");
    sessions.markContextDirty("s1");
    await run("v2");
    assert.deepEqual(seen, [true, false, true, true]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transient session probe failure keeps the existing worker session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-probe-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();
    let created = 0;
    const logger = {
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => {
          throw new Error("temporary network failure");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
    });

    assert.equal(sessionId, "existing-worker");
    assert.equal(created, 0);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "existing-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("confirmed missing worker session is recreated once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-404-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();
    let created = 0;
    const logger = {
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const manager = new SessionManager({
      bridge: {
        createSession: async (input: { title?: string }) => {
          if (input.title !== "worker") return "new-coordinator";
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => undefined,
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
    });

    assert.equal(sessionId, "new-worker");
    assert.equal(created, 1);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "new-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("archived worker session is recreated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-archived-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("worker:reply:feishu:chat", "archived-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();
    let created = 0;
    const logger = {
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    };
    const manager = new SessionManager({
      bridge: {
        createSession: async (input: { title?: string }) => {
          if (input.title !== "worker") return "new-coordinator";
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({ id: "archived-worker", title: "", directory: "/repo", timeArchived: 1 }),
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
    });

    assert.equal(sessionId, "new-worker");
    assert.equal(created, 1);
    assert.equal(sessions.get("worker:reply:feishu:chat")?.sessionId, "new-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
