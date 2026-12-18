import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("owner digest persists uncertain items and retries failed notifications", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-digest-"));
  try {
    const stateFile = join(dir, "owner-digest.json");
    const message = (id: string): IncomingMessage => ({
      platform: "feishu",
      messageId: id,
      chat: { id: "chat", kind: "group", name: "产品群" },
      sender: { platform: "feishu", id: "u1", displayName: "成员" },
      senderType: "user",
      text: `消息 ${id}`,
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    const uncertainItem: Classification = {
      messageId: "m1",
      relevant: true,
      actionability: "fyi",
      reason: "不确定",
      confidence: 0.6,
      keywordHit: true,
      ownerUncertain: true,
    };
    const first = new OwnerDigestService({
      platform: {} as never,
      stateFile,
      sendOwnerNotification: async () => false,
      sendToOwner: async () => false,
      ownerOpenId: () => "owner",
      groupLabel: async () => "产品群",
      resolveSenderLabel: async () => "成员",
      rememberAttention: async () => "att_1",
    });
    await first.send([message("m1")], [uncertainItem]);
    await first.flushPersist();
    const second = new OwnerDigestService({
      platform: {} as never,
      stateFile,
      sendOwnerNotification: async () => false,
      sendToOwner: async () => false,
      ownerOpenId: () => "owner",
      groupLabel: async () => "产品群",
      resolveSenderLabel: async () => "成员",
      rememberAttention: async () => "att_1",
    });
    await second.load();
    assert.equal((second as any).pendingUncertain.size, 1);
    await first.flushPersist();

    const delivered: NotificationView[] = [];
    let fail = true;
    const third = new OwnerDigestService({
      platform: {} as never,
      stateFile,
      sendOwnerNotification: async (view) => {
        if (fail) return false;
        delivered.push(view);
        return true;
      },
      sendToOwner: async () => false,
      ownerOpenId: () => "owner",
      groupLabel: async () => "产品群",
      resolveSenderLabel: async () => "成员",
      rememberAttention: async () => "att_1",
    });
    const attention: Classification = { ...uncertainItem, ownerAttention: true, ownerAction: true };
    await third.send([message("m2")], [attention]);
    await third.flushPersist();
    assert.equal((third as any).retries.length, 1);
    fail = false;
    assert.equal(await third.flushRetries(), 1);
    await third.flushPersist();
    const reread = new OwnerDigestService({
      platform: {} as never,
      stateFile,
      sendOwnerNotification: async () => true,
      sendToOwner: async () => false,
      ownerOpenId: () => "owner",
      groupLabel: async () => "产品群",
      resolveSenderLabel: async () => "成员",
      rememberAttention: async () => "att_1",
    });
    await reread.load();
    assert.equal((reread as any).retries.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
