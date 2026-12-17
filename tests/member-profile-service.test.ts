import assert from "node:assert/strict";
import test from "node:test";
import { MemberProfileService } from "../src/core/member-profile-service.js";

function logger(): any {
  return { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
}

function chatContext(count: number): any {
  const messages = Array.from({ length: count }, (_, index) => ({
    messageId: `m${index}`,
    at: index + 1,
    senderId: index < 5 ? "u_active" : `u_other${index}`,
    senderName: index < 5 ? "活跃成员" : undefined,
    text: `消息 ${index}`,
  }));
  return { recent: () => messages };
}

function memberProfiles(): any {
  return { forChat: () => ({ list: () => [], get: () => undefined, observe: async () => {}, update: async () => {} }) };
}

test("member profile backs off after filter and core model both fail", async () => {
  let filterCalls = 0;
  const llm = {
    complete: async () => {
      filterCalls += 1;
      throw new Error("member profile timed out");
    },
  };
  const coreLlm = {
    complete: async () => {
      throw new Error("core timed out");
    },
  };
  const svc = new MemberProfileService({
    config: { platforms: { feishu: { botOpenId: "bot" } } } as any,
    chatContext: chatContext(30),
    archives: { forChat: () => ({ recent: () => [] }) } as any,
    memberProfiles: memberProfiles() as any,
    platform: { fetchMessage: async () => undefined, fetchUserName: async () => undefined } as any,
    llm,
    coreLlm,
    logger: logger(),
  });
  svc.maybeRefresh("chat");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(filterCalls, 1);
  // second trigger within the cooldown window must be skipped entirely
  svc.maybeRefresh("chat");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(filterCalls, 1);
});
