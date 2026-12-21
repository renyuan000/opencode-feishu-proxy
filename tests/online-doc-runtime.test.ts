import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type {
  CapabilitySet,
  NotificationView,
  OutboundMessage,
  OutboundTarget,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import { renderNotificationCard } from "../src/adapters/feishu/adapter.js";

const SHEET_URL = "https://x.feishu.cn/sheets/Abc123";

function config(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: true, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: false, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 320, detailMaxChars: 1000, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      cards: { deleteAfterAction: [], streaming: false },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      project: { mode: "explicit", worktree: "/repo/demo", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as unknown as LoadedConfig;
}

class Adapter implements PlatformAdapter {
  readonly platform = "feishu";
  replies: OutboundMessage[] = [];
  sent: OutboundMessage[] = [];
  reads: Array<{ url: string; sheet?: string; range?: string }> = [];
  writes: Array<{ url: string; sheet?: string; range?: string; values?: unknown[][] }> = [];
  appends: Array<{ url: string; sheet?: string; values?: unknown[][] }> = [];
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  rendered = 0;
  recalled: string[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, m: OutboundMessage) {
    this.sent.push(m);
    return { messageId: `sent_${this.sent.length}` };
  }
  async reply(_t: { chatId: string; messageId: string }, m: OutboundMessage) {
    this.replies.push(m);
    return { messageId: `reply_${this.replies.length}` };
  }
  async recallMessage(_chatId: string, messageId: string): Promise<void> {
    this.recalled.push(messageId);
  }
  async updateMessage(messageId: string, message: OutboundMessage): Promise<void> {
    this.updates.push({ messageId, message });
  }
  renderNotification(view: NotificationView): OutboundMessage {
    this.rendered += 1;
    return renderNotificationCard(view);
  }
  async fetchDocumentText() { return undefined; }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
  async inspectOnlineDocument(url: string) {
    return {
      url,
      kind: "sheets" as const,
      token: "Abc123",
      title: "工作日志",
      sheets: [{ id: "s_log", title: "日志", rowCount: 800, columnCount: 10 }],
    };
  }
  async readOnlineSheet(url: string, sheet: string | undefined, range: string | undefined) {
    this.reads.push({ url, sheet, range });
    return {
      url,
      sheetId: "s_log",
      sheetTitle: "日志",
      range: `s_log!${range}`,
      values: range?.startsWith("A1:")
        ? [["日期", "事项"], ["12/19", "测试"]]
        : [["12/19", "测试"]],
    };
  }
  async writeOnlineSheet(
    url: string,
    sheet: string | undefined,
    range: string | undefined,
    values: unknown[][],
  ) {
    this.writes.push({ url, sheet, range, values });
    return { url, sheetId: "s_log", range: `s_log!${range}`, updatedCells: 1 };
  }
  async appendOnlineSheetRows(url: string, sheet: string | undefined, values: unknown[][]) {
    this.appends.push({ url, sheet, values });
    return { url, sheetId: "s_log", updatedRange: "s_log!A801:B801" };
  }
}

class Bridge implements OpenCodeBridge {
  prompts: string[] = [];
  responses: string[] = [];
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession() { return "ses_1"; }
  async prompt(_id: string, input: { text: string }) {
    this.prompts.push(input.text);
    return this.responses.shift() ?? "默认回复";
  }
  async deleteSession() {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await sleep(10);
  }
}

function confirmTaskId(message: OutboundMessage | undefined): string | undefined {
  const json = JSON.stringify(message);
  return json.match(/"t":"(docwrite_[^"]+)"/)?.[1];
}

function dm(text: string): any {
  return {
    platform: "feishu",
    messageId: `m_${Math.random().toString(36).slice(2)}`,
    chat: { id: "p2p", kind: "direct" },
    sender: { platform: "feishu", id: "owner" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
}

test("owner DM write request asks for card confirmation then executes and returns final answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-tool-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [JSON.stringify({
      tool: "feishu_sheet",
      action: "write",
      url: SHEET_URL,
      sheet: "日志",
      range: "B2",
      values: [["42"]],
    }), "已把日志表 B2 改为 42。"];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    void runtime.ingest(dm(`把 ${SHEET_URL} 这个表的 B2 改成 42`));
    await waitFor(() => adapter.replies.length >= 1);
    const card = adapter.replies[0];
    assert.equal(card?.kind, "card");
    assert.match(JSON.stringify(card), /确认写入在线表格/);
    assert.match(JSON.stringify(card), /变更差异/);
    assert.match(JSON.stringify(card), /B2/);
    assert.match(JSON.stringify(card), /doc_write_confirm/);
    assert.match(JSON.stringify(card), /doc_write_cancel/);
    assert.equal(adapter.rendered, 1);
    assert.equal(adapter.writes.length, 0);
    const taskId = confirmTaskId(card);
    assert.ok(taskId);
    const confirmed = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "confirm_1",
      taskId,
      action: "doc_write_confirm",
      chatId: "p2p",
      messageId: "reply_1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(confirmed.ok, true);
    assert.notEqual(confirmed.deleteMessage, true);
    assert.equal(adapter.recalled.includes("reply_1"), false);
    assert.match(JSON.stringify(adapter.updates.at(-1)?.message), /正在写入在线表格/);
    await waitFor(
      () =>
        adapter.writes.length === 1 &&
        adapter.replies.length >= 2 &&
        adapter.updates.some((item) => JSON.stringify(item.message).includes("在线表格写入成功")),
    );
    assert.equal(adapter.writes[0]?.range, "B2");
    assert.deepEqual(adapter.writes[0]?.values, [["42"]]);
    const successCard = adapter.updates.find((item) =>
      JSON.stringify(item.message).includes("在线表格写入成功"),
    );
    assert.equal(successCard?.messageId, "reply_1");
    assert.match(JSON.stringify(successCard?.message), /已写入/);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /已把日志表 B2 改为 42/);
    assert.equal(bridge.prompts.length, 2);
    assert.match(bridge.prompts[0]!, /在线表格工具规则/);
    assert.ok(bridge.prompts[0]!.includes("未自动拉取单元格内容"));
    await runtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("owner DM read request can read range without write gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-read-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [JSON.stringify({
      tool: "feishu_sheet",
      action: "read",
      url: SHEET_URL,
      sheet: "1",
      range: "A1:B2",
    }), "共 1 条测试记录。"];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm(`统计一下 ${SHEET_URL}`));
    await waitFor(() => adapter.replies.length >= 1);
    assert.equal(adapter.reads.length, 1);
    assert.equal(adapter.reads[0]?.range, "A1:B2");
    assert.equal(adapter.writes.length, 0);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /共 1 条测试记录/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner DM risky write shows confirmation card and cancel keeps the sheet untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-deny-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [JSON.stringify({
      tool: "feishu_sheet",
      action: "write",
      url: SHEET_URL,
      sheet: "日志",
      range: "B2",
      values: [["42"]],
    }), "已取消，没有修改文档。"];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    void runtime.ingest(dm(`看看这个表 ${SHEET_URL}`));
    await waitFor(() => adapter.replies.length >= 1);
    const card = adapter.replies[0];
    assert.equal(card?.kind, "card");
    assert.equal(adapter.writes.length, 0);
    const taskId = confirmTaskId(card);
    assert.ok(taskId);
    const cancelled = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "cancel_1",
      taskId,
      action: "doc_write_cancel",
      chatId: "p2p",
      messageId: "card_1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.deleteMessage, true);
    await waitFor(() => adapter.replies.length >= 2);
    assert.equal(adapter.writes.length, 0);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /没有修改文档/);
    assert.match(bridge.prompts[1] ?? "", /未确认写入/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner non-keyword phrasing still lets AI inspect then append_row without a confirmation card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-vague-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [
      JSON.stringify({ tool: "feishu_sheet", action: "structure", url: SHEET_URL }),
      JSON.stringify({
        tool: "feishu_sheet",
        action: "append_row",
        url: SHEET_URL,
        records: [{ 日期: "2026/12/19", 事项: "完成在线表格工具" }],
      }),
      "已在工作日志表末尾追加今天的工作记录。",
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm(`把今天做的事补到表最后 ${SHEET_URL}`));
    await waitFor(() => adapter.appends.length === 1 && adapter.replies.length >= 1);
    assert.equal(adapter.reads.length, 3);
    assert.equal(adapter.appends.length, 1);
    assert.deepEqual(adapter.appends[0]?.values, [["2026/12/19", "完成在线表格工具"]]);
    assert.equal(adapter.replies.length, 1);
    assert.equal(adapter.replies[0]?.kind, "text");
    assert.match(JSON.stringify(adapter.replies.at(-1)), /已在工作日志表末尾追加/);
    assert.equal(bridge.prompts.length, 3);
    const secondPrompt = bridge.prompts[1] ?? "";
    assert.match(secondPrompt, /"headers":\["日期","事项"\]/);
    assert.match(secondPrompt, /"samples":\[\["12\/19","测试"\]\]/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an append is not replayed if summarization fails with retries enabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-retry-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const cfg = config(dir);
  cfg.config.concurrency.maxRetries = 1;
  let attempts = 0;
  bridge.prompt = async () => {
    attempts++;
    if (attempts === 2) throw new Error("summary interrupted");
    if (attempts === 4) return "done";
    return JSON.stringify({ tool: "feishu_sheet", action: "append", url: SHEET_URL, sheet: "日志", values: [["row"]] });
  };
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg });
  try {
    await runtime.start();
    await runtime.ingest(dm(`添加一行 row 到 ${SHEET_URL}`));
    assert.equal(adapter.appends.length, 1);
    assert.match(JSON.stringify(adapter.replies), /追加|已写入|A801/);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("cancel ends writes even if the next model reply proposes an append", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-cancel-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [
    JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, sheet: "日志", range: "A2", values: [["row"]] }),
    JSON.stringify({ tool: "feishu_sheet", action: "append", url: SHEET_URL, values: [["row"]] }),
  ];
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  try {
    await runtime.start();
    const job = runtime.ingest(dm(`修改 ${SHEET_URL} 的 A2`));
    await waitFor(() => adapter.replies.length > 0);
    await (runtime as any).onAction({
      platform: "feishu", actionId: "cancel", taskId: confirmTaskId(adapter.replies[0]),
      action: "doc_write_cancel", actor: { platform: "feishu", id: "owner" },
    });
    await job;
    assert.equal(adapter.appends.length + adapter.writes.length, 0);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /已取消/);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pending sheet confirmation does not block another DM or use its model timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-wait-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [
    JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, sheet: "日志", range: "A2", values: [["row"]] }),
    "another answer", "write complete",
  ];
  const cfg = config(dir);
  cfg.config.concurrency.global = 1;
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: cfg });
  try {
    await runtime.start();
    const pending = runtime.ingest(dm(`修改 ${SHEET_URL} 的 A2`));
    await waitFor(() => adapter.replies.length > 0);
    const followup = runtime.ingest(dm("解释一下昨天的讨论"));
    await waitFor(() => adapter.replies.length > 1, 500);
    assert.match(JSON.stringify(adapter.replies[1]), /another answer/);
    assert.equal(adapter.writes.length, 0);
    await (runtime as any).onAction({
      platform: "feishu", actionId: "ok", taskId: confirmTaskId(adapter.replies[0]),
      action: "doc_write_confirm", actor: { platform: "feishu", id: "owner" },
    });
    await Promise.all([pending, followup]);
    assert.equal(adapter.writes.length, 1);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /write complete/);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a generated daily report requires confirmation and binds the resolved tab before writing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-preview-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [JSON.stringify({ tool: "feishu_sheet", action: "append_row", url: SHEET_URL,
    records: [{ 日期: "2026/12/19", 事项: "review" }] }), "done"];
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  try {
    await runtime.start();
    const job = runtime.ingest(dm(`添加今天的工作日志 ${SHEET_URL}`));
    await waitFor(() => adapter.replies.length > 0);
    assert.equal(adapter.appends.length, 0);
    assert.match(JSON.stringify(adapter.replies[0]), /s_log/);
    await (runtime as any).onAction({
      platform: "feishu", actionId: "confirm", taskId: confirmTaskId(adapter.replies[0]),
      action: "doc_write_confirm", actor: { platform: "feishu", id: "owner" },
    });
    await job;
    assert.equal(adapter.appends[0]?.sheet, "s_log");
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unknown append result is not replayed after restart when the reply was lost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-unknown-"));
  const request = dm(`添加一行 row 到 ${SHEET_URL}`);
  const results: OutboundMessage[] = [];
  let appends = 0;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const adapter = new Adapter();
      const bridge = new Bridge();
      bridge.responses = [JSON.stringify({ tool: "feishu_sheet", action: "append", url: SHEET_URL, values: [["row"]] })];
      adapter.appendOnlineSheetRows = async () => { appends++; throw new Error("lost response"); };
      if (pass === 0) adapter.reply = async () => { throw new Error("offline"); };
      const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
      try {
        await runtime.start();
        await runtime.ingest(request);
        results.push(...adapter.replies);
      } finally {
        await runtime.stop();
      }
    }
    assert.equal(appends, 1);
    assert.match(JSON.stringify(results), /核对表格/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed write reservation stops before writing and releases the local key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-reserve-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [JSON.stringify({ tool: "feishu_sheet", action: "append", url: SHEET_URL, values: [["row"]] }), "unused"];
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  try {
    await runtime.start();
    (runtime as any).outbound.flush = async () => { throw new Error("flush failed"); };
    const msg = dm(`追加一行 row 到 ${SHEET_URL}`);
    await runtime.ingest(msg);
    assert.equal(adapter.appends.length, 0);
    assert.equal(bridge.prompts.length, 1);
    assert.match(JSON.stringify(adapter.replies.at(-1)), /未写入/);
    assert.equal((runtime as any).outbound.has(`sheet:feishu:${msg.messageId}`, "p2p"), false);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can modify a sheet from a link sent earlier in the DM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-old-link-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [
    JSON.stringify({ tool: "feishu_sheet", action: "read", url: SHEET_URL, sheet: "日志", range: "E371:F371" }),
    JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, sheet: "日志", range: "E371:E371", values: [["100%"]] }),
    "已发起确认",
  ];
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  try {
    await runtime.start();
    const anyRuntime = runtime as any;
    await anyRuntime.ensureGroupWorkspace("p2p", "私聊", undefined, undefined, "dm");
    const old = Date.now() - 2 * 24 * 3600_000;
    anyRuntime.chatContext.append(
      "feishu:p2p",
      {
        messageId: "m_old_link",
        senderId: "owner",
        text: `工作日志 ${SHEET_URL}?from=auth_notice&hash=abc`,
        at: old,
        mentionMe: false,
        mentionBot: false,
        origin: "owner_dm",
      },
      { platform: "feishu", chatId: "p2p" },
    );
    for (let i = 0; i < 5; i++) {
      anyRuntime.chatContext.append(
        "feishu:p2p",
        { messageId: `m_fill_${i}`, senderId: "owner", text: `闲聊 ${i}`, at: old + (i + 1) * 1000, mentionMe: false, mentionBot: false, origin: "owner_dm" },
        { platform: "feishu", chatId: "p2p" },
      );
    }
    await anyRuntime.loadOwnerDocLinks();
    void runtime.ingest(dm("把完成情况改成 100%"));
    await waitFor(() => adapter.replies.length >= 1);
    const card = adapter.replies.find((item) => item.kind === "card");
    assert.ok(card);
    assert.match(JSON.stringify(card), /确认写入在线表格/);
    assert.equal(adapter.writes.length, 0);
    await runtime.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("stopping while a confirmation is pending does not persist cancellation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-sheet-stop-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  bridge.responses = [JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, sheet: "日志", range: "A2", values: [["row"]] })];
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  await runtime.start();
  const job = runtime.ingest(dm(`修改 ${SHEET_URL} 的 A2`));
  await waitFor(() => adapter.replies.length > 0);
  // Use the actual message id from the pending job's reply path via outbound keys.
  await runtime.stop();
  await job;
  const keys = [...((runtime as any).outbound as any).stores.values()].flatMap((store: any) =>
    [...store.entries.keys()],
  );
  assert.ok(keys.some((key: string) => key.endsWith(":cancelled")) === false);
  assert.equal(adapter.recalled.length, 1);
  assert.equal(adapter.writes.length, 0);
  await rm(dir, { recursive: true, force: true });
});

test("timed-out doc write keeps an expired card and 重发确认卡 re-sends confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-resend-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [
      JSON.stringify({
        tool: "feishu_sheet",
        action: "write",
        url: SHEET_URL,
        sheet: "日志",
        range: "B2",
        values: [["42"]],
      }),
      "确认已超时，未修改表格。",
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    (runtime as any).docWriteConfirmTimeoutMs = 30;
    await runtime.start();
    await runtime.ingest(dm(`把 ${SHEET_URL} 这个表的 B2 改成 42`));
    assert.equal(adapter.writes.length, 0);
    assert.equal(adapter.recalled.length, 0);
    assert.ok(
      adapter.updates.some((item) =>
        JSON.stringify(item.message).includes("在线表格写入确认已超时"),
      ),
    );
    const before = adapter.replies.length;
    const resendJob = runtime.ingest(dm("重发确认卡"));
    await waitFor(() => adapter.replies.length > before);
    const card = adapter.replies
      .slice(before)
      .find(
        (item) => item.kind === "card" && JSON.stringify(item).includes("doc_write_confirm"),
      );
    const taskId = confirmTaskId(card);
    assert.ok(taskId);
    const confirmed = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "confirm_resend",
      taskId,
      action: "doc_write_confirm",
      chatId: "p2p",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(confirmed.ok, true);
    await resendJob;
    assert.equal(adapter.writes.length, 1);
    assert.deepEqual(adapter.writes[0]?.values, [["42"]]);
    assert.ok(
      adapter.updates.some((item) =>
        JSON.stringify(item.message).includes("在线表格写入成功"),
      ),
    );
    assert.match(JSON.stringify(adapter.replies.at(-1)), /已写入在线表格/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("formula writes preview the resolved old value and abort when the old value is unreadable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-formula-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [
      JSON.stringify({
        tool: "feishu_sheet",
        action: "formula",
        url: SHEET_URL,
        sheet: "日志",
        range: "B2",
        formula: "=SUM(A1:A2)",
      }),
      "已写入公式",
      JSON.stringify({
        tool: "feishu_sheet",
        action: "formula",
        url: SHEET_URL,
        sheet: "日志",
        range: "B2",
        formula: "=SUM(A1:A2)",
      }),
      "已取消",
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    const job = runtime.ingest(dm(`给 ${SHEET_URL} 的 B2 写公式 =SUM(A1:A2)`));
    await waitFor(() => adapter.replies.length > 0);
    const card = adapter.replies[0];
    assert.equal(card?.kind, "card");
    assert.match(JSON.stringify(card), /B2: 12\/19 → =SUM\(A1:A2\)/);
    await (runtime as any).onAction({
      platform: "feishu",
      actionId: "formula_ok",
      taskId: confirmTaskId(card),
      action: "doc_write_confirm",
      chatId: "p2p",
      actor: { platform: "feishu", id: "owner" },
    });
    await job;
    assert.equal(adapter.writes.length, 1);
    assert.deepEqual(adapter.writes[0]?.values, [["=SUM(A1:A2)"]]);

    const originalRead = adapter.readOnlineSheet.bind(adapter);
    (adapter as any).readOnlineSheet = async () => undefined;
    const before = adapter.replies.length;
    await runtime.ingest(dm(`再给 ${SHEET_URL} 的 B2 写公式 =SUM(A1:A2)`));
    assert.equal(adapter.writes.length, 1);
    assert.match(JSON.stringify(adapter.replies.slice(before)), /无法读取目标区域原值/);
    adapter.readOnlineSheet = originalRead;
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("resending a timed-out write re-reads changed old values before confirming", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-online-doc-resend-refresh-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    bridge.responses = [
      JSON.stringify({
        tool: "feishu_sheet",
        action: "write",
        url: SHEET_URL,
        sheet: "日志",
        range: "B2",
        values: [["42"]],
      }),
      "确认已超时，未修改表格。",
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    (runtime as any).docWriteConfirmTimeoutMs = 30;
    await runtime.start();
    await runtime.ingest(dm(`把 ${SHEET_URL} 这个表的 B2 改成 42`));
    const originalRead = adapter.readOnlineSheet.bind(adapter);
    adapter.readOnlineSheet = async (url, sheet, range) => {
      const result = await originalRead(url, sheet, range);
      return result ? { ...result, values: [["99"]] } : result;
    };
    const before = adapter.replies.length;
    const resendJob = runtime.ingest(dm("重发确认卡"));
    await waitFor(() => adapter.replies.length > before);
    const card = adapter.replies
      .slice(before)
      .find((item) => item.kind === "card" && JSON.stringify(item).includes("doc_write_confirm"));
    assert.ok(card);
    assert.match(JSON.stringify(card), /B2: 99 → 42/);
    await (runtime as any).onAction({
      platform: "feishu",
      actionId: "confirm_resend_refresh",
      taskId: confirmTaskId(card),
      action: "doc_write_confirm",
      chatId: "p2p",
      actor: { platform: "feishu", id: "owner" },
    });
    await resendJob;
    assert.equal(adapter.writes.length, 1);
    assert.deepEqual(adapter.writes[0]?.values, [["42"]]);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("an empty preview followed by a failed recheck never writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-empty-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  bridge.responses = [JSON.stringify({tool: "feishu_sheet", action: "write", url: SHEET_URL, range: "B2", values: [["new"]]})];
  let reads = 0;
  (adapter as PlatformAdapter).readOnlineSheet = async () => ++reads === 1
    ? { url: SHEET_URL, sheetId: "s_log", range: "s_log!B2", values: [] } : undefined;
  try {
    await runtime.start();
    const job = runtime.ingest(dm(`修改 ${SHEET_URL} 的 B2`));
    await waitFor(() => adapter.replies.length > 0);
    await (runtime as any).onAction({platform: "feishu", action: "doc_write_confirm",
      actor: {platform: "feishu", id: "owner"}, taskId: confirmTaskId(adapter.replies[0])});
    await job;
    assert.equal(adapter.writes.length, 0);
    assert.match(JSON.stringify(adapter.updates.at(-1)), /中止/);
  } finally {
    await runtime.stop();
    await rm(dir, {recursive: true, force: true, maxRetries: 3});
  }
});

test("parallel resends share one confirmation and cancellation cannot be undone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-resend-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({platform: adapter, bridge, loaded: config(dir)});
  const rt = runtime as any;
  bridge.responses = [JSON.stringify({tool: "feishu_sheet", action: "write", url: SHEET_URL, range: "B2", values: [["new"]]}), "expired"];
  try {
    rt.docWriteConfirmTimeoutMs = 40;
    await runtime.start();
    await runtime.ingest(dm(`修改 ${SHEET_URL} 的 B2`));
    rt.docWriteConfirmTimeoutMs = 2000;
    const first = runtime.ingest(dm("重发确认卡"));
    await waitFor(() => rt.docWriteConfirmations.size === 1);
    const id = [...rt.docWriteConfirmations.keys()][0];
    const second = runtime.ingest(dm("重发确认卡"));
    await waitFor(() => adapter.replies.length >= 4);
    assert.equal(rt.docWriteConfirmations.size, 1);
    const action = {platform: "feishu", taskId: id, actor: {platform: "feishu", id: "owner"}};
    await rt.onAction({...action, action: "doc_write_cancel"});
    assert.equal((await rt.onAction({...action, action: "doc_write_confirm"})).ok, false);
    await Promise.all([first, second]);
    assert.equal(adapter.writes.length, 0);
  } finally {
    await runtime.stop();
    await rm(dir, {recursive: true, force: true, maxRetries: 3});
  }
});

test("asking to resend an active confirmation cannot enter the model tool loop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-active-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  bridge.responses = [JSON.stringify({tool: "feishu_sheet", action: "write", url: SHEET_URL, range: "A2", values: [[1]]}), "cancelled"];
  try {
    await runtime.start();
    const job = runtime.ingest(dm(`修改 ${SHEET_URL} 的 A2`));
    await waitFor(() => adapter.replies.length > 0);
    await runtime.ingest(dm("重发确认卡"));
    await runtime.ingest(dm("再发"));
    assert.equal(bridge.prompts.length, 1);
    assert.equal(adapter.replies.filter(r => r.kind === "card").length, 1);
    await (runtime as any).onAction({platform: "feishu", action: "doc_write_cancel",
      actor: {platform: "feishu", id: "owner"}, taskId: confirmTaskId(adapter.replies[0])});
    await job;
    assert.equal(adapter.writes.length, 0);
  } finally {
    await runtime.stop();
    await rm(dir, {recursive: true, force: true, maxRetries: 3});
  }
});

test("a stalled progress update does not block a confirmed write or allow a second decision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-ack-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  const rt = runtime as any;
  const update = adapter.updateMessage.bind(adapter);
  adapter.updateMessage = async (id, message) => {
    if (JSON.stringify(message).includes("正在写入在线表格")) await new Promise(() => {});
    await update(id, message);
  };
  bridge.responses = [JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, range: "B2", values: [["new"]] }), "done"];
  try {
    await runtime.start();
    const job = runtime.ingest(dm(`修改 ${SHEET_URL} 的 B2`));
    await waitFor(() => rt.docWriteConfirmations.size > 0);
    const action = { platform: "feishu", actor: {platform: "feishu", id: "owner"}, taskId: confirmTaskId(adapter.replies[0]) };
    const first = rt.onAction({ ...action, action: "doc_write_confirm" });
    assert.equal((await rt.onAction({ ...action, action: "doc_write_cancel" })).ok, false);
    await waitFor(() => adapter.writes.length === 1, 2200);
    await Promise.all([first, job]);
    assert.equal(rt.docWriteConfirmations.size, 0);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("ordinary discussion of a resend card goes to the model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-wording-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  try {
    await runtime.start();
    await runtime.ingest(dm("帮我改一下重发确认卡片的文案"));
    assert.equal(bridge.prompts.length, 1);
    assert.doesNotMatch(JSON.stringify(adapter.replies), /没有可重发/);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("two initial requests for the same spreadsheet cannot open simultaneous confirmations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-parallel-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  const rt = runtime as any;
  bridge.responses = ["A2", "B3"].map(range => JSON.stringify({ tool: "feishu_sheet", action: "write", url: SHEET_URL, range, values: [[1]] }));
  try {
    await runtime.start();
    const jobs = [runtime.ingest(dm(`修改 ${SHEET_URL} 的 A2`)), runtime.ingest(dm(`修改 ${SHEET_URL} 的 B3`))];
    await waitFor(() => adapter.replies.length >= 2);
    assert.equal(adapter.replies.filter(card => confirmTaskId(card)).length, 1);
    assert.match(JSON.stringify(adapter.replies), /正在处理|待确认/);
    const [taskId] = rt.docWriteConfirmations.keys();
    await rt.onAction({ platform: "feishu", actor: {id: "owner", platform: "feishu"}, action: "doc_write_cancel", taskId });
    await Promise.all(jobs);
    assert.equal(adapter.writes.length, 0);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("explicit not-written outcomes release reservations and never claim a remote write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-refused-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  const rt = runtime as any;
  const msg = dm(`修改 ${SHEET_URL} 的 B2`);
  bridge.responses = [JSON.stringify({tool:"feishu_sheet", action:"write", url:SHEET_URL, range:"B2", values:[[1]]})];
  adapter.writeOnlineSheet = async () => ({url:SHEET_URL, sheetId:"s_log", range:"s_log!B2", updatedCells:0, verification:"not_written" as const});
  try {
    await runtime.start();
    const job = runtime.ingest(msg);
    await waitFor(() => rt.docWriteConfirmations.size === 1);
    await rt.onAction({platform:"feishu", actor:{id:"owner", platform:"feishu"}, action:"doc_write_confirm", taskId:confirmTaskId(adapter.replies[0])});
    await job;
    assert.match(JSON.stringify(adapter.replies.at(-1)), /未写入/);
    assert.doesNotMatch(JSON.stringify(adapter.replies.at(-1)), /结果未确认|结果未知/);
    assert.equal(rt.outbound.has(`sheet:feishu:${msg.messageId}`, "p2p"), false);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("a second timeout is not a cancellation and does not renew the resend window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-expired-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  const rt = runtime as any;
  bridge.responses = [JSON.stringify({tool:"feishu_sheet", action:"write", url:SHEET_URL, range:"B2", values:[[1]]})];
  try {
    rt.docWriteConfirmTimeoutMs = 25;
    await runtime.start();
    await runtime.ingest(dm(`修改 ${SHEET_URL} 的 B2`));
    const start = rt.lastDocWriteRequests.get("p2p")[0].savedAt;
    await runtime.ingest(dm("重发确认卡"));
    assert.match(JSON.stringify(adapter.replies.at(-1)), /超时.*重发/);
    assert.equal(rt.lastDocWriteRequests.get("p2p")[0].savedAt, start);
    assert.equal(adapter.writes.length, 0);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("initial confirmations on different spreadsheets remain independent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sheet-independent-"));
  const adapter = new Adapter();
  const bridge = new Bridge();
  const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
  const rt = runtime as any;
  const urls = [SHEET_URL, `${SHEET_URL}2`];
  const inspect = adapter.inspectOnlineDocument.bind(adapter);
  adapter.inspectOnlineDocument = async (url) => ({ ...await inspect(url), token: url.split("/").pop()! });
  const responses = new Map(urls.map(url => [url, JSON.stringify({tool:"feishu_sheet", action:"write", url, range:"A2", values:[[1]]})]));
  const ordered = [...urls].sort((a, b) => b.length - a.length);
  bridge.prompt = async (_id, input) => {
    const url = ordered.find((item) => input.text.includes(item));
    return url ? responses.get(url)! : "默认回复";
  };
  try {
    await runtime.start();
    const jobs = urls.map(url => runtime.ingest(dm(`修改 ${url} 的 A2`)));
    await waitFor(() => rt.docWriteConfirmations.size === 2);
    for (const taskId of [...rt.docWriteConfirmations.keys()]) {
      await rt.onAction({platform:"feishu", actor:{id:"owner",platform:"feishu"}, action:"doc_write_cancel",taskId});
    }
    await Promise.all(jobs);
    assert.equal(rt.confirmingDocuments.size, 0);
    assert.equal(adapter.writes.length, 0);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
