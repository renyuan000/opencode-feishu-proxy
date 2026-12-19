import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pluginModule from "../src/index.js";
import { defaultConfigPath } from "../src/core/config.js";
import { acquireInstanceLock, releaseInstanceLock } from "../src/core/instance-lock.js";

async function writeMinimalConfig(dir: string): Promise<string> {
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      app: { stateDir: join(dir, "state"), logLevel: "error", logToFile: false },
      platforms: {
        feishu: {
          enabled: true,
          appId: "cli_test",
          appSecretEnv: "ATME_PLUGIN_TEST_MISSING_SECRET",
          domain: "feishu",
          me: { openId: "ou_owner" },
          approvers: [{ openId: "ou_owner" }],
          bootstrap: {
            claimCodeEnv: "ATME_CLAIM_CODE",
            allowPrivateClaim: false,
            maxClaimAttemptsPer10Min: 5,
          },
          groups: [],
          receiveAllGroupMessages: false,
          rateLimit: { sendPerSecond: 1000, burst: 1000 },
        },
      },
      project: { mode: "explicit", worktree: dir },
    }),
    "utf8",
  );
  return path;
}

test("plugin module exports server and returns disposable instance on invalid config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-plugin-"));
  const previous = process.env.ATME_CONFIG;
  try {
    assert.equal(pluginModule.id, "atme-proxy");
    assert.equal(typeof pluginModule.server, "function");
    const configPath = await writeMinimalConfig(dir);
    process.env.ATME_CONFIG = configPath;
    delete process.env.ATME_PLUGIN_TEST_MISSING_SECRET;
    const result = await pluginModule.server({ directory: dir } as never);
    assert.equal(typeof result.dispose, "function");
    await result.dispose?.();
    const lockPath = join(dir, "state", "instance.lock");
    assert.equal(existsSync(lockPath), false);
    const config = JSON.parse(await readFile(configPath, "utf8")) as { app: { stateDir: string } };
    assert.equal(config.app.stateDir, join(dir, "state"));
  } finally {
    if (previous === undefined) delete process.env.ATME_CONFIG;
    else process.env.ATME_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("default plugin config path stays under the user config directory", () => {
  const path = defaultConfigPath({ HOME: "/home/tester" } as NodeJS.ProcessEnv);
  assert.equal(path, "/home/tester/.config/opencode-atme-proxy/config.json");
});

test("instance lock is exclusive and released by owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-plugin-lock-"));
  try {
    const lockPath = join(dir, "instance.lock");
    await acquireInstanceLock(lockPath);
    assert.equal(existsSync(lockPath), true);
    await assert.rejects(() => acquireInstanceLock(lockPath), /another instance is running/);
    await releaseInstanceLock(lockPath);
    assert.equal(existsSync(lockPath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
