import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DocumentStore } from "../src/core/document-store.js";
import { groupDocumentChunks, summarizeDocument } from "../src/core/document-summary.js";
import type { LlmClient } from "../src/core/relevance.js";

function fakeLlm(
  onCall: (messages: Array<{ role: string; content: string }>, index: number) => string,
): { llm: LlmClient; calls: Array<Array<{ role: string; content: string }>> } {
  const calls: Array<Array<{ role: string; content: string }>> = [];
  const llm: LlmClient = {
    async complete(messages) {
      calls.push(messages);
      return {
        text: onCall(messages, calls.length),
        model: "test-model",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
  return { llm, calls };
}

test("groups document chunks into bounded batches", () => {
  const chunks = Array.from({ length: 5 }, (_, index) => ({
    id: `c${index + 1}`,
    index,
    start: index * 100,
    end: index * 100 + 100,
    headingPath: [`标题${index + 1}`],
    text: "内容".repeat(50),
  }));
  const batches = groupDocumentChunks(chunks, 120, 10);
  assert.equal(batches.length, 5);
  assert.match(batches[0] ?? "", /\[c1 标题1\]/);
  assert.equal(groupDocumentChunks(chunks, 120, 2).length, 2);
});

test("map-reduce summarises large documents and caches the result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-doc-summary-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const text = Array.from(
      { length: 6 },
      (_, index) => `段落${index + 1} ` + "说明内容".repeat(500),
    ).join("\n");
    await store.save("chat", "m1", "big.txt", text);
    const bundle = await store.loadBundle("chat", "m1", "big.txt");
    assert.ok(bundle);
    const { llm, calls } = fakeLlm((messages) => {
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      return system.includes("合并成") ? "最终总摘要" : "分片要点";
    });
    const summary = await summarizeDocument({
      chatId: "chat",
      bundle,
      llm,
      store,
      batchChars: 2_000,
      maxBatches: 4,
    });
    assert.equal(summary, "最终总摘要");
    assert.equal(calls.length, 5);
    assert.equal(await store.loadSummary("chat", "m1", bundle.chars), "最终总摘要");
    const cached = await summarizeDocument({
      chatId: "chat",
      bundle,
      llm,
      store,
      batchChars: 2_000,
      maxBatches: 4,
    });
    assert.equal(cached, "最终总摘要");
    assert.equal(calls.length, 5);
    assert.equal(
      await store.loadSummary("chat", "m1", bundle.chars + 1),
      undefined,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reduce failure falls back to joined partial summaries", async () => {
  const { llm } = fakeLlm((messages) => {
    const system = messages.find((message) => message.role === "system")?.content ?? "";
    if (system.includes("合并成")) throw new Error("reduce failed");
    return "分片要点";
  });
  const chunks = Array.from({ length: 2 }, (_, index) => ({
    id: `c${index + 1}`,
    index,
    start: index * 100,
    end: index * 100 + 100,
    headingPath: [],
    text: "内容".repeat(100),
  }));
  const summary = await summarizeDocument({
    chatId: "chat",
    llm,
    bundle: {
      messageId: "m1",
      path: "/tmp/m1.txt",
      chars: 400,
      chunkCount: 2,
      quality: { score: 1, chars: 400, headings: 0, replacementChars: 0, controlChars: 0, flags: [] },
      outline: [],
      text: chunks.map((chunk) => chunk.text).join("\n"),
      chunks,
    },
    batchChars: 100,
    maxBatches: 4,
  });
  assert.match(summary ?? "", /分片要点/);
  assert.equal((summary ?? "").match(/分片要点/g)?.length, 2);
});

test("map-reduce uses distinct persistent session keys per batch", async () => {
  const keys: Array<string | undefined> = [];
  const llm: LlmClient = {
    async complete(messages, _signal, options) {
      keys.push(options?.sessionKey);
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      return {
        text: system.includes("合并成") ? "总摘要" : "分片摘要",
        model: "test-model",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
  const chunks = Array.from({ length: 4 }, (_, index) => ({
    id: `c${index + 1}`,
    index,
    start: index * 100,
    end: index * 100 + 100,
    headingPath: [],
    text: "内容".repeat(100),
  }));
  const summary = await summarizeDocument({
    chatId: "chat",
    llm,
    bundle: {
      messageId: "m1",
      path: "/tmp/m1.txt",
      chars: 400,
      chunkCount: 4,
      quality: { score: 1, chars: 400, headings: 0, replacementChars: 0, controlChars: 0, flags: [] },
      outline: [],
      text: chunks.map((chunk) => chunk.text).join("\n"),
      chunks,
    },
    batchChars: 100,
    maxBatches: 4,
  });
  assert.equal(summary, "总摘要");
  const unique = new Set(keys);
  assert.equal(unique.size, keys.length);
  assert.ok(keys.includes("doc-summary:chat:reduce"));
  assert.ok(keys.includes("doc-summary:chat:1"));
  assert.ok(keys.includes("doc-summary:chat:2"));
});
