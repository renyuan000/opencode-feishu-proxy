import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DocumentStore, selectDocumentExcerpt } from "../src/core/document-store.js";

test("stores extracted documents per chat outside chat context", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-documents-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const saved = await store.save("chat_1", "msg_1", "手册 V1.0.docx", "完整文档正文");
    assert.equal(saved.chars, "完整文档正文".length);
    assert.equal(saved.chunkCount, 1);
    assert.equal(saved.quality.score, 0.8);
    assert.equal(await store.load("chat_1", "msg_1"), "完整文档正文");
    assert.equal(await store.load("chat_2", "msg_2"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stores document outline, chunks and extraction quality", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-documents-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const text = [
      "# 总体方案",
      "第一段背景。",
      "## 接口设计",
      "接口采用异步回调。".repeat(200),
      "## 风险",
      "需要补充限流。",
    ].join("\n");
    const saved = await store.save("chat_1", "msg_1", "方案.md", text);
    assert.equal(saved.outline[0]?.title, "总体方案");
    assert.equal(saved.outline[1]?.title, "接口设计");
    assert.ok(saved.chunkCount >= 2);

    const bundle = await store.loadBundle("chat_1", "msg_1", "方案.md");
    assert.ok(bundle);
    assert.equal(bundle.text, text);
    assert.equal(bundle.name, "方案.md");
    assert.equal(bundle.quality.headings, 3);
    assert.match(bundle.outline[1]?.title ?? "", /接口设计/);
    assert.ok(bundle.chunks.some((chunk) => chunk.headingPath.includes("接口设计")));
    assert.match(store.outlineText(bundle), /接口设计/);
    assert.match(store.renderChunks(bundle, ["c1"], 200), /\[c1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("selects relevant chunks for large documents and outlines", () => {
  const text = [
    "# 总览",
    "背景介绍。",
    "# 接口设计",
    "接口采用异步回调。".repeat(300),
    "# 部署",
    "部署使用 systemd unit，配置在 /etc/atme/proxy.conf。",
    "# 费用",
    "费用按月结算。",
  ].join("\n");
  const excerpt = selectDocumentExcerpt("手册", text, "systemd 部署配置在哪里", 1500);
  assert.match(excerpt, /systemd unit/);
  assert.match(excerpt, /按问题相关性选中/);
  assert.match(excerpt, /部署/);
  assert.ok(excerpt.length < text.length);
  const outline = selectDocumentExcerpt("手册", text, "接口设计和部署", 3000);
  assert.match(outline, /总览/);
  assert.match(outline, /接口设计/);
  assert.match(outline, /部署/);
});

test("inspects a preview without persisting it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-documents-"));
  try {
    const store = new DocumentStore((chatId) => join(dir, chatId));
    const text = ["# 方案", "第一段", "## 接口", "接口细节"].join("\n");
    const inspection = store.inspect("msg_inspect", text);
    assert.equal(inspection.quality.headings, 2);
    assert.match(inspection.outline[1]?.title ?? "", /接口/);
    assert.equal(await store.load("chat_1", "msg_inspect"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
