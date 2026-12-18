import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/core/config.js";
import {
  formatAutoReplyBody,
  isDeepQuestion,
  isGroupQuestionAutoReplyEligible,
  isUncertainAutoReply,
} from "../src/core/auto-reply.js";
import { AutoReplyNotifier } from "../src/core/auto-reply-notifier.js";
import type { Classification, IncomingMessage, NotificationView } from "../src/core/types.js";

const config = {
  reply: {},
} as unknown as AppConfig;

function message(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "u1", displayName: "程燕" },
    senderType: "user",
    text: "这个字段是什么意思？",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
    ...overrides,
  };
}

function classification(overrides: Partial<Classification> = {}): Classification {
  return {
    messageId: "m1",
    relevant: true,
    actionability: "question",
    reason: "simple question",
    confidence: 0.9,
    keywordHit: true,
    ownership: "ours",
    ...overrides,
  };
}

test("eligible only for related simple high-confidence questions", () => {
  assert.equal(
    isGroupQuestionAutoReplyEligible({ message: message(), classification: classification(), config }).ok,
    true,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message(),
      classification: classification({ confidence: 0.7 }),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message(),
      classification: classification({ actionability: "task" }),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message(),
      classification: classification({ relevant: false }),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message(),
      classification: classification({ ownership: "external", ownershipConfidence: 0.9 }),
      config,
    }).ok,
    false,
  );
});

test("rejects deep questions, mentions, threads and long text", () => {
  assert.equal(isDeepQuestion("这个接口的报错堆栈怎么排查"), true);
  assert.equal(isDeepQuestion("这个字段是什么意思？"), false);
  // 普通定位类问题允许有限只读查证，不再按深度拦截
  assert.equal(isDeepQuestion("这个接口在哪个文件里？"), false);
  assert.equal(isDeepQuestion("这个配置字段在哪个模块定义"), false);
  assert.equal(isDeepQuestion("帮我改一下这个接口实现"), true);
  assert.equal(isDeepQuestion("这个性能瓶颈怎么优化"), true);
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message({ text: "这个报错日志怎么排查？" }),
      classification: classification(),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message({ mentions: [{ platform: "feishu", id: "u2", displayName: "张三" }] }),
      classification: classification(),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message({ replyToMessageId: "m0" }),
      classification: classification(),
      config,
    }).ok,
    false,
  );
  assert.equal(
    isGroupQuestionAutoReplyEligible({
      message: message({ text: "很长".repeat(100) }),
      classification: classification(),
      config,
    }).ok,
    false,
  );
});

test("formats auto reply with confidence label", () => {
  assert.equal(
    formatAutoReplyBody({ text: "这是字段说明。", kind: "auto", confidence: 0.92 }),
    "（自动回复 · 置信度 92%） 这是字段说明。",
  );
  assert.equal(
    formatAutoReplyBody({ text: "这是代答。", kind: "owner", confidence: 0.9, showConfidence: false }),
    "（代答） 这是代答。",
  );
  assert.equal(formatAutoReplyBody({ text: "直接回答", kind: "bot" }), "（自动回复） 直接回答");
});

test("detects uncertain shallow replies", () => {
  assert.equal(isUncertainAutoReply("无法确认，需要查看代码。"), true);
  assert.equal(isUncertainAutoReply("这个字段表示协议类型。"), false);
});

test("auto reply notifier batches several replies into one card", async () => {
  const views: NotificationView[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 5, maxItems: 5, showConfidence: true },
    send: async (view) => {
      views.push(view);
      return { ok: true, messageId: "card1" };
    },
  });
  const add = (id: string) =>
    notifier.enqueue({
      replyId: id,
      sentMessageId: `sent_${id}`,
      chatId: "chat",
      chatLabel: "产品群",
      senderLabel: "程燕",
      sourceText: "这个字段什么意思？",
      replyText: `回答 ${id}`,
      kind: "auto",
      confidence: 0.9,
    });
  add("r1");
  add("r2");
  assert.equal(views.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(views.length, 1);
  assert.match(views[0]!.title, /机器人已自动回复/);
  assert.equal(views[0]!.sections.length, 2);
  assert.match(views[0]!.sections[0]!.meta ?? "", /置信度 90%/);
  const recall = views[0]!.sections[0]!.actions?.[0];
  assert.equal(recall?.action, "auto_reply_recall");
  notifier.dispose();
});
