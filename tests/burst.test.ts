import assert from "node:assert/strict";
import test from "node:test";
import { selectBurstExtensions, selectLateFollowups } from "../src/core/burst.js";
import type { LlmClient } from "../src/core/relevance.js";
import type { IncomingMessage } from "../src/core/types.js";

function msg(id: string, text: string, at: number): IncomingMessage {
  return {
    platform: "feishu",
    messageId: id,
    chat: { id: "oc_1", kind: "group" },
    sender: { platform: "feishu", id: "u1", displayName: "Cary" },
    senderType: "user",
    text,
    mentions: [],
    createdAt: at,
    rawType: "text",
  };
}

function llm(output: string): LlmClient {
  return {
    async complete() {
      return {
        text: output,
        model: "test",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  };
}

test("selects same-matter followups only", async () => {
  const base = msg("m1", "@任元 我创建了两个表", 1000);
  const followups = [
    msg("m2", "COMMENT ON COLUMN asset_discovery_config.special_filter_enabled", 1013),
    msg("m3", "顺便问下午饭吃什么", 1020),
  ];
  const result = await selectBurstExtensions(
    llm(JSON.stringify({
      results: [
        { message_id: "m2", same_matter: true, reason: "补充同表字段" },
        { message_id: "m3", same_matter: false, reason: "换话题" },
      ],
    })),
    base,
    followups,
  );
  assert.deepEqual(result.selected.map((item) => item.messageId), ["m2"]);
  assert.deepEqual(result.rejected.map((item) => item.messageId), ["m3"]);
  assert.equal(result.usedFallback, false);
});

test("falls back to keeping messages separate when the model fails", async () => {
  const base = msg("m1", "@任元 表建好了", 1000);
  const followups = [msg("m2", "字段说明如下", 1010)];
  const failing: LlmClient = {
    async complete() {
      throw new Error("boom");
    },
  };
  const result = await selectBurstExtensions(failing, base, followups);
  assert.equal(result.usedFallback, true);
  assert.deepEqual(result.selected, []);
  assert.deepEqual(result.rejected.map((item) => item.messageId), ["m2"]);
});

test("late followups require same matter and owner relevance", async () => {
  const base = msg("m1", "@任元 平台还是 135 吗？", 1000);
  const candidates = [
    msg("m2", "对135，密码看群公告", 1010),
    msg("m3", "顺便说下我要去找张雪", 1020),
    msg("m4", "下午的会改到四点", 1030),
  ];
  const result = await selectLateFollowups(
    llm(JSON.stringify({
      results: [
        { message_id: "m2", same_matter: true, owner_related: true, merge: true, reason: "回答 owner 的问题" },
        { message_id: "m3", same_matter: true, owner_related: false, merge: false, reason: "对别人说" },
        { message_id: "m4", same_matter: false, owner_related: false, merge: false, reason: "另一个事项" },
      ],
    })),
    base,
    candidates,
    [],
    { ownerOpenId: "owner", botOpenId: "bot" },
  );
  assert.deepEqual(result.selected.map((item) => item.messageId), ["m2"]);
  assert.deepEqual(result.rejected.map((item) => item.messageId), ["m3", "m4"]);
  assert.equal(result.usedFallback, false);
});

test("late followup linking does not merge when the model fails", async () => {
  const base = msg("m1", "@任元 接口改了吗？", 1000);
  const candidates = [msg("m2", "改完了", 1010)];
  const failing: LlmClient = {
    async complete() {
      throw new Error("boom");
    },
  };
  const result = await selectLateFollowups(failing, base, candidates, []);
  assert.equal(result.usedFallback, true);
  assert.deepEqual(result.selected, []);
});
