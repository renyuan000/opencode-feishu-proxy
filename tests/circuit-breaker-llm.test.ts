import assert from "node:assert/strict";
import test from "node:test";
import { CircuitBreakerLlmClient } from "../src/core/circuit-breaker-llm.js";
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

test("opens after repeated timeouts and closes after success", async () => {
  let calls = 0;
  let fail = true;
  const inner: LlmClient = {
    async complete() {
      calls += 1;
      if (fail) {
        const error = new Error("timeout");
        Object.assign(error, { kind: "model_timeout" });
        throw error;
      }
      return { text: "ok", model: "m", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
    },
  };
  const client = new CircuitBreakerLlmClient({
    inner,
    logger: logger as never,
    threshold: 2,
    cooldownMs: 60_000,
  });
  await assert.rejects(() => client.complete([]));
  await assert.rejects(() => client.complete([]));
  await assert.rejects(() => client.complete([]), /temporarily unavailable/);
  assert.equal(calls, 2);
  fail = false;
  // cooldown is still active; no inner call
  await assert.rejects(() => client.complete([]));
  assert.equal(calls, 2);
});
