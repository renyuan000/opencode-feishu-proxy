import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NotificationService } from "../src/core/notification-service.js";
import type { OutboundMessage, OutboundTarget, NotificationView } from "../src/core/types.js";

test("notification service records view and supports card deletion flow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-card-life-"));
  try {
    const sent: Array<{ target: OutboundTarget; message: OutboundMessage }> = [];
    let nextId = 1;
    const service = new NotificationService({
      config: { platforms: { feishu: { rateLimit: { sendPerSecond: 1000, burst: 1000 } } } } as never,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
      platform: {
        platform: "feishu",
        send: async (target: OutboundTarget, message: OutboundMessage) => {
          sent.push({ target, message });
          return { messageId: `card_${nextId++}` };
        },
        renderNotification: (view: NotificationView) => ({ kind: "card", card: { header: { title: view.title } } }),
        reply: async () => ({ messageId: "r1" }),
        fetchMessage: async () => undefined,
        verifyActor: async () => true,
        capabilities: () => ({ realtimeMentions: true, allGroupMessages: true, groupHistory: true, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }),
        start: async () => {},
        stop: async () => {},
        healthCheck: async () => ({ ok: true }),
        listMessages: async () => ({ messages: [] }),
        renderApproval: () => ({ kind: "card", card: {} }),
      } as never,
      bridge: {} as never,
      sendLimiter: { take: async () => {} } as never,
      evidence: { append: async () => {} } as never,
      outbound: { has: () => false, add() {}, flush: async () => {}, delete() {} },
      sentReplies: { add: async () => {}, listBySource: () => [] } as never,
      chatNames: new Map(),
      ownerOpenId: () => "owner",
    });
    const view: NotificationView = {
      title: "测试卡",
      sections: [{ title: "内容" }],
      actions: [{ label: "完成", action: "reply_done", taskId: "task_1", type: "primary" }],
    };
    const result = await service.sendOwnerNotificationResult(view);
    assert.equal(result.ok, true);
    assert.equal(result.messageId, "card_1");
    assert.deepEqual(service.getNotificationView("card_1"), view);
    assert.equal(sent.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
