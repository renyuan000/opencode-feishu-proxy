import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OpenCodeStreamHub } from "../src/core/stream-hub.js";
import { PermissionBridge } from "../src/core/permission-bridge.js";
import { QuestionBridge } from "../src/core/question-bridge.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import type { NotificationView, PermissionView } from "../src/core/types.js";

const logger = { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never;
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "opencode-sse-events.jsonl");

async function loadEvents(): Promise<any[]> {
  const raw = await readFile(fixturePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function replayBridge(events: any[], onDone: () => void, extra: Record<string, unknown> = {}): any {
  return {
    getClient: () => ({
      ...extra,
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            for (const event of events) yield event;
            onDone();
            await new Promise(() => {});
          })(),
        }),
      },
    }),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("replays real-shape OpenCode SSE events through stream hub and interaction bridges", async () => {
  const events = await loadEvents();
  let streamDone!: () => void;
  const streamReady = new Promise<void>((resolve) => {
    streamDone = resolve;
  });
  let permissionDone!: () => void;
  const permissionReady = new Promise<void>((resolve) => {
    permissionDone = resolve;
  });
  let questionDone!: () => void;
  const questionReady = new Promise<void>((resolve) => {
    questionDone = resolve;
  });

  const hubBridge = replayBridge(events, streamDone) as unknown as OpenCodeBridge;
  const hub = new OpenCodeStreamHub({ bridge: hubBridge, logger });
  const streamed: string[] = [];
  const unsubscribe = hub.subscribe("ses_known", (text) => streamed.push(text));
  hub.start();

  const permissionCards: PermissionView[] = [];
  const permissionReplies: Array<{ requestID: string; reply: string }> = [];
  const permissionBridge = new PermissionBridge({
    bridge: replayBridge(events, permissionDone, {
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; reply: string }) => {
          permissionReplies.push(input);
          return { data: true };
        },
      },
    }) as unknown as OpenCodeBridge,
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      permissionCards.push(view);
      return true;
    },
    isKnownSession: (sessionId) => sessionId === "ses_known",
    logger,
  });
  await permissionBridge.start();

  const questionCards: NotificationView[] = [];
  const questionUpdates: Array<{ messageId: string; view: NotificationView }> = [];
  const questionAnswers: Array<{ requestID: string; answers: string[][] }> = [];
  const questionBridge = new QuestionBridge({
    bridge: replayBridge(events, questionDone, {
      question: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; answers: string[][] }) => {
          questionAnswers.push(input);
          return { data: true };
        },
        reject: async () => ({ data: true }),
      },
    }) as unknown as OpenCodeBridge,
    send: async (view) => {
      questionCards.push(view);
      return { ok: true, messageId: `qcard_${questionCards.length}` };
    },
    updateCard: async (messageId, view) => {
      questionUpdates.push({ messageId, view });
    },
    isKnownSession: (sessionId) => sessionId === "ses_known",
    logger,
  });
  await questionBridge.start();

  await Promise.all([streamReady, permissionReady, questionReady]);
  await sleep(20);

  assert.equal(streamed.at(-1), "你好世界\n补充段落");
  assert.equal(permissionCards.length, 2);
  assert.equal(permissionCards[0]?.requestId, "perm_replay_1");
  assert.equal(permissionCards[1]?.permission, "external_directory");
  assert.equal(permissionBridge.pendingCount(), 1);
  assert.equal(questionCards.length, 1);
  assert.match(JSON.stringify(questionCards[0]), /要用哪个环境/);
  assert.equal(questionUpdates.length, 1);
  assert.match(JSON.stringify(questionUpdates[0]), /答案：测试/);
  assert.equal(questionBridge.pendingCount(), 0);
  assert.equal(permissionReplies.length, 0);
  assert.equal(questionAnswers.length, 0);
  assert.equal(hub.activeSessionCount(), 1);

  unsubscribe();
  hub.stop();
  permissionBridge.stop();
  questionBridge.stop();
});
