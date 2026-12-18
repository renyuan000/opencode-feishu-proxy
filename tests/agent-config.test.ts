import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

test("bundled agents use v1 permission map with question deny", async () => {
  const root = join(process.cwd(), ".opencode", "agents");
  for (const file of [
    "atme-analyst.md",
    "atme-executor.md",
    "atme-filter.md",
    "atme-reviewer.md",
  ]) {
    const content = await readFile(join(root, file), "utf8");
    assert.match(content, /^permission:$/m, `${file} should use V1 permission map`);
    assert.match(content, /^\s+question:\s*deny$/m, `${file} should deny question`);
    assert.doesNotMatch(content, /^permissions:$/m, `${file} should not use V2 permissions array`);
  }
});
