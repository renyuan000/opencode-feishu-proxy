import assert from "node:assert/strict";
import test from "node:test";
import { ContextService } from "../src/core/context-service.js";
import type { IncomingMessage } from "../src/core/types.js";

function service() {
  return new ContextService({
    config: {
      context: { enabled: true },
      memory: { enabled: false },
      platforms: { feishu: { groups: [{ chatId: "oc_group", enabled: true }] } },
    } as any,
    chatContext: {} as any,
    memory: {} as any,
    tasks: {} as any,
    groupContext: {} as any,
    evidence: {} as any,
    archiveFor: (chatId: string) => ({
      find: () => [
        {
          chatId,
          messageId: "m1",
          senderId: "u1",
          text: "群消息",
          at: Date.now(),
          quote: {
            platform: "feishu",
            chatId: "user:owner",
            messageId: "dm1",
            senderId: "owner",
            senderName: "owner",
            text: "私聊里的秘密内容",
          },
        },
      ],
      recent: () => [],
      replyChain: () => [],
    }) as any,
  } as any);
}

test("cross-chat quote content is withheld in group chats", async () => {
  const groupMessage: IncomingMessage = {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "oc_group", kind: "group" },
    sender: { platform: "feishu", id: "u1", displayName: "成员" },
    senderType: "user",
    text: "看看这个",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const lines = await service().archivedQuote(groupMessage);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!, /私聊里的秘密内容/);
  assert.match(lines[0]!, /仅主人私聊可见/);
});

test("cross-chat quote content is visible in owner direct chat", async () => {
  const dmMessage: IncomingMessage = {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "oc_dm", kind: "direct" },
    sender: { platform: "feishu", id: "owner", displayName: "owner" },
    senderType: "user",
    text: "看看这个",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const lines = await service().archivedQuote(dmMessage);
  assert.match(lines.join("\n"), /私聊里的秘密内容/);
});
