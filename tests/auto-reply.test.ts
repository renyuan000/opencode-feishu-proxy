import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppConfig } from "../src/core/config.js";
import {
  formatAutoReplyBody,
  isCasualChatter,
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

test("auto reply notifier shows progress then updates same card in place", async () => {
  const sent: NotificationView[] = [];
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 5000, maxItems: 5, showConfidence: true, progressMs: 5 },
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: "card_progress" };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
  });
  notifier.begin({
    key: "owner:task_1",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    kind: "owner",
    confidence: 0.86,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.title, /机器人正在回复/);
  assert.match(sent[0]!.sections[0]!.meta ?? "", /生成中/);
  assert.equal(sent[0]!.sections[0]!.actions, undefined);

  notifier.enqueue({
    key: "owner:task_1",
    replyId: "sent_1",
    sentMessageId: "om_1",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    replyText: "这是字段说明。",
    kind: "owner",
    confidence: 0.86,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.messageId, "card_progress");
  assert.match(updates[0]!.view.title, /机器人已自动回复/);
  assert.match(updates[0]!.view.sections[0]!.meta ?? "", /置信度 86%/);
  assert.equal(updates[0]!.view.sections[0]!.actions?.[0]?.action, "auto_reply_recall");
  notifier.dispose();
});

test("auto reply notifier drops a generating item when cancelled before progress shows", async () => {
  const sent: NotificationView[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 5000, maxItems: 5, showConfidence: true, progressMs: 30 },
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: "card_skip" };
    },
  });
  notifier.begin({
    key: "bot:m1",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个怎么改？",
    kind: "bot",
  });
  notifier.cancel("bot:m1", "需要你判断");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sent.length, 0);
  assert.equal(notifier.find("bot:m1"), undefined);
  notifier.dispose();
});

test("auto reply notifier falls back to a new card when in-place update fails", async () => {
  const sent: NotificationView[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 0, maxItems: 5, showConfidence: true, progressMs: 0 },
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: `card_${sent.length}` };
    },
    updateCard: async () => {
      throw new Error("card expired");
    },
  });
  notifier.begin({
    key: "owner:task_x",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    kind: "owner",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  notifier.enqueue({
    key: "owner:task_x",
    replyId: "sent_x",
    sentMessageId: "om_x",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    replyText: "这是字段说明。",
    kind: "owner",
    confidence: 0.9,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.title, /机器人已自动回复/);
  assert.equal(sent[1]!.sections[0]!.actions?.[0]?.action, "auto_reply_recall");
  notifier.dispose();
});

test("auto reply notifier titles a skipped-only card as not sent", async () => {
  const sent: NotificationView[] = [];
  const updates: NotificationView[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 5000, maxItems: 5, showConfidence: true, progressMs: 0 },
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: "card_skip2" };
    },
    updateCard: async (_messageId, view) => {
      updates.push(view);
    },
  });
  notifier.begin({
    key: "bot:m9",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个怎么改？",
    kind: "bot",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  notifier.cancel("bot:m9", "需要你判断");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  assert.equal(updates.length, 1);
  assert.match(updates[0]!.title, /机器人未发送/);
  assert.deepEqual(
    updates[0]!.actions?.map((item) => item.action),
    ["card_dismiss"],
  );
  assert.match(updates[0]!.sections[0]!.detail ?? "", /未发送：需要你判断/);
  notifier.dispose();
});

test("auto reply notifier updates recalled card and dismisses it after delay", async () => {
  const sent: NotificationView[] = [];
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  const recalled: string[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 0, maxItems: 5, showConfidence: true, progressMs: 0 },
    dismissDelayMs: 20,
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: "card_recall" };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
    recallCard: async (messageId) => {
      recalled.push(messageId);
    },
  });
  notifier.enqueue({
    replyId: "r1",
    sentMessageId: "sent_r1",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    replyText: "这是字段说明。",
    kind: "auto",
    confidence: 0.9,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  await notifier.markRecalled("r1");
  assert.match(updates[0]!.view.title, /机器人已撤回回复/);
  assert.equal(updates[0]!.view.sections[0]!.actions, undefined);
  assert.match(updates[0]!.view.footer ?? "", /卡片即将自动关闭/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(recalled, ["card_recall"]);
  notifier.dispose();
});

test("auto reply notifier persists items and card across reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-notice-"));
  try {
    const stateFile = join(dir, "auto-reply-notices.json");
    const recorder = { info() {}, warn() {}, error() {}, child() { return this; } } as any;
    const first = new AutoReplyNotifier({
      logger: recorder,
      policy: { batchMs: 0, maxItems: 5, showConfidence: true, progressMs: 0 },
      stateFile,
      dismissDelayMs: 5000,
      send: async () => ({ ok: true, messageId: "card_persist" }),
      updateCard: async () => undefined,
      recallCard: async () => undefined,
    });
    first.enqueue({
      replyId: "r_persist",
      sentMessageId: "sent_persist",
      chatId: "chat",
      chatLabel: "产品群",
      senderLabel: "程燕",
      sourceText: "这个字段什么意思？",
      replyText: "这是字段说明。",
      kind: "auto",
      confidence: 0.9,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await first.flushPersist();
    first.dispose();
    const updates: Array<{ messageId: string; view: NotificationView }> = [];
    const second = new AutoReplyNotifier({
      logger: recorder,
      policy: { batchMs: 0, maxItems: 5, showConfidence: true, progressMs: 0 },
      stateFile,
      dismissDelayMs: 5000,
      send: async () => ({ ok: true, messageId: "should_not_send" }),
      updateCard: async (messageId, view) => {
        updates.push({ messageId, view });
      },
      recallCard: async () => undefined,
    });
    await second.load();
    assert.ok(second.find("r_persist"));
    await second.markRecalled("r_persist");
    assert.equal(updates[0]?.messageId, "card_persist");
    assert.match(updates[0]!.view.title, /机器人已撤回回复/);
    second.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("auto reply notifier recalls resolved card instead of sending a new one when update fails", async () => {
  const sent: NotificationView[] = [];
  const recalled: string[] = [];
  const notifier = new AutoReplyNotifier({
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    policy: { batchMs: 0, maxItems: 5, showConfidence: true, progressMs: 0 },
    dismissDelayMs: 5000,
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: "card_fail" };
    },
    updateCard: async () => {
      throw new Error("PATCH failed");
    },
    recallCard: async (messageId) => {
      recalled.push(messageId);
    },
  });
  notifier.enqueue({
    replyId: "r_fail",
    sentMessageId: "sent_fail",
    chatId: "chat",
    chatLabel: "产品群",
    senderLabel: "程燕",
    sourceText: "这个字段什么意思？",
    replyText: "这是字段说明。",
    kind: "auto",
    confidence: 0.9,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sent.length, 1);
  await notifier.markRecalled("r_fail");
  assert.equal(sent.length, 1);
  assert.deepEqual(recalled, ["card_fail"]);
  notifier.dispose();
});

test("rejects casual chatter and friendly acknowledgements from group auto reply", () => {
  for (const text of ["哈哈", "好的，谢谢", "在吗", "👍", "早上好", "收到"]) {
    assert.equal(isCasualChatter(text), true, text);
  }
  assert.equal(isCasualChatter("这个字段是什么意思？"), false);
  assert.equal(isCasualChatter("kbps 和 mbps 怎么换算？"), false);
  const result = isGroupQuestionAutoReplyEligible({
    message: message({ text: "哈哈，谢谢" }),
    classification: classification(),
    config,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "chatter");
});

test("attachments force a detailed draft, not a public owner reply", async () => {
  const { MeMentionFlow } = await import("../src/core/me-mention-flow.js");
  for (const enabled of [false, true]) {
    const input = message({ attachments: [{ kind: "image" }] });
    const events: string[] = [];
    const flow = new MeMentionFlow({
      config: {
        reply: { detailTriggers: [], defaultStyle: "concise", fastReply: { enabled, minConfidence: 0.8, maxChars: 160 } },
        policy: { autoReplyOnMention: enabled }, filter: { minTaskConfidence: 0.7 },
      } as unknown as AppConfig,
      prepare: async () => ({ enriched: input, burst: [] }),
      intentService: { classifyOne: async () => classification() } as never,
      replyService: {
        shouldReplyToMention: async () => ({ reply: false }),
        createReplyTask: async () => ({ id: "t", messageIds: [input.messageId], state: "candidate" }),
        draft: async () => "截图显示版本为 1.0。",
        sendReplyApproval: async (_task: unknown, _source: unknown, _enriched: unknown, depth: string) => events.push(depth),
      } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
      taskService: {} as never, tasks: { save: async () => {} } as never,
      audit: { append: async () => {} } as never,
      safeReply: async () => { events.push("public"); return true; },
      sendToApprover: async () => true, markProcessed: async () => {},
    });
    await flow.handle(input, new AbortController().signal);
    assert.deepEqual(events, ["detail"]);
  }
});
