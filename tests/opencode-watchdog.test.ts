import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/core/config.js";
import { ProxyRuntime } from "../src/core/runtime.js";
import type { PlatformAdapter } from "../src/core/ports.js";
import type { CapabilitySet, NotificationView, OutboundMessage, OutboundTarget } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

test("watchdog notifies on OpenCode health failure/recovery and auto-recovers orphaned busy sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-watchdog-"));
  try {
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        app: { stateDir: dir, logLevel: "error", logToFile: false },
        platforms: {
          feishu: {
            enabled: true,
            appId: "cli",
            appSecret: "s",
            me: { openId: "owner" },
            approvers: [{ openId: "owner" }],
            groups: [],
          },
        },
        polling: { enabled: false },
        recovery: { enabled: false, onStartup: false },
        analysis: { mode: "main_agent", timeoutMs: 5000 },
        concurrency: { mentionTimeoutMs: 1000, scanTimeoutMs: 1000, analysisTimeoutMs: 5000 },
        project: { mode: "explicit", worktree: "/repo/demo" },
        directChat: { enabled: false, onlyOwner: true },
      }),
    );
    const loaded = await loadConfig({ path: configPath, env: {} as NodeJS.ProcessEnv });
    const sent: NotificationView[] = [];
    const adapter = {
      platform: "feishu",
      capabilities: () => ({
        realtimeMentions: true,
        allGroupMessages: true,
        groupHistory: false,
        directMessage: true,
        reply: true,
        interactiveCard: true,
        buttons: true,
        threads: false,
        attachmentsInbound: true,
        identityVerify: true,
      }) as CapabilitySet,
      start: async () => {},
      stop: async () => {},
      healthCheck: async () => ({ ok: true }),
      listMessages: async () => ({ messages: [] }),
      send: async (_t: OutboundTarget, message: OutboundMessage) => {
        if (message.kind === "card") {
          const view = (message.card as { view?: NotificationView })?.view;
          if (view) sent.push(view);
        }
        return { messageId: `card_${sent.length}` };
      },
      updateMessage: async () => {},
      reply: async () => ({ messageId: "r" }),
      renderApproval: () => ({ kind: "text" as const, text: "approval" }),
      renderNotification: (view: NotificationView): OutboundMessage => ({
        kind: "card",
        card: { header: { title: view.title }, view },
      }),
      verifyActor: async () => true,
    } as unknown as PlatformAdapter;
    let healthOk = false;
    let statuses: Record<string, "idle" | "busy" | "retry" | "unknown"> = {};
    let active: Array<{ sessionId: string; startedAt: number }> = [];
    const aborted: string[] = [];
    const archived: string[] = [];
    const bridge = {
      healthCheck: async () => ({ ok: healthOk, detail: healthOk ? "ok" : "connection refused" }),
      sessionStatuses: async () => statuses,
      activePrompts: () => active,
      abort: async (sessionId: string) => {
        aborted.push(sessionId);
      },
      archiveSession: async (sessionId: string) => {
        archived.push(sessionId);
      },
      getClient: () => ({
        permission: { list: async () => ({ data: [] }), reply: async () => ({ data: true }) },
        question: { list: async () => ({ data: [] }), reply: async () => ({ data: true }) },
        event: {
          subscribe: async () => ({
            stream: (async function* () {})(),
          }),
        },
      }),
    } as unknown as OpenCodeBridge;
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    await runtime.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const anyRuntime = runtime as any;

    // health failure notification
    anyRuntime.opencodeHealthDownSince = Date.now() - 120_000;
    await anyRuntime.sweepOpenCodeWatchdog();
    assert.ok(sent.some((view) => view.title === "OpenCode 服务异常"));
    // recovery notification
    healthOk = true;
    await anyRuntime.sweepOpenCodeWatchdog();
    assert.ok(sent.some((view) => view.title === "OpenCode 服务已恢复"));

    // orphaned busy persistent session is aborted and reset
    anyRuntime.sessions.set("worker:reply:feishu:dm:e1", "ses_stuck", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    anyRuntime.sessions.set("worker:reply:feishu:dm:e1:active", "ses_active", "/repo", {
      kind: "worker",
      chatId: "chat",
    });
    statuses = { ses_stuck: "busy", ses_active: "busy" };
    active = [{ sessionId: "ses_active", startedAt: Date.now() }];
    anyRuntime.opencodeStuckSince.set("ses_stuck", Date.now() - 120_000);
    anyRuntime.opencodeStuckSince.set("ses_active", Date.now() - 120_000);
    await anyRuntime.sweepOpenCodeWatchdog();
    assert.deepEqual(aborted, ["ses_stuck"]);
    assert.deepEqual(archived, []);
    assert.equal(
      anyRuntime.sessions.list().some(([, record]: any) => record.sessionId === "ses_stuck"),
      true,
    );
    assert.ok(sent.some((view) => view.title === "OpenCode 会话卡住，已自动恢复"));
    assert.ok(
      sent.some((view) =>
        JSON.stringify(view).includes("继续复用同一会话"),
      ),
    );
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
