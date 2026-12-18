import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ContextService } from "../src/core/context-service.js";
import { DocumentStore, type DocumentSelectCandidate } from "../src/core/document-store.js";
import type { TaskRecord } from "../src/core/types.js";

test("large documents without headings still use chunk selection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-doc-select-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const lines = Array.from(
      { length: 12 },
      (_, index) => `SEC-${index + 1} ${`内容${index + 1} `.repeat(400)}`,
    );
    const text = lines.join("\n");
    await store.save("chat", "m1", "big.txt", text);
    let seen: DocumentSelectCandidate[] = [];
    const context = new ContextService({
      config: {
        context: { enabled: true, includeInAnalysis: true },
        memory: { enabled: false, injectLimit: 8 },
        platforms: { feishu: { groups: [] } },
      } as never,
      chatContext: {
        find: () => [
          {
            messageId: "m1",
            senderId: "u1",
            text: "请分析文档",
            attachments: [{ kind: "file", messageId: "m1", name: "big.txt", key: "k1" }],
          },
        ],
        recent: () => [],
      } as never,
      memory: { query: () => [] } as never,
      tasks: { list: async () => [] } as never,
      groupContext: {} as never,
      evidence: {} as never,
      documentStore: store,
      documentSelectFor: async (input) => {
        seen = input.documents;
        const doc = input.documents[0]!;
        return {
          documents: [
            {
              messageId: doc.messageId,
              chunkIds: [doc.chunks[2]!.id],
              reason: "选中第3块",
            },
          ],
        };
      },
      documentSummaryFor: async () => "全局摘要",
    });
    const task = {
      id: "t1",
      platform: "feishu",
      chatId: "chat",
      chatName: "测试群",
      title: "分析文档",
      excerpt: "请分析文档",
      requester: { platform: "feishu", id: "u1", displayName: "成员" },
      messageIds: ["m1"],
      state: "analyzing",
      source: "group_scan",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as TaskRecord;
    const result = await context.analysisContext(task);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.outline.length, 0);
    assert.ok((seen[0]?.chunks.length ?? 0) > 1);
    const block = result.documents.join("\n");
    assert.match(block, /文档摘要（可能不完整，逐章内容优先）：\n全局摘要/);
    assert.match(block, /选择原因：选中第3块/);
    assert.match(block, /SEC-3/);
    assert.doesNotMatch(block, /SEC-1 /);
    assert.ok(block.length < text.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
