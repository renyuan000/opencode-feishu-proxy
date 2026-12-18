import assert from "node:assert/strict";
import test from "node:test";
import { FeishuAdapter, mapFeishuMessage } from "../src/adapters/feishu/adapter.js";

test("maps text message and mentions", () => {
  const mapped = mapFeishuMessage({
    message_id: "om_1",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "@_user_1 支付灰度什么时候上？" }),
    create_time: "1700000000000",
    mentions: [
      { key: "@_user_1", id: { open_id: "ou_me" }, name: "张三" },
    ],
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.ok(mapped);
  assert.equal(mapped.messageId, "om_1");
  assert.equal(mapped.chat.id, "oc_1");
  assert.equal(mapped.sender.id, "ou_li");
  assert.equal(mapped.mentions[0]?.id, "ou_me");
  assert.match(mapped.text, /@张三/);
});

test("non-text message becomes placeholder", () => {
  const mapped = mapFeishuMessage({
    message_id: "om_2",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "image",
    content: JSON.stringify({ image_key: "img" }),
    create_time: "1700000000000",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(mapped?.text, "[图片]");
  assert.equal(mapped?.attachments?.[0]?.kind, "image");
});

test("maps reply and thread references", () => {
  const mapped = mapFeishuMessage({
    message_id: "om_5",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "哪个" }),
    create_time: "1700000000000",
    parent_id: "om_parent",
    root_id: "om_root",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(mapped?.replyToMessageId, "om_parent");
  assert.equal(mapped?.threadId, "om_root");
});

test("p2p chat maps to direct", () => {
  const mapped = mapFeishuMessage({
    message_id: "om_3",
    chat_id: "oc_2",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text: "hi" }),
    create_time: "1700000000000",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(mapped?.chat.kind, "direct");
});

test("bot sender is normalized", () => {
  const mapped = mapFeishuMessage({
    message_id: "om_4",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "bot" }),
    create_time: "1700000000000",
    sender: { sender_id: { open_id: "ou_bot" }, sender_type: "app" },
  });
  assert.equal(mapped?.senderType, "bot");
});


test("maps message-level app link and position fallback", () => {
  const direct = mapFeishuMessage({
    message_id: "om_6",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "linked" }),
    create_time: "1700000000000",
    message_app_link: "https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=42",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(
    direct?.messageLink,
    "https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=42",
  );

  const fallback = mapFeishuMessage({
    message_id: "om_7",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "position" }),
    create_time: "1700000000000",
    message_position: "43",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(
    fallback?.messageLink,
    "https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=43",
  );

  const chatOnly = mapFeishuMessage({
    message_id: "om_8",
    chat_id: "oc_1",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "chat link only" }),
    create_time: "1700000000000",
    message_app_link: "https://applink.feishu.cn/client/chat/open?openChatId=oc_1",
    message_position: "44",
    sender: { sender_id: { open_id: "ou_li" }, sender_type: "user" },
  });
  assert.equal(
    chatOnly?.messageLink,
    "https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=44",
  );
});

test("feishu listMessages returns nextCursor when maxPages is reached", async () => {
  const pages: Record<string, { items: any[]; has_more: boolean; page_token?: string }> = {
    "": { items: [{ message_id: "om_1", chat_id: "oc_1", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "a" }), create_time: "1700000001000", sender: { sender_id: { open_id: "ou_1" } } }], has_more: true, page_token: "p2" },
    p2: { items: [{ message_id: "om_2", chat_id: "oc_1", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "b" }), create_time: "1700000002000", sender: { sender_id: { open_id: "ou_1" } } }], has_more: true, page_token: "p3" },
    p3: { items: [{ message_id: "om_3", chat_id: "oc_1", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "c" }), create_time: "1700000003000", sender: { sender_id: { open_id: "ou_1" } } }], has_more: false },
  };
  const adapter = new FeishuAdapter({
    config: { appId: "cli", appSecretEnv: "X", domain: "feishu", groups: [] } as any,
    appSecret: "s",
    client: {
      request: async (params: { params?: { page_token?: string } }) => {
        const key = params.params?.page_token ?? "";
        const page = pages[key] ?? { items: [], has_more: false };
        return { code: 0, data: page };
      },
    } as any,
  });
  const first = await adapter.listMessages({
    chatId: "oc_1",
    startTime: 0,
    endTime: Date.now(),
    maxPages: 1,
    maxMessages: 50,
  });
  assert.deepEqual(first.messages.map((m) => m.messageId), ["om_1"]);
  assert.equal(first.nextCursor, "p2");
  const second = await adapter.listMessages({
    chatId: "oc_1",
    startTime: 0,
    endTime: Date.now(),
    cursor: first.nextCursor,
    maxPages: 1,
    maxMessages: 50,
  });
  assert.deepEqual(second.messages.map((m) => m.messageId), ["om_2"]);
  assert.equal(second.nextCursor, "p3");
  const third = await adapter.listMessages({
    chatId: "oc_1",
    startTime: 0,
    endTime: Date.now(),
    cursor: second.nextCursor,
    maxPages: 5,
    maxMessages: 50,
  });
  assert.deepEqual(third.messages.map((m) => m.messageId), ["om_3"]);
  assert.equal(third.nextCursor, undefined);
});
