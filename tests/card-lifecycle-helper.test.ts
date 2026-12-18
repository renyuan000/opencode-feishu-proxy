import assert from "node:assert/strict";
import test from "node:test";
import {
  isRetryableCardUpdateError,
  isUnrecoverableCardError,
  updateCardOrSend,
} from "../src/core/card-lifecycle.js";
import type { OutboundMessage } from "../src/core/types.js";

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never;
const card: OutboundMessage = { kind: "card", card: { header: {} } };

test("card lifecycle updates existing message in place", async () => {
  const updates: string[] = [];
  const sends: string[] = [];
  const result = await updateCardOrSend({
    update: async (id) => { updates.push(id); },
    send: async () => { sends.push("sent"); return { messageId: "new" }; },
    messageId: "old_1",
    createdAt: Date.now(),
    outbound: card,
    logger,
  });
  assert.equal(result.updated, true);
  assert.deepEqual(updates, ["old_1"]);
  assert.deepEqual(sends, []);
});

test("card lifecycle falls back to send when update fails", async () => {
  const result = await updateCardOrSend({
    update: async () => { throw new Error("PATCH failed"); },
    send: async () => ({ messageId: "new" }),
    messageId: "old_2",
    createdAt: Date.now(),
    outbound: card,
    logger,
  });
  assert.equal(result.updated, false);
  assert.equal(result.fellBack, true);
  assert.equal(result.messageId, "new");
});

test("card lifecycle replaces expired cards instead of patching", async () => {
  let updated = false;
  const result = await updateCardOrSend({
    update: async () => { updated = true; },
    send: async () => ({ messageId: "new" }),
    messageId: "old_3",
    createdAt: Date.now() - 15 * 24 * 3600_000,
    outbound: card,
    logger,
  });
  assert.equal(updated, false);
  assert.equal(result.expired, true);
  assert.equal(result.messageId, "new");
});

test("card lifecycle throttles frequent updates per message", async () => {
  let count = 0;
  const update = async () => { count += 1; };
  const send = async () => ({ messageId: "unused" });
  const base = { update, send, messageId: "throttle_1", createdAt: Date.now(), outbound: card, logger } as const;
  const first = await updateCardOrSend(base);
  const second = await updateCardOrSend(base);
  assert.equal(first.updated, true);
  assert.equal(second.updated, false);
  assert.equal(count, 1);
  // force window expiration without waiting
  const third = await updateCardOrSend({ ...base, now: Date.now() + 10, maxAgeMs: 10 * 24 * 3600_000 });
  assert.equal(third.updated, false);
  const fourth = await updateCardOrSend({ ...base, now: Date.now() + 6000 });
  assert.equal(fourth.updated, true);
  assert.equal(count, 2);
});

test("card delete policy checks configured kinds", async () => {
  const { shouldDeleteCardAfterAction } = await import("../src/core/card-lifecycle.js");
  assert.equal(shouldDeleteCardAfterAction("candidate", ["candidate", "attention"]), true);
  assert.equal(shouldDeleteCardAfterAction("filter", ["candidate", "attention"]), false);
  assert.equal(shouldDeleteCardAfterAction(undefined, ["candidate"]), false);
});

test("card kind mapping centralizes action categories", async () => {
  const { cardKindForAction } = await import("../src/core/card-lifecycle.js");
  assert.equal(cardKindForAction("candidate_skip"), "candidate");
  assert.equal(cardKindForAction("filter_retry"), "filter");
  assert.equal(cardKindForAction("attention_ack"), "attention");
  assert.equal(cardKindForAction("mention_ignore"), "mention");
  assert.equal(cardKindForAction("task_delete_confirm"), "reminder");
  assert.equal(cardKindForAction("task_delete_request"), undefined);
  assert.equal(cardKindForAction("reply_done"), undefined);
});

test("card lifecycle retries transient rate-limit errors without sending a new card", async () => {
  let attempts = 0;
  const sends: string[] = [];
  const result = await updateCardOrSend({
    update: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("request failed: 230020 too many requests");
    },
    send: async () => {
      sends.push("sent");
      return { messageId: "new" };
    },
    messageId: "retry_1",
    createdAt: Date.now(),
    outbound: card,
    logger,
    retryDelayMs: 1,
  });
  assert.equal(attempts, 3);
  assert.equal(result.updated, true);
  assert.equal(result.messageId, "retry_1");
  assert.deepEqual(sends, []);
});

test("card lifecycle keeps old card when transient errors exhaust retries", async () => {
  const sends: string[] = [];
  const result = await updateCardOrSend({
    update: async () => {
      throw new Error("503 service unavailable");
    },
    send: async () => {
      sends.push("sent");
      return { messageId: "new" };
    },
    messageId: "retry_2",
    createdAt: Date.now(),
    outbound: card,
    logger,
    retryAttempts: 2,
    retryDelayMs: 1,
  });
  assert.equal(result.failed, true);
  assert.equal(result.updated, false);
  assert.equal(result.fellBack, false);
  assert.equal(result.messageId, "retry_2");
  assert.deepEqual(sends, []);
});

test("card lifecycle error classification separates retryable and fatal card errors", () => {
  assert.equal(isRetryableCardUpdateError(new Error("code 230020")), true);
  assert.equal(isRetryableCardUpdateError(new Error("Request failed with status code 503")), true);
  assert.equal(isRetryableCardUpdateError(new Error("fetch failed")), true);
  assert.equal(isRetryableCardUpdateError(new Error("code 200340 message not persisted")), false);
  assert.equal(isUnrecoverableCardError(new Error("code 200340 message not persisted")), true);
  assert.equal(isUnrecoverableCardError(new Error("Request failed with status code 400")), false);
});

test("logger rotates file when size exceeds limit", async () => {
  const { mkdtemp, rm, readdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createLogger } = await import("../src/core/logger.js");
  const dir = await mkdtemp(join(tmpdir(), "atme-log-"));
  try {
    const file = join(dir, "proxy.log");
    const logger = createLogger({
      scope: "test",
      level: "info",
      file,
      maxFileBytes: 200,
      maxFiles: 2,
    });
    for (let i = 0; i < 20; i += 1) logger.info(`line-${i}`, { pad: "x".repeat(40) });
    const files = await readdir(dir);
    assert.ok(files.includes("proxy.log"));
    assert.ok(files.includes("proxy.log.1"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
