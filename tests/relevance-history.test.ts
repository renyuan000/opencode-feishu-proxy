import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage } from "../src/core/types.js";
import { selectHistory, type HistoryMessage } from "../src/core/relevance.js";

function message(text: string): IncomingMessage {
  return {
    platform: "feishu",
    messageId: `m_${text}`,
    chat: { id: "chat", kind: "group" },
    sender: { platform: "feishu", id: "u" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: Date.now(),
    rawType: "text",
  };
}

test("history selection keeps recent messages and recalls an older matching topic", () => {
  const history: HistoryMessage[] = [
    { sender: "A", text: "这次测试要不要测报告这块", time: 1 },
    ...Array.from({ length: 9 }, (_, index) => ({
      sender: "B",
      text: `无关消息 ${index}`,
      time: index + 2,
    })),
    { sender: "C", text: "这版机先不做了", time: 20 },
  ];
  const selected = selectHistory(history, [message("那这次测试测不测报告这块")], 8, 600);
  assert.ok(selected.some((item) => item.text.includes("报告")));
  assert.equal(selected.at(-1)?.text, "这版机先不做了");
});
