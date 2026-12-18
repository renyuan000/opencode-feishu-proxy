import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
