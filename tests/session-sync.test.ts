import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "../src/core/session-manager.js";
import { SessionStore } from "../src/core/session-store.js";

function logger(): {
  info: () => void;
  warn: () => void;
  error: () => void;
  child: () => unknown;
} {
  const value = {
    info() {},
    warn() {},
    error() {},
    child() {
      return value;
    },
  };
  return value;
}

test("worker permission sync failure recreates the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-permission-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    sessions.set("worker:reply:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();

    const created: Array<{ title: string; permission?: unknown }> = [];
    const manager = new SessionManager({
      bridge: {
        createSession: async (input: { title: string; permission?: unknown }) => {
          created.push(input);
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async (sessionId: string) => {
          if (sessionId === "existing-worker") throw new Error("permission update failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
      permission: [{ permission: "edit", pattern: "*", action: "allow" }],
    });

    assert.equal(sessionId, "new-worker");
    assert.equal(created.length, 1);
    assert.deepEqual(created[0]?.permission, [
      { permission: "edit", pattern: "*", action: "allow" },
    ]);
    assert.equal(sessions.get("worker:reply:feishu:chat:e1")?.sessionId, "new-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker model switch failure reuses the existing session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-switch-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    sessions.set("worker:reply:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();

    let created = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        switchModel: async () => {
          throw new Error("model switch failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
      model: { providerID: "provider", modelID: "model" },
    });

    assert.equal(sessionId, "existing-worker");
    assert.equal(created, 0);
    assert.equal(sessions.get("worker:reply:feishu:chat:e1")?.sessionId, "existing-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker agent switch failure recreates the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-agent-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    sessions.set("worker:analysis:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();

    let created = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        switchAgent: async () => {
          throw new Error("agent switch failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "analysis",
      agent: "atme-analyst",
    });

    assert.equal(sessionId, "new-worker");
    assert.equal(created, 1);
    assert.equal(sessions.get("worker:analysis:feishu:chat:e1")?.sessionId, "new-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("group permission sync failure recreates the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-group-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("group:feishu:chat:e1", "existing-group", "/repo", {
      kind: "group",
      chatId: "chat",
    });
    await sessions.flush();

    let created = 0;
    let archived = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-group";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async () => {
          throw new Error("permission update failed");
        },
        archiveSession: async () => {
          archived += 1;
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createGroupSession("feishu", "chat", "/repo");

    assert.equal(sessionId, "new-group");
    assert.equal(created, 1);
    assert.equal(archived, 0);
    assert.equal(sessions.get("group:feishu:chat:e1")?.sessionId, "new-group");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("coordinator permission sync failure recreates the session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-coordinator-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "existing-coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    await sessions.flush();

    let created = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-coordinator";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async () => {
          throw new Error("permission update failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.coordinatorSession("feishu", "chat", "/repo", "atme:chat");

    assert.equal(sessionId, "new-coordinator");
    assert.equal(created, 1);
    assert.equal(sessions.get("coordinator:feishu:chat:e1")?.sessionId, "new-coordinator");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("matching permission keys skip repeated sync", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-permission-cache-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    const permission = [{ permission: "edit", pattern: "*", action: "allow" as const }];
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
      permissionKey: JSON.stringify([]),
    });
    sessions.set("worker:reply:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
      permissionKey: JSON.stringify(permission),
    });
    await sessions.flush();

    let updates = 0;
    let created = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          return "new-worker";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async () => {
          updates += 1;
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
      permission,
    });

    assert.equal(sessionId, "existing-worker");
    assert.equal(created, 0);
    assert.equal(updates, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed replacement keeps the previous mapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-replace-fail-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    sessions.set("worker:reply:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    await sessions.flush();

    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          throw new Error("create failed");
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async (sessionId: string) => {
          if (sessionId === "existing-worker") throw new Error("permission update failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    await assert.rejects(
      manager.createWorkerSession({
        platform: "feishu",
        chatId: "chat",
        directory: "/repo",
        title: "worker",
        role: "reply",
        permission: [{ permission: "edit", pattern: "*", action: "allow" }],
      }),
      /create failed/,
    );
    assert.equal(sessions.get("worker:reply:feishu:chat:e1")?.sessionId, "existing-worker");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent group ensure creates one session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-group-lock-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    let created = 0;
    const manager = new SessionManager({
      bridge: {
        createSession: async () => {
          created += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return "group";
        },
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => "unsupported",
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
    });

    const [first, second] = await Promise.all([
      manager.createGroupSession("feishu", "chat", "/repo"),
      manager.createGroupSession("feishu", "chat", "/repo"),
    ]);

    assert.equal(first, "group");
    assert.equal(second, "group");
    assert.equal(created, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("replaced worker moves task links to the new session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-unlink-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("coordinator:feishu:chat:e1", "coordinator", "/repo", {
      kind: "coordinator",
      chatId: "chat",
    });
    sessions.set("worker:reply:feishu:chat:e1", "existing-worker", "/repo", {
      kind: "worker",
      chatId: "chat",
      taskId: "task_1",
    });
    await sessions.flush();

    const replaced: Array<{ oldSessionId: string; newSessionId: string }> = [];
    const manager = new SessionManager({
      bridge: {
        createSession: async () => "new-worker",
        prompt: async () => "ok",
        deleteSession: async () => {},
        getSession: async () => ({}),
        updatePermission: async (sessionId: string) => {
          if (sessionId === "existing-worker") throw new Error("permission update failed");
        },
      } as never,
      sessions,
      config: {
        opencode: { sessionTitlePrefix: "atme", keepSessions: true },
        subagents: { enabled: true, analyst: "analyst", reviewer: "reviewer" },
      } as never,
      logger: logger() as never,
      readOnlyPermission: [],
      replaceTaskSession: ({ oldSessionId, newSessionId }) => {
        replaced.push({ oldSessionId, newSessionId });
      },
    });

    const sessionId = await manager.createWorkerSession({
      platform: "feishu",
      chatId: "chat",
      directory: "/repo",
      title: "worker",
      role: "reply",
      taskId: "task_1",
      permission: [{ permission: "edit", pattern: "*", action: "allow" }],
    });

    assert.equal(sessionId, "new-worker");
    assert.deepEqual(replaced, [{ oldSessionId: "existing-worker", newSessionId: "new-worker" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("new session id does not inherit old sync metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-session-meta-reset-"));
  try {
    const sessions = new SessionStore(join(dir, "sessions.json"));
    await sessions.load();
    sessions.set("worker:reply:feishu:chat:e1", "old", "/repo", {
      kind: "worker",
      chatId: "chat",
      permissionKey: "old-permission",
      agentKey: "old-agent",
      modelKey: "old-model",
      contextKey: "old-context",
    });
    sessions.set("worker:reply:feishu:chat:e1", "new", "/repo", {
      kind: "worker",
      chatId: "chat",
    });

    const record = sessions.get("worker:reply:feishu:chat:e1");
    assert.equal(record?.sessionId, "new");
    assert.equal(record?.permissionKey, undefined);
    assert.equal(record?.agentKey, undefined);
    assert.equal(record?.modelKey, undefined);
    assert.equal(record?.contextKey, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
