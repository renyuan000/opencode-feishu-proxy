import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DocumentStore } from "../src/core/document-store.js";

test("stores extracted documents per chat outside chat context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-documents-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const saved = await store.save("chat_1", "msg_1", "手册 V1.0.docx", "完整文档正文");
    assert.equal(saved.chars, "完整文档正文".length);
    assert.equal(await store.load("chat_1", "msg_1"), "完整文档正文");
    assert.equal(await store.load("chat_2", "msg_2"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
