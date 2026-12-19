import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { GitExecutor } from "../src/core/executor.js";
import { ExecutionService } from "../src/core/execution-service.js";
import type { AppConfig } from "../src/core/config.js";
import type {
  ExecutionRecord,
  NotificationView,
  TaskRecord,
} from "../src/core/types.js";

const run = promisify(execFile);

async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await run("git", ["init", "-q"], { cwd: path });
  await run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: path });
  await run("git", ["config", "user.email", "test@example.com"], { cwd: path });
  await run("git", ["config", "user.name", "test"], { cwd: path });
  await writeFile(join(path, "README.md"), "# test\n");
  await run("git", ["add", "README.md"], { cwd: path });
  await run("git", ["commit", "-qm", "init"], { cwd: path });
}

function taskFor(id: string, state: TaskRecord["state"] = "awaiting_merge"): TaskRecord {
  return {
    id,
    platform: "feishu",
    chatId: "chat",
    messageIds: ["m"],
    source: "group_scan",
    requester: { platform: "feishu", id: "u" },
    title: "t",
    excerpt: "e",
    keywords: [],
    relevance: { reason: "r", confidence: 1 },
    dedupKey: "d",
    actionability: "task",
    state,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test("executor commits, pushes, tags, and merges a worktree branch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-"));
  try {
    const main = join(dir, "repo");
    const remote = join(dir, "remote.git");
    await initRepo(main);
    await run("git", ["init", "--bare", "-q", remote]);
    await run("git", ["remote", "add", "origin", remote], { cwd: main });
    const executor = new GitExecutor({ worktreeRoot: join(dir, "wt"), timeoutMs: 10_000 });
    const repo = {
      id: "repo",
      path: main,
      defaultBranch: "main",
      testCommand: [],
      lintCommand: [],
      allowPush: true,
      allowMerge: true,
      allowTag: true,
    };
    const worktree = await executor.prepare(repo, "t1");

    await writeFile(join(worktree.path, "feature.txt"), "hello\n");
    assert.equal(await executor.hasChanges(worktree), true);
    const commit = await executor.commitAll(worktree, "add feature");
    assert.equal(commit.length, 40);
    assert.equal(await executor.hasChanges(worktree), false);
    assert.equal(await executor.commitAll(worktree, "noop"), commit);

    const pushed = await executor.push(worktree);
    assert.equal(pushed.branch, worktree.branch);
    const remoteBranches = (
      await run("git", ["--git-dir", remote, "branch", "--list", worktree.branch])
    ).stdout;
    assert.match(remoteBranches, new RegExp(worktree.branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const tag = await executor.tag(worktree, "task-t1");
    assert.equal(tag, "task-t1");
    assert.equal(await executor.pushTag(worktree, tag), true);

    const merged = await executor.merge(main, "main", worktree);
    assert.equal(merged.branch, worktree.branch);
    const log = (await run("git", ["log", "--oneline", "-1"], { cwd: main })).stdout;
    assert.match(log, /merge atme\/t1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executor merge refuses a dirty main repo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-"));
  try {
    const main = join(dir, "repo");
    await initRepo(main);
    const executor = new GitExecutor({ worktreeRoot: join(dir, "wt"), timeoutMs: 10_000 });
    const repo = {
      id: "repo",
      path: main,
      defaultBranch: "main",
      testCommand: [],
      lintCommand: [],
      allowPush: false,
      allowMerge: true,
      allowTag: false,
    };
    const worktree = await executor.prepare(repo, "t2");
    await writeFile(join(worktree.path, "feature.txt"), "hello\n");
    await executor.commitAll(worktree, "add feature");
    await writeFile(join(main, "dirty.txt"), "x\n");
    await assert.rejects(
      () => executor.merge(main, "main", worktree),
      /未提交改动/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function makeService(options: {
  stateDir: string;
  notifications: NotificationView[];
  audits: Array<Record<string, unknown>>;
  approvals: Array<Record<string, unknown>>;
  executor?: Record<string, unknown>;
}) {
  const saved = new Map<string, TaskRecord>();
  const service = new ExecutionService({
    config: {
      policy: { maxConcurrentExecutions: 1, executionTimeoutMinutes: 1 },
    } as unknown as AppConfig,
    stateDir: options.stateDir,
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    approvals: {
      append: async (record: Record<string, unknown>) => {
        options.approvals.push(record);
      },
      latest: async () => undefined,
    } as any,
    audit: {
      append: async (record: Record<string, unknown>) => {
        options.audits.push(record);
      },
    } as any,
    executor: (options.executor ?? {}) as any,
    bridge: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    executionPermission: [],
    readOnlyPermission: [],
    latestAnalysis: async () => ({ version: 1, planHash: "h" }) as any,
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    sendToApprover: async () => true,
    sendToOwner: async () => true,
    sendOwnerNotification: async (view: NotificationView) => {
      options.notifications.push(view);
      return true;
    },
  } as any);
  return { service, saved };
}

function deliveryTarget(overrides: Record<string, unknown> = {}) {
  return {
    repoId: "repo",
    repoPath: "/tmp/repo",
    defaultBranch: "main",
    worktree: "/tmp/wt/repo",
    branch: "atme/t1",
    baseCommit: "abc",
    allowPush: true,
    allowMerge: true,
    allowTag: true,
    ...overrides,
  };
}

test("delivery gate enters awaiting_merge with owner actions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-svc-"));
  try {
    const notifications: NotificationView[] = [];
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits: [],
      approvals: [],
    });
    const task = taskFor("t1", "executing");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo",
      worktree: "/tmp/wt",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      diffStat: "feature.txt | 1 +",
      deliveries: [deliveryTarget()],
      startedAt: Date.now(),
    };
    await (service as any).finishAfterReview(task, execution, {
      detail: "分支：atme/t1",
    });
    assert.equal(saved.get("t1")?.state, "awaiting_merge");
    const view = notifications.at(-1);
    assert.ok(view);
    assert.equal(view.title, "交付待确认 · 群");
    assert.deepEqual(
      view.actions?.map((item) => item.action),
      ["deliver_push", "deliver_merge", "deliver_tag", "deliver_pr", "deliver_hold", "task_delete_request"],
    );
    assert.match(view.sections[0]?.detail ?? "", /不点不会自动提交/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("delivery gate falls back to done when nothing is allowed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-svc-"));
  try {
    const notifications: NotificationView[] = [];
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits: [],
      approvals: [],
    });
    const task = taskFor("t1", "executing");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo",
      worktree: "/tmp/wt",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [deliveryTarget({ allowPush: false, allowMerge: false, allowTag: false })],
      startedAt: Date.now(),
    };
    await (service as any).finishAfterReview(task, execution, {
      detail: "分支：atme/t1",
    });
    assert.equal(saved.get("t1")?.state, "done");
    assert.equal(notifications.at(-1)?.title, "任务完成 · 群");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deliverTask push commits and pushes then completes the task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-svc-"));
  try {
    const notifications: NotificationView[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const approvals: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits,
      approvals,
      executor: {
        commitAll: async () => {
          calls.push("commit");
          return "1234567890abcdef1234567890abcdef12345678";
        },
        push: async (worktree: { branch: string }) => {
          calls.push("push");
          return { branch: worktree.branch, remoteUrl: "git@example:repo.git" };
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo",
      worktree: "/tmp/wt",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [deliveryTarget()],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));

    const result = await service.deliverTask(task, "push", { platform: "feishu", id: "owner" });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["commit", "push"]);
    assert.equal(saved.get("t1")?.state, "done");
    assert.match(result.text, /已推送分支 atme\/t1/);
    assert.equal(notifications.at(-1)?.title, "交付完成 · 群");
    assert.equal(audits.at(-1)?.action, "delivery_pushed");
    assert.equal(approvals.at(-1)?.kind, "push");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deliverTask hold keeps the branch and completes without touching git", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-svc-"));
  try {
    const notifications: NotificationView[] = [];
    const audits: Array<Record<string, unknown>> = [];
    let called = 0;
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits,
      approvals: [],
      executor: {
        commitAll: async () => {
          called += 1;
          return "x";
        },
        push: async () => {
          called += 1;
          return { branch: "b", remoteUrl: "u" };
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo",
      worktree: "/tmp/wt",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [deliveryTarget()],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));
    const result = await service.deliverTask(task, "hold", { platform: "feishu", id: "owner" });
    assert.equal(result.ok, true);
    assert.equal(called, 0);
    assert.equal(saved.get("t1")?.state, "done");
    assert.equal(audits.at(-1)?.action, "delivery_held");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deliverTask rejects tasks that are not awaiting delivery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-svc-"));
  try {
    const { service, saved } = makeService({
      stateDir: dir,
      notifications: [],
      audits: [],
      approvals: [],
    });
    const task = taskFor("t1", "done");
    saved.set(task.id, task);
    const result = await service.deliverTask(task, "push", { platform: "feishu", id: "owner" });
    assert.equal(result.ok, false);
    assert.match(result.text, /不在待交付状态/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createPullRequest commits, pushes and records PR url", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-pr-"));
  try {
    const notifications: NotificationView[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const approvals: Array<Record<string, unknown>> = [];
    const calls: string[] = [];
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits,
      approvals,
      executor: {
        commitAll: async () => {
          calls.push("commit");
          return "1234567890abcdef1234567890abcdef12345678";
        },
        push: async () => {
          calls.push("push");
          return { branch: "atme/t1", remoteUrl: "git@example:repo.git" };
        },
        createPullRequest: async (_worktree: unknown, input: { title: string; base?: string }) => {
          calls.push(`pr:${input.base ?? ""}`);
          return { url: "https://example/pr/1" };
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo",
      worktree: "/tmp/wt",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [deliveryTarget()],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));
    const result = await service.createPullRequest(task, { platform: "feishu", id: "owner" });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["commit", "push", "pr:main"]);
    assert.match(result.text, /https:\/\/example\/pr\/1/);
    assert.equal(saved.get("t1")?.state, "done");
    assert.equal(audits.at(-1)?.action, "delivery_pr_created");
    const stored = JSON.parse(await readFile(join(dir, "executions", "t1.json"), "utf8")) as ExecutionRecord;
    assert.equal(stored.prUrl, "https://example/pr/1");
    assert.equal(approvals.at(-1)?.kind, "push");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deliverTask retries only unfinished repos after partial failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-partial-"));
  try {
    const notifications: NotificationView[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const approvals: Array<Record<string, unknown>> = [];
    const pushed: string[] = [];
    let failSecond = true;
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits,
      approvals,
      executor: {
        commitAll: async () => "1234567890abcdef1234567890abcdef12345678",
        push: async (worktree: { path: string }) => {
          pushed.push(worktree.path);
          if (worktree.path === "/tmp/wt/b" && failSecond) {
            failSecond = false;
            throw new Error("remote rejected");
          }
          return { branch: "atme/t1", remoteUrl: "git@example:repo.git" };
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo_a",
      worktree: "/tmp/wt/a",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [
        deliveryTarget({ repoId: "repo_a", worktree: "/tmp/wt/a" }),
        deliveryTarget({ repoId: "repo_b", worktree: "/tmp/wt/b" }),
      ],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));
    const first = await service.deliverTask(task, "push", { platform: "feishu", id: "owner" });
    assert.equal(first.ok, false);
    assert.equal(saved.get("t1")?.state, "awaiting_merge");
    assert.deepEqual(pushed, ["/tmp/wt/a", "/tmp/wt/b"]);
    const afterFirst = JSON.parse(
      await readFile(join(dir, "executions", "t1.json"), "utf8"),
    ) as ExecutionRecord;
    assert.ok(afterFirst.deliveries?.[0]?.pushAt);
    assert.equal(afterFirst.deliveries?.[1]?.pushAt, undefined);
    const second = await service.deliverTask(task, "push", { platform: "feishu", id: "owner" });
    assert.equal(second.ok, true);
    assert.deepEqual(pushed, ["/tmp/wt/a", "/tmp/wt/b", "/tmp/wt/b"]);
    assert.match(second.text, /repo_a.*已处理，跳过/);
    assert.equal(saved.get("t1")?.state, "done");
    assert.equal(approvals.filter((item) => item.kind === "push").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createPullRequest skips repos that already have a PR url", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-pr-retry-"));
  try {
    const notifications: NotificationView[] = [];
    const approvals: Array<Record<string, unknown>> = [];
    const prCalls: string[] = [];
    const pushCalls: string[] = [];
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits: [],
      approvals,
      executor: {
        ensurePullRequestTool: async () => undefined,
        commitAll: async () => "1234567890abcdef1234567890abcdef12345678",
        push: async (worktree: { path: string }) => {
          pushCalls.push(worktree.path);
          return { branch: "atme/t1", remoteUrl: "git@example:repo.git" };
        },
        createPullRequest: async (_worktree: unknown, input: { title: string }) => {
          prCalls.push(input.title);
          return { url: "https://example/pr/2" };
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo_a",
      worktree: "/tmp/wt/a",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [
        deliveryTarget({
          repoId: "repo_a",
          worktree: "/tmp/wt/a",
          pushAt: Date.now(),
          prUrl: "https://example/pr/1",
          prAt: Date.now(),
        }),
        deliveryTarget({ repoId: "repo_b", worktree: "/tmp/wt/b" }),
      ],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));
    const result = await service.createPullRequest(task, { platform: "feishu", id: "owner" });
    assert.equal(result.ok, true);
    assert.deepEqual(prCalls, ["task t1: t"]);
    assert.deepEqual(pushCalls, ["/tmp/wt/b"]);
    assert.match(result.text, /repo_a.*已处理，跳过/);
    assert.match(result.text, /repo_b.*https:\/\/example\/pr\/2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createPullRequest skips gh precheck when every target already has a PR url", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-delivery-pr-all-done-"));
  try {
    const notifications: NotificationView[] = [];
    const approvals: Array<Record<string, unknown>> = [];
    let precheckCalled = false;
    const { service, saved } = makeService({
      stateDir: dir,
      notifications,
      audits: [],
      approvals,
      executor: {
        ensurePullRequestTool: async () => {
          precheckCalled = true;
          throw new Error("gh not logged in");
        },
        commitAll: async () => {
          throw new Error("should not commit when all PRs exist");
        },
        createPullRequest: async () => {
          throw new Error("should not create PR when all PRs exist");
        },
      },
    });
    const task = taskFor("t1", "awaiting_merge");
    saved.set(task.id, task);
    const execution: ExecutionRecord = {
      taskId: "t1",
      approvalPlanHash: "h",
      repoId: "repo_a",
      worktree: "/tmp/wt/a",
      branch: "atme/t1",
      baseCommit: "abc",
      status: "succeeded",
      commands: [],
      deliveries: [
        deliveryTarget({
          repoId: "repo_a",
          worktree: "/tmp/wt/a",
          pushAt: Date.now(),
          prUrl: "https://example/pr/1",
          prAt: Date.now(),
        }),
        deliveryTarget({
          repoId: "repo_b",
          worktree: "/tmp/wt/b",
          pushAt: Date.now(),
          prUrl: "https://example/pr/2",
          prAt: Date.now(),
        }),
      ],
      startedAt: Date.now(),
    };
    await mkdir(join(dir, "executions"), { recursive: true });
    await writeFile(join(dir, "executions", "t1.json"), JSON.stringify(execution));
    const result = await service.createPullRequest(task, { platform: "feishu", id: "owner" });
    assert.equal(result.ok, true);
    assert.equal(precheckCalled, false);
    assert.equal(saved.get("t1")?.state, "done");
    assert.match(result.text, /repo_a.*已处理，跳过/);
    assert.match(result.text, /repo_b.*已处理，跳过/);
    const stored = JSON.parse(
      await readFile(join(dir, "executions", "t1.json"), "utf8"),
    ) as ExecutionRecord;
    assert.equal(stored.prUrl, "https://example/pr/1");
    assert.equal(approvals.filter((item) => item.kind === "push").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
