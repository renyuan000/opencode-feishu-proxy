import assert from "node:assert/strict";
import test from "node:test";
import { HybridFeishuAdapter } from "../src/adapters/feishu/hybrid.js";
import type { OutboundMessage } from "../src/core/types.js";

test("hybrid feishu adapter forwards every adapter operation", async () => {
  const calls: string[] = [];
  const record = (name: string) => (..._args: unknown[]) => {
    calls.push(name);
    if (name === "healthCheck") return { ok: true };
    if (name === "send" || name === "reply" || name === "forwardMessage") return { messageId: `${name}_1` };
    if (name === "fetchMessage") return { platform: "feishu", messageId: "m1" };
    if (name === "listMessages") return { messages: [] };
    if (name === "listGroups") return [];
    if (name === "renderApproval" || name === "renderNotification" || name === "renderPermissionRequest" || name === "renderReplyManagement" || name === "renderCancelConfirm") {
      return { kind: "card", card: {} };
    }
    if (name === "fetchDocumentText") return { text: "doc" };
    if (name === "fetchResource") return { data: Buffer.from("x"), mime: "text/plain" };
    if (name === "verifyActor") return true;
    if (name === "getBotOpenId") return "bot_1";
    if (name === "getBotName") return "atme";
    if (name === "capabilities") {
      return {
        realtimeMentions: true,
        allGroupMessages: true,
        groupHistory: true,
        directMessage: true,
        reply: true,
        interactiveCard: true,
        buttons: true,
        threads: false,
        attachmentsInbound: true,
        identityVerify: true,
      };
    }
    return undefined;
  };
  const adapter: Record<string, unknown> = {};
  for (const name of [
    "capabilities", "start", "stop", "healthCheck", "listMessages", "listGroups",
    "fetchMessage", "fetchUserName", "forwardMessage", "getBotName", "send",
    "updateMessage", "reply", "renderApproval", "renderPermissionRequest",
    "renderNotification", "renderReplyManagement", "renderCancelConfirm",
    "recallMessage", "fetchDocumentText", "fetchResource", "acknowledge",
    "verifyActor", "getBotOpenId",
  ]) adapter[name] = record(name);
  const events = { start: record("events.start"), stop: record("events.stop") };
  const hybrid = new HybridFeishuAdapter(adapter as never, events as never);

  await hybrid.start({} as never);
  hybrid.capabilities();
  await hybrid.healthCheck();
  await hybrid.listMessages({} as never);
  await hybrid.listGroups();
  await hybrid.fetchMessage("m1");
  await hybrid.fetchUserName("u1");
  await hybrid.forwardMessage("m1", {} as never);
  hybrid.getBotName?.();
  await hybrid.send({} as never, { kind: "text", text: "hi" });
  await hybrid.updateMessage("m1", { kind: "card", card: {} });
  await hybrid.reply({ chatId: "c1", messageId: "m1" }, { kind: "text", text: "hi" });
  hybrid.renderApproval({} as never);
  hybrid.renderPermissionRequest?.({} as never);
  hybrid.renderNotification?.({} as never);
  hybrid.renderReplyManagement?.({} as never);
  hybrid.renderCancelConfirm?.({} as never);
  await hybrid.recallMessage?.("c1", "m1");
  await hybrid.fetchDocumentText?.("https://example.com");
  await hybrid.fetchResource?.("m1", "k1");
  await hybrid.acknowledge?.("m1");
  await hybrid.verifyActor({ platform: "feishu", id: "u1" });
  hybrid.getBotOpenId?.();
  await hybrid.stop();

  for (const name of [
    "start", "capabilities", "healthCheck", "listMessages", "listGroups",
    "fetchMessage", "fetchUserName", "forwardMessage", "getBotName", "send",
    "updateMessage", "reply", "renderApproval", "renderPermissionRequest",
    "renderNotification", "renderReplyManagement", "renderCancelConfirm",
    "recallMessage", "fetchDocumentText", "fetchResource", "acknowledge",
    "verifyActor", "getBotOpenId", "stop", "events.start", "events.stop",
  ]) {
    assert.ok(calls.includes(name), `missing forwarded call: ${name}`);
  }
});

test("hybrid feishu adapter keeps card update payload intact", async () => {
  const calls: Array<{ messageId: string; message: OutboundMessage }> = [];
  const adapter = {
    updateMessage: async (messageId: string, message: OutboundMessage) => {
      calls.push({ messageId, message });
    },
  };
  const hybrid = new HybridFeishuAdapter(adapter as never, {} as never);
  const message: OutboundMessage = { kind: "card", card: { header: { title: "待审批" } } };
  await hybrid.updateMessage("om_1", message);
  assert.deepEqual(calls, [{ messageId: "om_1", message }]);
});
