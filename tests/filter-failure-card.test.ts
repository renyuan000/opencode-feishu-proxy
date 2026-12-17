import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScanService } from "../src/core/scan-service.js";
import type { NotificationView, IncomingMessage } from "../src/core/types.js";

test("filter failure card records card message id and manual delete skips the batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-filter-card-"));
  try {
    const messages: IncomingMessage[] = [
      { platform: "feishu", messageId: "m1", chat: { id: "chat", kind: "group" }, sender: { platform: "feishu", id: "u1" }, senderType: "user", text: "需要处理的消息", mentions: [], createdAt: Date.now(), rawType: "text" },
    ];
    const processed: string[] = [];
    let sentView: NotificationView | undefined;
    const scan = new ScanService({
      config: {
        filter: { enabled: true, mode: "external", keywordPrefilter: true, apiKeyEnv: "K", model: "m", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
        budget: { maxMessagesPerRun: 100, maxTokensPerRun: 1000, maxExecutionsPerDay: 10 },
        platforms: { feishu: { groups: [] } },
      } as never,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
      relevance: () => ({ classify: async () => ({
        items: [],
        stats: { messages: 1, batches: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0, durationMs: 0, model: "m", failures: 1, failedMessageIds: ["m1"], failureKind: "model_timeout", lastError: "filter timed out" },
      }) }) as never,
      platform: { platform: "feishu", capabilities: () => ({}), renderNotification: undefined } as never,
      dispatcher: {} as never,
      chatContext: { recent: () => [], get: () => undefined } as never,
      intentService: {} as never,
      taskService: {} as never,
      filterEnabled: true,
      groupIds: new Set(["chat"]),
      dedup: { has: () => false },
      activeMessageIds: new Set(),
      ownerOpenId: () => "owner",
      isMention: () => false,
      onMessage: async () => {},
      markProcessed: async (message: IncomingMessage) => { processed.push(message.messageId); },
      sendToApprover: async () => true,
      sendToOwner: async () => true,
      sendOwnerNotification: async (view: NotificationView) => { sentView = view; return true; },
      sendOwnerNotificationResult: async (view: NotificationView) => { sentView = view; return { ok: true, messageId: "card_filter_1" }; },
      stateDir: dir,
    } as never);
    // Bypass file enrichment dependencies for this failure path test.
    (scan as any).enrichFiles = async (messages: IncomingMessage[]) => messages;
    (scan as any).enrichedFileText = () => "";
    (scan as any).isImageOnly = () => false;
    (scan as any).rememberImageContext = async () => {};
    await (scan as any).handlePolledBatchJob(messages, new AbortController().signal);
    assert.ok(sentView);
    assert.equal(sentView?.title, "筛选失败 · chat");
    const retry = sentView?.actions?.find((action) => action.action === "filter_retry");
    assert.ok(retry?.taskId);
    const saved = JSON.parse(await readFile(join(dir, "filter-retry.json"), "utf8"));
    assert.equal(saved.batches[0].cardMessageId, "card_filter_1");
    const skipped = await scan.skipFilterBatchByCard("card_filter_1");
    assert.match(skipped ?? "", /已跳过本轮：1 条/);
    assert.deepEqual(processed, ["m1"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
