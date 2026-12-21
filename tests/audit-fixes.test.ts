import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GroupStateLayout, ScopedMemory } from "../src/core/group-state.js";
import { MemoryStore } from "../src/core/memory-store.js";
import { NotificationService } from "../src/core/notification-service.js";
import type { IncomingMessage } from "../src/core/types.js";

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never;

function dmMessage(text: string): IncomingMessage {
  return {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "chat", kind: "group" },
    sender: { platform: "feishu", id: "u1" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
}

function notificationService(input: {
  limiterTake: (cost?: number, signal?: AbortSignal) => Promise<void>;
}) {
  const replies: unknown[] = [];
  const outboundKeys = new Set<string>();
  const service = new NotificationService({
    config: { platforms: { feishu: { rateLimit: { sendPerSecond: 1000, burst: 1000 } } } } as never,
    logger,
    platform: {
      platform: "feishu",
      reply: async (_target: unknown, message: unknown) => {
        replies.push(message);
        return { messageId: "r1" };
      },
    } as never,
    bridge: {} as never,
    sendLimiter: { take: input.limiterTake } as never,
    evidence: { append: async () => {} } as never,
    outbound: {
      has: (key: string) => outboundKeys.has(key),
      add: (key: string) => outboundKeys.add(key),
      flush: async () => {},
      delete: (key: string) => outboundKeys.delete(key),
    },
    sentReplies: { latestBySource: () => undefined, add: async () => {} } as never,
    chatNames: new Map(),
    ownerOpenId: () => "owner",
  });
  return { service, replies };
}

test("safeReplyResult does not send when already cancelled or cancelled while waiting for the limiter", async () => {
  const preCancelled = new AbortController();
  preCancelled.abort();
  const first = notificationService({ limiterTake: async () => {} });
  const skipped = await first.service.safeReplyResult(
    dmMessage("回答"),
    "回答",
    undefined,
    undefined,
    preCancelled.signal,
  );
  assert.equal(skipped.ok, false);
  assert.equal(first.replies.length, 0);

  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const controller = new AbortController();
  const second = notificationService({
    limiterTake: async (_cost?: number, signal?: AbortSignal) => {
      startedResolve?.();
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  const waiting = second.service.safeReplyResult(
    dmMessage("回答"),
    "回答",
    undefined,
    undefined,
    controller.signal,
  );
  await started;
  controller.abort();
  const cancelled = await waiting;
  assert.equal(cancelled.ok, false);
  assert.equal(second.replies.length, 0);

  const third = notificationService({ limiterTake: async () => {} });
  const sent = await third.service.safeReplyResult(dmMessage("回答"), "回答");
  assert.equal(sent.ok, true);
  assert.equal(third.replies.length, 1);
});

function memoryStore(dir: string): MemoryStore {
  return new MemoryStore({
    file: join(dir, "memory.json"),
    maxEntries: 100,
    ttlMs: 86_400_000,
    pinnedKinds: ["task", "decision", "deadline"],
    requireSource: false,
  });
}

test("open questions are not pinned, do not pollute unrelated recall, and can be removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-open-"));
  try {
    const store = memoryStore(dir);
    await store.load();
    const record = store.upsert({
      platform: "feishu",
      chatId: "chat",
      kind: "decision",
      key: "task:t1:open",
      value: "待确认：旧版？",
      tags: ["open_question"],
      pinned: true,
    });
    assert.equal(record.pinned, false);
    const unrelated = store.query({
      platform: "feishu",
      chatId: "chat",
      text: "完全无关主题",
      limit: 8,
    });
    assert.equal(
      unrelated.some((item) => item.key === "task:t1:open"),
      false,
    );
    const matched = store.query({
      platform: "feishu",
      chatId: "chat",
      text: "旧版",
      limit: 8,
    });
    assert.equal(
      matched.some((item) => item.key === "task:t1:open"),
      true,
    );
    assert.equal(
      store.deleteByKey("feishu", "chat", "decision", "task:t1:open"),
      true,
    );
    assert.equal(
      store.query({ platform: "feishu", chatId: "chat", text: "旧版", limit: 8 }).length,
      0,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy pinned open questions are unpinned when loaded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-open-legacy-"));
  try {
    await writeFile(
      join(dir, "memory.json"),
      JSON.stringify({
        version: 1,
        entries: {
          legacy: {
            id: "legacy",
            platform: "feishu",
            chatId: "chat",
            kind: "decision",
            key: "task:t1:open",
            value: "待确认：旧版？",
            sourceMessageIds: ["m1"],
            tags: ["open_question"],
            confidence: 0.8,
            pinned: true,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      }),
    );
    const store = memoryStore(dir);
    await store.load();
    const found = store.query({
      platform: "feishu",
      chatId: "chat",
      text: "旧版",
      limit: 8,
    });
    assert.equal(found[0]?.pinned, false);
    assert.equal(
      store.query({ platform: "feishu", chatId: "chat", text: "无关", limit: 8 }).length,
      0,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cross-chat memory query ranks globally instead of truncating by load order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-memory-global-"));
  try {
    const layout = new GroupStateLayout(join(dir, "groups"), logger);
    await layout.load();
    await layout.ensure("chatA", "A");
    await layout.ensure("chatB", "B");
    const memory = new ScopedMemory(layout, {
      maxEntries: 100,
      ttlMs: 86_400_000,
      pinnedKinds: [],
      logger,
    });
    for (let index = 0; index < 8; index += 1) {
      memory.upsert({
        platform: "feishu",
        chatId: "chatA",
        kind: "fact",
        key: `a${index}`,
        value: "接口",
        sourceMessageIds: ["m1"],
      });
    }
    memory.upsert({
      platform: "feishu",
      chatId: "chatB",
      kind: "fact",
      key: "b0",
      value: "接口 灰度 开关",
      sourceMessageIds: ["m2"],
    });
    const results = memory.query({
      platform: "feishu",
      text: "接口 灰度 开关",
      limit: 8,
    });
    assert.equal(results.length, 8);
    assert.equal(
      results.some((item) => item.key === "b0"),
      true,
    );
    assert.equal(new Set(results.map((item) => item.id)).size, results.length);
    const scoped = memory.query({
      platform: "feishu",
      chatId: "chatA",
      text: "接口 灰度 开关",
      limit: 8,
    });
    assert.equal(
      scoped.some((item) => item.key === "b0"),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unconfirmed decisions and deadlines need an explicit pin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-pins-"));
  try {
    const memory = memoryStore(dir);
    for (const kind of ["decision", "deadline"] as const) {
      const entry = { platform: "feishu", kind, key: "mention:m", value: "pending" };
      assert.equal(memory.upsert(entry).pinned, false);
      assert.equal(memory.upsert({ ...entry, pinned: true }).pinned, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("explicitly confirmed decisions survive reload, but changed conclusions need fresh confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-confirmed-"));
  try {
    const entry = {platform: "feishu", kind: "decision" as const, key: "mention:m1", value: "v1"};
    const store = memoryStore(dir);
    store.upsert({...entry, pinned: true});
    await store.flush();
    const next = memoryStore(dir);
    await next.load();
    assert.equal(next.query({platform: "feishu", limit: 1})[0]?.pinned, true);
    assert.equal(next.upsert({...entry, value: "v2"}).pinned, false);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test("setPinned updates source-less legacy records without requiring source ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-pin-legacy-"));
  try {
    await writeFile(
      join(dir, "memory.json"),
      JSON.stringify({
        version: 1,
        entries: {
          legacy: {
            id: "legacy",
            platform: "feishu",
            chatId: "chat",
            kind: "decision",
            key: "mention:legacy",
            value: "旧决策",
            sourceMessageIds: [],
            tags: [],
            confidence: 0.8,
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
            expiresAt: Date.now() + 60_000,
          },
        },
      }),
    );
    const store = new MemoryStore({
      file: join(dir, "memory.json"),
      maxEntries: 100,
      ttlMs: 86_400_000,
      pinnedKinds: [],
    });
    await store.load();
    const pinned = store.setPinned("legacy", true);
    assert.equal(pinned?.pinned, true);
    assert.equal(pinned?.expiresAt, undefined);
    const unpinned = store.setPinned("legacy", false);
    assert.equal(unpinned?.pinned, false);
    assert.ok((unpinned?.expiresAt ?? 0) > Date.now());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memory invalidation during a flush survives reload from the main file and shards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-flush-"));
  try {
    const opts = {file:join(dir,"memory.json"),shardDir:join(dir,"shards"),ttlMs:90_000,maxEntries:10,pinnedKinds:[]};
    const store = new MemoryStore(opts);
    const record = store.upsert({platform:"feishu",chatId:"chat",kind:"fact",key:"x",value:"text",sourceMessageIds:["source"]});
    const first = store.flush();
    store.invalidateSource("source");
    await first;
    await store.flush();
    const loaded = new MemoryStore(opts);
    await loaded.load();
    assert.equal(loaded.get(record.id), undefined);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
