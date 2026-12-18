import assert from "node:assert/strict";
import test from "node:test";
import { RollingContextService } from "../src/core/rolling-context-service.js";

function logger(): any {
  return { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
}

function archives(count: number): any {
  const messages = Array.from({ length: count }, (_, index) => ({
    messageId: `m${index}`,
    at: index + 1,
    senderName: `u${index}`,
    senderId: `u${index}`,
    text: `消息 ${index}`,
  }));
  return {
    forChat: () => ({ recent: () => messages }),
  };
}

function store(hasCurrent = false): any {
  let current: any = undefined;
  const records: any[] = [];
  return {
    forChat: () => ({
      get: () => current,
      set: async (value: any) => { records.push(value); current = value; },
    }),
    records,
  };
}

test("rolling context backs off for 5 minutes after a model failure", async () => {
  let calls = 0;
  const llm = {
    complete: async () => {
      calls += 1;
      throw new Error("rolling context timed out");
    },
  };
  const service = new RollingContextService({
    archives: archives(25),
    store: store(),
    llm,
    audit: { append: async () => {} } as any,
    logger: logger(),
  });
  await assert.rejects(service.refresh("chat"));
  assert.equal(calls, 1);
  // second refresh within cooldown should skip the model call entirely
  await service.refresh("chat");
  assert.equal(calls, 1);
});

test("rolling context retries after cooldown elapses", async () => {
  let calls = 0;
  const llm = {
    complete: async () => {
      calls += 1;
      if (calls === 1) throw new Error("rolling context timed out");
      return { text: '{"summary":"正常摘要","decisions":[],"open_items":[]}', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, model: "t" };
    },
  };
  const service = new RollingContextService({
    archives: archives(25),
    store: store(),
    llm,
    audit: { append: async () => {} } as any,
    logger: logger(),
  });
  await assert.rejects(service.refresh("chat"));
  // Force cooldown expiration by mutating the internal map via a private accessor.
  (service as any).failedUntil.set("chat", 0);
  await service.refresh("chat");
  assert.equal(calls, 2);
});

test("rolling context retries malformed JSON with a strict repair prompt", async () => {
  const prompts: string[] = [];
  let calls = 0;
  const llm = {
    complete: async (messages: Array<{ content: string }>) => {
      calls += 1;
      prompts.push(messages.map((item) => item.content).join("\n"));
      return {
        text:
          calls === 1
            ? '{"summary": "坏掉的输出"'
            : '{"summary":"正常摘要","decisions":["d1"],"open_items":[]}',
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        model: "t",
      };
    },
  };
  const data = store();
  const service = new RollingContextService({
    archives: archives(25),
    store: data,
    llm,
    audit: { append: async () => {} } as any,
    logger: logger(),
  });
  await service.refresh("chat");
  assert.equal(calls, 2);
  assert.match(prompts[1] ?? "", /不是合法 JSON/);
  assert.match(prompts[1] ?? "", /坏掉的输出/);
  assert.equal(data.records[0]?.summary, "正常摘要");
});
