import assert from "node:assert/strict";
import test from "node:test";
import { HybridFeishuAdapter } from "../src/adapters/feishu/hybrid.js";
import type { OutboundMessage } from "../src/core/types.js";

test("hybrid feishu adapter forwards card updates", async () => {
  const calls: Array<{ messageId: string; message: OutboundMessage }> = [];
  const adapter = {
    updateMessage: async (messageId: string, message: OutboundMessage) => {
      calls.push({ messageId, message });
    },
  };
  const hybrid = new HybridFeishuAdapter(adapter as never, {} as never);
  const message: OutboundMessage = { kind: "card", card: { header: {} } };
  await hybrid.updateMessage("om_1", message);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.messageId, "om_1");
  assert.equal(calls[0]?.message, message);
});
