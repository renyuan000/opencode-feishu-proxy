import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/core/config.js";
import { IntentService } from "../src/core/intent-service.js";
import { MeMentionFlow } from "../src/core/me-mention-flow.js";
import type { IncomingMessage } from "../src/core/types.js";

function message(): IncomingMessage {
  return {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "chat", kind: "group", name: "产品群" },
    sender: { platform: "feishu", id: "u1" },
    senderType: "user",
    text: "@任元 这个怎么改",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
}

test("owner mention model error is sent to owner instead of the group", async () => {
  let replied = 0;
  let approverText = "";
  const processed: string[] = [];
  const flow = new MeMentionFlow({
    config: { filter: { minTaskConfidence: 0.6 } } as unknown as AppConfig,
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    intentService: {
      classifyOne: async () => ({ actionability: "task", confidence: 0.9 }),
      classifyOwnerInstruction: async () => ({
        action: "chat",
        confidence: 0.2,
        reason: "llm unavailable",
        error: "模型服务暂时不可用（余额不足），当前消息未自动处理；请检查模型余额/配置后重试。",
      }),
    } as any,
    replyService: {} as any,
    taskService: {} as any,
    tasks: {} as any,
    audit: { append: async () => undefined } as any,
    prepare: async (current: IncomingMessage) => ({ enriched: current, burst: [] }),
    markProcessed: async (current: IncomingMessage) => {
      processed.push(current.messageId);
    },
    safeReply: async () => {
      replied += 1;
      return true;
    },
    sendToApprover: async (text: string) => {
      approverText = text;
      return true;
    },
  } as any);
  await flow.handle(message(), new AbortController().signal);
  assert.equal(replied, 0);
  assert.match(approverText, /模型服务暂时不可用/);
  assert.match(approverText, /产品群/);
  assert.deepEqual(processed, ["m1"]);
});

test("owner instruction provider error is shortened and not raw provider spam", async () => {
  const service = new IntentService({
    config: { context: { enabled: false } } as unknown as AppConfig,
    relevance: () => ({}) as any,
    llm: {
      complete: async () => {
        throw new Error(
          "OpenCode provider error: 没钱了，没钱了，没钱了，您需要充钱了！",
        );
      },
    } as any,
    filterEnabled: true,
    chatContext: {} as any,
    replyOptions: {} as any,
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
  });
  const decision = await service.classifyOwnerInstruction(
    message(),
    new AbortController().signal,
  );
  assert.equal(
    decision.error,
    "模型服务暂时不可用（余额不足），当前消息未自动处理；请检查模型余额/配置后重试。",
  );
  assert.equal(decision.error?.includes("没钱了，没钱了"), false);
});
