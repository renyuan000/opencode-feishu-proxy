import assert from "node:assert/strict";
import test from "node:test";
import { OwnerDigestService } from "../src/core/owner-digest-service.js";
import type { Classification, IncomingMessage, NotificationView } from "../src/core/types.js";

test("owner digest remembers all attention items beyond the displayed window", async () => {
  const remembered: string[] = [];
  const notifications: NotificationView[] = [];
  const messages: IncomingMessage[] = [];
  const items: Classification[] = [];
  for (let i = 1; i <= 25; i += 1) {
    messages.push({
      platform: "feishu",
      messageId: `m${i}`,
      chat: { id: "chat", kind: "group", name: "产品群" },
      sender: { platform: "feishu", id: "u1", displayName: "成员" },
      senderType: "user",
      text: `消息 ${i}`,
      mentions: [],
      createdAt: Date.now() + i,
      rawType: "text",
    });
    items.push({
      messageId: `m${i}`,
      relevant: true,
      actionability: "task",
      reason: "需要关注",
      confidence: 0.9,
      keywordHit: true,
      ownerAttention: true,
      ownerAction: true,
    });
  }
  const service = new OwnerDigestService({
    platform: {} as never,
    sendOwnerNotification: async (view) => {
      notifications.push(view);
      return true;
    },
    sendToOwner: async () => true,
    ownerOpenId: () => "owner",
    groupLabel: async () => "产品群",
    resolveSenderLabel: async () => "成员",
    rememberAttention: async (message) => {
      remembered.push(message.messageId);
      return `att_${message.messageId}`;
    },
  });
  await service.send(messages, items);
  assert.equal(remembered.length, 25);
  assert.equal(notifications.length, 1);
  const view = notifications[0]!;
  assert.equal(view.sections.length, 20);
  assert.match(view.subtitle ?? "", /另有 5 条已记录关注项/);
});
