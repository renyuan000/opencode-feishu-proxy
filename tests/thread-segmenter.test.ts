import assert from "node:assert/strict";
import test from "node:test";
import { expandClassification } from "../src/core/relevance.js";
import { segmentContextThreads } from "../src/core/thread-segmenter.js";
import type { LlmClient } from "../src/core/relevance.js";
import type { Classification, IncomingMessage } from "../src/core/types.js";

function msg(
  id: string,
  text: string,
  at: number,
  extra: Partial<IncomingMessage> = {},
): IncomingMessage {
  return {
    platform: "feishu",
    messageId: id,
    chat: { id: "oc_1", kind: "group" },
    sender: { platform: "feishu", id: "u1", displayName: "同事" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: at,
    rawType: "text",
    ...extra,
  };
}

function llm(output: string | null): LlmClient {
  return {
    async complete() {
      if (output === null) throw new Error("llm down");
      return {
        text: output,
        model: "test",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  };
}

test("thread segmenter keeps unassigned candidates as separate threads", async () => {
  const base = msg("m-base", "元哥，118 上 update.sh 卡死", 1000);
  const messages = [
    msg("m-a", "脚本是从135上复制过来的", 1010),
    msg("m-b", "这句话没被模型归类", 1020),
  ];
  const result = await segmentContextThreads(
    llm(
      JSON.stringify({
        threads: [
          {
            thread_id: "base",
            title: "update.sh",
            message_ids: ["m-base", "m-a"],
            owner_related: true,
            same_as_base: true,
            actionability: "task",
          },
        ],
      }),
    ),
    { base, messages },
  );
  const unassigned = result.threads.find((thread) => thread.messageIds.includes("m-b"));
  assert.ok(unassigned);
  assert.equal(unassigned?.sameAsBase, false);
  assert.equal(unassigned?.ownerRelated, false);
  assert.deepEqual(
    result.threads.find((thread) => thread.messageIds.includes("m-base"))?.messageIds,
    ["m-base", "m-a"],
  );
});

test("thread segmenter groups interleaved non-contiguous messages by matter", async () => {
  const base = msg("m-base", "元哥，118 上 update.sh 卡死", 1000);
  const messages = [
    msg("m-lunch", "中午吃什么", 1010, { sender: { platform: "feishu", id: "u2" } }),
    msg("m-ledger-1", "第一次主动扫描完没有资产台账", 1020, { sender: { platform: "feishu", id: "u2" } }),
    msg("m-base-detail", "脚本是从135上复制过来的", 1030),
    msg("m-ledger-2", "再执行一次就有了", 1040, { sender: { platform: "feishu", id: "u2" } }),
  ];
  const result = await segmentContextThreads(
    llm(
      JSON.stringify({
        threads: [
          {
            thread_id: "base",
            title: "118 update.sh 卡死",
            message_ids: ["m-base", "m-base-detail"],
            owner_related: true,
            same_as_base: true,
            actionability: "task",
          },
          {
            thread_id: "ledger",
            title: "主动探测资产台账为空",
            message_ids: ["m-ledger-1", "m-ledger-2"],
            owner_related: true,
            same_as_base: false,
            actionability: "task",
          },
          {
            thread_id: "lunch",
            title: "午饭",
            message_ids: ["m-lunch"],
            owner_related: false,
            same_as_base: false,
            actionability: "noise",
          },
        ],
      }),
    ),
    { base, messages, ownerOpenId: "owner", botOpenId: "bot" },
  );
  assert.equal(result.usedFallback, false);
  assert.equal(result.threads.length, 3);
  assert.deepEqual(result.threads[0]?.messageIds, ["m-base", "m-base-detail"]);
  assert.equal(result.threads[0]?.sameAsBase, true);
  assert.deepEqual(result.threads[1]?.messageIds, ["m-ledger-1", "m-ledger-2"]);
  assert.equal(result.threads[1]?.ownerRelated, true);
  assert.equal(result.threads[2]?.ownerRelated, false);
});

test("thread segmenter fallback keeps even direct replies separate", async () => {
  const base = msg("m-base", "元哥，118 上 update.sh 卡死", 1000);
  const messages = [
    msg("m-reply", "脚本是从135上复制过来的", 1010, { replyToMessageId: "m-base" }),
    msg("m-other", "我这边130也有问题", 1020, { mentions: [{ platform: "feishu", id: "owner" }] }),
    msg("m-chat", "中午吃什么", 1030),
  ];
  const result = await segmentContextThreads(
    llm(null),
    { base, messages, ownerOpenId: "owner" },
  );
  assert.equal(result.usedFallback, true);
  const baseThread = result.threads.find((thread) => thread.sameAsBase);
  assert.deepEqual(baseThread?.messageIds, ["m-base"]);
  assert.ok(result.threads.some((thread) => !thread.sameAsBase && thread.messageIds.join() === "m-reply"));
  const other = result.threads.find((thread) => thread.messageIds.includes("m-other"));
  const chat = result.threads.find((thread) => thread.messageIds.includes("m-chat"));
  assert.equal(other?.ownerRelated, true);
  assert.equal(chat?.ownerRelated, false);
  assert.notEqual(other, chat);
  assert.ok(!result.threads.some((thread) => thread.messageIds.includes("m-other") && thread.messageIds.includes("m-chat")));
});

test("expandClassification splits one message with several independent tasks", () => {
  const classification: Classification = {
    messageId: "m1",
    relevant: true,
    actionability: "task",
    reason: "两个独立事项",
    confidence: 0.9,
    keywordHit: false,
    ownerAction: true,
    task: { title: "事项A", topic: "topic-a" },
    tasks: [
      {
        title: "事项A",
        topic: "topic-a",
        project: "asd-engine",
        actionability: "task",
        ownerAction: true,
        confidence: 0.92,
      },
      {
        title: "事项B",
        topic: "topic-b",
        project: "asd-transform",
        actionability: "task",
        ownerAction: true,
        confidence: 0.88,
      },
    ],
  };
  const parts = expandClassification(classification);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map((part) => part.task?.title), ["事项A", "事项B"]);
  assert.deepEqual(parts.map((part) => part.task?.topic), ["topic-a", "topic-b"]);
  assert.equal(parts[1]?.confidence, 0.88);

  const single: Classification = {
    ...classification,
    task: undefined,
    tasks: [classification.tasks![0]!],
  };
  const singleParts = expandClassification(single);
  assert.equal(singleParts.length, 1);
  assert.equal(singleParts[0]?.task?.title, "事项A");
  assert.equal(singleParts[0]?.task?.topic, "topic-a");
});
