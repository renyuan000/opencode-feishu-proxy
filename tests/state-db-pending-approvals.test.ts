import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApprovalStore } from "../src/core/approval-store.js";
import { PendingStore, type PendingCard } from "../src/core/pending-store.js";
import { TaskStateDb } from "../src/core/task-state-db.js";
import type { ApprovalRecord } from "../src/core/types.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

function pendingCard(taskId: string, draft: string): PendingCard {
  return {
    platform: "feishu",
    taskId,
    mode: "reply",
    planHash: "hash",
    analysisVersion: 1,
    actorId: "owner",
    chatId: "chat",
    sourceMessageId: "m1",
    draft,
    createdAt: 1,
  };
}

test("pending cards migrate from legacy JSON to state.db and survive JSON removal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-state-pending-"));
  try {
    const pendingFile = join(dir, "pending.json");
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat", logger);
    await writeFile(
      pendingFile,
      JSON.stringify({
        version: 1,
        cards: { "task_legacy:reply": pendingCard("task_legacy", "旧草稿") },
      }),
      "utf8",
    );
    const store = new PendingStore(pendingFile, logger, db);
    await store.load();
    assert.equal(store.get("task_legacy:reply")?.draft, "旧草稿");
    assert.equal(db.listPendingCards().length, 1);

    store.set("task_new:reply", pendingCard("task_new", "新草稿"));
    store.delete("task_legacy:reply");
    await store.flush();
    assert.deepEqual(
      db.listPendingCards().map(([key]) => key),
      ["task_new:reply"],
    );
    const mirror = JSON.parse(await readFile(pendingFile, "utf8")) as {
      cards: Record<string, { draft: string }>;
    };
    assert.equal(mirror.cards["task_new:reply"]?.draft, "新草稿");

    await rm(pendingFile);
    const reopened = new PendingStore(pendingFile, logger, db);
    await reopened.load();
    assert.equal(reopened.get("task_new:reply")?.draft, "新草稿");
    assert.equal(reopened.get("task_legacy:reply"), undefined);
    reopened.delete("task_new:reply");
    await reopened.flush();
    const staleMirror = JSON.parse(await readFile(pendingFile, "utf8")) as { cards: object };
    assert.deepEqual(staleMirror.cards, {});
    const afterDelete = new PendingStore(pendingFile, logger, db);
    await afterDelete.load();
    assert.equal(afterDelete.get("task_new:reply"), undefined);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("approvals migrate from legacy JSON to state.db and mirror updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-state-approvals-"));
  try {
    await mkdir(join(dir, "approvals"), { recursive: true });
    const legacy: ApprovalRecord = {
      taskId: "task_x",
      analysisVersion: 1,
      planHash: "hash",
      kind: "reply",
      decision: "approved",
      createdAt: 10,
    };
    await writeFile(
      join(dir, "approvals", "task_x.json"),
      JSON.stringify({ version: 1, records: [legacy] }),
      "utf8",
    );
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat", logger);
    const store = new ApprovalStore(dir, db);
    const imported = await store.list("task_x");
    assert.deepEqual(imported, [legacy]);
    assert.equal(db.listApprovals("task_x").length, 1);

    const pushed: ApprovalRecord = { ...legacy, kind: "push", planHash: "hash2", createdAt: 20 };
    await store.append(pushed);
    assert.equal(db.listApprovals("task_x").length, 2);
    const pushedRejected: ApprovalRecord = { ...pushed, decision: "rejected", note: "no" };
    await store.replaceLatest(pushedRejected);
    const records = await store.list("task_x");
    assert.equal(records.length, 2);
    assert.equal(records.at(-1)?.decision, "rejected");
    assert.equal(db.listApprovals("task_x").at(-1)?.note, "no");
    const mirror = JSON.parse(
      await readFile(join(dir, "approvals", "task_x.json"), "utf8"),
    ) as { records: ApprovalRecord[] };
    assert.equal(mirror.records.length, 2);
    assert.equal(mirror.records.at(-1)?.note, "no");
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
