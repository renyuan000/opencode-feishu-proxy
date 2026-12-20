import assert from "node:assert/strict";
import test from "node:test";
import { FlowCard } from "../src/core/flow-card.js";
import type { NotificationView } from "../src/core/types.js";
import type { Logger } from "../src/core/logger.js";

function logger(): Logger {
  const value = {
    info() {},
    warn() {},
    error() {},
    debug() {},
    child() {
      return value;
    },
  };
  return value as unknown as Logger;
}

test("flow card clips streaming preview and expands full process in place", async () => {
  const sent: NotificationView[] = [];
  const updates: NotificationView[] = [];
  let release: (() => void) | undefined;
  const sentReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  let captured = "";
  const card = new FlowCard({
    logger: logger(),
    intervalMs: 200,
    previewChars: 80,
    maxChars: 500,
    viewFor: ({ text, finalText, state, expanded, permissions }) => ({
      title: state === "done" ? "回复" : state === "waiting" ? "等待授权" : "正在处理",
      sections: [
        ...permissions.map((item) => ({
          title: `授权 ${item.permission}`,
          detail: item.requestId,
          actions: [{ label: "允许", action: "permission_allow", taskId: item.requestId }],
        })),
        ...(state === "done" ? [{ title: "回答", body: finalText ?? text }] : []),
        { title: expanded ? "过程（已展开）" : "过程", body: text },
      ],
      actions: [{ label: expanded ? "收起过程" : "查看过程", action: "flow_toggle_process", taskId: "flow_1" }],
    }),
    transport: {
      send: async (view) => {
        sent.push(view);
        release?.();
        return { ok: true, messageId: "card_1" };
      },
      update: async (_id, view) => {
        updates.push(view);
      },
    },
  });
  const long = "开头说明" + "甲".repeat(400) + "结尾";
  card.push(long);
  await sentReady;
  await card.flushNow();
  assert.equal(sent.length, 1);
  const compact = sent[0]!;
  captured = JSON.stringify(compact);
  assert.ok(captured.length < long.length + 300);
  assert.match(captured, /前略/);
  assert.equal(await card.toggleExpanded(), true);
  const expanded = updates.at(-1)!;
  assert.match(JSON.stringify(expanded), /过程（已展开）/);
  assert.match(JSON.stringify(expanded), /开头说明/);
  card.setPermissions([{ requestId: "perm_1", permission: "bash", patterns: ["*"] }]);
  await card.flushNow();
  const waiting = updates.at(-1)!;
  assert.equal(waiting.title, "等待授权");
  assert.match(JSON.stringify(waiting), /授权 bash/);
  const done = await card.finalize("最终回答");
  assert.equal(done.result, "card");
  assert.equal(updates.at(-1)!.title, "回复");
  assert.match(JSON.stringify(updates.at(-1)), /最终回答/);
});

test("caveman mode shows a compact tail preview while streaming", async () => {
  const sent: NotificationView[] = [];
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const card = new FlowCard({
    logger: logger(),
    intervalMs: 200,
    previewChars: 400,
    maxChars: 3500,
    caveman: true,
    viewFor: ({ text }) => ({ title: "正在处理", sections: [{ title: "过程", body: text }] }),
    transport: {
      send: async (view) => {
        sent.push(view);
        release?.();
        return { ok: true, messageId: "c1" };
      },
      update: async () => {},
    },
  });
  card.push("```ts\nconst secret = 1;\n```\n" + "甲".repeat(500) + "最新进度");
  await ready;
  await card.flushNow();
  const body = sent[0]?.sections[0]?.body ?? "";
  assert.ok(body.length <= 121);
  assert.match(body, /最新进度/);
  assert.ok(!body.includes("```"));
  assert.ok(!body.includes("secret"));
  card.push("```ts\nconst secret = 1;\n```\n" + "甲".repeat(500) + "最新进度2");
  await card.flushNow();
});

test("done flow card keeps process content and toggle action", async () => {
  const updates: NotificationView[] = [];
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const card = new FlowCard({
    logger: logger(),
    intervalMs: 200,
    previewChars: 80,
    maxChars: 2000,
    caveman: true,
    viewFor: ({ text, finalText, state, expanded }) => ({
      title: state === "done" ? "回复" : "正在处理",
      sections: [
        ...(state === "done" ? [{ title: "回答", body: finalText ?? "" }] : []),
        {
          title: expanded ? "过程（已展开）" : "过程",
          body: text,
          actions: [{ label: expanded ? "收起过程" : "查看过程", action: "flow_toggle_process", taskId: "f1" }],
        },
      ],
    }),
    transport: {
      send: async () => { release?.(); return { ok: true, messageId: "c1" }; },
      update: async (_id, view) => { updates.push(view); },
    },
  });
  card.push("全过程内容".repeat(20));
  await ready;
  await card.flushNow();
  const done = await card.finalize("最终回答");
  assert.equal(done.result, "card");
  const last = updates.at(-1)!;
  assert.match(JSON.stringify(last), /最终回答/);
  assert.match(JSON.stringify(last), /查看过程/);
  await card.toggleExpanded();
  assert.match(JSON.stringify(updates.at(-1)), /收起过程/);
});
