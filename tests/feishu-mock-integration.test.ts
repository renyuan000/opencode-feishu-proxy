import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FeishuAdapter, type LarkClientLike } from "../src/adapters/feishu/adapter.js";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { LoadedConfig } from "../src/core/config.js";
import type { CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

interface RecordedRequest {
  method: string;
  url: string;
  params?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

function fakeLarkClient(pages: Array<{ items: any[]; has_more: boolean; page_token?: string }> = []): {
  client: LarkClientLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  let messageSeq = 0;
  const client: LarkClientLike = {
    async request(params: Record<string, unknown>) {
      requests.push(params as unknown as RecordedRequest);
      const method = String(params.method ?? "GET");
      const url = String(params.url ?? "");
      if (url === "/open-apis/bot/v3/info") {
        return { code: 0, bot: { open_id: "bot_1", app_name: "atme" } };
      }
      if (url === "/open-apis/im/v1/messages" && method === "GET") {
        const paramsObj = (params.params ?? {}) as Record<string, unknown>;
        const token = typeof paramsObj.page_token === "string" ? paramsObj.page_token : undefined;
        const page = token ? pages[Number(token.replace(/\D/g, "")) - 1] : pages[0];
        return { code: 0, data: page ?? { items: [], has_more: false } };
      }
      if (url.includes("/reply") || (url === "/open-apis/im/v1/messages" && method === "POST")) {
        messageSeq += 1;
        return { code: 0, data: { message_id: `om_sent_${messageSeq}` } };
      }
      if (method === "PATCH" || method === "DELETE") return { code: 0 };
      if (url.includes("/reactions")) return { code: 0 };
      return { code: 0, data: {} };
    },
  };
  return { client, requests };
}

function config(stateDir: string): LoadedConfig {
  return {
    path: join(stateDir, "config.json"),
    secrets: { appSecret: "s", filterApiKey: "k" },
    config: {
      version: 1,
      app: { stateDir, logLevel: "error", logToFile: false },
      platforms: {
        feishu: {
          enabled: true,
          appId: "cli_mock",
          appSecretEnv: "X",
          domain: "feishu",
          botOpenId: "bot_1",
          me: { openId: "owner" },
          approvers: [],
          bootstrap: { claimCodeEnv: "C", allowPrivateClaim: false, maxClaimAttemptsPer10Min: 5 },
          groups: [],
          receiveAllGroupMessages: false,
          autoSyncGroups: false,
          rateLimit: { sendPerSecond: 1000, burst: 1000 },
        },
      },
      recovery: { enabled: false, onStartup: false, lookbackSeconds: 3600, maxMessages: 100, maxPlainMessagesPerGroup: 20, includeMentions: true, includeRelevantPlain: true, resumeTasks: false, resumeMaxAgeDays: 7, staleRunningMinutes: 30, nudgeHours: 0 },
      polling: { enabled: false, intervalSeconds: 180, pageSize: 50, maxPages: 20, lookbackSeconds: 3600, overlapSeconds: 60 },
      filter: { mode: "external", enabled: false, keywordPrefilter: true, apiKeyEnv: "K", model: "", maxMessagesPerBatch: 50, maxCharsPerMessage: 800, timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000 },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: { baseUrl: "http://127.0.0.1:19876", passwordEnv: "P", sessionTitlePrefix: "atme", keepSessions: true, sessionListVisible: true },
      subagents: { enabled: false, analyst: "atme-analyst", executor: "atme-executor", reviewer: "atme-reviewer", maxChildrenPerTask: 3, maxChildrenGlobal: 8, depth: 1, archiveAfterDays: 7, deleteAfterDays: 30 },
      directChat: { enabled: true, onlyOwner: true },
      context: { enabled: false, maxMessagesPerChat: 20, maxCharsPerMessage: 300, ttlDays: 7, maxChats: 100, includeInAnalysis: false, storeAnalysisSnippets: false, storeMentions: true, storeRelevantScan: true, storeOwnerDm: true, burstWindowSeconds: 15, burstWaitMs: 0, burstMaxMessages: 5, burstMaxChars: 4000, burstGrouping: false },
      memory: { enabled: false, extract: false, maxEntries: 2000, ttlDays: 90, pinnedKinds: ["task", "decision", "deadline"], injectLimit: 8, injectMaxChars: 2000, includeInAnalysis: false, autoExtractFromMentions: false, autoExtractFromAnalysis: false },
      reply: { defaultStyle: "concise", maxChars: 80, detailMaxChars: 300, detailTriggers: ["详细"], requireApprovalForMentionMe: true, acknowledgeLongTasks: false, ackDelayMs: 0, ackText: "收到" },
      cards: { deleteAfterAction: [], streaming: false },
      concurrency: { global: 8, mentionConcurrency: 4, scanConcurrency: 1, perChat: 1, maxQueue: 100, mentionTimeoutMs: 5000, scanTimeoutMs: 5000, analysisTimeoutMs: 5000, maxRetries: 0, retryDelayMs: 1 },
      repos: [],
      policy: { defaultDenyGroups: true, autoReplyOnMention: false, groupWriteBack: false, requireMergeApproval: true, allowExternalModel: false, autoAnalyzeTasks: false, maxConcurrentExecutions: 2, approvalTimeoutHours: 24, executionTimeoutMinutes: 60, maxExecutionRetries: 0 },
      budget: { maxMessagesPerRun: 500, maxTokensPerRun: 50000, maxExecutionsPerDay: 10 },
      project: { mode: "explicit", worktree: "/repo/demo", allowlist: [], recentSessions: 20, maxAgeDays: 30, cacheSeconds: 60, bindChat: false, includeRecentSessionTitles: 5 },
    },
  } as unknown as LoadedConfig;
}

class Bridge implements OpenCodeBridge {
  getClient(): any {
    return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } };
  }
  async createSession() { return "ses_1"; }
  async prompt() { return "测试回复内容"; }
  async deleteSession() {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("fetchMessage prefers sender_i18n_names over placeholder sender_name", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-feishu-name-"));
  try {
    const client: LarkClientLike = {
      async request(params: Record<string, unknown>) {
        if (String(params.url ?? "").includes("/open-apis/im/v1/messages/om_1")) {
          return {
            code: 0,
            data: {
              items: [
                {
                  message_id: "om_1",
                  chat_id: "oc_1",
                  msg_type: "text",
                  body: { content: JSON.stringify({ text: "hello" }) },
                  create_time: String(Date.now()),
                  sender: {
                    id: "ou_fc",
                    sender_type: "user",
                    sender_name: "用户912037",
                    sender_i18n_names: { zh_cn: "任元" },
                  },
                },
              ],
            },
          };
        }
        return { code: 0, data: {} };
      },
    };
    const adapter = new FeishuAdapter({
      config: config(dir).config.platforms.feishu,
      appSecret: "s",
      client,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never,
    });
    const message = await adapter.fetchMessage("om_1");
    assert.equal(message?.sender.displayName, "任元");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mock Feishu adapter receives runtime DM reply through REST payload and records it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-feishu-mock-"));
  try {
    const { client, requests } = fakeLarkClient();
    const adapter = new FeishuAdapter({
      config: config(dir).config.platforms.feishu,
      appSecret: "s",
      client,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never,
    });
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: config(dir) });
    await runtime.start();
    assert.ok(requests.some((item) => item.url === "/open-apis/bot/v3/info"));
    await runtime.ingest({
      platform: "feishu",
      messageId: "om_user_1",
      chat: { id: "p2p", kind: "direct" },
      sender: { platform: "feishu", id: "owner" },
      senderType: "user",
      text: "帮我看看",
      mentions: [],
      createdAt: Date.now(),
      rawType: "text",
    } as IncomingMessage);
    await sleep(120);
    const reply = requests.find(
      (item) => item.method === "POST" && item.url === "/open-apis/im/v1/messages/om_user_1/reply",
    );
    assert.ok(reply);
    assert.equal(reply?.data?.msg_type, "text");
    assert.equal(reply?.data?.uuid !== undefined, true);
    assert.match(String(reply?.data?.content ?? ""), /测试回复内容/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mock Feishu adapter maps list pagination, card update, recall and acknowledgement to REST", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-feishu-mock-"));
  try {
    const pages = [
      {
        items: [
          {
            message_id: "om_1",
            chat_id: "oc_chat",
            chat_type: "group",
            msg_type: "text",
            body: { content: JSON.stringify({ text: "第一条" }) },
            create_time: "1700000000000",
            sender: { id: "ou_1", sender_type: "user", name: "张三" },
          },
        ],
        has_more: true,
        page_token: "page2",
      },
      {
        items: [
          {
            message_id: "om_2",
            chat_id: "oc_chat",
            chat_type: "group",
            msg_type: "text",
            body: { content: JSON.stringify({ text: "第二条" }) },
            create_time: "1700000001000",
            sender: { id: "ou_2", sender_type: "user", name: "李四" },
          },
        ],
        has_more: false,
      },
    ];
    const { client, requests } = fakeLarkClient(pages);
    const adapter = new FeishuAdapter({
      config: config(dir).config.platforms.feishu,
      appSecret: "s",
      client,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never,
    });
    const listed = await adapter.listMessages({
      chatId: "oc_chat",
      startTime: 1699999990000,
      endTime: 1700000002000,
      pageSize: 1,
      maxPages: 1,
      maxMessages: 50,
    });
    assert.deepEqual(listed.messages.map((item) => item.messageId), ["om_1"]);
    assert.equal(listed.nextCursor, "page2");
    const second = await adapter.listMessages({
      chatId: "oc_chat",
      startTime: 1699999990000,
      endTime: 1700000002000,
      cursor: listed.nextCursor,
      pageSize: 1,
      maxPages: 5,
      maxMessages: 50,
    });
    assert.deepEqual(second.messages.map((item) => item.text), ["第二条"]);
    assert.equal(second.nextCursor, undefined);
    assert.ok(
      requests.some((item) => item.url === "/open-apis/im/v1/messages" && item.method === "GET"),
    );

    const card: OutboundMessage = { kind: "card", card: { header: { title: { tag: "plain_text", content: "标题" } }, elements: [] } };
    await adapter.updateMessage("om_card", card);
    assert.ok(
      requests.some(
        (item) =>
          item.method === "PATCH" &&
          item.url === "/open-apis/im/v1/messages/om_card" &&
          typeof item.data?.content === "string",
      ),
    );
    await adapter.recallMessage("oc_chat", "om_reply");
    assert.ok(
      requests.some(
        (item) => item.method === "DELETE" && item.url === "/open-apis/im/v1/messages/om_reply",
      ),
    );
    await adapter.acknowledge("om_user", "OK");
    assert.ok(
      requests.some(
        (item) => item.method === "POST" && item.url === "/open-apis/im/v1/messages/om_user/reactions",
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
