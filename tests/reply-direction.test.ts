import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReplyDirectionInstruction,
  isReversedMaterialRequest,
} from "../src/core/reply-service.js";

test("detects a draft that asks the requester for the screenshot they requested from owner", () => {
  const source = "@我 你说的哪个位置呀，有截图嘛，任务只有一个呀";
  const draft =
    "截图这边没有看到，无法定位到具体位置。麻烦补一张任务列表截图（包含探针与各自的任务层级），标出「站控层流量采集」这条是在哪个探针下自动冒出来的。";
  assert.equal(isReversedMaterialRequest(draft, source), true);
});

test("allows a normal owner-side request for a screenshot", () => {
  const source = "你那个配置改完了吗";
  const draft = "改完了，麻烦发一下报错截图我看看。";
  assert.equal(isReversedMaterialRequest(draft, source), false);
});

test("allows an owner-side follow-up when the requester did not ask for a screenshot", () => {
  const source = "这个报错看不懂";
  const draft = "麻烦补一张任务列表截图，我帮你定位。";
  assert.equal(isReversedMaterialRequest(draft, source), false);
});

test("group reply prompt says a member sender is not owner and we answer on owner side", () => {
  const lines = buildReplyDirectionInstruction({
    chatKind: "group",
    senderIsOwner: false,
    senderName: "程燕",
  }).join("\n");
  assert.match(lines, /程燕/);
  assert.match(lines, /不是 owner/);
  assert.match(lines, /替 owner 代答/);
  assert.match(lines, /不能反过来让对方补交/);
});

test("owner sender is acknowledged without the member framing", () => {
  const lines = buildReplyDirectionInstruction({
    chatKind: "group",
    senderIsOwner: true,
    senderName: "任元",
  }).join("\n");
  assert.match(lines, /owner 本人/);
  assert.doesNotMatch(lines, /不是 owner/);
});

test("direct chat has no group direction instruction", () => {
  assert.deepEqual(
    buildReplyDirectionInstruction({
      chatKind: "direct",
      senderIsOwner: true,
      senderName: "任元",
    }),
    [],
  );
});
