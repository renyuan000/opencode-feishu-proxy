import assert from "node:assert/strict";
import test from "node:test";
import { isFastReplyEligible } from "../src/core/fast-reply.js";

const policy = { enabled: true, maxChars: 160, minConfidence: 0.85 };

test("fast reply allows a short, high-confidence non-task question", () => {
  assert.equal(
    isFastReplyEligible({
      text: "这个字段是什么意思？",
      confidence: 0.9,
      actionability: "question",
      policy,
    }),
    true,
  );
});

test("fast reply refuses commitments and tasks", () => {
  assert.equal(
    isFastReplyEligible({
      text: "我明天下午上线，可以吗？",
      confidence: 0.95,
      actionability: "question",
      policy,
    }),
    false,
  );
  assert.equal(
    isFastReplyEligible({
      text: "这个字段是什么意思？",
      confidence: 0.95,
      actionability: "task",
      policy,
    }),
    false,
  );
});

test("fast reply only applies to direct questions", () => {
  assert.equal(
    isFastReplyEligible({
      text: "这个字段是什么意思？",
      confidence: 0.99,
      actionability: "fyi",
      policy,
    }),
    false,
  );
});

test("fast reply is opt-in", () => {
  assert.equal(
    isFastReplyEligible({
      text: "这个字段是什么意思？",
      confidence: 0.99,
      actionability: "question",
      policy: { ...policy, enabled: false },
    }),
    false,
  );
});
