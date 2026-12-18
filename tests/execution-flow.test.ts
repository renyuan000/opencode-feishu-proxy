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
import type { NotificationView, TaskAnalysis, TaskRecord } from "../src/core/types.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";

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

test("approved execution flow creates worktree, runs tests, records diff and completes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-exec-flow-"));
  try {
    const repoPath = join(dir, "repo");
    const workspaceRoot = join(dir, "workspace");
    await initRepo(repoPath);
    const stateDir = join(dir, "state");
    const notifications: NotificationView[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const stages: string[] = [];
    const saved = new Map<string, TaskRecord>();
    const task: TaskRecord = {
      id: "task_flow",
      platform: "feishu",
      chatId: "chat",
      chatName: "产品群",
      messageIds: ["m1"],
      source: "mention_me",
      requester: { platform: "feishu", id: "u1" },
      title: "添加特性文件",
      excerpt: "添加特性文件",
      keywords: [],
      relevance: { reason: "", confidence: 1 },
      dedupKey: "flow",
      state: "approved",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    saved.set(task.id, task);
    const analysis: TaskAnalysis = {
      taskId: task.id,
      version: 1,
      needsInfo: false,
      deliverable: "code",
      goal: "添加特性文件",
      scope: ["repo"],
      outOfScope: [],
      repos: ["repo"],
      files: ["feature.txt"],
      plan: [{ step: "添加 feature.txt" }],
      commands: [],
      risks: [],
      openQuestions: [],
      acceptanceCriteria: ["存在 feature.txt"],
      model: "test",
      createdAt: Date.now(),
      planHash: "plan_hash",
    };
    const bridge = {
      prompt: async (_sessionId: string, input: { directory: string }) => {
        await writeFile(join(input.directory, "repos", "repo", "feature.txt"), "hello\n");
        return "done";
      },
    } as unknown as OpenCodeBridge;
    const sessionManager = {
      createChildSession: async () => ({ sessionId: "ses_child", release: () => undefined }),
      finishSession: async () => undefined,
      archiveTaskChildren: async () => undefined,
    };
    const service = new ExecutionService({
      config: {
        platforms: {
          feishu: {
            groups: [
              {
                chatId: "chat",
                name: "产品群",
                enabled: true,
                workspace: {
                  root: workspaceRoot,
                  projects: [
                    {
                      name: "repo",
                      path: repoPath,
                      defaultBranch: "main",
                      testCommand: [["node", "-e", "process.exit(0)"]],
                      allowPush: false,
                      allowMerge: false,
                      allowTag: false,
                    },
                  ],
                },
              },
            ],
          },
        },
        policy: { maxConcurrentExecutions: 1, executionTimeoutMinutes: 1 },
        budget: { maxExecutionsPerDay: 5 },
        subagents: { enabled: false, analyst: "a", executor: "e", reviewer: "r" },
        opencode: { sessionTitlePrefix: "atme" },
        repos: [],
      } as unknown as AppConfig,
      stateDir,
      tasks: {
        get: async (id: string) => saved.get(id),
        save: async (next: TaskRecord) => {
          saved.set(next.id, next);
        },
      } as any,
      approvals: {
        latest: async () => ({ decision: "approved", planHash: "plan_hash" }),
        append: async () => undefined,
      } as any,
      audit: {
        append: async (event: Record<string, unknown>) => {
          audits.push(event);
        },
      } as any,
      executor: new GitExecutor({ worktreeRoot: join(workspaceRoot, "worktrees"), timeoutMs: 10_000 }),
      bridge,
      sessionManager: sessionManager as any,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as any,
      executionPermission: [],
      readOnlyPermission: [],
      latestAnalysis: async () => analysis,
      resolveProject: async () => ({
        worktree: workspaceRoot,
        resolved: true,
        workspace: true,
        workspaceRoot,
        workspaceProjects: [
          {
            name: "repo",
            path: repoPath,
            defaultBranch: "main",
            testCommand: [["node", "-e", "process.exit(0)"]],
            allowPush: false,
            allowMerge: false,
            allowTag: false,
          },
        ],
        writableProjects: [repoPath],
        referenceProjects: [],
      }),
      sendToApprover: async () => true,
      sendToOwner: async () => true,
      sendOwnerNotificationResult: async (view: NotificationView) => {
        notifications.push(view);
        return { ok: true, messageId: `card_${notifications.length}` };
      },
      onExecutionStage: async (_task: TaskRecord, stage: string) => {
        stages.push(stage);
      },
    } as any);
    await service.executeTask(task, "plan_hash");
    assert.equal(saved.get(task.id)?.state, "done");
    assert.ok(stages.includes("执行开发"));
    assert.ok(stages.includes("运行测试"));
    assert.ok(stages.includes("整理 diff"));
    assert.equal(notifications.at(-1)?.title, "任务完成 · 产品群");
    const executionText = await readFile(join(stateDir, "executions", `${task.id}.json`), "utf8");
    const execution = JSON.parse(executionText) as any;
    assert.equal(execution.status, "succeeded");
    assert.equal(execution.testResult.passed, true);
    assert.match(execution.diffStat, /feature\.txt/);
    const feature = await readFile(join(execution.worktree, "repos", "repo", "feature.txt"), "utf8");
    assert.equal(feature, "hello\n");
    assert.ok(audits.some((item) => item.action === "execution_succeeded"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
