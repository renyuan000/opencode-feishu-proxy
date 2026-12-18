import assert from "node:assert/strict";
import test from "node:test";
import { runCardActionWithFastAck } from "../src/adapters/feishu/events.js";
import type { PlatformAction, PlatformActionResult, OutboundMessage } from "../src/core/types.js";

const logger = { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never;
const action: PlatformAction = {
  platform: "feishu",
  actionId: "a1",
  taskId: "t1",
  action: "approve",
  chatId: "dm",
  messageId: "card_1",
  actor: { platform: "feishu", id: "owner" },
};

test("card action returns response directly when handler is fast", async () => {
  const updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  const response = await runCardActionWithFastAck({
    action,
    run: async () => ({ ok: true, toast: "已批准", card: { header: {} } }),
    adapter: {
      recallMessage: async () => undefined,
      updateMessage: async (messageId, message) => {
        updates.push({ messageId, message });
      },
    },
    logger,
    timeoutMs: 200,
  });
  assert.equal((response as any).toast.content, "已批准");
  assert.ok((response as any).card);
  assert.equal(updates.length, 0);
});

test("slow card action acks immediately and updates the card in background", async () => {
  const updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  let release: ((result: PlatformActionResult) => void) | undefined;
  const started = Date.now();
  const response = await runCardActionWithFastAck({
    action,
    run: () =>
      new Promise<PlatformActionResult>((resolve) => {
        release = resolve;
      }),
    adapter: {
      recallMessage: async () => undefined,
      updateMessage: async (messageId, message) => {
        updates.push({ messageId, message });
      },
    },
    logger,
    timeoutMs: 20,
  });
  assert.ok(Date.now() - started < 500);
  assert.equal((response as any).toast.type, "info");
  assert.match((response as any).toast.content, /处理中/);
  release?.({ ok: true, card: { header: { title: "完成" } } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.messageId, "card_1");
  assert.equal(updates[0]?.message.kind, "card");
});

test("slow card delete action recalls the card after acknowledging", async () => {
  const recalled: string[] = [];
  let release: ((result: PlatformActionResult) => void) | undefined;
  const response = await runCardActionWithFastAck({
    action,
    run: () =>
      new Promise<PlatformActionResult>((resolve) => {
        release = resolve;
      }),
    adapter: {
      recallMessage: async (_chatId, messageId) => {
        recalled.push(messageId);
      },
    },
    logger,
    timeoutMs: 20,
  });
  assert.equal((response as any).toast.type, "info");
  release?.({ ok: true, deleteMessage: true, toast: "已忽略" });
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.deepEqual(recalled, ["card_1"]);
});

test("card action handler error returns friendly error toast", async () => {
  const response = await runCardActionWithFastAck({
    action,
    run: async () => {
      throw new Error("boom");
    },
    adapter: { recallMessage: async () => undefined },
    logger,
    timeoutMs: 200,
  });
  assert.equal((response as any).toast.type, "error");
  assert.match((response as any).toast.content, /操作失败/);
});
