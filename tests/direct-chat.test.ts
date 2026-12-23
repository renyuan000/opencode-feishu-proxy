import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { ApprovalView, CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import { readGroupStateFile, writeGroupStateFile } from "./group-state.js";

function config(stateDir: string, enabled = true, onlyOwner = true): LoadedConfig {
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
      directChat: { enabled, onlyOwner },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15,
        burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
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
  replies: string[] = [];
  sent: string[] = [];
  recalled: string[] = [];
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  acknowledged: string[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet {
    return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true };
  }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) {
    this.sent.push(JSON.stringify(message));
    return { messageId: "s" };
  }
  async reply(_t: { chatId: string; messageId: string }, m: OutboundMessage) {
    this.replies.push(m.kind === "text" ? m.text : "[card]");
    return { messageId: "r" };
  }
  renderApproval(view: ApprovalView): OutboundMessage { return { kind: "text", text: `approval:${view.draft ?? ""}` }; }
  renderReplyManagement(view: any): OutboundMessage {
    return { kind: "card", card: { view } };
  }
  async recallMessage(_chatId: string, messageId: string): Promise<void> {
    this.recalled.push(messageId);
  }
  async updateMessage(messageId: string, message: OutboundMessage): Promise<void> {
    this.updates.push({ messageId, message });
  }
  async fetchResource(_messageId: string, _key: string, kind?: "image" | "file") {
    if (kind === "file") return { data: Buffer.from("任务清单\n1. 完成 A"), mime: "text/plain" };
    return { data: Buffer.from([137, 80, 78, 71]), mime: "image/png" };
  }
  async acknowledge(messageId: string) {
    this.acknowledged.push(messageId);
  }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  attachments: unknown[] = [];
  lastText = "";
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession() { return "s"; }
  async prompt(_sessionId: string, input: any) {
    this.attachments = input.attachments ?? [];
    this.lastText = input.text ?? "";
    return "私聊回复";
  }
  async deleteSession() {}
}

function dm(id: string, senderId = "owner", text = "帮我看看支付灰度"): IncomingMessage {
  return { platform: "feishu", messageId: id, chat: { id: "p2p", kind: "direct" }, sender: { platform: "feishu", id: senderId }, senderType: "user", text, mentions: [], createdAt: Date.now(), rawType: "text" };
}

test("owner direct message gets a reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm("m1"));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(adapter.replies, ["私聊回复"]);
    assert.ok(adapter.acknowledged.includes("m1"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-owner direct message is ignored", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm("m1", "stranger"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.replies.length, 0);
    assert.ok(adapter.sent.some((item) => item.includes("试图私聊机器人")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-owner direct message is answered when onlyOwner is false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir, true, false) });
    await runtime.start();
    await runtime.ingest(dm("m1", "stranger"));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(adapter.replies, ["私聊回复"]);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can rewrite a pending reply draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    await writeGroupStateFile(
      dir,
      "chat",
      "pending.json",
      JSON.stringify({
        version: 1,
        cards: {
          "task_x:reply": {
            platform: "feishu",
            taskId: "task_x",
            analysisVersion: 1,
            planHash: "old",
            actorId: "owner",
            mode: "reply",
            chatId: "chat",
            sourceMessageId: "m0",
            style: "concise",
            draft: "旧草稿",
            createdAt: Date.now(),
          },
        },
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm("m1", "owner", "/改写 新草稿"));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(adapter.sent.some((text) => text.includes("新草稿")));
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json")) as {
      cards: Record<string, { draft: string }>;
    };
    assert.equal(pending.cards["task_x:reply"]?.draft, "新草稿");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can cancel a pending reply draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    await writeGroupStateFile(
      dir,
      "chat",
      "pending.json",
      JSON.stringify({
        version: 1,
        cards: {
          "task_x:reply": {
            platform: "feishu",
            taskId: "task_x",
            analysisVersion: 1,
            planHash: "old",
            actorId: "owner",
            mode: "reply",
            chatId: "chat",
            sourceMessageId: "m0",
            style: "concise",
            draft: "旧草稿",
            createdAt: Date.now(),
          },
        },
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm("m1", "owner", "/取消"));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(adapter.replies.some((text) => text.includes("已取消")));
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json")) as {
      cards: Record<string, unknown>;
    };
    assert.equal(Object.keys(pending.cards).length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can list and cancel a specific reply draft", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const now = Date.now();
    const card = (taskId: string, draft: string, createdAt: number) => ({
      platform: "feishu",
      taskId,
      analysisVersion: 1,
      planHash: `h-${taskId}`,
      actorId: "owner",
      mode: "reply",
      chatId: "chat",
      sourceMessageId: `m-${taskId}`,
      style: "concise",
      draft,
      createdAt,
    });
    await writeGroupStateFile(
      dir,
      "chat",
      "pending.json",
      JSON.stringify({
        version: 1,
        cards: {
          "task_x:reply": card("task_x", "旧草稿 X", now - 1000),
          "task_y:reply": card("task_y", "旧草稿 Y", now),
        },
      }),
    );
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    await runtime.ingest(dm("m1", "owner", "/列表"));
    await new Promise((r) => setTimeout(r, 100));
    const listed = adapter.replies.at(-1) ?? "";
    assert.match(listed, /task_x/);
    assert.match(listed, /task_y/);
    await runtime.ingest(dm("m2", "owner", "/取消 2"));
    await new Promise((r) => setTimeout(r, 100));
    assert.match(adapter.replies.at(-1) ?? "", /task_x/);
    const pending = JSON.parse(await readGroupStateFile(dir, "pending.json")) as {
      cards: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(pending.cards), ["task_y:reply"]);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("direct chat can be disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir, false) });
    await runtime.start();
    await runtime.ingest(dm("m1"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.replies.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can view and recall a sent reply from the card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const loaded = config(dir);
    loaded.config.cards = {
      deleteAfterAction: ["candidate", "attention", "filter", "reminder"],
      noticeTtlMs: 50,
    };
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    await runtime.ingest(dm("m1", "owner", "hello"));
    await new Promise((r) => setTimeout(r, 100));
    const stored = JSON.parse(await readGroupStateFile(dir, "sent-replies.json")) as {
      replies: Array<{ id: string; status: string; chatName?: string; senderLabel?: string }>;
    };
    assert.equal(stored.replies.length, 1);
    assert.equal(stored.replies[0]?.chatName, "私聊");
    assert.equal(stored.replies[0]?.senderLabel, "owner");
    const action = {
      platform: "feishu",
      actionId: "a1",
      taskId: "__manage__",
      action: "reply_manage",
      actor: { platform: "feishu", id: "owner" },
    };
    const listed = await (runtime as any).onAction(action);
    assert.equal(listed.ok, true);
    assert.equal(listed.card, undefined);
    const management = JSON.parse(adapter.sent.at(-1) ?? "{}") as {
      card: { view: { sent: Array<{ text: string }>; pending: unknown[] } };
    };
    assert.equal(management.card.view.sent[0]?.text, "私聊回复");
    assert.equal(management.card.view.pending.length, 0);
    const recall = await (runtime as any).onAction({
      ...action,
      actionId: "a2",
      action: "recall_reply",
      replyId: stored.replies[0]?.id,
      taskId: "__manage__",
      messageId: "manage_card",
    });
    assert.equal(recall.ok, true);
    assert.equal(recall.suppressToast, true);
    assert.match(JSON.stringify(recall.card), /已撤回此回复/);
    assert.deepEqual(adapter.recalled, ["r"]);
    const after = JSON.parse(await readGroupStateFile(dir, "sent-replies.json")) as {
      replies: Array<{ status: string }>;
    };
    assert.equal(after.replies[0]?.status, "recalled");
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(adapter.updates.some((item) => item.messageId === "manage_card"));
    const cleared = adapter.updates.at(-1)?.message;
    assert.doesNotMatch(JSON.stringify(cleared), /3 秒后消失/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("direct messages are ignored when owner is not bound", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const loaded = config(dir);
    loaded.config.platforms.feishu.me = {};
    loaded.config.platforms.feishu.approvers = [];
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    await runtime.ingest(dm("m1", "stranger", "hello"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(adapter.replies.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner image is analyzed ephemerally and not reattached to the persistent reply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      ...dm("m1", "owner", "[图片]"),
      rawType: "image",
      attachments: [{ kind: "image", key: "img_1" }],
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bridge.attachments.length, 0);
    assert.match(bridge.lastText, /图片视觉摘要|图片 OCR/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner file attachment text is passed to the model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const bridge = new Bridge();
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded: config(dir) });
    await runtime.start();
    await runtime.ingest({
      ...dm("m1", "owner", "帮我看这个文件"),
      rawType: "file",
      attachments: [{ kind: "file", key: "file_1", name: "plan.txt" }],
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.match(bridge.lastText, /任务清单/);
    assert.match(bridge.lastText, /完成 A/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function candidateTask(taskId = "task_candidate"): any {
  return {
    id: taskId,
    platform: "feishu",
    chatId: "p2p",
    chatName: "产品-流分装置",
    messageIds: ["m-source"],
    candidateMessageId: "m-card",
    source: "group_scan",
    requester: { platform: "feishu", id: "u1", displayName: "东海忠" },
    title: "候选任务标题",
    excerpt: "补充上下文",
    keywords: [],
    relevance: { reason: "test", confidence: 0.7 },
    dedupKey: `dedup_${taskId}`,
    actionability: "task",
    state: "candidate",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test("invalid, archived and ambiguous task IDs cannot fall back to a replied task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-target-"));
  const runtime = new ProxyRuntime({ platform: new Adapter(), bridge: new Bridge(), loaded: config(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    await rt.tasks.save(candidateTask("task_aaaaaa"));
    await rt.tasks.save({ ...candidateTask("task_bbbbbb"), archivedAt: Date.now() });
    const notices: string[] = [];
    rt.sendToOwner = async (text: string) => notices.push(text);
    rt.intentService.classifyOwnerInstruction = async () => assert.fail("wrong task selected");
    for (const id of ["task_cccccc", "task_bbbbbb", "task_aaaaaa task_cccccc"]) {
      assert.equal(await rt.handleTaskSupplement({
        ...dm(`bad-${notices.length}`, "owner", `${id} 暂停`), replyToMessageId: "m-card",
      }), true);
    }
    assert.equal(notices.length, 3);
    assert.equal((await rt.tasks.get("task_aaaaaa")).state, "candidate");
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a group reply to a source message must pass the task relation check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-group-target-"));
  const runtime = new ProxyRuntime({ platform: new Adapter(), bridge: new Bridge(), loaded: config(dir) });
  try {
    await runtime.start();
    const rt = runtime as any;
    await rt.tasks.save({ ...candidateTask(), chatId: "oc_1" });
    let checked = false;
    rt.isMessageRelatedToTask = async () => { checked = true; return false; };
    rt.intentService.classifyOwnerInstruction = async () => assert.fail("unrelated reply");
    const message = {
      ...dm("other", "owner", "另外分析明天升级"), chat: { id: "oc_1", kind: "group" }, replyToMessageId: "m-source",
    };
    assert.equal(await rt.handleTaskSupplement(message), false);
    assert.equal(checked, true);
    rt.isMessageRelatedToTask = async () => assert.fail("must reuse ingress decision");
    assert.equal(await rt.handleGroupTaskIntent(message), true);
    assert.equal((await rt.tasks.get("task_candidate")).state, "candidate");
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("DM returns to an earlier task instead of the current anchor; ambiguous or invented IDs do not bind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-return-"));
  let decision = "continue";
  let target = "task_aaaaaa";
  const runtime = new ProxyRuntime({ platform: new Adapter(), bridge: new Bridge(), loaded: config(dir),
    llm: { async complete(messages: { content: string }[]) {
      const data = JSON.parse(messages[1]!.content);
      return { text: JSON.stringify(data.candidates
        ? { decision, task_id: target, confidence: 0.96 }
        : { related: data.task === "118 规则更新", topic_switch: false, confidence: 0.94 }) };
    } } as never });
  try {
    await runtime.start();
    const rt = runtime as any;
    await rt.tasks.save({ ...candidateTask(target), title: "118 规则更新" });
    await rt.tasks.save({ ...candidateTask("task_bbbbbb"), title: "135 采集" });
    rt.ownerDmAnchor.get = () => ({ taskId: "task_bbbbbb", text: "135 采集" });
    rt.intentService.classifyOwnerInstruction = async () => ({ action: "supplement" });
    const followup = (id: string) => rt.handleTaskSupplement(dm(id, "owner", "刚才 118 那个，网卡是 DOWN"));
    assert.equal(await followup("back"), true);
    target = "task_eeeeee";
    assert.equal(await followup("invalid"), false);
    decision = "ambiguous";
    assert.equal(await followup("ambiguous"), true);
    assert.equal((await rt.tasks.get("task_aaaaaa")).supplements.length, 1);
    assert.equal((await rt.tasks.get("task_bbbbbb")).supplements?.length ?? 0, 0);
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("candidate reply with analysis intent starts analysis", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    await anyRuntime.tasks.save(candidateTask());
    await anyRuntime.taskLinks.linkMessage("p2p", "m-card", "task_candidate");
    anyRuntime.analyzeTask = async () => {};
    const reply = {
      ...dm("m2", "owner", "这个任务分析一下"),
      replyToMessageId: "m-card",
    };
    const handled = await anyRuntime.handleTaskSupplement(reply);
    assert.equal(handled, true);
    const stored = await anyRuntime.tasks.get("task_candidate");
    assert.equal(stored?.state, "analyzing");
    assert.ok(adapter.replies.some((text) => text.includes("已开始分析")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supplement during analysis is queued for rerun", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask();
    task.state = "analyzing";
    await anyRuntime.tasks.save(task);
    await anyRuntime.taskLinks.linkMessage("p2p", "m-card", "task_candidate");
    anyRuntime.analyzeTask = async () => {};
    const reply = {
      ...dm("m3", "owner", "补充：protocol_log 开关是默认关的吗？"),
      replyToMessageId: "m-card",
    };
    const handled = await anyRuntime.handleTaskSupplement(reply);
    assert.equal(handled, true);
    const stored = await anyRuntime.tasks.get("task_candidate");
    assert.ok(stored?.analysisPendingAt);
    assert.equal(adapter.replies.filter((text) => text.includes("本轮分析结束后会自动重跑")).length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("candidate card action starts analysis and skip keeps the candidate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    await anyRuntime.tasks.save(candidateTask("task_action"));
    anyRuntime.taskService.analyzeTask = async () => {};
    const action = {
      platform: "feishu",
      actionId: "a1",
      taskId: "task_action",
      action: "candidate_analyze",
      actor: { platform: "feishu", id: "owner" },
    };
    const started = await anyRuntime.onAction(action);
    assert.equal(started.ok, true);
    assert.equal((await anyRuntime.tasks.get("task_action"))?.state, "analyzing");
    const skipped = await anyRuntime.onAction({ ...action, actionId: "a2", action: "candidate_skip" });
    assert.equal(skipped.ok, true);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owner can start task analysis from a quoted group message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask("task_group");
    anyRuntime.isMessageRelatedToTask = async () => true;
    task.chatId = "oc_1";
    await anyRuntime.tasks.save(task);
    anyRuntime.taskService.analyzeTask = async () => {};
    const handled = await anyRuntime.handleGroupTaskIntent({
      platform: "feishu",
      messageId: "m-group",
      chat: { id: "oc_1", kind: "group" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "分析一下这个任务",
      replyToMessageId: "m-source",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    });
    assert.equal(handled, true);
    assert.equal((await anyRuntime.tasks.get("task_group"))?.state, "analyzing");
    assert.ok(adapter.replies.some((text) => text.includes("已开始分析")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unfinished-task card actions archive or restart a task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask("task_reminder");
    task.state = "needs_info";
    task.approvalMessageId = "m-approval";
    await anyRuntime.tasks.save(task);
    anyRuntime.taskService.analyzeTask = async () => {};
    const action = {
      platform: "feishu",
      actionId: "r1",
      taskId: "task_reminder",
      action: "task_reanalyze",
      actor: { platform: "feishu", id: "owner" },
    };
    const reanalyzed = await anyRuntime.onAction(action);
    assert.equal(reanalyzed.ok, true);
    assert.equal((await anyRuntime.tasks.get("task_reminder"))?.state, "analyzing");
    const task2 = candidateTask("task_archive");
    task2.state = "needs_info";
    await anyRuntime.tasks.save(task2);
    const archived = await anyRuntime.onAction({ ...action, actionId: "r2", taskId: "task_archive", action: "task_archive" });
    assert.equal(archived.ok, true);
    assert.ok((await anyRuntime.tasks.get("task_archive"))?.archivedAt);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("replying to a deleted task card restores it from the tombstone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask("task_restore");
    await anyRuntime.tasks.save(task);
    await anyRuntime.taskLinks.linkMessage("p2p", "m-card", task.id);
    await anyRuntime.taskLinks.linkMessage("p2p", "m-source", task.id);
    await anyRuntime.taskLinks.purgeTaskIds([task.id], "test_delete", ["m-card"]);
    assert.equal(await anyRuntime.tasks.get(task.id), undefined);
    anyRuntime.analyzeTask = async () => {};
    const handled = await anyRuntime.handleTaskSupplement({
      ...dm("m-after", "owner", "恢复这个任务，分析一下"),
      replyToMessageId: "m-card",
    });
    assert.equal(handled, true);
    const restored = await anyRuntime.tasks.get(task.id);
    assert.equal(restored?.state, "analyzing");
    assert.equal(anyRuntime.taskLinks.findByMessageAny("m-source"), task.id);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("canceled or rejected reply drafts are pruned and not resurrected by reply management", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-loop-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    const now = Date.now();
    await anyRuntime.tasks.save({
      id: "task_stale_reply",
      platform: "feishu",
      chatId: "p2p",
      messageIds: ["m-old"],
      source: "mention_me",
      requester: { platform: "feishu", id: "owner" },
      title: "已开始处理",
      excerpt: "看看网线",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "stale-reply",
      state: "rejected",
      createdAt: now,
      updatedAt: now,
    });
    anyRuntime.pending.set("task_stale_reply:reply", {
      platform: "feishu",
      taskId: "task_stale_reply",
      analysisVersion: 1,
      planHash: "h1",
      actorId: "owner",
      mode: "reply",
      chatId: "p2p",
      sourceMessageId: "m-old",
      style: "concise",
      draft: "已开始处理",
      createdAt: now,
    });
    await anyRuntime.pending.flush();
    const record = await anyRuntime.sentReplies.add({
      sourceMessageId: "m-old",
      sentMessageId: "om_recalled_reply",
      chatId: "p2p",
      text: "已开始处理",
      sourceText: "看看网线",
      sentAt: now,
      senderLabel: "owner",
    });
    await anyRuntime.sentReplies.markRecalled(record.id);
    const view = await anyRuntime.approvalService.replyManagementView(true);
    assert.equal(view.pending.length, 0);
    assert.equal(anyRuntime.pending.findForTask("task_stale_reply"), undefined);
    const second = await anyRuntime.approvalService.replyManagementView(true);
    assert.equal(second.pending.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("workspace directories are created lazily on first chat message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-lazy-workspace-"));
  try {
    const adapter = new Adapter();
    const loaded = config(dir);
    loaded.config.platforms.feishu.groups = [
      { chatId: "chat_cfg", name: "配置群", enabled: true, mode: "work" },
    ];
    (adapter as any).listGroups = async () => [
      { chatId: "chat_cfg", name: "配置群" },
      { chatId: "chat_new", name: "新群" },
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const root = join(dir, "atme-groups");
    await assert.rejects(() => stat(root));
    assert.equal((await stat(join(dir, "groups", "配置群__chat_cfg"))).isDirectory(), true);
    await runtime.ingest(dm("m1"));
    await new Promise((r) => setTimeout(r, 100));
    const dmWorkspace = join(root, "私聊__p2p");
    assert.equal((await stat(dmWorkspace)).isDirectory(), true);
    await assert.rejects(() => stat(join(root, "配置群__chat_cfg")));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-work group modes ignore non-mentions and silent groups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-groups-"));
  try {
    const adapter = new Adapter();
    const loaded = config(dir);
    loaded.config.platforms.feishu.groups = [
      { chatId: "chat_mention", name: "闲聊群", enabled: true, mode: "mention_only" },
      { chatId: "chat_silent", name: "静默群", enabled: true, mode: "silent" },
    ];
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const groupMessage = (id: string, chatId: string, text: string, mentions: IncomingMessage["mentions"] = []): IncomingMessage => ({
      platform: "feishu",
      messageId: id,
      chat: { id: chatId, kind: "group", name: chatId },
      sender: { platform: "feishu", id: "owner", displayName: "owner" },
      senderType: "user",
      text,
      mentions,
      createdAt: Date.now(),
      rawType: "text",
    });
    await runtime.ingest(groupMessage("g1", "chat_mention", "这个字段是什么意思？"));
    await runtime.ingest(groupMessage("g2", "chat_silent", "@owner 这个字段是什么意思？", [{ platform: "feishu", id: "owner" }]));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(adapter.replies.length, 0);
    assert.equal(adapter.sent.length, 0);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("owner DM mentioning a group name is bound to a task only when the LLM says it continues the task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-task-relation-"));
  try {
    const adapter = new Adapter();
    const loaded = config(dir);
    loaded.config.platforms.feishu.groups = [
      { chatId: "oc_asset", name: "产品-资产测绘", enabled: true } as never,
    ];
    let related = false;
    const relationChecks: Array<{ current?: unknown; task?: unknown }> = [];
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const user = JSON.parse(messages.find((item) => item.role === "user")?.content ?? "{}");
        if (user && typeof user === "object" && "current" in user) {
          relationChecks.push({ current: user.current, task: user.task });
        }
        return {
          text: JSON.stringify(
            related
              ? { related: true, topic_switch: false, confidence: 0.92, reason: "same task" }
              : { related: false, topic_switch: true, confidence: 0.95, reason: "new work log request" },
          ),
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded,
      llm: llm as never,
    });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask("task_asset");
    task.chatId = "oc_asset";
    task.chatName = "产品-资产测绘";
    task.title = "确认南网漏洞详细参数是否包含截图所列字段";
    task.state = "awaiting_approval";
    await anyRuntime.tasks.save(task);

    const workLog = {
      ...dm("m_worklog", "owner", "2026-12-22 工作日志\n资产测绘（asd-transform / asd-engine）\n今日重点：修复规则热重载卡死"),
    };
    const ignored = await anyRuntime.handleTaskSupplement(workLog);
    assert.equal(ignored, false);
    assert.equal((await anyRuntime.tasks.get("task_asset"))?.supplements?.length ?? 0, 0);
    assert.equal(relationChecks.length, 1);
    assert.match(String(relationChecks[0]?.task), /南网漏洞/);

    related = true;
    const followup = {
      ...dm("m_followup", "owner", "资产测绘这个任务的参数再补充一下：截图里的字段是 CVE 和端口"),
    };
    const handled = await anyRuntime.handleTaskSupplement(followup);
    assert.equal(handled, true);
    assert.equal((await anyRuntime.tasks.get("task_asset"))?.supplements?.length, 1);
    assert.equal(relationChecks.length, 2);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("replying to a bot message linked to a task still requires LLM relation in owner DM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-dm-reply-task-relation-"));
  try {
    const adapter = new Adapter();
    let related = false;
    const llm = {
      async complete(messages: Array<{ role: string; content: string }>) {
        const user = JSON.parse(messages.find((item) => item.role === "user")?.content ?? "{}");
        if (user && typeof user === "object" && "current" in user) {
          return {
            text: JSON.stringify(
              related
                ? { related: true, topic_switch: false, confidence: 0.9, reason: "same task" }
                : { related: false, topic_switch: true, confidence: 0.9, reason: "new document request" },
            ),
            model: "test",
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        }
        return {
          text: '{"action":"chat","confidence":0.2,"reason":"chat"}',
          model: "test",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded: config(dir),
      llm: llm as never,
    });
    await runtime.start();
    const anyRuntime = runtime as any;
    const task = candidateTask("task_reply_linked");
    await anyRuntime.tasks.save(task);
    await anyRuntime.taskLinks.linkMessage("p2p", "bot_ack", task.id);

    const ignored = await anyRuntime.handleTaskSupplement({
      ...dm("m_reply_new", "owner", "我是让你写到工作日志在线文档里"),
      replyToMessageId: "bot_ack",
    });
    assert.equal(ignored, false);
    assert.equal((await anyRuntime.tasks.get(task.id))?.supplements?.length ?? 0, 0);

    related = true;
    const handled = await anyRuntime.handleTaskSupplement({
      ...dm("m_reply_task", "owner", "补充这个任务的字段：CVE 和端口"),
      replyToMessageId: "bot_ack",
    });
    assert.equal(handled, true);
    assert.equal((await anyRuntime.tasks.get(task.id))?.supplements?.length, 1);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
