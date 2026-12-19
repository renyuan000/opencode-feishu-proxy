import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MessageArchive } from "../src/core/message-archive.js";

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return logger;
  },
};

function message(
  id: string,
  text: string,
  at: number,
  extra: Record<string, unknown> = {},
): any {
  return {
    platform: "feishu",
    messageId: id,
    chat: { id: "chat", kind: "group" },
    sender: { platform: "feishu", id: "u1", displayName: "杨丰印" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: at,
    rawType: "text",
    ...extra,
  };
}

test("archives messages, attachments, reply and thread relations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(
      message("m1", "@程燕 看下", 100, {
        mentions: [{ platform: "feishu", id: "ou_cheng" }],
        attachments: [{ kind: "image", key: "img1", name: "a.png", mime: "image/png" }],
      }),
      ["ou_cheng"],
    );
    archive.append(message("m2", "好的", 200, { replyToMessageId: "m1", threadId: "t1" }));
    assert.equal(archive.recent("chat", 10).length, 2);
    const found = archive.find("chat", ["m1"]);
    assert.equal(found[0]?.attachments[0]?.key, "img1");
    assert.deepEqual(found[0]?.addressedTo, ["ou_cheng"]);
    const chain = archive.replyChain("chat", "m2");
    assert.deepEqual(chain.map((item) => item.messageId), ["m1", "m2"]);
    assert.equal(archive.thread("chat", "t1")[0]?.messageId, "m2");
    archive.markRecalled("chat", "m1");
    const recalled = archive.find("chat", ["m1"])[0];
    assert.equal(recalled?.text, "[已撤回]");
    assert.equal(recalled?.originalText, "@程燕 看下");
    assert.equal(recalled?.recalledAt != null, true);
    assert.deepEqual(recalled?.attachments, []);
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stores quote snapshots, cross-chat source and outbound replies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-links-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(message("m1", "源消息", 100));
    archive.append(message("m2", "引用", 200, { replyToMessageId: "m1" }), [], {
      replyToChatId: "other-chat",
      quote: {
        messageId: "m1",
        chatId: "other-chat",
        platform: "feishu",
        senderId: "u2",
        senderName: "程燕",
        text: "源消息",
        at: 100,
      },
    });
    archive.appendOutbound({
      chatId: "chat",
      platform: "feishu",
      messageId: "bot1",
      text: "机器人回复",
      replyToMessageId: "m2",
      sourceMessageId: "m2",
      traceId: "m2",
    });
    const quoted = archive.find("chat", ["m2"])[0];
    assert.equal(quoted?.quote?.text, "源消息");
    assert.equal(quoted?.quote?.chatId, "other-chat");
    assert.equal(quoted?.replyToChatId, "other-chat");
    const outbound = archive.find("chat", ["bot1"])[0];
    assert.equal(outbound?.direction, "outbound");
    assert.equal(outbound?.sourceMessageId, "m2");
    assert.equal(outbound?.traceId, "m2");
    assert.deepEqual(
      archive.recent("chat", 10).map((item) => item.messageId),
      ["m1", "m2", "bot1"],
    );
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invalidates quote snapshots when the source is removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-quote-invalid-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(message("m1", "引用", 200, { replyToMessageId: "src" }), [], {
      quote: {
        messageId: "src",
        chatId: "other",
        platform: "feishu",
        senderId: "u2",
        text: "原始内容",
        at: 100,
      },
    });
    archive.clearQuoteSources("other", ["src"]);
    const row = archive.find("chat", ["m1"])[0];
    assert.equal(row?.quote, undefined);
    assert.equal(row?.quoteInvalidatedAt != null, true);
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prunes old messages while keeping referenced ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-prune-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(message("m1", "old", 100));
    archive.append(message("m2", "keep", 200));
    const removed = archive.prune("chat", 300, new Set(["m2"]));
    assert.deepEqual(removed, ["m1"]);
    assert.equal(archive.find("chat", ["m1"]).length, 0);
    assert.equal(archive.find("chat", ["m2"]).length, 1);
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("archiving is idempotent by chat and message id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-idem-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(message("m1", "first", 100));
    archive.append(message("m1", "second", 100));
    const rows = archive.recent("chat", 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.text, "first");
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("records replaces_message_id when a reply supersedes a previous reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-message-archive-replaces-"));
  try {
    const archive = new MessageArchive(join(dir, "messages.db"), logger as never);
    archive.append(message("m1", "源消息", 100));
    archive.appendOutbound({
      chatId: "chat",
      platform: "feishu",
      messageId: "bot1",
      text: "第一版回复",
      sourceMessageId: "m1",
      replyToMessageId: "m1",
    });
    archive.appendOutbound({
      chatId: "chat",
      platform: "feishu",
      messageId: "bot2",
      text: "修正后回复",
      sourceMessageId: "m1",
      replyToMessageId: "m1",
      replacesMessageId: "bot1",
    });
    const first = archive.find("chat", ["bot1"])[0];
    const second = archive.find("chat", ["bot2"])[0];
    assert.equal(first?.replacesMessageId, undefined);
    assert.equal(second?.replacesMessageId, "bot1");
    archive.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
