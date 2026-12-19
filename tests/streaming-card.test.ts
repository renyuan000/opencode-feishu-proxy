import assert from "node:assert/strict";
import test from "node:test";
import { StreamingCard } from "../src/core/streaming-card.js";
import type { NotificationView } from "../src/core/types.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

function view(text: string, state: "streaming" | "done"): NotificationView {
  return {
    title: state === "streaming" ? "正在生成回复" : "回复",
    sections: [{ title: state === "streaming" ? "生成中" : "回答", body: text }],
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("streaming card sends after interval and finishes with final text", async () => {
  const sent: string[] = [];
  const updates: Array<{ id: string; body: string; title: string }> = [];
  const card = new StreamingCard({
    logger,
    intervalMs: 200,
    viewFor: view,
    transport: {
      send: async (outbound) => {
        sent.push(outbound.sections[0]?.body ?? "");
        return { ok: true, messageId: "card_1" };
      },
      update: async (id, outbound) => {
        updates.push({
          id,
          body: outbound.sections[0]?.body ?? "",
          title: outbound.title,
        });
      },
      recall: async () => undefined,
    },
  });
  card.push("第一段");
  await sleep(260);
  assert.deepEqual(sent, ["第一段"]);
  assert.equal(card.messageId, "card_1");
  card.push("第一段第二段");
  await sleep(260);
  assert.equal(updates.at(-1)?.body, "第一段第二段");
  const result = await card.finish("最终完整回答");
  assert.equal(result, "card");
  assert.equal(updates.at(-1)?.title, "回复");
  assert.equal(updates.at(-1)?.body, "最终完整回答");
  const updateCount = updates.length;
  card.push("完成后迟到的增量");
  await sleep(20);
  assert.equal(updates.length, updateCount);
});

test("streaming card stays invisible when reply finishes before interval", async () => {
  let sends = 0;
  const card = new StreamingCard({
    logger,
    intervalMs: 200,
    viewFor: view,
    transport: {
      send: async () => {
        sends += 1;
        return { ok: true, messageId: "card_1" };
      },
      update: async () => undefined,
    },
  });
  card.push("快答");
  const result = await card.finish("快答最终");
  assert.equal(result, "none");
  assert.equal(sends, 0);
});

test("streaming card recalls card and reports failure when final update fails", async () => {
  const recalled: string[] = [];
  let updates = 0;
  const card = new StreamingCard({
    logger,
    intervalMs: 200,
    viewFor: view,
    transport: {
      send: async () => ({ ok: true, messageId: "card_9" }),
      update: async () => {
        updates += 1;
        throw new Error("card update failed");
      },
      recall: async (id) => {
        recalled.push(id);
      },
    },
  });
  card.push("中间文本");
  await sleep(260);
  const result = await card.finish("最终文本");
  assert.equal(result, "failed");
  assert.equal(updates, 2);
  assert.deepEqual(recalled, ["card_9"]);
});

test("finalize reports truncation and keeps card text clipped", async () => {
  const updates: string[] = [];
  const card = new StreamingCard({
    logger,
    intervalMs: 200,
    maxChars: 500,
    viewFor: view,
    transport: {
      send: async () => ({ ok: true, messageId: "card_t" }),
      update: async (_id, outbound) => {
        updates.push(outbound.sections[0]?.body ?? "");
      },
      recall: async () => undefined,
    },
  });
  card.push("开头");
  await sleep(260);
  const long = "开头" + "长".repeat(1200);
  const finalized = await card.finalize(long);
  assert.equal(finalized.result, "card");
  assert.equal(finalized.truncated, true);
  const last = updates.at(-1) ?? "";
  assert.ok(last.length <= 500);
  assert.match(last, /前略/);
  const short = await card.finalize("短回答");
  assert.equal(short.result, "card");
  assert.equal(short.truncated, false);
});
