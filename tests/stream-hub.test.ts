import assert from "node:assert/strict";
import test from "node:test";
import { OpenCodeStreamHub } from "../src/core/stream-hub.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("stream hub aggregates text deltas and part updates per subscription", async () => {
  const gate = deferred();
  const events = (async function* () {
    yield {
      type: "session.next.text.delta",
      properties: { sessionID: "ses_1", assistantMessageID: "m1", textID: "t1", delta: "你好" },
    };
    yield {
      type: "message.part.delta",
      properties: { sessionID: "ses_2", messageID: "m2", partID: "p2", field: "text", delta: "忽略" },
    };
    yield {
      type: "message.part.delta",
      properties: { sessionID: "ses_1", messageID: "m1", partID: "p1", field: "text", delta: "世界" },
    };
    yield {
      type: "message.part.updated",
      properties: {
        sessionID: "ses_1",
        part: { id: "p3", type: "text", text: "完整段落" },
        time: 1,
      },
    };
    await gate.promise;
  })();
  const bridge = {
    getClient: () => ({
      event: { subscribe: async () => ({ stream: events }) },
    }),
  } as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge, logger, reconnectDelayMs: 10 });
  const received: string[] = [];
  const unsubscribe = hub.subscribe("ses_1", (text) => received.push(text));
  hub.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(received, ["你好", "你好\n世界", "你好\n世界\n完整段落"]);
  assert.equal(hub.activeSessionCount(), 1);
  unsubscribe();
  assert.equal(hub.activeSessionCount(), 0);
  gate.resolve();
  hub.stop();
});

test("stream hub subscribes without event stream support as a no-op", () => {
  const bridge = { getClient: () => ({}) } as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge, logger });
  hub.start();
  const unsubscribe = hub.subscribe("ses_x", () => undefined);
  unsubscribe();
  hub.stop();
});

test("stream hub deduplicates text emitted by both message.part and session.next events", () => {
  const bridge = {
    getClient: () => ({
      event: { subscribe: async () => ({ stream: (async function* () {})() }) },
    }),
  } as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge, logger });
  const received: string[] = [];
  hub.subscribe("ses_dup", (text) => received.push(text));
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_dup", messageID: "m1", partID: "p1", field: "text", delta: "你好" },
  });
  hub.handleEvent({
    type: "session.next.text.delta",
    properties: { sessionID: "ses_dup", assistantMessageID: "m1", textID: "t1", delta: "你好" },
  });
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_dup", messageID: "m1", partID: "p1", field: "text", delta: "世界" },
  });
  hub.handleEvent({
    type: "session.next.text.delta",
    properties: { sessionID: "ses_dup", assistantMessageID: "m1", textID: "t1", delta: "世界" },
  });
  assert.equal(received.at(-1), "你好世界");
  assert.ok(received.every((text) => !text.includes("你好你好")));
  hub.stop();
});

test("stream hub keeps distinct parts within the same message when one contains the other", () => {
  const bridge = {
    getClient: () => ({
      event: { subscribe: async () => ({ stream: (async function* () {})() }) },
    }),
  } as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge, logger });
  const received: string[] = [];
  hub.subscribe("ses_parts", (text) => received.push(text));
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_parts", messageID: "m1", partID: "p1", field: "text", delta: "OK" },
  });
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_parts", messageID: "m1", partID: "p2", field: "text", delta: "OK，继续" },
  });
  assert.equal(received.at(-1), "OK\nOK，继续");
  hub.stop();
});

test("stream hub ignores reasoning parts and deltas", () => {
  const bridge = {
    getClient: () => ({
      event: { subscribe: async () => ({ stream: (async function* () {})() }) },
    }),
  } as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge, logger });
  const received: string[] = [];
  hub.subscribe("ses_reason", (text) => received.push(text));
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_reason", messageID: "m1", partID: "p1", field: "reasoning", delta: "思考中" },
  });
  hub.handleEvent({
    type: "message.part.updated",
    properties: {
      sessionID: "ses_reason",
      part: { id: "p2", type: "reasoning", messageID: "m1", text: "思考内容" },
    },
  });
  hub.handleEvent({
    type: "message.part.delta",
    properties: { sessionID: "ses_reason", messageID: "m1", partID: "p3", field: "text", delta: "正式回答" },
  });
  assert.deepEqual(received, ["正式回答"]);
  hub.stop();
});

test("stopping all three event consumers aborts their subscription and prevents reconnection", async () => {
  const { QuestionBridge } = await import("../src/core/question-bridge.js");
  const { PermissionBridge } = await import("../src/core/permission-bridge.js");
  const signals: AbortSignal[] = [];
  const bridge = {
    getClient: () => ({ event: {
      subscribe: async (_input: unknown, options?: { signal: AbortSignal }) => {
        signals.push(options?.signal as AbortSignal);
        return { stream: (async function* () {})() };
      },
    } }),
  } as unknown as OpenCodeBridge;
  const consumers = [
    new OpenCodeStreamHub({ bridge, logger, reconnectDelayMs: 5 }),
    new QuestionBridge({ bridge, logger, send: async () => ({ ok: true }) }),
    new PermissionBridge({ bridge, logger, sendToOwner: async () => true }),
  ];
  for (const consumer of consumers) await consumer.start();
  for (const consumer of consumers) consumer.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal?.aborted));
});
