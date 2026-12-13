import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelHealthStore } from "../src/core/model-health.js";

test("records passive model health and persists it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-model-health-"));
  try {
    const file = join(dir, "model-health.json");
    const store = new ModelHealthStore(file);
    store.record({ model: "opencode/free", ok: true, durationMs: 1200, totalTokens: 100 });
    store.record({ model: "opencode/free", ok: false, durationMs: 2500, kind: "model_timeout" });
    store.record({ model: "big-model/big", ok: true, durationMs: 7000, totalTokens: 200 });
    await store.flush();

    const reloaded = new ModelHealthStore(file);
    await reloaded.load();
    const records = reloaded.snapshot();
    const free = records.find((item) => item.model === "opencode/free");
    const big = records.find((item) => item.model === "big-model/big");
    assert.equal(free?.attempts, 2);
    assert.equal(free?.successes, 1);
    assert.equal(free?.timeouts, 1);
    assert.equal(free?.consecutiveFailures, 1);
    assert.equal(big?.attempts, 1);
    assert.equal(big?.successes, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
