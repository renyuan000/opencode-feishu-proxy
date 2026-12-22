import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("cleanup protects registered IDs in orphan stores during audit and apply", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "atme-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = join(dir, "groups", "orphan");
  await mkdir(store, { recursive: true });
  await writeFile(join(store, "sessions.json"), JSON.stringify({ sessions: {
    "filter:oc_a": { sessionId: "registered" }, "core:1234567890": { sessionId: "numeric" },
  } }));
  const rows = [
    { id: "registered", title: "atme:filter:oc_a", updated: 1 },
    { id: "newer", title: "atme:filter:oc_a", updated: 2 },
    { id: "numeric", title: "atme:core:1234567890", updated: 3 },
    { id: "temporary", title: "atme:core:1700000000000", updated: 4 },
  ];
  const mock = join(dir, "mock.mjs");
  await writeFile(mock, `import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    child.spawnSync = (_, args) => {
      if (args[1] !== 'list') throw Error('unexpected mutation');
      return {status: 0, stdout: JSON.stringify(${JSON.stringify(rows)})};
    };
    syncBuiltinESMExports();
    globalThis.fetch = async () => Response.json([]);`);
  const run = (...args: string[]) => execFileSync(process.execPath,
    ["--import", mock, "scripts/session-cleanup.mjs", ...args, "--state-dir", dir, "--include-old-protected"],
    { encoding: "utf8" });
  const { items } = JSON.parse(run("audit", "--json"));
  assert.deepEqual(items.filter((item: any) => item.reason === "candidate").map((item: any) => item.id), ["temporary"]);
  const plan = join(dir, "plan.json");
  await writeFile(plan, JSON.stringify({ candidates: rows, minAgeMinutes: 1 }));
  const output = run("apply", "--plan-file", plan);
  assert.match(output, /would delete temporary/);
  assert.doesNotMatch(output, /would delete (numeric|registered)/);
});
