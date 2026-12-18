import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/core/config.js";
import { checkDirectReplySafety } from "../src/core/direct-reply-guard.js";
import { MeMentionFlow } from "../src/core/me-mention-flow.js";
import type { IncomingMessage, TaskRecord } from "../src/core/types.js";

test("allows a short neutral reply", () => {
  assert.deepEqual(
    checkDirectReplySafety("这个字段在接口文档里叫 proto_family，主要用于协议归类。"),
    { ok: true, reasons: [] },
  );
});

test("blocks privacy leaks such as keys, passwords and internal ids", () => {
  assert.equal(checkDirectReplySafety("api_key=sk-abcdefghijklmnopqrstuvwx").ok, false);
  assert.equal(checkDirectReplySafety("password: hunter2").ok, false);
  assert.equal(checkDirectReplySafety("Bearer abcdefghijklmnop").ok, false);
  assert.equal(checkDirectReplySafety("他在飞书里的 id 是 ou_0123456789abcdef").ok, false);
  assert.equal(checkDirectReplySafety("见 /root/.ssh/id_rsa").ok, false);
});

test("blocks rude or attacking replies", () => {
  assert.equal(checkDirectReplySafety("你自己蠢还怪别人？").ok, false);
  assert.equal(checkDirectReplySafety("别废话，自己看文档。").ok, false);
  assert.equal(checkDirectReplySafety("that is a stupid idea").ok, false);
});

function suspiciousMessage(): IncomingMessage {
  return {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "u1", displayName: "程燕" },
    senderType: "user",
    text: "@任元 这个字段什么意思呀",
    mentions: [{ platform: "feishu", id: "owner", displayName: "任元" }],
    createdAt: Date.now(),
    rawType: "text",
  };
}

function taskRecord(): TaskRecord {
  return {
    id: "task_1",
    platform: "feishu",
    chatId: "chat",
    messageIds: ["m1"],
    source: "mention_me",
    requester: { platform: "feishu", id: "u1" },
    title: "这个字段什么意思呀",
    excerpt: "这个字段什么意思呀",
    keywords: [],
    relevance: { reason: "question", confidence: 0.95 },
    dedupKey: "d1",
    actionability: "question",
    state: "candidate",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test("blocked auto reply falls back to owner approval instead of posting to the group", async () => {
  const task = taskRecord();
  let replied = 0;
  let approvalSent = 0;
  const flow = new MeMentionFlow({
    config: {
      policy: { autoReplyOnMention: false },
      context: { enabled: false },
      filter: { minTaskConfidence: 0.6 },
      reply: {
        defaultStyle: "concise",
        maxChars: 160,
        detailMaxChars: 400,
        detailTriggers: [],
        requireApprovalForMentionMe: true,
        acknowledgeLongTasks: false,
        ackDelayMs: 0,
        ackText: "收到",
      },
    } as unknown as AppConfig,
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    intentService: {
      classifyOne: async () => ({
        relevant: true,
        actionability: "question",
        confidence: 0.95,
        reason: "simple question",
      }),
      classifyOwnerInstruction: async () => ({
        action: "chat",
        confidence: 0.5,
        reason: "not task",
      }),
    } as any,
    replyService: {
      shouldReplyToMention: async () => ({ reply: true, reason: "classified" }),
      createReplyTask: async () => task,
      draft: async () => "配置里的 token=secret123456 就是答案",
      sendReplyApproval: async () => {
        approvalSent += 1;
      },
    } as any,
    taskService: {} as any,
    tasks: {} as any,
    audit: { append: async () => undefined } as any,
    prepare: async (current: IncomingMessage) => ({ enriched: current, burst: [] }),
    markProcessed: async () => {},
    safeReply: async () => {
      replied += 1;
      return true;
    },
    safeReplyResult: async () => {
      replied += 1;
      return { ok: true };
    },
    sendToApprover: async () => true,
  } as any);

  await flow.handle(suspiciousMessage(), new AbortController().signal);
  assert.equal(replied, 0);
  assert.equal(approvalSent, 1);
});
