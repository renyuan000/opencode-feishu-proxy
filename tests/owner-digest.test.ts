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
      confidence: 0.7,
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
    await third.send([message("noise")], [{ ...uncertainItem, messageId: "noise", relevant: false }]);
    assert.equal((third as any).retries.length, 0);
    const attention: Classification = { ...uncertainItem, messageId: "m2", confidence: 0.9, ownerAttention: true, ownerAction: true };
    await third.send([message("m2")], [attention]);
    await third.flushPersist();
    assert.equal((third as any).retries.length, 1);
    fail = false;
    assert.equal(await third.flushRetries(), 1);
    assert.doesNotMatch(JSON.stringify(delivered), /消息 m1/);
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

test("owner digest flushPending escalates stale uncertain items", async () => {
  const notifications: NotificationView[] = [];
  const service = new OwnerDigestService({
    platform: {} as never,
    sendOwnerNotification: async (view) => {
      notifications.push(view);
      return true;
    },
    sendToOwner: async () => false,
    ownerOpenId: () => "owner",
    groupLabel: async () => "产品群",
    resolveSenderLabel: async () => "成员",
    rememberAttention: async () => "att_stale",
  });
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "u1", displayName: "成员" },
    senderType: "user",
    text: "可能与我相关",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const item: Classification = {
    messageId: "m1",
    relevant: true,
    actionability: "fyi",
    reason: "不确定",
    confidence: 0.7,
    keywordHit: true,
    ownerUncertain: true,
  };
  await service.send([message], [item]);
  assert.equal(notifications.length, 0);
  assert.equal((service as any).pendingUncertain.size, 1);
  const pending = (service as any).pendingUncertain.get("chat");
  pending.since = Date.now() - 16 * 60_000;
  pending.sinceById.m1 = pending.since;
  await service.send([{ ...message, messageId: "m2", text: "另一条待判断" }], [{ ...item, messageId: "m2" }]);
  assert.equal(notifications.length, 0);
  const sent = await service.flushPending();
  assert.equal(sent, 1);
  assert.equal(notifications.length, 1);
  assert.match(JSON.stringify(notifications[0]), /可能与我相关/);
  assert.doesNotMatch(JSON.stringify(notifications), /另一条待判断/);
  assert.equal((service as any).pendingUncertain.get("chat").messages[0].messageId, "m2");
});

test("owner digest drops low-confidence uncertain items instead of notifying later", async () => {
  const notifications: NotificationView[] = [];
  const service = new OwnerDigestService({
    platform: {} as never,
    sendOwnerNotification: async (view) => {
      notifications.push(view);
      return true;
    },
    sendToOwner: async () => false,
    ownerOpenId: () => "owner",
    groupLabel: async () => "产品群",
    resolveSenderLabel: async () => "成员",
    rememberAttention: async () => "att_low",
  });
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m-low",
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "u1", displayName: "成员" },
    senderType: "user",
    text: "产品经理和前端讨论页面交互",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const item: Classification = {
    messageId: "m-low",
    relevant: true,
    actionability: "fyi",
    reason: "不确定是否与我有关",
    confidence: 0.55,
    keywordHit: true,
    ownerUncertain: true,
  };
  await service.send([message], [item]);
  assert.equal((service as any).pendingUncertain.size, 0);
  assert.equal(notifications.length, 0);
  assert.equal(await service.flushPending(), 0);
  assert.equal(notifications.length, 0);
});
