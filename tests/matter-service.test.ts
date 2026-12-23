import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MatterService } from "../src/core/matter-service.js";
import { OwnerDigestService } from "../src/core/owner-digest-service.js";
import { segmentContextThreads } from "../src/core/thread-segmenter.js";
import type { IncomingMessage, Classification } from "../src/core/types.js";

function message(id: string, text: string, at: number): IncomingMessage {
  return { messageId: id, text, createdAt: at, chat: { id: "group", kind: "group" },
    sender: { platform: "feishu", id: "sender" }, senderType: "user", platform: "feishu", rawType: "text", mentions: [] };
}

test("expiry suppresses only evidence-backed decisions; unrelated IDs and model failures keep escalation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-due-"));
  try {
    let fail = false;
    const llm = { async complete() {
      if (fail) throw new Error("offline");
      return { text: JSON.stringify({ reviews: ["a", "b"].map((id) => ({ id, decision: "dismiss",
        evidence_id: "resolved", confidence: 0.98, reason: "已解决" })) }) };
    } } as never;
    const store = new MatterService((chat) => join(dir, `${chat}.json`), llm);
    const a = message("a", "页面显示", 10);
    const b = message("b", "规则更新", 11);
    const item = (messageId: string): Classification => ({ messageId, relevant: true, actionability: "fyi",
      confidence: 0.7, ownerUncertain: true, keywordHit: false, reason: "待确认" });
    await store.observe("group", [{ messages: [a, message("resolved", "前端已修复", 20)] }, { messages: [b] }]);
    assert.deepEqual(await store.candidates("another"), []);
    const notices: string[] = [];
    const digest = new OwnerDigestService({ platform: {} as never, ownerOpenId: () => "owner",
      reviewDue: (messages, items) => store.reviewDue(messages, items),
      groupLabel: async () => "group", resolveSenderLabel: async () => "sender", rememberAttention: async () => "id",
      sendToOwner: async (text) => { notices.push(text); return true; } });
    await digest.send([a, b], [item("a"), item("b")]);
    const pending = (digest as any).pendingUncertain.get("group");
    pending.since = pending.sinceById.a = pending.sinceById.b = Date.now() - 16 * 60_000;
    assert.equal(await digest.flushPending(), 1);
    assert.match(notices[0]!, /规则更新/);
    assert.doesNotMatch(notices[0]!, /页面显示/);
    await store.invalidate("group", "resolved");
    assert.equal((await store.reviewDue([a], [item("a")]))[0]?.relevant, true);
    fail = true;
    assert.deepEqual(await store.reviewDue([b], [item("b")]), [item("b")]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("segmenter rejects invented task IDs and weak matter matches", async () => {
  const result = await segmentContextThreads({ async complete() {
    return { text: JSON.stringify({ threads: [
      { message_ids: ["a"], prior_id: "existing", same_task_id: "outside", relation_confidence: 1 },
      { message_ids: ["b"], prior_id: "existing", same_task_id: "task", relation_confidence: 0.4 },
    ] }) };
  } } as never, { messages: [message("a", "A", 10), message("b", "B", 20)],
    matters: [{ id: "existing", title: "old", evidence: [], updatedAt: 1, tasks: [{ id: "task", title: "T" }] }] });
  assert.equal(result.threads[0]?.priorId, "existing");
  assert.equal(result.threads[0]?.sameTaskId, undefined);
  assert.equal(result.threads[1]?.priorId, undefined);
  assert.equal(result.threads[1]?.sameTaskId, undefined);
});
