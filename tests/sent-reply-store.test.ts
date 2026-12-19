import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLogger } from "../src/core/logger.js";
import { SentReplyStore } from "../src/core/sent-reply-store.js";

const logger = createLogger({ scope: "sent-reply-test", level: "error" });

test("sent reply store starts empty when the file is corrupt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sent-"));
  try {
    const file = join(dir, "sent-replies.json");
    await writeFile(file, "{broken", "utf8");
    const store = new SentReplyStore(file, 24 * 3600_000, 50, logger);
    await store.load();
    assert.deepEqual(store.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only unexpired, unrecalled replies are recallable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sent-"));
  try {
    const now = Date.now();
    const file = join(dir, "sent-replies.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        replies: [
          {
            id: "old",
            platform: "feishu",
            chatId: "chat",
            senderLabel: "A",
            sourceMessageId: "m1",
            sentMessageId: "om_old",
            text: "old",
            sourceText: "src",
            sentAt: now - 25 * 3600_000,
            status: "sent",
          },
          {
            id: "recalled",
            platform: "feishu",
            chatId: "chat",
            senderLabel: "A",
            sourceMessageId: "m2",
            sentMessageId: "om_recalled",
            text: "recalled",
            sourceText: "src",
            sentAt: now,
            status: "recalled",
          },
          {
            id: "fresh",
            platform: "feishu",
            chatId: "chat",
            senderLabel: "A",
            sourceMessageId: "m3",
            sentMessageId: "om_fresh",
            text: "fresh",
            sourceText: "src",
            sentAt: now,
            status: "sent",
          },
        ],
      }),
      "utf8",
    );
    const store = new SentReplyStore(file, 7 * 24 * 3600_000, 50, logger);
    await store.load();
    assert.deepEqual(
      store.listRecallable(5).map((item) => item.id),
      ["fresh"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("drops legacy command-sourced sent replies on load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sent-cmd-"));
  try {
    const now = Date.now();
    const file = join(dir, "sent-replies.json");
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        replies: [
          {
            id: "cmd",
            platform: "feishu",
            chatId: "oc_dm",
            senderLabel: "cary",
            sourceMessageId: "m_cmd",
            sentMessageId: "om_cmd",
            text: "群：产品-流分装置",
            sourceText: "/画像",
            sentAt: now,
            status: "sent",
          },
          {
            id: "real",
            platform: "feishu",
            chatId: "oc_dm",
            chatName: "私聊",
            senderLabel: "owner",
            sourceMessageId: "m_real",
            sentMessageId: "om_real",
            text: "正常回答",
            sourceText: "帮我看看",
            sentAt: now,
            status: "sent",
          },
        ],
      }),
      "utf8",
    );
    const store = new SentReplyStore(file, 7 * 24 * 3600_000, 50, logger);
    await store.load();
    assert.deepEqual(store.listRecallable(10).map((item) => item.id), ["real"]);
    const persisted = JSON.parse(
      await readFile(file, "utf8"),
    ) as { replies: Array<{ id: string }> };
    assert.deepEqual(persisted.replies.map((item) => item.id), ["real"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
