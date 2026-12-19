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

test("owner direct online document bypasses stale cache and refreshes it", async () => {
  let fetches = 0;
  let cachedText = "旧记录";
  const service = new ReplyContextService({
    config: { opencode: { sessionTitlePrefix: "atme" } } as any,
    chatContext: {} as any,
    platform: {
      fetchDocumentText: async () => {
        fetches += 1;
        return { title: "工作日志", text: "# 最新\n新增条目：12/19 发布 1.2.3", url: "https://x/sheets/1" };
      },
    } as any,
    sessionManager: {} as any,
    llm: {} as any,
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as any,
    replyOptions: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: [] } as any,
    readOnlyPermission: [],
    ownerOpenId: () => "owner",
    documentCache: {
      get: () => ({ title: "工作日志", text: cachedText, url: "https://x/sheets/1" }) as any,
      set: (_chatId: string, entry: { text: string }) => {
        cachedText = entry.text;
      },
    },
    documentRelevance: () => undefined,
  } as any);
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m3",
    chat: { id: "dm", kind: "direct" },
    sender: { platform: "feishu", id: "owner" },
    senderType: "user",
    text: "读一下最新记录 https://x.feishu.cn/sheets/D3AfsKLXBh1N9Et1nM1cgGzSnpc",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const docs = await service.loadLinkedDocuments(message, []);
  assert.equal(fetches, 1);
  assert.match(docs[0] ?? "", /12\/19 发布 1\.2\.3/);
  assert.doesNotMatch(docs[0] ?? "", /旧记录/);
  assert.match(cachedText, /12\/19 发布 1\.2\.3/);
});

test("failed online document read explains likely authorization causes", async () => {
  const service = new ReplyContextService({
    config: { opencode: { sessionTitlePrefix: "atme" } } as any,
    chatContext: {} as any,
    platform: { fetchDocumentText: async () => undefined } as any,
    sessionManager: {} as any,
    llm: {} as any,
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as any,
    replyOptions: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: [] } as any,
    readOnlyPermission: [],
    ownerOpenId: () => "owner",
    documentRelevance: () => undefined,
  } as any);
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m4",
    chat: { id: "dm", kind: "direct" },
    sender: { platform: "feishu", id: "owner" },
    senderType: "user",
    text: "看看 https://x.feishu.cn/sheets/MissingToken",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const docs = await service.loadLinkedDocuments(message, []);
  assert.equal(docs.length, 1);
  assert.match(docs[0]!, /在线文档未能读取/);
  assert.match(docs[0]!, /sheets:spreadsheet:readonly/);
  assert.match(docs[0]!, /协作者/);
});

test("owner direct sheet link injects outline only without pulling full cells", async () => {
  let fetches = 0;
  let inspected = 0;
  const service = new ReplyContextService({
    config: { opencode: { sessionTitlePrefix: "atme" } } as any,
    chatContext: {} as any,
    platform: {
      inspectOnlineDocument: async (url: string) => {
        inspected += 1;
        return {
          url,
          kind: "sheets",
          token: "T1",
          title: "工作日志",
          sheets: [{ id: "s1", title: "日志", rowCount: 800, columnCount: 10 }],
        };
      },
      fetchDocumentText: async () => {
        fetches += 1;
        return { title: "工作日志", text: "不应被一次性拉取", url: "https://x/sheets/T1" };
      },
    } as any,
    sessionManager: {} as any,
    llm: {} as any,
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as any,
    replyOptions: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: [] } as any,
    readOnlyPermission: [],
    ownerOpenId: () => "owner",
    documentRelevance: () => undefined,
  } as any);
  const message: IncomingMessage = {
    platform: "feishu",
    messageId: "m5",
    chat: { id: "dm", kind: "direct" },
    sender: { platform: "feishu", id: "owner" },
    senderType: "user",
    text: "这个表有什么 https://x.feishu.cn/sheets/T1",
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
  const docs = await service.loadLinkedDocuments(message, []);
  assert.equal(inspected, 1);
  assert.equal(fetches, 0);
  assert.equal(docs.length, 1);
  assert.match(docs[0]!, /在线表格：工作日志/);
  assert.match(docs[0]!, /日志（sheetId=s1，800 行 × 10 列）/);
  assert.match(docs[0]!, /未自动拉取单元格内容/);
  assert.doesNotMatch(docs[0]!, /不应被一次性拉取/);
});
