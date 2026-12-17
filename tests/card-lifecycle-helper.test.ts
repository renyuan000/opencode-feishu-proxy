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
    messageId: "old",
    createdAt: Date.now(),
    outbound: card,
    logger,
  });
  assert.equal(result.updated, true);
  assert.deepEqual(updates, ["old"]);
  assert.deepEqual(sends, []);
});

test("card lifecycle falls back to send when update fails", async () => {
  const result = await updateCardOrSend({
    update: async () => { throw new Error("PATCH failed"); },
    send: async () => ({ messageId: "new" }),
    messageId: "old",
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
    messageId: "old",
    createdAt: Date.now() - 15 * 24 * 3600_000,
    outbound: card,
    logger,
  });
  assert.equal(updated, false);
  assert.equal(result.expired, true);
  assert.equal(result.messageId, "new");
});
