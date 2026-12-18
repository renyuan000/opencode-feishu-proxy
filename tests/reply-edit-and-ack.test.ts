import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AppConfig, LoadedConfig } from "../src/core/config.js";
import { isAcknowledgementOnly } from "../src/core/reply-style.js";
import { parseCardAction, renderApprovalCard } from "../src/adapters/feishu/cards.js";
import { MeMentionFlow } from "../src/core/me-mention-flow.js";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type {
  ApprovalView,
  CapabilitySet,
  IncomingMessage,
  NotificationView,
  OutboundMessage,
  OutboundTarget,
  PlatformAction,
  PlatformActionResult,
} from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

test("acknowledgement-only detection skips ack messages but not questions", () => {
  assert.equal(isAcknowledgementOnly("@任元 哦哦, 我懂你意思了,"), true);
  assert.equal(isAcknowledgementOnly("好的，谢谢"), true);
  assert.equal(isAcknowledgementOnly("收到"), true);
  assert.equal(isAcknowledgementOnly("@任元 这个怎么改？"), false);
  assert.equal(isAcknowledgementOnly("我懂你意思了，那下一步呢"), false);
  assert.equal(isAcknowledgementOnly("好的，帮我改一下"), false);
});

test("acknowledgement mention is skipped without creating a reply task", async () => {
  let replied = 0;
  let approvalSent = 0;
  const flow = new MeMentionFlow({
    config: { filter: { minTaskConfidence: 0.6 } } as unknown as AppConfig,
    logger: { info() {}, warn() {}, error() {}, child() { return this; } } as any,
    intentService: { classifyOne: async () => ({ actionability: "question", confidence: 0.99 }) } as any,
    replyService: {
      shouldReplyToMention: async () => ({ reply: true, reason: "classified" }),
      createReplyTask: async () => ({}),
      sendReplyApproval: async () => {
        approvalSent += 1;
      },
    } as any,
    taskService: {} as any,
    tasks: {} as any,
    audit: { append: async () => undefined } as any,
    prepare: async (current: IncomingMessage) => ({ enriched: current, burst: [] }),
    markProcessed: async () => {},
    safeReply: async () => {
      replied += 1;
      return true;
    },
    sendToApprover: async () => true,
  } as any);
  await flow.handle(
    {
      platform: "feishu",
      messageId: "m-ack",
      chat: { id: "chat", kind: "group", name: "产品群" },
      sender: { platform: "feishu", id: "u1", displayName: "cary" },
      senderType: "user",
      text: "@任元 哦哦, 我懂你意思了,",
      mentions: [{ platform: "feishu", id: "owner", displayName: "任元" }],
      createdAt: Date.now(),
      rawType: "text",
    },
    new AbortController().signal,
  );
  assert.equal(replied, 0);
  assert.equal(approvalSent, 0);
});

test("reply approval card includes an inline edit form", () => {
  const view: ApprovalView = {
    taskId: "task_edit",
    planHash: "h1",
    mode: "reply",
    title: "将用极简格式代答",
    summary: "cary：这个端口是什么",
    draft: "旧的代答内容",
    repo: "—",
    baseBranch: "—",
    targetBranch: "—",
    commands: [],
    risks: [],
    acceptanceCriteria: [],
    openQuestions: [],
  };
  const out = renderApprovalCard(view);
  const card = (out as { card: any }).card;
  const form = card.elements.find((element: any) => element.tag === "form");
  assert.ok(form, "form element expected");
  const input = form.elements.find((element: any) => element.tag === "input");
  const button = form.elements.find((element: any) => element.tag === "button");
  assert.equal(input?.name, "draft");
  assert.equal(input?.default_value, "旧的代答内容");
  assert.equal(button?.value?.a, "reply_edit_save");
  assert.equal(button?.action_type, "form_submit");
});

test("parseCardAction reads form_value from form submit", () => {
  const action = parseCardAction({
    event: {
      context: { open_message_id: "msg1", open_chat_id: "chat1" },
      operator: { open_id: "owner" },
      action: {
        value: { a: "reply_edit_save", t: "task_edit", h: "h1" },
        form_value: { draft: "新的代答内容" },
      },
    },
  });
  assert.ok(action);
  assert.equal(action?.action, "reply_edit_save");
  assert.equal(action?.formValue?.draft, "新的代答内容");
});

function cfg(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: { feishu: { enabled: true, appId: "cli", appSecretEnv: "X", domain: "feishu", botOpenId: "bot", me: { openId: "owner" }, approvers: [], bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 }, groups: [{ chatId: "chat", name: "产品群", enabled: true }], receiveAllGroupMessages: false, rateLimit: { sendPerSecond: 1000, burst: 1000 } } },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 24 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme" },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: false, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: false, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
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
  sent: OutboundMessage[] = [];
  handlers?: Parameters<PlatformAdapter["start"]>[0];
  async start(handlers?: Parameters<PlatformAdapter["start"]>[0]) { this.handlers = handlers; }
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet { return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }; }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) { this.sent.push(message); return { messageId: `s${this.sent.length}` }; }
  async reply() { return { messageId: "r" }; }
  renderApproval(view: ApprovalView): OutboundMessage {
    return { kind: "card", card: { title: view.title, draft: view.draft, planHash: view.planHash } };
  }
  async act(action: PlatformAction): Promise<PlatformActionResult> { return this.handlers!.onAction(action); }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any { return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } }; }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

test("reply_edit_save updates pending draft and returns re-rendered card", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-reply-edit-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;
    anyRuntime.pending.set("task_edit:reply", {
      platform: "feishu",
      taskId: "task_edit",
      mode: "reply",
      planHash: "h-old",
      analysisVersion: 1,
      actorId: "u1",
      chatId: "chat",
      messageId: "s-old",
      sourceMessageId: "m1",
      style: "concise",
      draft: "旧草稿",
      view: {
        taskId: "task_edit",
        planHash: "h-old",
        mode: "reply",
        title: "将用极简格式代答",
        summary: "cary：这个端口是什么",
        draft: "旧草稿",
        repo: "—",
        baseBranch: "—",
        targetBranch: "—",
        commands: [],
        risks: [],
        acceptanceCriteria: [],
        openQuestions: [],
      },
      createdAt: Date.now(),
    });
    await anyRuntime.pending.flush();

    const result = await adapter.act({
      platform: "feishu",
      actionId: "edit1",
      taskId: "task_edit",
      action: "reply_edit_save",
      chatId: "dm",
      messageId: "s-old",
      formValue: { draft: "新的代答内容" },
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(result.ok, true);
    const updated = anyRuntime.pending.get("task_edit:reply");
    assert.equal(updated.draft, "新的代答内容");
    assert.notEqual(updated.planHash, "h-old");
    const card = result.card as { draft?: string; planHash?: string };
    assert.equal(card?.draft, "新的代答内容");
    assert.equal(card?.planHash, updated.planHash);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
