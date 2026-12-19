import { execFile } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createLogger } from "./logger.js";
import { toErrorMessage, truncate } from "./util.js";
const execFileAsync = promisify(execFile);
export class GitExecutor {
    options;
    logger;
    constructor(options) {
        this.options = options;
        this.logger = options.logger ?? createLogger({ scope: "executor" });
    }
    async prepare(repo, taskId, options = {}) {
        const repoRoot = await realpath(repo.path);
        const info = await stat(repoRoot);
        if (!info.isDirectory())
            throw new Error(`repo path is not a directory: ${repoRoot}`);
        const topLevel = (await this.git(repoRoot, ["rev-parse", "--show-toplevel"])).trim();
        if ((await realpath(topLevel)) !== repoRoot) {
            throw new Error(`repo path is not the git top-level: ${repoRoot}`);
        }
        const baseCommit = (await this.git(repoRoot, ["rev-parse", repo.defaultBranch])).trim();
        const safeTaskId = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
        const branch = `atme/${safeTaskId}-${Date.now().toString(36)}`;
        const worktreeRoot = options.root ?? this.options.worktreeRoot;
        const worktreePath = options.name
            ? join(worktreeRoot, options.name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80))
            : join(worktreeRoot, safeTaskId, Date.now().toString(36));
        await mkdir(options.name ? worktreeRoot : join(worktreeRoot, safeTaskId), { recursive: true });
        await this.git(repoRoot, [
            "worktree",
            "add",
            "-b",
            branch,
            worktreePath,
            repo.defaultBranch,
        ]);
        this.logger.info("worktree created", { repoId: repo.id, branch, worktreePath, baseCommit });
        return { path: worktreePath, branch, baseCommit };
    }
    async runConfiguredCommands(repo, worktree) {
        const commands = [...repo.lintCommand, ...repo.testCommand];
        if (commands.length === 0) {
            return { passed: true, summary: "no test/lint command configured" };
        }
        for (const command of commands) {
            if (!Array.isArray(command) || command.length === 0)
                continue;
            const [file, ...args] = command;
            if (!file)
                continue;
            try {
                const result = await execFileAsync(file, args, {
                    cwd: worktree.path,
                    timeout: this.options.timeoutMs,
                    maxBuffer: 4 * 1024 * 1024,
                    env: {
                        ...process.env,
                        CI: "1",
                        GIT_TERMINAL_PROMPT: "0",
                    },
                });
                this.logger.info("command passed", {
                    command: command.join(" "),
                    stdout: truncate(result.stdout ?? "", 500),
                });
            }
            catch (error) {
                const stdout = extractOutput(error, "stdout");
                const stderr = extractOutput(error, "stderr");
                return {
                    passed: false,
                    summary: truncate(`command failed: ${command.join(" ")}\n${stderr || stdout || toErrorMessage(error)}`, 1500),
                };
            }
        }
        return { passed: true, summary: "all commands passed" };
    }
    async diffStat(worktree) {
        const stat = await this.git(worktree.path, ["diff", "--stat"]);
        const status = await this.git(worktree.path, ["status", "--porcelain"]);
        return truncate(`${stat}\n${status}`.trim(), 2000);
    }
    async commitState(worktree) {
        return (await this.git(worktree.path, ["rev-parse", "HEAD"])).trim();
    }
    async hasChanges(worktree) {
        return (await this.git(worktree.path, ["status", "--porcelain"])).trim().length > 0;
    }
    async commitAll(worktree, message) {
        if (!(await this.hasChanges(worktree))) {
            return (await this.git(worktree.path, ["rev-parse", "HEAD"])).trim();
        }
        await this.git(worktree.path, ["add", "-A"]);
        await this.git(worktree.path, [
            "-c",
            "user.name=atme-proxy",
            "-c",
            "user.email=atme-proxy@local",
            "commit",
            "-m",
            message,
        ]);
        const commit = (await this.git(worktree.path, ["rev-parse", "HEAD"])).trim();
        this.logger.info("worktree changes committed", {
            branch: worktree.branch,
            commit,
        });
        return commit;
    }
    async push(worktree) {
        let remoteUrl = "";
        try {
            remoteUrl = (await this.git(worktree.path, ["remote", "get-url", "origin"])).trim();
        }
        catch {
            throw new Error("仓库未配置 origin 远端，无法推送分支");
        }
        if (!remoteUrl)
            throw new Error("仓库未配置 origin 远端，无法推送分支");
        await this.git(worktree.path, ["push", "-u", "origin", worktree.branch]);
        return { branch: worktree.branch, remoteUrl };
    }
    async merge(repoPath, defaultBranch, worktree) {
        const repoRoot = await realpath(repoPath);
        const current = (await this.git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
        const target = defaultBranch && defaultBranch !== "HEAD" ? defaultBranch : current;
        if (current !== target) {
            throw new Error(`主仓当前分支是 ${current}，不是 ${target}；请先切回默认分支再合并`);
        }
        const dirty = (await this.git(repoRoot, ["status", "--porcelain"])).trim();
        if (dirty)
            throw new Error("主仓有未提交改动，拒绝自动合并");
        await this.git(repoRoot, [
            "-c",
            "user.name=atme-proxy",
            "-c",
            "user.email=atme-proxy@local",
            "merge",
            "--no-ff",
            worktree.branch,
            "-m",
            `merge ${worktree.branch}`,
        ]);
        const commit = (await this.git(repoRoot, ["rev-parse", "HEAD"])).trim();
        return { branch: worktree.branch, commit };
    }
    async ensurePullRequestTool() {
        try {
            await execFileAsync("gh", ["auth", "status"], {
                timeout: this.options.timeoutMs,
                maxBuffer: 1024 * 1024,
                env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            });
        }
        catch (error) {
            const detail = toErrorMessage(error);
            throw new Error(`gh CLI 不可用或未登录：${truncate(detail, 300)}`);
        }
    }
    async createPullRequest(worktree, input) {
        const base = input.base && input.base !== "HEAD" ? input.base : undefined;
        try {
            const result = await execFileAsync("gh", [
                "pr",
                "create",
                "--head",
                worktree.branch,
                ...(base ? ["--base", base] : []),
                "--title",
                input.title,
                "--body",
                input.body,
            ], {
                cwd: worktree.path,
                timeout: this.options.timeoutMs,
                maxBuffer: 1024 * 1024,
                env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            });
            const url = (result.stdout ?? "").trim().split(/\s+/).pop() ?? "";
            if (!/^https?:\/\//.test(url)) {
                throw new Error(`gh pr create 未返回 PR 链接：${truncate(result.stdout ?? "", 200)}`);
            }
            return { url };
        }
        catch (error) {
            const output = [
                toErrorMessage(error),
                error.stdout,
                error.stderr,
            ]
                .filter((value) => typeof value === "string")
                .join("\n");
            const existing = output.match(/https?:\/\/[^\s)\]]+/);
            if (/already exists|已存在|already a pull request/i.test(output) && existing) {
                return { url: existing[0] };
            }
            throw error;
        }
    }
    async tag(worktree, name) {
        const tagName = name.trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(tagName)) {
            throw new Error("tag 名不合法，只能使用字母、数字和 . _ / -");
        }
        const existing = (await this.git(worktree.path, ["tag", "--list", tagName])).trim();
        if (existing)
            throw new Error(`tag 已存在：${tagName}`);
        await this.git(worktree.path, [
            "-c",
            "user.name=atme-proxy",
            "-c",
            "user.email=atme-proxy@local",
            "tag",
            "-a",
            tagName,
            "-m",
            `task delivery ${tagName}`,
        ]);
        return tagName;
    }
    async pushTag(worktree, name) {
        try {
            await this.git(worktree.path, ["push", "origin", name]);
            return true;
        }
        catch {
            return false;
        }
    }
    async cleanupClean(worktree, repoPath, defaultBranch) {
        try {
            await stat(worktree.path);
        }
        catch {
            return "missing";
        }
        try {
            const dirty = (await this.git(worktree.path, ["status", "--porcelain"])).trim();
            if (dirty)
                return "dirty";
            const target = !defaultBranch || defaultBranch === "HEAD"
                ? (await this.git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
                : defaultBranch;
            if (target && target !== "HEAD") {
                try {
                    await this.git(repoPath, ["merge-base", "--is-ancestor", worktree.branch, target]);
                }
                catch {
                    return "unmerged";
                }
            }
            await this.git(repoPath, ["worktree", "remove", worktree.path]).catch(async () => {
                await this.git(dirname(worktree.path), ["worktree", "remove", worktree.path]);
            });
            await this.git(repoPath, ["branch", "-D", worktree.branch]).catch(() => undefined);
            await this.git(repoPath, ["worktree", "prune"]).catch(() => undefined);
            return "removed";
        }
        catch (error) {
            this.logger.warn("worktree cleanup skipped/failed", {
                worktree: worktree.path,
                branch: worktree.branch,
                error: toErrorMessage(error),
            });
            return "failed";
        }
    }
    async cleanup(worktree) {
        try {
            await this.git(dirname(worktree.path), ["worktree", "remove", "--force", worktree.path]);
            await this.git(dirname(worktree.path), ["branch", "-D", worktree.branch]);
        }
        catch (error) {
            this.logger.warn("worktree cleanup failed", {
                worktree: worktree.path,
                branch: worktree.branch,
                error: toErrorMessage(error),
            });
        }
    }
    async git(cwd, args) {
        const result = await execFileAsync("git", ["-C", cwd, ...args], {
            timeout: this.options.timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        return result.stdout ?? "";
    }
}
function extractOutput(error, key) {
    if (typeof error === "object" && error !== null && key in error) {
        const value = error[key];
        if (typeof value === "string")
            return value;
        if (Buffer.isBuffer(value))
            return value.toString("utf8");
    }
    return "";
}
//# sourceMappingURL=executor.js.map