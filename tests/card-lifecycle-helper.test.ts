import assert from "node:assert/strict";
import test from "node:test";
import { updateCardOrSend } from "../src/core/card-lifecycle.js";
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
  const fourth = await updateCardOrSend({ ...base, now: Date.now() + 3000 });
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
