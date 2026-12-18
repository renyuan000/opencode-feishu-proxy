import assert from "node:assert/strict";
import test from "node:test";
import { ReplyContextService } from "../src/core/reply-context-service.js";
import type { IncomingMessage } from "../src/core/types.js";

test("owner direct online document is loaded without relevance prompt", async () => {
  let notified = 0;
  const longText = [
    "# 总览",
    "背景介绍。",
    "# 工作记录",
    "早期记录。".repeat(4000),
    "# 最新记录",
    "最后一条：完成在线文档读取与模型切换。",
  ].join("\n");
  const service = new ReplyContextService({
    config: { opencode: { sessionTitlePrefix: "atme" } } as any,
    chatContext: {} as any,
    platform: {
      fetchDocumentText: async () => ({ title: "工作日志", text: longText, url: "https://x/sheets/1" }),
    } as any,
    sessionManager: {} as any,
    llm: {} as any,
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as any,
    replyOptions: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: [] } as any,
    readOnlyPermission: [],
    ownerOpenId: () => "owner",
    documentRelevance: () => undefined,
    notifyOwner: async () => {
      notified += 1;
      return true;
    },
  } as any);
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m1",
    chat: { id: "dm", kind: "direct" },
    sender: { platform: "feishu", id: "owner" },
    senderType: "user",
    text: "帮我读一下这个文档的最新记录 https://x.feishu.cn/sheets/D3AfsKLXBh1N9Et1nM1cgGzSnpc",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const docs = await service.loadLinkedDocuments(message, []);
  assert.equal(notified, 0);
  assert.equal(docs.length, 1);
  assert.match(docs[0]!, /最后一条/);
  assert.match(docs[0]!, /按问题相关性选中/);
});

test("group online document without responsibility still asks owner once", async () => {
  let notified = 0;
  const service = new ReplyContextService({
    config: { opencode: { sessionTitlePrefix: "atme" } } as any,
    chatContext: {} as any,
    platform: {
      fetchDocumentText: async () => ({ title: "功能列表", text: "# 列表\n资产测绘功能", url: "https://x/sheets/2" }),
    } as any,
    sessionManager: {} as any,
    llm: {} as any,
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as any,
    replyOptions: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: [] } as any,
    readOnlyPermission: [],
    ownerOpenId: () => "owner",
    documentRelevance: () => undefined,
    notifyOwner: async () => {
      notified += 1;
      return true;
    },
  } as any);
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m2",
    chat: { id: "group", kind: "group" },
    sender: { platform: "feishu", id: "u1" },
    senderType: "user",
    text: "看看这个文档 https://x.feishu.cn/sheets/D3AfsKLXBh1N9Et1nM1cgGzSnpc",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const docs = await service.loadLinkedDocuments(message, []);
  assert.equal(notified, 1);
  assert.equal(docs.length, 1);
  assert.match(docs[0]!, /资产测绘功能/);
});
