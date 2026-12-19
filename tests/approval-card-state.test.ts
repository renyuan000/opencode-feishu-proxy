import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCardAction,
  renderApprovalCard,
  renderCancelConfirmCard,
  renderNotificationCard,
  renderReplyManagementCard,
} from "../src/adapters/feishu/adapter.js";
import type { ApprovalView } from "../src/core/types.js";

function view(overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    taskId: "task_1",
    planHash: "abc123",
    mode: "reply",
    title: "将用极简格式代答",
    summary: "李四：支付灰度什么时候上",
    draft: "今天先放 5%",
    repo: "—",
    baseBranch: "—",
    targetBranch: "—",
    commands: [],
    risks: [],
    acceptanceCriteria: [],
    openQuestions: [],
    ...overrides,
  };
}

function buttons(card: any): any[] {
  const action = card.elements.find((element: any) => element.tag === "action");
  return action?.actions ?? [];
}

test("unresolved card has enabled buttons", () => {
  const out = renderApprovalCard(view());
  assert.equal(out.kind, "card");
  assert.equal((out as { card: any }).card.config.update_multi, true);
  const actions = buttons((out as { card: unknown }).card);
  assert.equal(actions.length, 4);
  for (const button of actions) {
    assert.notEqual(button.disabled, true);
  }
});

test("reply approval card includes source link and time", () => {
  const out = renderApprovalCard(
    view({
      sourceTime: "2026-12-04 21:02",
      sourceLink: {
        label: "打开原消息",
        url: "https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=2",
      },
    }),
  );
  const card = (out as { card: any }).card;
  const text = card.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(text, /原消息时间.*2026-12-04 21:02/);
  assert.match(text, /打开原消息/);
  assert.match(text, /openChatId=oc_1/);
});

test("ignored reply approval is labeled as ignored", () => {
  const out = renderApprovalCard(view({ resolution: "rejected" }));
  const card = (out as { card: any }).card;
  const text = card.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(text, /已忽略/);
  assert.doesNotMatch(text, /已拒绝/);
});

test("develop card also exposes reply management", () => {
  const out = renderApprovalCard(view({ mode: "develop" }));
  const card = (out as { card: any }).card;
  const actions = buttons(card);
  assert.equal(actions.at(-1)?.value?.a, "reply_manage");
});

test("reply management card shows recallable reply data", () => {
  const out = renderReplyManagementCard({
    pending: [
      {
        taskId: "task_1",
        planHash: "h1",
        chatLabel: "产品群",
        senderLabel: "李四",
        draft: "草稿",
        excerpt: "原消息",
        createdAt: Date.now(),
      },
      {
        taskId: "task_2",
        planHash: "h2",
        chatLabel: "资产群",
        senderLabel: "ou_test",
        draft: "第二份草稿",
        excerpt: "第二条原消息",
        createdAt: Date.now(),
      },
    ],
    sent: [
      {
        id: "sent_1",
        chatLabel: "产品群",
        senderLabel: "李四",
        text: "今天先放 5%",
        sourceText: "灰度什么时候上",
        sentAt: Date.now(),
        status: "sent",
      },
    ],
  });
  assert.equal(out.kind, "card");
  const text = JSON.stringify((out as { card: unknown }).card);
  assert.match(text, /产品群/);
  assert.match(text, /待处理回复 · 2 个群/);
  assert.match(text, /未知成员/);
  assert.doesNotMatch(text, /ou_test/);
  assert.match(text, /今天先放 5%/);
  assert.match(text, /撤回此回复/);
  assert.match(text, /recall_reply/);
  assert.match(text, /返回审批/);
});

test("cancel confirmation can return to approval", () => {
  const out = renderCancelConfirmCard({
    taskId: "task_1",
    planHash: "h1",
    draft: "旧草稿",
  });
  const text = JSON.stringify((out as { card: unknown }).card);
  assert.match(text, /cancel_pending_confirm/);
  assert.match(text, /restore_approval/);
  assert.match(text, /旧草稿/);
});

test("resolved card disables buttons and shows the result", () => {
  const out = renderApprovalCard(view({ resolution: "approved" }));
  const card = (out as { card: any }).card;
  const actions = buttons(card);
  for (const button of actions.slice(0, 3)) {
    assert.equal(button.disabled, true);
    assert.deepEqual(button.value, {});
  }
  assert.equal(actions[3]?.value?.a, "reply_manage");
  const text = card.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(text, /处理结果/);
  assert.match(text, /已批准/);
  assert.match(card.header.title.content, /已经代答/);
});

test("interactive cards use shared updates", () => {
  const notification = renderNotificationCard({
    title: "通知",
    sections: [{ title: "任务", detail: "内容" }],
  });
  assert.equal((notification as { card: any }).card.config.update_multi, true);

  const management = renderReplyManagementCard({ pending: [], sent: [] });
  assert.equal((management as { card: any }).card.config.update_multi, true);

  const cancel = renderCancelConfirmCard({ taskId: "task_1", planHash: "h1" });
  assert.equal((cancel as { card: any }).card.config.update_multi, true);
});

test("parses flattened and nested card callback payloads", () => {
  const value = { a: "approve", t: "task_1", h: "h1" };
  const flattened = parseCardAction({
    event_id: "evt_1",
    operator: { open_id: "ou_1" },
    action: { value },
    context: { open_message_id: "om_1", open_chat_id: "oc_1" },
  });
  assert.equal(flattened?.taskId, "task_1");
  assert.equal(flattened?.messageId, "om_1");
  assert.equal(flattened?.chatId, "oc_1");

  const nested = parseCardAction({
    header: { event_id: "evt_2" },
    event: {
      operator: { open_id: "ou_1" },
      action: { value },
      context: { open_message_id: "om_2", open_chat_id: "oc_2" },
    },
  });
  assert.equal(nested?.taskId, "task_1");
  assert.equal(nested?.messageId, "om_2");
  assert.equal(nested?.chatId, "oc_2");
});

test("reply approval shows the full draft and disables approve when empty", () => {
  const card = (renderApprovalCard(view()) as { card: any }).card;
  const text = card.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(text, /代答内容/);
  assert.match(text, /今天先放 5%/);

  const empty = (renderApprovalCard(view({ draft: "" })) as { card: any }).card;
  const emptyText = empty.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(emptyText, /草稿生成失败/);
  assert.equal(buttons(empty)[0]?.disabled, true);
});

test("approved reply card exposes undo and done actions", () => {
  const card = (renderApprovalCard(
    view({ resolution: "approved", replyId: "sent_1" }),
  ) as { card: any }).card;
  assert.equal(card.header.title.content, "已经代答");
  const actions = buttons(card);
  assert.deepEqual(
    actions.map((item: any) => [item.text.content, item.value?.a]),
    [
      ["撤销", "reply_undo"],
      ["完成", "reply_done"],
    ],
  );
});

test("analyzing reply card shows progress and no action buttons", () => {
  const card = (renderApprovalCard(
    view({ analyzing: true, progressText: "正在整理上下文。", draft: undefined }),
  ) as { card: any }).card;
  assert.match(card.header.title.content, /正在分析/);
  const text = card.elements
    .filter((element: any) => element.tag === "div")
    .map((element: any) => element.text.content)
    .join("\n");
  assert.match(text, /状态.*正在分析中/);
  assert.match(text, /正在整理上下文/);
  assert.equal(buttons(card).length, 0);
});

test("reused approval card highlights new message", () => {
  const card = (renderApprovalCard(view({ updated: true })) as { card: any }).card;
  assert.match(card.header.title.content, /有新消息/);
  assert.equal(card.header.template, "orange");
});

test("reply management card renders success notice at top", () => {
  const out = renderReplyManagementCard({
    pending: [],
    sent: [],
    notice: { text: "已撤回此回复，草稿已放回待审批（3 秒后消失）", tone: "success" },
  });
  const card = (out as { card: any }).card;
  const firstDiv = card.elements.find((element: any) => element.tag === "div");
  assert.match(firstDiv.text.content, /已撤回此回复/);
  assert.match(firstDiv.text.content, /green/);
});

test("notification card carries model switch action value and parses it", () => {
  const out = renderNotificationCard({
    title: "模型质量告警",
    sections: [
      {
        title: "切换建议",
        actions: [
          {
            label: "全部切到 Free",
            action: "model_switch_all",
            taskId: "__notice__",
            model: "opencode/deepseek-v4.1-flash-free",
            type: "primary",
          },
        ],
      },
    ],
  });
  const card = (out as { card: any }).card;
  const action = card.elements.find((element: any) => element.tag === "action");
  assert.equal(action.actions[0].value.a, "model_switch_all");
  assert.equal(action.actions[0].value.m, "opencode/deepseek-v4.1-flash-free");
  const parsed = parseCardAction({
    event: {
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
      operator: { open_id: "owner" },
      action: { value: action.actions[0].value },
    },
  });
  assert.equal(parsed?.action, "model_switch_all");
  assert.equal(parsed?.model, "opencode/deepseek-v4.1-flash-free");
});
