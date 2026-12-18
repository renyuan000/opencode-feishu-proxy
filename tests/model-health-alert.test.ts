import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
      filter: { mode: "opencode", enabled: true, keywordPrefilter: false, apiKeyEnv: "K", model: "legacy", timeoutMs: 1000, minTaskConfidence: 0.7, minReviewConfidence: 0.5, profile: { name: "", role: "", keywords: [], excludeKeywords: [], projects: [], tasks: [] } },
      analysis: { mode: "main_agent", timeoutMs: 1000, model: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017" } },
      botReply: { enabled: false, allowNoReply: true, escalateWhenUnsure: true, analyzeBeforeEscalate: false, minAnswerConfidence: 0.6, decisionMentionText: "需要你确认", maxQuestionChars: 160, perSenderPerMinute: 6, perSenderConcurrent: 1, cooldownSeconds: 0, ownerBypass: true, overloadReply: "稍后", maxMessagesPerSenderPerRun: 20 },
      opencode: {
        baseUrl: "http://127.0.0.1:19876",
        passwordEnv: "P",
        sessionTitlePrefix: "atme",
        filterModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
        scanModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
        filterFallbackModels: [
          { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", enabled: true },
          { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017", enabled: true },
        ],
      },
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
      cards: {},
    },
  } as unknown as LoadedConfig;
}

class Adapter implements PlatformAdapter {
  readonly platform = "feishu";
  sent: OutboundMessage[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  capabilities(): CapabilitySet { return { realtimeMentions: true, allGroupMessages: true, groupHistory: false, directMessage: true, reply: true, interactiveCard: true, buttons: true, threads: false, attachmentsInbound: true, identityVerify: true }; }
  async healthCheck() { return { ok: true }; }
  async listMessages() { return { messages: [] }; }
  async send(_t: OutboundTarget, message: OutboundMessage) { this.sent.push(message); return { messageId: `s${this.sent.length}` }; }
  async reply() { return { messageId: "r" }; }
  renderNotification(view: NotificationView): OutboundMessage {
    return {
      kind: "text",
      text: [
        view.title,
        ...view.sections.map((section) => `${section.title}\n${section.detail ?? ""}`),
        view.footer ?? "",
      ].join("\n"),
    };
  }
  renderApproval() { return { kind: "text" as const, text: "approval" }; }
  async verifyActor() { return true; }
}

class Bridge implements OpenCodeBridge {
  getClient(): any { return { project: { list: async () => ({ data: [] }) }, experimental: { session: { list: async () => ({ data: [] }) } } }; }
  async createSession() { return "s"; }
  async prompt() { return "ok"; }
  async deleteSession() {}
}

test("repeated model failures send a quality alert with current model and recommendation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-alert-"));
  try {
    const adapter = new Adapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded: cfg(dir) });
    await runtime.start();
    const anyRuntime = runtime as any;

    anyRuntime.observeModelAttempt({ model: "opencode/deepseek-v4.1-flash-free", ok: false, durationMs: 35000, kind: "model_timeout" });
    anyRuntime.observeModelAttempt({ model: "opencode/deepseek-v4.1-flash-free", ok: false, durationMs: 35000, kind: "model_timeout" });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(adapter.sent.length, 1);
    const text = adapter.sent[0]?.kind === "text" ? adapter.sent[0].text : "";
    assert.match(text, /模型质量告警/);
    assert.match(text, /opencode\/deepseek-v4\.1-flash-free/);
    assert.match(text, /当前模型配置/);
    assert.match(text, /切换建议/);
    assert.match(text, /big-model\/deepseek-v4\.1-flash-1017/);

    const report = await anyRuntime.modelReport();
    assert.match(report, /当前模型配置/);
    assert.match(report, /模型健康（累计）/);
    assert.match(report, /建议/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model alert switch buttons update config, card and request restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-switch-"));
  try {
    const loaded = cfg(dir);
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify(
        {
          unknownTopLevel: "keep",
          analysis: { mode: "main_agent", model: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017" } },
          opencode: {
            filterModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
            filterFallbackModels: [
              { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", enabled: true },
              { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017", enabled: true },
            ],
            replyModel: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017" },
            scanModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
          },
        },
        null,
        2,
      ),
    );
    const adapter = new Adapter();
    let restarts = 0;
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded,
      restart: () => {
        restarts += 1;
      },
    });
    await runtime.start();
    const anyRuntime = runtime as any;
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const cardView = anyRuntime.notificationService.listNotificationViews()[0]?.view as NotificationView;
    assert.ok(cardView);
    const actions = cardView.sections.flatMap((section) => section.actions ?? []);
    assert.deepEqual(
      actions.map((item) => [item.action, item.model]),
      [
        ["model_switch_all", "opencode/deepseek-v4.1-flash-free"],
        ["model_switch_answer", "opencode/deepseek-v4.1-flash-free"],
        ["model_switch_filter", "opencode/deepseek-v4.1-flash-free"],
      ],
    );
    const result = await anyRuntime.onAction({
      platform: "feishu",
      actionId: "a1",
      taskId: "__notice__",
      action: "model_switch_all",
      model: "opencode/deepseek-v4.1-flash-free",
      messageId: "s1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(result.ok, true);
    const raw = JSON.parse(await readFile(configPath, "utf8")) as any;
    assert.equal(raw.unknownTopLevel, "keep");
    assert.deepEqual(raw.opencode.filterModel, {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      enabled: true,
    });
    assert.deepEqual(raw.analysis.model, {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
    });
    assert.deepEqual(raw.opencode.replyModel, {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
    });
    assert.deepEqual(raw.opencode.scanModel, {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
      enabled: true,
    });
    assert.equal(restarts, 0);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.equal(restarts, 1);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

class CardAdapter extends Adapter {
  updates: Array<{ messageId: string; message: OutboundMessage }> = [];
  recalled: string[] = [];
  async updateMessage(messageId: string, message: OutboundMessage) {
    this.updates.push({ messageId, message });
  }
  async recallMessage(_chatId: string, messageId: string) {
    this.recalled.push(messageId);
  }
  override renderNotification(view: NotificationView): OutboundMessage {
    return { kind: "card", card: { header: { title: view.title }, view } };
  }
}

test("model alert card updates in place, exposes close button, and finalizes after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-card-"));
  try {
    const loaded = cfg(dir);
    await writeFile(
      loaded.path,
      JSON.stringify(
        {
          analysis: { mode: "main_agent", model: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017" } },
          opencode: {
            filterModel: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017", enabled: true },
            filterFallbackModels: [
              { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", enabled: true },
            ],
            replyModel: { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017" },
            scanModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
          },
        },
        null,
        2,
      ),
    );
    const adapter = new CardAdapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    const anyRuntime = runtime as any;
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(adapter.sent.length, 1);
    const firstView = adapter.sent[0]?.kind === "card" ? (adapter.sent[0].card as any).view as NotificationView : undefined;
    assert.ok(firstView?.actions?.some((item) => item.action === "card_dismiss"));
    anyRuntime.modelHealthNotifiedAt.clear();
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    anyRuntime.observeModelAttempt({ model: "big-model/deepseek-v4.1-flash-1017", ok: false, durationMs: 57000, kind: "model_timeout" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.updates.at(-1)?.messageId, "s1");

    const switched = await anyRuntime.handleModelSwitchAction({
      platform: "feishu",
      actionId: "sw",
      taskId: "__notice__",
      action: "model_switch_filter",
      model: "opencode/deepseek-v4.1-flash-free",
      messageId: "s1",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(switched.ok, true);
    const switchedView = adapter.updates.at(-1)?.message as { card: { view: NotificationView } };
    assert.match(switchedView.card.view.title, /模型已切换/);
    assert.ok(switchedView.card.view.actions?.some((item) => item.action === "card_dismiss"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pending model switch card is finalized as ready after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-ready-"));
  try {
    const loaded = cfg(dir);
    await writeFile(
      join(dir, "model-switch-pending.json"),
      JSON.stringify({
        version: 1,
        pending: {
          messageId: "card_switch",
          targetKey: "opencode/deepseek-v4.1-flash-free",
          scopeLabel: "全部角色",
          changes: ["分析模型 → opencode/deepseek-v4.1-flash-free"],
          requestedAt: Date.now() - 5000,
        },
      }),
    );
    const adapter = new CardAdapter();
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const updated = adapter.updates.find((item) => item.messageId === "card_switch");
    assert.ok(updated);
    const view = (updated!.message as { card: { view: NotificationView } }).card.view;
    assert.match(view.title, /模型切换已生效/);
    assert.match(view.footer ?? "", /启动完成/);
    assert.ok(view.actions?.some((item) => item.action === "card_dismiss"));
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("model switch without changes does not restart or rewrite config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-noop-"));
  try {
    const loaded = cfg(dir);
    const configPath = loaded.path;
    await writeFile(
      configPath,
      JSON.stringify(
        {
          analysis: { mode: "main_agent", model: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" } },
          opencode: {
            filterModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
            filterFallbackModels: [
              { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", enabled: true },
              { providerID: "big-model", modelID: "deepseek-v4.1-flash-1017", enabled: true },
            ],
            replyModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
            scanModel: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free", enabled: true },
          },
        },
        null,
        2,
      ),
      { mode: 0o644 },
    );
    const adapter = new CardAdapter();
    let restarts = 0;
    const runtime = new ProxyRuntime({
      platform: adapter,
      bridge: new Bridge(),
      loaded,
      restart: () => {
        restarts += 1;
      },
    });
    await runtime.start();
    const result = await (runtime as any).handleModelSwitchAction({
      platform: "feishu",
      actionId: "noop",
      taskId: "__notice__",
      action: "model_switch_filter",
      model: "opencode/deepseek-v4.1-flash-free",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(result.ok, true);
    assert.match(result.toast ?? "", /无需切换/);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.equal(restarts, 0);
    const { stat } = await import("node:fs/promises");
    assert.equal((await stat(configPath)).mode & 0o777, 0o644);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pending model switch stays pending when post-restart card update fails once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-ready-retry-"));
  try {
    const loaded = cfg(dir);
    await writeFile(
      join(dir, "model-switch-pending.json"),
      JSON.stringify({
        version: 1,
        pending: {
          messageId: "card_switch_retry",
          targetKey: "opencode/deepseek-v4.1-flash-free",
          scopeLabel: "全部角色",
          changes: ["分析模型 → opencode/deepseek-v4.1-flash-free"],
          requestedAt: Date.now() - 5000,
        },
      }),
    );
    const adapter = new CardAdapter();
    let failing = true;
    adapter.updateMessage = async (messageId: string, message: OutboundMessage) => {
      if (failing) {
        failing = false;
        throw new Error("temporary PATCH failure");
      }
      adapter.updates.push({ messageId, message });
    };
    const runtime = new ProxyRuntime({ platform: adapter, bridge: new Bridge(), loaded });
    await runtime.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const pending = JSON.parse(
      await readFile(join(dir, "model-switch-pending.json"), "utf8"),
    ) as { pending?: { messageId?: string } };
    assert.equal(pending.pending?.messageId, "card_switch_retry");
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
