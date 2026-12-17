import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskStateDb } from "../src/core/task-state-db.js";

test("stores task links and events in sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-state-"));
  try {
    const path = join(dir, "cache", "state.db");
    const db = new TaskStateDb(path, "chat");
    db.linkMessage("om_card", "task_1");
    db.linkSession("ses_1", "task_1", "analysis");
    db.publish({
      eventId: "e1",
      type: "task.created",
      taskId: "task_1",
      chatId: "chat",
      at: Date.now(),
      payload: { source: "test" },
    });
    assert.equal(db.findByMessage("om_card"), "task_1");
    db.recordNotification({
      taskId: "task_1",
      chatId: "chat",
      kind: "candidate",
      title: "候选任务",
      summary: "test",
      cardMessageId: "om_card",
      sourceMessageId: "om_source",
    });
    assert.equal(db.recentNotifications(1)[0]?.taskId, "task_1");
    assert.equal(db.notificationsForTask("task_1")[0]?.cardMessageId, "om_card");
    const run = db.startRun({ taskId: "task_1", chatId: "chat", role: "analysis", stage: "analyzing" });
    assert.equal(db.currentRun("task_1")?.id, run.id);
    db.attachRunSession(run.id, "ses_1");
    assert.equal(db.currentRun("task_1")?.sessionId, "ses_1");
    db.finishRun(run.id, "awaiting_approval");
    assert.equal(db.currentRun("task_1")?.status, "awaiting_approval");
    db.saveTaskWithLinks(
      "task_2",
      JSON.stringify({ id: "task_2", state: "needs_info", updatedAt: Date.now() }),
      Date.now(),
      "dedup_2",
      ["om_active"],
    );
    db.saveTaskWithLinks(
      "task_3",
      JSON.stringify({ id: "task_3", state: "done", archivedAt: Date.now() }),
      Date.now(),
      "dedup_3",
      ["om_archived"],
    );
    const cleaned = db.cleanup({ linkDays: -1, eventDays: -1 });
    assert.equal(cleaned.links, 1);
    assert.equal(db.findByMessage("om_active"), "task_2");
    assert.equal(db.findByMessage("om_archived"), undefined);
    assert.equal(db.findByMessage("om_card"), "task_1");
    assert.deepEqual(db.findBySession("ses_1"), { taskId: "task_1", role: "analysis" });
    db.linkSession("ses_1", "task_2", "analysis");
    assert.deepEqual(db.findByTask("task_1"), [{ sessionId: "ses_1", role: "analysis" }]);
    assert.deepEqual(db.findByTask("task_2"), [{ sessionId: "ses_1", role: "analysis" }]);
    db.close();

    const reopened = new TaskStateDb(path, "chat");
    assert.equal(reopened.findByMessage("om_card"), "task_1");
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("purges aged candidate tasks without touching active tasks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-purge-"));
  try {
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat");
    db.saveTaskWithLinks(
      "task_candidate",
      JSON.stringify({
        id: "task_candidate",
        state: "candidate",
        title: "old candidate",
        updatedAt: Date.now() - 3 * 86_400_000,
      }),
      Date.now() - 3 * 86_400_000,
      "dedup_candidate",
      ["om_candidate"],
    );
    const purged = db.purgeTasks({
      candidateDays: 1,
      needsInfoDays: 90,
      awaitingApprovalDays: 90,
      terminalDays: 90,
      archivedDays: 30,
    });
    assert.deepEqual(purged, ["task_candidate"]);
    assert.equal(db.findByMessage("om_candidate"), undefined);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("purge keeps a restorable task tombstone with source and card links", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-tombstone-"));
  try {
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat");
    const data = JSON.stringify({
      id: "task_delete",
      chatId: "chat",
      title: "可恢复任务",
      state: "needs_info",
      messageIds: ["om_source"],
      messageLink: "https://applink.feishu.cn/client/chat/open?openChatId=chat&position=7",
      dedupKey: "dedup_delete",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    db.saveTaskWithLinks("task_delete", data, Date.now(), "dedup_delete", ["om_source"]);
    db.recordNotification({
      taskId: "task_delete",
      chatId: "chat",
      kind: "candidate",
      title: "候选",
      summary: "summary",
      cardMessageId: "om_old_card",
    });
    assert.deepEqual(db.purgeTaskIds(["task_delete"], "test", ["om_delete_card"]), ["task_delete"]);
    const byCard = db.findTombstoneByMessage("om_delete_card");
    const bySource = db.findTombstoneByMessage("om_source");
    assert.ok(byCard);
    assert.equal(byCard?.data, data);
    assert.deepEqual(byCard?.sourceMessageIds, ["om_source"]);
    assert.ok(byCard?.cardMessageIds.includes("om_old_card"));
    assert.ok(byCard?.cardMessageIds.includes("om_delete_card"));
    assert.equal(bySource?.taskId, "task_delete");
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("moves task links when a session is replaced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-state-replace-"));
  try {
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat");
    db.linkSession("ses_old", "task_1", "analysis");
    db.linkSession("ses_old", "task_2", "review");
    db.replaceSession("ses_old", "ses_new");
    assert.deepEqual(db.findByTask("task_1"), [{ sessionId: "ses_new", role: "analysis" }]);
    assert.deepEqual(db.findByTask("task_2"), [{ sessionId: "ses_new", role: "review" }]);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lists purged task tombstones in reverse order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-task-tombstone-list-"));
  try {
    const db = new TaskStateDb(join(dir, "cache", "state.db"), "chat");
    const base = (id: string, title: string) =>
      JSON.stringify({
        id,
        chatId: "chat",
        title,
        state: "done",
        messageIds: [`om_${id}`],
        dedupKey: `dedup_${id}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    db.saveTaskWithLinks("task_a", base("task_a", "任务 A"), Date.now(), "dedup_task_a", ["om_task_a"]);
    db.saveTaskWithLinks("task_b", base("task_b", "任务 B"), Date.now(), "dedup_task_b", ["om_task_b"]);
    db.purgeTaskIds(["task_a"], "test", []);
    db.purgeTaskIds(["task_b"], "test", []);
    const list = db.listTombstones();
    assert.equal(list.length, 2);
    assert.equal(list[0]?.taskId, "task_b");
    assert.equal(list[0]?.title, "任务 B");
    assert.equal(list[1]?.taskId, "task_a");
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
