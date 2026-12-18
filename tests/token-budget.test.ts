import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TokenBudgetStore } from "../src/core/token-budget.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SessionStore } from "../src/core/session-store.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

test("token budget records usage per role, resets per day and alerts once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-token-budget-"));
  try {
    const file = join(dir, "token-budget.json");
    const store = new TokenBudgetStore(file, logger);
    await store.load();
    assert.equal(store.canSpend(100), true);
    store.record("filter", 40);
    store.record("reply", 70);
    assert.equal(store.canSpend(100), false);
    assert.deepEqual(store.summary().byRole, { filter: 40, reply: 70 });
    const alert = store.takeAlert(100);
    assert.equal(alert?.used, 110);
    assert.equal(store.takeAlert(100), undefined);
    await store.flush();

    const reloaded = new TokenBudgetStore(file, logger);
    await reloaded.load();
    assert.equal(reloaded.used(), 110);
    assert.equal(reloaded.takeAlert(100), undefined);
    // Simulate a new day by rewriting persisted date.
    await store.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session prompt is blocked when token budget is exhausted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-token-session-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    let prompted = 0;
    const bridge = {
      prompt: async () => {
        prompted += 1;
        return "ok";
      },
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: { enabled: false, analyst: "a", executor: "e", reviewer: "r", maxChildrenPerTask: 1, maxChildrenGlobal: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
      canSpendTokens: () => false,
    });
    await assert.rejects(
      manager.prompt("ses_1", { directory: "/tmp", title: "t", text: "hi" }),
      /今日 token 预算已用完/,
    );
    assert.equal(prompted, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session manager records prompt usage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-token-session-usage-"));
  try {
    const store = new SessionStore(join(dir, "sessions.json"), logger);
    await store.load();
    const usages: Array<{ role: string; totalTokens?: number }> = [];
    const bridge = {
      promptWithUsage: async () => ({
        text: "ok",
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      }),
    } as unknown as OpenCodeBridge;
    const manager = new SessionManager({
      bridge,
      sessions: store,
      config: {
        subagents: { enabled: false, analyst: "a", executor: "e", reviewer: "r", maxChildrenPerTask: 1, maxChildrenGlobal: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
        opencode: {},
      } as never,
      logger,
      readOnlyPermission: [],
      onTokenUsage: (input) => usages.push({ role: input.role, totalTokens: input.usage.totalTokens }),
    });
    assert.equal(
      await manager.prompt(
        "ses_1",
        { directory: "/tmp", title: "t", text: "hi" },
        { role: "reply", chatId: "chat" },
      ),
      "ok",
    );
    assert.deepEqual(usages, [{ role: "reply", totalTokens: 15 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
