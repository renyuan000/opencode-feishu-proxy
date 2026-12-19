import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CursorStore } from "../src/core/cursor.js";
import { PollingService } from "../src/core/poller.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { CapabilitySet, IncomingMessage } from "../src/core/types.js";

function message(id: string): IncomingMessage {
  return {
    platform: "test",
    messageId: id,
    chat: { id: "chat1", kind: "group" },
    sender: { platform: "test", id: "u1" },
    senderType: "user",
    text: `text ${id}`,
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
}

function adapter(history: boolean, fail = false): PlatformAdapter {
  const caps: CapabilitySet = {
    realtimeMentions: true,
    allGroupMessages: false,
    groupHistory: history,
    directMessage: true,
    reply: true,
    interactiveCard: true,
    buttons: true,
    threads: false,
    attachmentsInbound: true,
    identityVerify: true,
  };
  return {
    platform: "test",
    capabilities: () => caps,
    async start() {},
    async stop() {},
    async healthCheck() {
      return { ok: true };
    },
    async listMessages() {
      if (fail) throw new Error("boom");
      return { messages: [message("m1"), message("m2")] };
    },
    async send() {
      return { messageId: "sent" };
    },
    async reply() {
      return { messageId: "replied" };
    },
    renderApproval() {
      return { kind: "text", text: "approval" };
    },
    async verifyActor() {
      return true;
    },
  };
}

test("poll advances cursor after a successful batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-poll-"));
  try {
    const cursors = new CursorStore({ file: join(dir, "cursors.json") });
    await cursors.load();
    const seen: IncomingMessage[] = [];
    const poller = new PollingService({
      enabled: true,
      platform: adapter(true),
      cursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 50,
      maxPages: 5,
      maxMessagesPerRun: 100,
      onBatch: async (messages) => {
        seen.push(...messages);
      },
    });
    await poller.tick();
    assert.equal(seen.length, 2);
    assert.ok((cursors.get("chat1") ?? 0) > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("poll keeps cursor on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-poll-"));
  try {
    const cursors = new CursorStore({ file: join(dir, "cursors.json") });
    await cursors.load();
    const poller = new PollingService({
      enabled: true,
      platform: adapter(true, true),
      cursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 50,
      maxPages: 5,
      maxMessagesPerRun: 100,
      onBatch: async () => {},
    });
    await poller.tick();
    assert.equal(cursors.get("chat1"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("poll does nothing when platform lacks history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-poll-"));
  try {
    const cursors = new CursorStore({ file: join(dir, "cursors.json") });
    await cursors.load();
    let called = false;
    const poller = new PollingService({
      enabled: true,
      platform: adapter(false),
      cursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 50,
      maxPages: 5,
      maxMessagesPerRun: 100,
      onBatch: async () => {
        called = true;
      },
    });
    poller.start();
    poller.stop();
    assert.equal(called, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("poll continues paginated results across ticks without advancing cursor early", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-poll-"));
  try {
    const cursors = new CursorStore({ file: join(dir, "cursors.json") });
    await cursors.load();
    const seen: string[] = [];
    const tokens: Array<string | undefined> = [];
    const platform = adapter(true);
    platform.listMessages = async (input) => {
      tokens.push(input.cursor);
      if (!input.cursor) return { messages: [message("m1")], nextCursor: "page_2" };
      return { messages: [message("m2")] };
    };
    const poller = new PollingService({
      enabled: true,
      platform,
      cursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 1,
      maxPages: 5,
      maxMessagesPerRun: 1,
      onBatch: async (messages) => {
        seen.push(...messages.map((item) => item.messageId));
      },
    });
    await poller.tick();
    assert.deepEqual(seen, ["m1"]);
    assert.equal(cursors.get("chat1"), undefined);
    await poller.tick();
    assert.deepEqual(seen, ["m1", "m2"]);
    assert.ok((cursors.get("chat1") ?? 0) > 0);
    assert.equal(tokens[0], undefined);
    assert.equal(tokens[1], "page_2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persists truncated pagination state across poller restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-poll-"));
  try {
    const file = join(dir, "cursors.json");
    const tokens: Array<string | undefined> = [];
    const platform = adapter(true);
    platform.listMessages = async (input) => {
      tokens.push(input.cursor);
      if (!input.cursor) return { messages: [message("m1")], nextCursor: "page_2" };
      return { messages: [message("m2")] };
    };
    const firstCursors = new CursorStore({ file });
    await firstCursors.load();
    const firstSeen: string[] = [];
    const firstPoller = new PollingService({
      enabled: true,
      platform,
      cursors: firstCursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 1,
      maxPages: 5,
      maxMessagesPerRun: 1,
      onBatch: async (messages) => {
        firstSeen.push(...messages.map((item) => item.messageId));
      },
    });
    await firstPoller.tick();
    assert.deepEqual(firstSeen, ["m1"]);
    assert.equal(firstCursors.get("chat1"), undefined);
    assert.equal(firstCursors.getPendingPage("chat1")?.cursor, "page_2");

    const secondCursors = new CursorStore({ file });
    await secondCursors.load();
    assert.equal(secondCursors.getPendingPage("chat1")?.cursor, "page_2");
    const secondSeen: string[] = [];
    const secondPoller = new PollingService({
      enabled: true,
      platform,
      cursors: secondCursors,
      groups: [{ chatId: "chat1", enabled: true }],
      intervalMs: 60000,
      overlapMs: 60000,
      lookbackMs: 3600000,
      pageSize: 1,
      maxPages: 5,
      maxMessagesPerRun: 1,
      onBatch: async (messages) => {
        secondSeen.push(...messages.map((item) => item.messageId));
      },
    });
    await secondPoller.tick();
    assert.deepEqual(secondSeen, ["m2"]);
    assert.equal(tokens[1], "page_2");
    assert.equal(secondCursors.getPendingPage("chat1"), undefined);
    assert.ok((secondCursors.get("chat1") ?? 0) > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
