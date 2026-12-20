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

test("runtime wires question events to owner card and submits selected answer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-question-runtime-"));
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
    const sent: OutboundMessage[] = [];
    const updates: Array<{ messageId: string; message: OutboundMessage }> = [];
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
        sent.push(message);
        return { messageId: `card_${sent.length}` };
      },
      updateMessage: async (messageId: string, message: OutboundMessage) => {
        updates.push({ messageId, message });
      },
      reply: async () => ({ messageId: "r" }),
      renderApproval: () => ({ kind: "text" as const, text: "approval" }),
      renderNotification: (view: NotificationView): OutboundMessage => ({
        kind: "card",
        card: { header: { title: view.title }, view },
      }),
      verifyActor: async () => true,
    } as unknown as PlatformAdapter;
    const replies: Array<{ requestID: string; answers: string[][] }> = [];
    const bridge = {
      getClient: () => ({
        question: {
          list: async () => ({ data: [] }),
          reply: async (input: { requestID: string; answers: string[][] }) => {
            replies.push(input);
            return { data: true };
          },
          reject: async () => ({ data: true }),
        },
        event: {
          subscribe: async () => ({
            stream: (async function* () {
              yield {
                type: "question.asked",
                data: {
                  id: "q_runtime",
                  sessionID: "ses_1",
                  questions: [
                    {
                      question: "用哪个环境？",
                      header: "环境",
                      options: [{ label: "测试" }, { label: "生产" }, { label: "预发" }],
                    },
                  ],
                },
              };
              await new Promise(() => {});
            })(),
          }),
        },
      }),
    } as unknown as OpenCodeBridge;
    const runtime = new ProxyRuntime({ platform: adapter, bridge, loaded });
    (runtime as any).sessions.set("worker:reply:feishu:dm:e1", "ses_1", "/repo/demo", {
      kind: "worker",
      chatId: "chat",
    });
    await runtime.start();
    const started = Date.now();
    while (sent.length === 0 && Date.now() - started < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(sent.length, 1);
    const cardView = sent[0]?.kind === "card" ? (sent[0].card as any).view as NotificationView : undefined;
    assert.equal(cardView?.title, "OpenCode 需要你确认");
    assert.ok(cardView?.sections[0]?.actions?.some((item) => item.action === "question_option"));
    const result = await (runtime as any).onAction({
      platform: "feishu",
      actionId: "q-act",
      taskId: "q_runtime",
      action: "question_option",
      choice: "0:2",
      actor: { platform: "feishu", id: "owner" },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(replies, [
      { requestID: "q_runtime", answers: [["预发"]], directory: "/repo/demo" },
    ]);
    assert.equal(updates.at(-1)?.messageId, "card_1");
    assert.match(JSON.stringify(updates.at(-1)?.message), /问题已回答/);
    await runtime.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
