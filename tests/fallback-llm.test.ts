import assert from "node:assert/strict";
import test from "node:test";
import { FallbackLlmClient } from "../src/core/fallback-llm.js";
import type { LlmClient } from "../src/core/relevance.js";

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return logger;
  },
};

const completion = {
  text: "ok",
  model: "fallback",
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
};

test("falls back after the primary fails and skips it during cooldown", async () => {
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const primary: LlmClient = {
    async complete() {
      primaryCalls += 1;
      throw new Error("primary timed out");
    },
  };
  const fallback: LlmClient = {
    async complete() {
      fallbackCalls += 1;
      return completion;
    },
  };
  const client = new FallbackLlmClient({
    primary,
    fallback,
    logger: logger as never,
    blockAfter: 2,
    cooldownMs: 60_000,
  });

  assert.equal((await client.complete([])).text, "ok");
  assert.equal((await client.complete([])).text, "ok");
  assert.equal((await client.complete([])).text, "ok");
  assert.equal(primaryCalls, 2);
  assert.equal(fallbackCalls, 3);
});

test("primary timeout aborts the in-flight request before falling back", async () => {
  let aborted = false;
  const primary: LlmClient = {
    complete(_messages, signal) {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        });
      });
    },
  };
  const fallback: LlmClient = {
    async complete() {
      return completion;
    },
  };
  const client = new FallbackLlmClient({
    primary,
    fallback,
    logger: logger as never,
    primaryTimeoutMs: 10,
    fallbackTimeoutMs: 100,
  });
  assert.equal((await client.complete([])).text, "ok");
  assert.equal(aborted, true);
});

test("primary success resets the failure counter", async () => {
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const primary: LlmClient = {
    async complete() {
      primaryCalls += 1;
      if (primaryCalls === 1) throw new Error("first failed");
      return completion;
    },
  };
  const fallback: LlmClient = {
    async complete() {
      fallbackCalls += 1;
      return completion;
    },
  };
  const client = new FallbackLlmClient({
    primary,
    fallback,
    logger: logger as never,
    blockAfter: 2,
    cooldownMs: 60_000,
  });

  await client.complete([]);
  await client.complete([]);
  assert.equal(primaryCalls, 2);
  assert.equal(fallbackCalls, 1);
});

test("caller cancellation never starts a fallback", async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = new FallbackLlmClient({
    logger: logger as never,
    primary: { async complete() { controller.abort(new Error("cancelled")); throw new Error("stopped"); } },
    fallback: { async complete() { calls++; return completion; } },
  });
  await assert.rejects(client.complete([], controller.signal), /cancelled/);
  assert.equal(calls, 0);
});
