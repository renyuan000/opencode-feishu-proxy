import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cli = join(process.cwd(), "dist/cli.js");

test("status --json reports stopped state and logs prints file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-cli-"));
  try {
    await writeFile(join(dir, "proxy.log"), '{"msg":"one"}\n{"msg":"two"}\n', "utf8");
    const stopped = spawnSync(process.execPath, [cli, "status", "--json"], {
      env: { ...process.env, ATME_STATE_DIR: dir },
      encoding: "utf8",
    });
    const stoppedJson = JSON.parse(stopped.stdout);
    assert.equal(stoppedJson.state, "stopped");
    assert.equal(stopped.status, 1);

    const logs = spawnSync(process.execPath, [cli, "logs", "-n", "1"], {
      env: { ...process.env, ATME_STATE_DIR: dir },
      encoding: "utf8",
    });
    assert.equal(logs.status, 0);
    assert.match(logs.stdout, /"msg":"two"/);
    assert.doesNotMatch(logs.stdout, /"msg":"one"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
