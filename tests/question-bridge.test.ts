import assert from "node:assert/strict";
import test from "node:test";
import { QuestionBridge, parseQuestionText } from "../src/core/question-bridge.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import type { NotificationView } from "../src/core/types.js";

const logger = { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never;

function setup(options: { events?: any[] } = {}) {
  const sent: NotificationView[] = [];
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  const replies: Array<{ requestID: string; answers: string[][] }> = [];
  const rejects: string[] = [];
  let releaseStreamed: (() => void) | undefined;
  const streamGate = new Promise<void>((resolve) => {
    releaseStreamed = resolve;
  });
  const bridge = {
    getClient: () => ({
      question: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; answers: string[][] }) => {
          replies.push(input);
          return { data: true };
        },
        reject: async (input: { requestID: string }) => {
          rejects.push(input.requestID);
          return { data: true };
        },
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            await streamGate;
            for (const event of options.events ?? []) yield event;
            await new Promise(() => {});
          })(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const questionBridge = new QuestionBridge({
    bridge,
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: `card_${sent.length}` };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
    logger,
  });
  return { questionBridge, sent, updates, replies, rejects, releaseStreamed };
}

const singleQuestion = [
  {
    question: "要用哪个环境？",
    header: "环境",
    options: [
      { label: "测试", description: "test env" },
      { label: "生产", description: "prod env" },
    ],
  },
];

const multiQuestions = [
  {
    question: "选择部署目标",
    header: "目标",
    multiple: true,
    options: [{ label: "118" }, { label: "122" }],
  },
  {
    question: "是否重启服务？",
    header: "重启",
    options: [{ label: "是" }, { label: "否" }],
  },
];

test("question asked event shows card and option click replies once", async () => {
  const ctx = setup();
  await ctx.questionBridge.start();
  ctx.releaseStreamed?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Simulate asked via direct event path through sync not available; use private handler through text flow is not exposed.
  const anyBridge = ctx.questionBridge as any;
  await anyBridge.handleAsked({
    id: "q1",
    sessionID: "ses_1",
    questions: singleQuestion,
  });
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0]?.title, "OpenCode 需要你确认");
  assert.match(JSON.stringify(ctx.sent[0]), /question_option/);
  assert.equal(ctx.questionBridge.pendingCount(), 1);

  const result = await ctx.questionBridge.selectOption("q1", "0:1");
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.replies, [{ requestID: "q1", answers: [["生产"]] }]);
  assert.equal(ctx.updates.at(-1)?.messageId, "card_1");
  assert.match(ctx.updates.at(-1)?.view.title ?? "", /问题已回答/);
  assert.equal(ctx.questionBridge.pendingCount(), 0);

  const duplicate = await ctx.questionBridge.selectOption("q1", "0:0");
  assert.equal(duplicate.ok, true);
  assert.equal(ctx.replies.length, 1);
  ctx.questionBridge.stop();
});

test("multi question selection requires submit and rejects incomplete", async () => {
  const ctx = setup();
  const anyBridge = ctx.questionBridge as any;
  await anyBridge.handleAsked({
    id: "q2",
    sessionID: "ses_2",
    questions: multiQuestions,
  });
  await ctx.questionBridge.selectOption("q2", "0:0");
  await ctx.questionBridge.selectOption("q2", "0:1");
  await ctx.questionBridge.selectOption("q2", "0:1");
  assert.equal(ctx.replies.length, 0);
  const incomplete = await ctx.questionBridge.submit("q2");
  assert.equal(incomplete.ok, false);
  assert.match(incomplete.message, /第 2 题/);
  await ctx.questionBridge.selectOption("q2", "1:0");
  const done = await ctx.questionBridge.submit("q2");
  assert.equal(done.ok, true);
  assert.deepEqual(ctx.replies, [
    { requestID: "q2", answers: [["118"], ["是"]] },
  ]);
  const view = ctx.updates.at(-1)?.view;
  assert.match(view?.title ?? "", /问题已回答/);
  assert.deepEqual(
    view?.actions?.map((item) => item.action),
    ["card_dismiss"],
  );
  ctx.questionBridge.stop();
});

test("owner text reply parses numbers, labels and custom answers", async () => {
  assert.deepEqual(parseQuestionText("2", singleQuestion), [["生产"]]);
  assert.deepEqual(parseQuestionText("测试", singleQuestion), [["测试"]]);
  assert.deepEqual(parseQuestionText("1,2", multiQuestions), undefined);
  assert.deepEqual(parseQuestionText("1,2\n1", multiQuestions), [["118", "122"], ["是"]]);
  assert.deepEqual(
    parseQuestionText("我自己的说明", [
      { question: "备注", options: [], custom: true },
    ]),
    [["我自己的说明"]],
  );

  const ctx = setup();
  const anyBridge = ctx.questionBridge as any;
  await anyBridge.handleAsked({ id: "q3", questions: singleQuestion });
  const result = await ctx.questionBridge.answerText("2");
  assert.equal(result.handled, true);
  assert.match(result.message ?? "", /已提交答案/);
  assert.deepEqual(ctx.replies, [{ requestID: "q3", answers: [["生产"]] }]);
  ctx.questionBridge.stop();
});

test("question reject calls API and updates card", async () => {
  const ctx = setup();
  const anyBridge = ctx.questionBridge as any;
  await anyBridge.handleAsked({ id: "q4", questions: singleQuestion });
  const result = await ctx.questionBridge.reject("q4");
  assert.equal(result.ok, true);
  assert.deepEqual(ctx.rejects, ["q4"]);
  assert.match(ctx.updates.at(-1)?.view.title ?? "", /问题已拒绝/);
  assert.equal(ctx.questionBridge.pendingCount(), 0);
  ctx.questionBridge.stop();
});

test("question event stream renders asked and updates on external reply", async () => {
  const ctx = setup({
    events: [
      { type: "question.asked", data: { id: "q5", sessionID: "ses_5", questions: singleQuestion } },
      {
        type: "question.replied",
        data: { sessionID: "ses_5", requestID: "q5", answers: [["测试"]] },
      },
    ],
  });
  await ctx.questionBridge.start();
  ctx.releaseStreamed?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ctx.sent.length, 1);
  assert.equal(ctx.sent[0]?.title, "OpenCode 需要你确认");
  assert.equal(ctx.updates.length, 1);
  const view = ctx.updates[0]?.view;
  assert.match(view?.title ?? "", /问题已回答/);
  assert.match(JSON.stringify(view), /测试/);
  assert.equal(ctx.questionBridge.pendingCount(), 0);
  ctx.questionBridge.stop();
});

test("question times out, auto-rejects, updates card and notifies owner", async () => {
  const sent: NotificationView[] = [];
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  const rejects: string[] = [];
  const notices: string[] = [];
  const bridge = {
    getClient: () => ({
      question: {
        list: async () => ({ data: [] }),
        reply: async () => ({ data: true }),
        reject: async (input: { requestID: string }) => {
          rejects.push(input.requestID);
          return { data: true };
        },
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {})(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const questionBridge = new QuestionBridge({
    bridge,
    questionTimeoutMs: 20,
    notifyOwner: async (text) => {
      notices.push(text);
      return true;
    },
    send: async (view) => {
      sent.push(view);
      return { ok: true, messageId: `card_${sent.length}` };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
    logger,
  });
  await (questionBridge as any).handleAsked({ id: "q_timeout", questions: singleQuestion });
  assert.equal(sent.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(rejects, ["q_timeout"]);
  assert.match(updates.at(-1)?.view.title ?? "", /问题已拒绝/);
  assert.match(notices.join("\n"), /问题请求超时，已自动拒绝/);
  assert.equal(questionBridge.pendingCount(), 0);
  questionBridge.stop();
});

test("question reconcile recovers missed events and clears externally resolved questions", async () => {
  const cards: NotificationView[] = [];
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  let pendingItems: any[] = [
    { id: "q_missed", sessionID: "ses_9", questions: singleQuestion },
  ];
  const bridge = {
    getClient: () => ({
      question: {
        list: async () => ({ data: pendingItems }),
        reply: async () => ({ data: true }),
        reject: async () => ({ data: true }),
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {})(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const questionBridge = new QuestionBridge({
    bridge,
    send: async (view) => {
      cards.push(view);
      return { ok: true, messageId: "card_q" };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
    logger,
  });
  await questionBridge.reconcilePending();
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.sections[0]?.meta, "单选");
  assert.equal(questionBridge.pendingCount(), 1);
  const state = (questionBridge as any).states.get("q_missed");
  state.createdAt = Date.now() - 20_000;
  pendingItems = [];
  await questionBridge.reconcilePending();
  assert.equal(questionBridge.pendingCount(), 0);
  assert.match(updates.at(-1)?.view.title ?? "", /问题已回答/);
  questionBridge.stop();
});

test("question bridge ignores unknown sessions and does not swallow normal chat", async () => {
  const cards: NotificationView[] = [];
  const replies: Array<{ requestID: string; answers: string[][] }> = [];
  const bridge = {
    getClient: () => ({
      question: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; answers: string[][] }) => {
          replies.push(input);
          return { data: true };
        },
        reject: async () => ({ data: true }),
      },
      event: {
        subscribe: async () => ({ stream: (async function* () {})() }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const questionBridge = new QuestionBridge({
    bridge,
    isKnownSession: (id) => id === "ses_known",
    send: async (view) => {
      cards.push(view);
      return { ok: true, messageId: `card_${cards.length}` };
    },
    updateCard: async () => {},
    logger,
  });
  const anyBridge = questionBridge as any;
  await anyBridge.handleAsked({
    id: "q_unknown",
    sessionID: "ses_other",
    questions: singleQuestion,
  });
  assert.equal(cards.length, 0);
  assert.equal(questionBridge.pendingCount(), 0);
  await anyBridge.handleAsked({
    id: "q_custom",
    sessionID: "ses_known",
    questions: [{ question: "请补充备注", options: [], custom: true }],
  });
  assert.equal(cards.length, 1);
  const normal = await questionBridge.answerText("请总结昨天的群消息");
  assert.equal(normal.handled, false);
  assert.equal(replies.length, 0);
  const short = await questionBridge.answerText("备注内容");
  assert.equal(short.handled, true);
  assert.deepEqual(replies, [{ requestID: "q_custom", answers: [["备注内容"]] }]);
  questionBridge.stop();
});

test("question refresh waits for the initial card send instead of sending a second card", async () => {
  let releaseSend: (() => void) | undefined;
  const sendGate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  let sends = 0;
  const updates: Array<{ messageId: string; view: NotificationView }> = [];
  const replies: Array<{ requestID: string; answers: string[][] }> = [];
  const bridge = {
    getClient: () => ({
      question: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; answers: string[][] }) => {
          replies.push(input);
          return { data: true };
        },
        reject: async () => ({ data: true }),
      },
      event: {
        subscribe: async () => ({ stream: (async function* () {})() }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const questionBridge = new QuestionBridge({
    bridge,
    send: async () => {
      sends += 1;
      if (sends === 1) await sendGate;
      return { ok: true, messageId: `card_${sends}` };
    },
    updateCard: async (messageId, view) => {
      updates.push({ messageId, view });
    },
    logger,
  });
  const anyBridge = questionBridge as any;
  const asked = anyBridge.handleAsked({ id: "q_race", questions: singleQuestion });
  const selected = questionBridge.selectOption("q_race", "0:1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sends, 1);
  assert.equal(updates.length, 0);
  releaseSend?.();
  const [answerResult] = await Promise.all([selected, asked]);
  assert.equal(answerResult.ok, true);
  assert.equal(sends, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.messageId, "card_1");
  assert.match(updates[0]?.view.title ?? "", /问题已回答/);
  assert.deepEqual(replies, [{ requestID: "q_race", answers: [["生产"]] }]);
  questionBridge.stop();
});
