import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GitExecutor } from "../core/executor.js";
import { ExecutionService } from "../core/execution-service.js";
const run = promisify(execFile);
async function initRepo(path) {
    await mkdir(path, { recursive: true });
    await run("git", ["init", "-q"], { cwd: path });
    await run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: path });
    await run("git", ["config", "user.email", "test@example.com"], { cwd: path });
    await run("git", ["config", "user.name", "test"], { cwd: path });
    await writeFile(join(path, "README.md"), "# test\n");
    await run("git", ["add", "README.md"], { cwd: path });
    await run("git", ["commit", "-qm", "init"], { cwd: path });
}
async function main() {
    const dir = await mkdtemp(join(tmpdir(), "atme-e2e-exec-"));
    try {
        const repoPath = join(dir, "repo");
        const workspaceRoot = join(dir, "workspace");
        const stateDir = join(dir, "state");
        await initRepo(repoPath);
        const notifications = [];
        const audits = [];
        const stages = [];
        const saved = new Map();
        const task = {
            id: "task_e2e",
            platform: "feishu",
            chatId: "chat",
            chatName: "产品群",
            messageIds: ["m1"],
            source: "mention_me",
            requester: { platform: "feishu", id: "u1" },
            title: "E2E 添加特性文件",
            excerpt: "E2E 添加特性文件",
            keywords: [],
            relevance: { reason: "", confidence: 1 },
            dedupKey: "e2e",
            state: "approved",
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        saved.set(task.id, task);
        const analysis = {
            taskId: task.id,
            version: 1,
            needsInfo: false,
            deliverable: "code",
            goal: "E2E 添加特性文件",
            scope: ["repo"],
            outOfScope: [],
            repos: ["repo"],
            files: ["feature.txt"],
            plan: [{ step: "添加 feature.txt" }],
            commands: [],
            risks: [],
            openQuestions: [],
            acceptanceCriteria: ["存在 feature.txt"],
            model: "e2e-fake",
            createdAt: Date.now(),
            planHash: "plan_hash",
        };
        const bridge = {
            prompt: async (_sessionId, input) => {
                await writeFile(join(input.directory, "repos", "repo", "feature.txt"), "hello\n");
                return "done";
            },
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
            },
            stateDir,
            tasks: {
                get: async (id) => saved.get(id),
                save: async (next) => {
                    saved.set(next.id, next);
                },
            },
            approvals: {
                latest: async () => ({ decision: "approved", planHash: "plan_hash" }),
                append: async () => undefined,
            },
            audit: {
                append: async (event) => {
                    audits.push(event);
                },
            },
            executor: new GitExecutor({ worktreeRoot: join(workspaceRoot, "worktrees"), timeoutMs: 10_000 }),
            bridge,
            sessionManager: {
                createChildSession: async () => ({ sessionId: "ses_child", release: () => undefined }),
                finishSession: async () => undefined,
                archiveTaskChildren: async () => undefined,
            },
            logger: { info() { }, warn() { }, error() { }, debug() { }, child() { return this; } },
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
            sendOwnerNotificationResult: async (view) => {
                notifications.push(view);
                return { ok: true, messageId: `card_${notifications.length}` };
            },
            onExecutionStage: async (_task, stage) => {
                stages.push(stage);
            },
        });
        await service.executeTask(task, "plan_hash");
        const execution = JSON.parse(await readFile(join(stateDir, "executions", `${task.id}.json`), "utf8"));
        const feature = execution.worktree
            ? await readFile(join(execution.worktree, "repos", "repo", "feature.txt"), "utf8").catch(() => "")
            : "";
        const ok = saved.get(task.id)?.state === "done" &&
            execution.status === "succeeded" &&
            execution.testResult?.passed === true &&
            /feature\.txt/.test(execution.diffStat ?? "") &&
            feature === "hello\n" &&
            stages.includes("执行开发") &&
            stages.includes("运行测试") &&
            stages.includes("整理 diff") &&
            notifications.some((view) => view.title.startsWith("任务完成")) &&
            audits.some((item) => item.action === "execution_succeeded");
        process.stdout.write(`${JSON.stringify({
            ok,
            taskId: task.id,
            state: saved.get(task.id)?.state,
            execution: {
                status: execution.status,
                testPassed: execution.testResult?.passed,
                diffStat: execution.diffStat,
                feature,
            },
            stages,
            notification: notifications.at(-1)?.title,
        }, null, 2)}\n`);
        if (!ok)
            process.exitCode = 1;
    }
    finally {
        await rm(dir, { recursive: true, force: true });
    }
}
void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
});
//# sourceMappingURL=e2e-execution.js.map