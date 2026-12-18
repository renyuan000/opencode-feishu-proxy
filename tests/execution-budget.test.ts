import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecutionService } from "../src/core/execution-service.js";
import { localTimestamp } from "../src/core/util.js";
import type { TaskRecord } from "../src/core/types.js";

test("daily execution budget blocks execution and marks task failed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-budget-"));
  try {
    const today = localTimestamp(new Date()).slice(0, 10);
    await writeFile(
      join(dir, "execution-budget.json"),
      JSON.stringify({ version: 1, date: today, count: 2 }),
    );
    const saved: TaskRecord[] = [];
    const notices: Array<{ title?: string; detail?: string }> = [];
    const audits: Array<{ action?: string }> = [];
    const task: TaskRecord = {
      id: "task_budget",
      platform: "feishu",
      chatId: "chat",
      messageIds: ["m1"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1" },
      title: "预算测试",
      excerpt: "预算测试",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "budget",
      state: "approved",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const service = new ExecutionService({
      config: {
        budget: { maxExecutionsPerDay: 2 },
        policy: { maxConcurrentExecutions: 1, executionTimeoutMinutes: 1 },
        platforms: { feishu: { groups: [] } },
        repos: [],
      } as never,
      stateDir: dir,
      tasks: {
        get: async () => task,
        save: async (next: TaskRecord) => {
          saved.push(next);
        },
      } as never,
      approvals: { latest: async () => undefined } as never,
      audit: {
        append: async (event: { action?: string }) => {
          audits.push(event);
        },
      } as never,
      executor: {} as never,
      bridge: {} as never,
      sessionManager: {} as never,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never,
      executionPermission: [],
      readOnlyPermission: [],
      latestAnalysis: async () => ({ taskId: task.id, version: 1, planHash: "h", goal: "", repos: [], scope: [], files: [], plan: [], commands: [], risks: [], acceptanceCriteria: [], openQuestions: [], createdAt: Date.now() }) as never,
      resolveProject: async () => ({ worktree: "/repo", resolved: true, writableProjects: ["/repo"] }),
      sendToApprover: async () => true,
      sendToOwner: async () => true,
      sendOwnerNotificationResult: async (view) => {
        notices.push({
          title: view.title,
          detail: view.sections.map((section) => section.detail ?? "").join("\n"),
        });
        return { ok: true, messageId: "card" };
      },
    });
    await service.executeTask(task, "h");
    assert.equal(saved.at(-1)?.state, "failed");
    assert.match(notices[0]?.detail ?? "", /今日执行次数已达上限（2\/2）/);
    assert.equal(audits.at(-1)?.action, "execution_budget_exceeded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daily execution budget increments until limit then blocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-budget-"));
  try {
    const service = new ExecutionService({
      config: { budget: { maxExecutionsPerDay: 2 }, policy: {} } as never,
      stateDir: dir,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never,
    } as never);
    const anyService = service as any;
    assert.deepEqual(await anyService.reserveExecutionBudget(), { ok: true, used: 1, limit: 2 });
    assert.deepEqual(await anyService.reserveExecutionBudget(), { ok: true, used: 2, limit: 2 });
    assert.deepEqual(await anyService.reserveExecutionBudget(), { ok: false, used: 2, limit: 2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
