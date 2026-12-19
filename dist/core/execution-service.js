import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { repoById } from "./opencode.js";
import { Semaphore } from "./rate-limit.js";
import { localTimestamp, readJsonFile, toErrorMessage, truncate, writeJsonAtomic } from "./util.js";
export class ExecutionService {
    options;
    slots;
    runHeartbeats = new Map();
    constructor(options) {
        this.options = options;
        this.slots = new Semaphore(options.config.policy.maxConcurrentExecutions);
    }
    async notifyTaskAction(input) {
        const group = input.task.chatName?.trim() || "群";
        if (this.options.sendOwnerNotification || this.options.sendOwnerNotificationResult) {
            try {
                const view = {
                    title: `${input.title} · ${group}`,
                    headerMeta: { right: input.task.state },
                    sections: [
                        {
                            title: input.task.title,
                            meta: input.task.state,
                            detail: input.detail,
                            ...(input.task.messageLink
                                ? { link: { label: "查看原消息", url: input.task.messageLink } }
                                : {}),
                        },
                    ],
                    footer: `${input.footer}\n任务ID：${input.task.id}`,
                    actions: [
                        ...input.actions,
                        { label: "删除", action: "task_delete_request", taskId: input.task.id, type: "danger" },
                    ],
                };
                const result = this.options.sendTaskStatusCard
                    ? await this.options.sendTaskStatusCard(input.task.id, view)
                    : this.options.sendOwnerNotificationResult
                        ? await this.options.sendOwnerNotificationResult(view)
                        : { ok: await this.options.sendOwnerNotification(view) };
                if (result.ok) {
                    if (result.messageId) {
                        await this.options.linkTaskMessage?.(input.task.chatId, result.messageId, input.task.id);
                    }
                    return;
                }
            }
            catch {
                // fall back to text
            }
        }
        await this.options.sendToApprover([
            `${input.title}：${input.task.title}`,
            input.detail,
            input.footer,
            `任务ID：${input.task.id}`,
        ].join("\n"));
    }
    deliveryActions(taskId, deliveries) {
        const canPush = deliveries.some((target) => target.allowPush);
        const canMerge = deliveries.some((target) => target.allowMerge);
        const canTag = deliveries.some((target) => target.allowTag);
        return [
            ...(canPush
                ? [{ label: "推送分支", action: "deliver_push", taskId, type: "primary" }]
                : []),
            ...(canMerge
                ? [{ label: "合并主干", action: "deliver_merge", taskId, type: "primary" }]
                : []),
            ...(canTag
                ? [{ label: "打 tag", action: "deliver_tag", taskId }]
                : []),
            ...(canPush
                ? [{ label: "推送并创建 PR", action: "deliver_pr", taskId, type: "primary" }]
                : []),
            { label: "暂不处理", action: "deliver_hold", taskId },
        ];
    }
    async finishAfterReview(task, execution, input) {
        const deliveries = execution.deliveries ?? [];
        const reviewLine = input.reviewText ? `\n评审：${input.reviewText}` : "";
        if (!deliveries.some((target) => target.allowPush || target.allowMerge || target.allowTag)) {
            task.state = "done";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.notifyTaskAction({
                title: "任务完成",
                task,
                detail: `${input.detail}${reviewLine}`,
                footer: "任务已完成；可以归档，不会删除审计和分析。",
                actions: [{ label: "归档", action: "task_archive", taskId: task.id }],
            });
            return;
        }
        task.state = "awaiting_merge";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        const branches = deliveries.map((target) => `${target.repoId}:${target.branch}`).join("；");
        await this.notifyTaskAction({
            title: "交付待确认",
            task,
            detail: [
                input.detail,
                reviewLine.trim(),
                `分支：${branches}`,
                "点下面按钮才会提交/推送/合并/打 tag；不点不会自动提交。",
            ].filter(Boolean).join("\n"),
            footer: "推送/合并/打 tag 由你主导；不会自动合并或 force push。",
            actions: this.deliveryActions(task.id, deliveries),
        });
    }
    executionPath(task) {
        return join(this.options.stateDirFor?.(task.chatId) ?? this.options.stateDir, "executions", `${task.id}.json`);
    }
    async readExecution(task) {
        try {
            const raw = await readFile(this.executionPath(task), "utf8");
            return JSON.parse(raw);
        }
        catch {
            return undefined;
        }
    }
    async writeExecution(task, execution) {
        await writeJsonAtomic(this.executionPath(task), execution);
        const workspaceDir = this.options.workspaceDirFor?.(task.chatId);
        if (workspaceDir) {
            await writeJsonAtomic(join(workspaceDir, "execution", `${task.id}.json`), execution);
        }
    }
    async sweepWorktrees(input) {
        const now = input.now ?? Date.now();
        const ttlMs = Math.max(0, input.ttlMs);
        const skipped = {};
        let removed = 0;
        for (const task of input.tasks) {
            const terminal = Boolean(task.archivedAt) ||
                ["done", "failed", "canceled", "rejected", "expired"].includes(task.state);
            if (!terminal)
                continue;
            if (!task.archivedAt && now - (task.updatedAt || task.createdAt) < ttlMs)
                continue;
            const execution = await this.readExecution(task);
            const deliveries = execution?.deliveries ?? [];
            if (!deliveries.length)
                continue;
            for (const target of deliveries) {
                const status = await this.options.executor.cleanupClean({
                    path: target.worktree,
                    branch: target.branch,
                    baseCommit: target.baseCommit,
                }, target.repoPath, target.defaultBranch);
                if (status === "removed")
                    removed += 1;
                else
                    skipped[status] = (skipped[status] ?? 0) + 1;
            }
        }
        return { removed, skipped };
    }
    async deliverTask(task, kind, actor) {
        if (task.state !== "awaiting_merge") {
            return { ok: false, text: "该任务不在待交付状态，可能已处理" };
        }
        const execution = await this.readExecution(task);
        if (!execution)
            return { ok: false, text: "找不到执行记录，无法交付" };
        const deliveries = execution.deliveries ?? [];
        if (kind === "hold") {
            task.state = "done";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            execution.delivery = {
                kind: "hold",
                actorId: actor.id,
                at: Date.now(),
                detail: "未推送，保留本地分支",
            };
            await this.writeExecution(task, execution);
            await this.options.audit.append({
                actor,
                action: "delivery_held",
                taskId: task.id,
                details: { branches: deliveries.map((target) => target.branch) },
            });
            await this.notifyTaskAction({
                title: "已暂不处理",
                task,
                detail: `改动保留在本地分支：${deliveries.map((target) => `${target.repoId}:${target.branch}`).join("；") || "（无）"}\n未推送、未合并、未打 tag。`,
                footer: "需要时可在本地分支继续处理；任务已标记完成。",
                actions: [{ label: "归档", action: "task_archive", taskId: task.id }],
            });
            return { ok: true, text: "已暂不处理，改动保留在本地分支" };
        }
        const applicable = deliveries.filter((target) => kind === "push" ? target.allowPush : kind === "merge" ? target.allowMerge : target.allowTag);
        if (applicable.length === 0) {
            return {
                ok: false,
                text: `该仓库未开启${kind === "push" ? "推送" : kind === "merge" ? "合并" : "打 tag"}权限`,
            };
        }
        const skipped = deliveries.filter((target) => !applicable.includes(target));
        const tagName = kind === "tag"
            ? `task-${task.id}`.replace(/[^A-Za-z0-9._/-]/g, "_")
            : undefined;
        const lines = [];
        const completed = (target) => {
            if (kind === "push")
                return Boolean(target.pushAt);
            if (kind === "merge")
                return Boolean(target.mergeAt);
            return Boolean(target.tagAt && target.tagName === tagName);
        };
        try {
            for (const target of applicable) {
                if (completed(target)) {
                    const label = kind === "push"
                        ? `已推送分支 ${target.branch}（已处理，跳过）`
                        : kind === "merge"
                            ? `已合并 ${target.branch}（已处理，跳过）`
                            : `已打 tag ${tagName}（已处理，跳过）`;
                    lines.push(`${target.repoId}: ${label}`);
                    continue;
                }
                const worktree = {
                    path: target.worktree,
                    branch: target.branch,
                    baseCommit: target.baseCommit,
                };
                const commit = await this.options.executor.commitAll(worktree, `task ${task.id}: ${truncate(task.title, 60)}`);
                if (kind === "push") {
                    const pushed = await this.options.executor.push(worktree);
                    target.pushAt = Date.now();
                    lines.push(`${target.repoId}: 已推送分支 ${pushed.branch}`);
                }
                else if (kind === "merge") {
                    const merged = await this.options.executor.merge(target.repoPath, target.defaultBranch, worktree);
                    target.mergeAt = Date.now();
                    const into = target.defaultBranch && target.defaultBranch !== "HEAD"
                        ? target.defaultBranch
                        : "当前分支";
                    lines.push(`${target.repoId}: 已合并 ${merged.branch} 到 ${into}（${merged.commit.slice(0, 8)}）`);
                }
                else if (kind === "tag" && tagName) {
                    await this.options.executor.tag(worktree, tagName);
                    const pushed = await this.options.executor.pushTag(worktree, tagName);
                    target.tagAt = Date.now();
                    target.tagName = tagName;
                    lines.push(`${target.repoId}: 已打 tag ${tagName}${pushed ? "（已推到 origin）" : "（仅本地）"}`);
                }
                lines.push(`  commit ${commit.slice(0, 8)}`);
                await this.writeExecution(task, execution);
            }
        }
        catch (error) {
            const message = toErrorMessage(error);
            await this.options.audit.append({
                actor,
                action: "delivery_failed",
                taskId: task.id,
                details: { kind, error: message },
            });
            await this.notifyTaskAction({
                title: "交付失败",
                task,
                detail: `${lines.length ? `${lines.join("\n")}\n` : ""}${message}`,
                footer: "任务仍处于待交付；修复后可重试，或选择「暂不处理」。",
                actions: this.deliveryActions(task.id, deliveries),
            });
            return { ok: false, text: `交付失败：${message}` };
        }
        if (skipped.length > 0) {
            lines.push(`未开启权限已跳过：${skipped.map((target) => target.repoId).join("、")}`);
        }
        task.state = "done";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        execution.delivery = {
            kind,
            actorId: actor.id,
            at: Date.now(),
            ...(tagName ? { tag: tagName } : {}),
            detail: lines.join("\n"),
        };
        await this.writeExecution(task, execution);
        await this.options.audit.append({
            actor,
            action: kind === "tag" ? "delivery_tagged" : kind === "merge" ? "delivery_merged" : "delivery_pushed",
            taskId: task.id,
            details: {
                branches: applicable.map((target) => target.branch),
                ...(tagName ? { tag: tagName } : {}),
            },
        });
        if (kind === "push" || kind === "merge") {
            const analysis = await this.options.latestAnalysis(task.id);
            if (analysis) {
                await this.options.approvals.append({
                    taskId: task.id,
                    analysisVersion: analysis.version,
                    planHash: analysis.planHash,
                    kind,
                    decision: "approved",
                    approvedBy: actor,
                    decidedAt: Date.now(),
                    createdAt: Date.now(),
                });
            }
        }
        await this.notifyTaskAction({
            title: "交付完成",
            task,
            detail: lines.join("\n"),
            footer: "任务已完成；可以归档，不会删除审计和分析。",
            actions: [{ label: "归档", action: "task_archive", taskId: task.id }],
        });
        return { ok: true, text: lines.join("\n") };
    }
    async createPullRequest(task, actor) {
        if (task.state !== "awaiting_merge") {
            return { ok: false, text: "该任务不在待交付状态，可能已处理" };
        }
        const execution = await this.readExecution(task);
        if (!execution)
            return { ok: false, text: "找不到执行记录，无法交付" };
        const deliveries = execution.deliveries ?? [];
        const applicable = deliveries.filter((target) => target.allowPush);
        if (applicable.length === 0) {
            return { ok: false, text: "该仓库未开启推送权限，无法创建 PR" };
        }
        if (!this.options.executor.createPullRequest) {
            return { ok: false, text: "当前执行器不支持创建 PR" };
        }
        const skipped = deliveries.filter((target) => !applicable.includes(target));
        const lines = [];
        const urls = [];
        try {
            if (this.options.executor.ensurePullRequestTool &&
                applicable.some((target) => !target.prUrl)) {
                await this.options.executor.ensurePullRequestTool();
            }
            for (const target of applicable) {
                if (target.prUrl) {
                    urls.push(target.prUrl);
                    lines.push(`${target.repoId}: 已创建 PR ${target.prUrl}（已处理，跳过）`);
                    continue;
                }
                const worktree = {
                    path: target.worktree,
                    branch: target.branch,
                    baseCommit: target.baseCommit,
                };
                const commit = await this.options.executor.commitAll(worktree, `task ${task.id}: ${truncate(task.title, 60)}`);
                let pushedBranch = target.branch;
                if (!target.pushAt) {
                    const pushed = await this.options.executor.push(worktree);
                    pushedBranch = pushed.branch;
                    target.pushAt = Date.now();
                    await this.writeExecution(task, execution);
                }
                const pr = await this.options.executor.createPullRequest(worktree, {
                    title: `task ${task.id}: ${truncate(task.title, 80)}`,
                    body: [
                        `任务：${task.title}`,
                        `任务ID：${task.id}`,
                        `提交：${commit.slice(0, 8)}`,
                        execution.diffStat ? `\n${execution.diffStat}` : "",
                    ]
                        .filter(Boolean)
                        .join("\n"),
                    ...(target.defaultBranch && target.defaultBranch !== "HEAD"
                        ? { base: target.defaultBranch }
                        : {}),
                });
                target.prUrl = pr.url;
                target.prAt = Date.now();
                await this.writeExecution(task, execution);
                urls.push(pr.url);
                lines.push(`${target.repoId}: 已推送 ${pushedBranch} 并创建 PR ${pr.url}`);
            }
        }
        catch (error) {
            const message = toErrorMessage(error);
            await this.options.audit.append({
                actor,
                action: "delivery_failed",
                taskId: task.id,
                details: { kind: "push", error: message },
            });
            await this.notifyTaskAction({
                title: "创建 PR 失败",
                task,
                detail: `${lines.length ? `${lines.join("\n")}\n` : ""}${message}`,
                footer: "任务仍处于待交付；修复后可重试，或选择「暂不处理」。",
                actions: this.deliveryActions(task.id, deliveries),
            });
            return { ok: false, text: `创建 PR 失败：${message}` };
        }
        if (skipped.length > 0) {
            lines.push(`未开启权限已跳过：${skipped.map((target) => target.repoId).join("、")}`);
        }
        task.state = "done";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        execution.prUrl = urls[0];
        execution.delivery = {
            kind: "push",
            actorId: actor.id,
            at: Date.now(),
            detail: lines.join("\n"),
        };
        await this.writeExecution(task, execution);
        await this.options.audit.append({
            actor,
            action: "delivery_pr_created",
            taskId: task.id,
            details: { urls, branches: applicable.map((target) => target.branch) },
        });
        const analysis = await this.options.latestAnalysis(task.id);
        if (analysis) {
            await this.options.approvals.append({
                taskId: task.id,
                analysisVersion: analysis.version,
                planHash: analysis.planHash,
                kind: "push",
                decision: "approved",
                approvedBy: actor,
                decidedAt: Date.now(),
                createdAt: Date.now(),
            });
        }
        await this.notifyTaskAction({
            title: "PR 已创建",
            task,
            detail: lines.join("\n"),
            footer: "任务已完成；可以归档，不会删除审计和分析。",
            actions: [{ label: "归档", action: "task_archive", taskId: task.id }],
        });
        return { ok: true, text: lines.join("\n") };
    }
    async startRun(task, role, stage) {
        const run = await this.options.startTaskRun?.({
            taskId: task.id,
            chatId: task.chatId,
            role,
            stage,
        });
        if (run) {
            const timer = setInterval(() => {
                void this.options.touchTaskRun?.(run.id, task.chatId).catch(() => undefined);
            }, 15_000);
            timer.unref?.();
            this.runHeartbeats.set(run.id, timer);
        }
        return run;
    }
    async attachRun(run, task, sessionId) {
        if (!run)
            return;
        await this.options.attachTaskRunSession?.(run.id, sessionId, task.chatId);
    }
    async finishRun(run, task, status) {
        if (!run)
            return;
        const timer = this.runHeartbeats.get(run.id);
        if (timer)
            clearInterval(timer);
        this.runHeartbeats.delete(run.id);
        await this.options.finishTaskRun?.(run.id, task.chatId, status);
    }
    async promptWithTimeout(sessionId, input, meta = { role: "execution" }) {
        if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
            throw new Error("今日 token 预算已用完（budget.maxTokensPerDay），已停止新的模型调用。");
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("execution timed out")), this.options.config.policy.executionTimeoutMinutes * 60_000);
        try {
            if (this.options.bridge.promptWithUsage) {
                const result = await this.options.bridge.promptWithUsage(sessionId, {
                    ...input,
                    signal: controller.signal,
                });
                this.options.onTokenUsage?.({
                    role: meta.role,
                    ...(meta.chatId ? { chatId: meta.chatId } : {}),
                    ...(meta.taskId ? { taskId: meta.taskId } : {}),
                    usage: result.usage,
                });
                return result.text;
            }
            return await this.options.bridge.prompt(sessionId, { ...input, signal: controller.signal });
        }
        finally {
            clearTimeout(timer);
        }
    }
    async reserveExecutionBudget() {
        const limit = this.options.config.budget.maxExecutionsPerDay;
        if (!Number.isFinite(limit) || limit <= 0) {
            return { ok: true, used: 0, limit };
        }
        const file = join(this.options.stateDir, "execution-budget.json");
        const today = localTimestamp(new Date()).slice(0, 10);
        const data = await readJsonFile(file, { version: 1, date: today, count: 0 }).catch(() => ({ version: 1, date: today, count: 0 }));
        const used = data.date === today && Number.isFinite(data.count) ? Math.max(0, data.count) : 0;
        if (used >= limit)
            return { ok: false, used, limit };
        await writeJsonAtomic(file, {
            version: 1,
            date: today,
            count: used + 1,
        });
        return { ok: true, used: used + 1, limit };
    }
    async ensureExecutionBudget(task) {
        const budget = await this.reserveExecutionBudget();
        if (budget.ok)
            return true;
        task.state = "failed";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        await this.notifyTaskAction({
            title: "任务执行失败",
            task,
            detail: `今日执行次数已达上限（${budget.used}/${budget.limit}），任务未开始；可在明天重试或调整 budget.maxExecutionsPerDay。`,
            footer: "任务不会自动重试；可重新分析或归档。",
            actions: [
                { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
            ],
        });
        await this.options.audit.append({
            actor: { system: true },
            action: "execution_budget_exceeded",
            taskId: task.id,
            details: { used: budget.used, limit: budget.limit },
        });
        return false;
    }
    async executeTask(task, planHash) {
        const analysis = await this.options.latestAnalysis(task.id);
        if (!analysis)
            throw new Error("analysis missing");
        const workspaceConfig = this.options.config.platforms.feishu.groups.find((group) => group.chatId === task.chatId)?.workspace;
        if (workspaceConfig) {
            const project = await this.options.resolveProject(task.chatId);
            if (!project.resolved)
                throw new Error("no workspace resolved; refusing to execute");
            if (!(await this.ensureExecutionBudget(task)))
                return;
            return this.executeInWorkspace(task, analysis, project.worktree, planHash, project.workspaceProjects, project.workspaceDocs, project.referenceProjects);
        }
        const repo = repoById(this.options.config.repos, analysis.repos[0] ?? "");
        if (!repo) {
            const project = await this.options.resolveProject(task.chatId);
            if (!project.resolved)
                throw new Error("no project resolved; refusing to execute");
            if (!(await this.ensureExecutionBudget(task)))
                return;
            const writable = (project.writableProjects ?? [project.worktree]).map((path) => ({
                name: basename(path).replace(/\.git$/, ""),
                path,
            }));
            return this.executeInWorkspace(task, analysis, join(this.options.stateDir, "worktrees"), planHash, writable, undefined, project.referenceProjects);
        }
        const approved = await this.options.approvals.latest(task.id, "develop");
        if (!approved || approved.decision !== "approved" || approved.planHash !== planHash) {
            throw new Error("approval missing or stale");
        }
        if (!(await this.ensureExecutionBudget(task)))
            return;
        const release = await this.slots.acquire();
        try {
            task.state = "executing";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            const execution = await this.runOpenCodeExecution(task, repo, analysis);
            await writeJsonAtomic(join(this.options.stateDirFor?.(task.chatId) ?? this.options.stateDir, "executions", `${task.id}.json`), execution);
            const workspaceDir = this.options.workspaceDirFor?.(task.chatId);
            if (workspaceDir) {
                await writeJsonAtomic(join(workspaceDir, "execution", `${task.id}.json`), execution);
            }
            if (execution.status === "succeeded") {
                await this.options.onExecutionStage?.(task, "评审执行", "正在进行只读评审");
                const review = await this.reviewExecution({
                    task,
                    analysis,
                    directory: execution.worktree,
                    summary: execution.testResult?.summary ?? execution.diffStat ?? "",
                    ...(execution.diffStat ? { diffStat: execution.diffStat } : {}),
                });
                if (review?.verdict === "changes") {
                    task.state = "needs_info";
                    task.updatedAt = Date.now();
                    await this.options.tasks.save(task);
                    await this.notifyTaskAction({
                        title: "任务评审未通过",
                        task,
                        detail: `分支：${execution.branch}\n${review.text}`,
                        footer: "可直接重新分析或归档；不会删除任务和审计。",
                        actions: [
                            { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                            { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                        ],
                    });
                }
                else {
                    await this.finishAfterReview(task, execution, {
                        detail: `分支：${execution.branch}\n${execution.diffStat ?? ""}`,
                        ...(review?.text ? { reviewText: review.text } : {}),
                    });
                }
            }
            else {
                task.state = "failed";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.notifyTaskAction({
                    title: "任务执行失败",
                    task,
                    detail: execution.error ?? "未知错误",
                    footer: "可直接重新分析或归档；不会删除任务和审计。",
                    actions: [
                        { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                        { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                    ],
                });
            }
            await this.options.audit.append({
                actor: { system: true },
                action: execution.status === "succeeded" ? "execution_succeeded" : "execution_failed",
                taskId: task.id,
                details: { branch: execution.branch, repo: execution.repoId },
            });
            await this.options.sessionManager.archiveTaskChildren(task.id);
        }
        finally {
            release();
        }
    }
    async resumePostExecution(task) {
        if (task.state !== "executing" && task.state !== "verifying")
            return false;
        const analysis = await this.options.latestAnalysis(task.id);
        if (!analysis)
            return false;
        const execution = await this.readExecution(task);
        if (!execution || execution.status !== "succeeded")
            return false;
        const release = await this.slots.acquire();
        try {
            const latest = await this.options.tasks.get(task.id).catch(() => undefined);
            if (latest?.state === "canceled")
                return false;
            task.state = "verifying";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.options.onExecutionStage?.(task, "评审执行", "恢复中断后的只读评审与交付");
            const review = await this.reviewExecution({
                task,
                analysis,
                directory: execution.worktree,
                summary: execution.testResult?.summary ?? execution.diffStat ?? "",
                ...(execution.diffStat ? { diffStat: execution.diffStat } : {}),
            });
            if (review?.verdict === "changes") {
                task.state = "needs_info";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.notifyTaskAction({
                    title: "任务评审未通过",
                    task,
                    detail: `工作空间：${execution.worktree}\n${review.text}`,
                    footer: "可直接重新分析或归档；不会删除任务和审计。",
                    actions: [
                        { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                        { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                    ],
                });
            }
            else {
                await this.finishAfterReview(task, execution, {
                    detail: `工作空间：${execution.worktree}\n${execution.testResult?.summary ?? ""}\n${execution.diffStat ?? ""}`,
                    ...(review?.text ? { reviewText: review.text } : {}),
                });
            }
            await this.options.audit.append({
                actor: { system: true },
                action: "execution_resumed",
                taskId: task.id,
                details: { worktree: execution.worktree, status: execution.status },
            });
            await this.options.sessionManager.archiveTaskChildren(task.id);
            return true;
        }
        finally {
            release();
        }
    }
    async isTaskCanceled(task) {
        const latest = await this.options.tasks.get(task.id).catch(() => undefined);
        return latest?.state === "canceled";
    }
    async finishCanceledExecution(task, run) {
        await this.finishRun(run, task, "canceled");
        await this.options.audit.append({
            actor: { system: true },
            action: "execution_canceled",
            taskId: task.id,
            details: { actor: "owner" },
        });
        await this.options.sessionManager.archiveTaskChildren(task.id);
    }
    async executeInWorkspace(task, analysis, workspaceRoot, planHash, workspaceProjects, workspaceDocs, readonlyProjects) {
        const approved = await this.options.approvals.latest(task.id, "develop");
        if (!approved || approved.decision !== "approved" || approved.planHash !== planHash) {
            throw new Error("approval missing or stale");
        }
        const release = await this.slots.acquire();
        const startedAt = Date.now();
        const run = await this.startRun(task, "execution", "executing");
        try {
            task.state = "executing";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            const projects = workspaceProjects ?? [];
            if (projects.length === 0) {
                throw new Error("workspace has no projects; configure with /工作空间 ... 添加");
            }
            const selected = projects.filter((project) => analysis.repos.includes(project.name));
            const targets = selected.length > 0 ? selected : projects;
            const taskWorkspace = join(workspaceRoot, "execution", `task-${task.id}-${Date.now().toString(36)}`);
            const worktrees = [];
            for (const project of targets) {
                const repo = {
                    id: project.name,
                    path: project.path,
                    defaultBranch: project.defaultBranch ?? "HEAD",
                    testCommand: project.testCommand ?? [],
                    lintCommand: project.lintCommand ?? [],
                    allowPush: project.allowPush ?? false,
                    allowMerge: project.allowMerge ?? false,
                    allowTag: project.allowTag ?? false,
                };
                const worktree = await this.options.executor.prepare(repo, task.id, {
                    root: join(taskWorkspace, "repos"),
                    name: project.name,
                });
                worktrees.push({ project, repo, worktree });
            }
            await this.options.onExecutionStage?.(task, "执行开发", "正在按已批准计划修改工作区");
            const prompt = this.workspaceExecutionPrompt(task, analysis, taskWorkspace, worktrees, workspaceDocs, readonlyProjects);
            const executionAgent = this.options.config.opencode.executionAgent ?? this.options.config.opencode.agent;
            const { sessionId, release: releaseChild } = await this.options.sessionManager.createChildSession({
                platform: task.platform,
                chatId: task.chatId,
                directory: taskWorkspace,
                title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                role: "execution",
                ...(this.options.conversationIdFor?.(task.platform, task.chatId)
                    ? { conversationId: this.options.conversationIdFor(task.platform, task.chatId) }
                    : {}),
                permission: this.options.executionPermissionFor?.({
                    writableProjects: targets.map((project) => project.path),
                    ...(readonlyProjects ? { referenceProjects: readonlyProjects } : {}),
                }) ?? this.options.executionPermission,
                ...(executionAgent ? { agent: executionAgent } : {}),
                taskId: task.id,
            });
            await this.attachRun(run, task, sessionId);
            let output = "";
            try {
                output = await this.promptWithTimeout(sessionId, {
                    directory: taskWorkspace,
                    title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                    text: prompt,
                }, { role: "execution", chatId: task.chatId, taskId: task.id });
            }
            finally {
                releaseChild();
                await this.options.sessionManager.finishSession(sessionId, `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`, taskWorkspace, "workspace_execution");
            }
            if (await this.isTaskCanceled(task)) {
                await this.finishCanceledExecution(task, run);
                return;
            }
            await this.options.onExecutionStage?.(task, "运行测试", "正在运行项目 test/lint 命令");
            const checks = await Promise.all(worktrees.map(async (item) => {
                const diff = await this.options.executor.diffStat(item.worktree);
                const check = await this.options.executor.runConfiguredCommands(item.repo, item.worktree);
                return {
                    name: item.project.name,
                    diff,
                    ...check,
                };
            }));
            const passed = checks.every((check) => check.passed);
            const diffs = checks.map((check) => `${check.name}:\n${check.diff}`);
            const checkSummary = checks
                .map((check) => `${check.name}: ${check.passed ? "passed" : "failed"}${check.summary ? ` - ${check.summary}` : ""}`)
                .join("\n");
            const diffStat = truncate(diffs.join("\n\n"), 4000);
            await this.options.onExecutionStage?.(task, "整理 diff", "正在汇总测试结果与 diff");
            const execution = {
                taskId: task.id,
                approvalPlanHash: analysis.planHash,
                repoId: targets.map((project) => project.name).join(","),
                worktree: taskWorkspace,
                branch: worktrees.map((item) => item.worktree.branch).join(","),
                baseCommit: worktrees.map((item) => item.worktree.baseCommit).join(","),
                status: passed ? "succeeded" : "failed",
                commands: targets.flatMap((project) => [
                    ...(project.lintCommand ?? []),
                    ...(project.testCommand ?? []),
                ]).map((command) => command.join(" ")),
                testResult: { passed, summary: checkSummary || "no test/lint command configured" },
                diffStat: diffStat || truncate(output, 1000),
                deliveries: worktrees.map((item) => ({
                    repoId: item.project.name,
                    repoPath: item.project.path,
                    defaultBranch: item.repo.defaultBranch,
                    worktree: item.worktree.path,
                    branch: item.worktree.branch,
                    baseCommit: item.worktree.baseCommit,
                    allowPush: item.repo.allowPush,
                    allowMerge: item.repo.allowMerge,
                    allowTag: item.repo.allowTag ?? false,
                })),
                startedAt,
                finishedAt: Date.now(),
                ...(passed ? {} : { error: checkSummary }),
            };
            await writeJsonAtomic(join(this.options.stateDirFor?.(task.chatId) ?? this.options.stateDir, "executions", `${task.id}.json`), execution);
            const workspaceDir = this.options.workspaceDirFor?.(task.chatId);
            if (workspaceDir) {
                await writeJsonAtomic(join(workspaceDir, "execution", `${task.id}.json`), execution);
            }
            await this.finishRun(run, task, passed ? "done" : "failed");
            if (passed) {
                await this.options.onExecutionStage?.(task, "评审执行", "正在进行只读评审");
                const review = await this.reviewExecution({
                    task,
                    analysis,
                    directory: taskWorkspace,
                    summary: execution.diffStat ?? "",
                    ...(execution.diffStat ? { diffStat: execution.diffStat } : {}),
                });
                if (review?.verdict === "changes") {
                    task.state = "needs_info";
                    task.updatedAt = Date.now();
                    await this.options.tasks.save(task);
                    await this.notifyTaskAction({
                        title: "任务评审未通过",
                        task,
                        detail: `工作空间：${taskWorkspace}\n${review.text}`,
                        footer: "可直接重新分析或归档；不会删除任务和审计。",
                        actions: [
                            { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                            { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                        ],
                    });
                }
                else {
                    await this.finishAfterReview(task, execution, {
                        detail: `工作空间：${taskWorkspace}\n${checkSummary}\n${execution.diffStat ?? ""}`,
                        ...(review?.text ? { reviewText: review.text } : {}),
                    });
                }
            }
            else {
                task.state = "failed";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.notifyTaskAction({
                    title: "任务执行失败",
                    task,
                    detail: `${checkSummary}\n${execution.diffStat}`,
                    footer: "可直接重新分析或归档；不会删除任务和审计。",
                    actions: [
                        { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                        { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                    ],
                });
            }
            await this.options.audit.append({
                actor: { system: true },
                action: passed ? "execution_succeeded" : "execution_failed",
                taskId: task.id,
                details: {
                    workspace: taskWorkspace,
                    projects: targets.map((project) => project.name),
                },
            });
            await this.options.sessionManager.archiveTaskChildren(task.id);
        }
        catch (error) {
            if (await this.isTaskCanceled(task)) {
                await this.finishCanceledExecution(task, run);
                return;
            }
            await this.finishRun(run, task, "failed");
            task.state = "failed";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.notifyTaskAction({
                title: "任务执行失败",
                task,
                detail: toErrorMessage(error),
                footer: "可直接重新分析或归档；不会删除任务和审计。",
                actions: [
                    { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                    { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                ],
            });
            throw error;
        }
        finally {
            release();
        }
    }
    async executeInWorktree(task, analysis, worktree, planHash, workspaceProjects, workspaceDocs) {
        const approved = await this.options.approvals.latest(task.id, "develop");
        if (!approved || approved.decision !== "approved" || approved.planHash !== planHash) {
            throw new Error("approval missing or stale");
        }
        const release = await this.slots.acquire();
        const run = await this.startRun(task, "execution", "executing");
        try {
            task.state = "executing";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            const prompt = this.executionPrompt(task, analysis, worktree, workspaceProjects, workspaceDocs);
            const executionAgent = this.options.config.opencode.executionAgent ?? this.options.config.opencode.agent;
            const { sessionId, release } = await this.options.sessionManager.createChildSession({
                platform: task.platform,
                chatId: task.chatId,
                directory: worktree,
                title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                role: "execution",
                ...(this.options.conversationIdFor?.(task.platform, task.chatId)
                    ? { conversationId: this.options.conversationIdFor(task.platform, task.chatId) }
                    : {}),
                permission: this.options.executionPermission,
                ...(executionAgent ? { agent: executionAgent } : {}),
                taskId: task.id,
            });
            await this.attachRun(run, task, sessionId);
            let output = "";
            try {
                output = await this.promptWithTimeout(sessionId, {
                    directory: worktree,
                    title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                    text: prompt,
                }, { role: "execution", chatId: task.chatId, taskId: task.id });
            }
            finally {
                release();
                await this.options.sessionManager.finishSession(sessionId, `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`, worktree, "task_execution");
            }
            const execution = {
                taskId: task.id,
                approvalPlanHash: analysis.planHash,
                repoId: analysis.repos[0] ?? "auto",
                worktree,
                branch: `atme/${task.id}`,
                baseCommit: "",
                status: "succeeded",
                commands: analysis.commands,
                testResult: { passed: true, summary: "executed in resolved project worktree" },
                diffStat: truncate(output, 1000),
                startedAt: Date.now(),
                finishedAt: Date.now(),
            };
            await writeJsonAtomic(join(this.options.stateDirFor?.(task.chatId) ?? this.options.stateDir, "executions", `${task.id}.json`), execution);
            if (await this.isTaskCanceled(task)) {
                await this.finishCanceledExecution(task, run);
                return;
            }
            await this.finishRun(run, task, "done");
            await this.options.onExecutionStage?.(task, "评审执行", "正在进行只读评审");
            const review = await this.reviewExecution({
                task,
                analysis,
                directory: worktree,
                summary: execution.diffStat ?? "",
                ...(execution.diffStat ? { diffStat: execution.diffStat } : {}),
            });
            if (review?.verdict === "changes") {
                task.state = "needs_info";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.notifyTaskAction({
                    title: "任务评审未通过",
                    task,
                    detail: `目录：${worktree}\n${review.text}`,
                    footer: "可直接重新分析或归档；不会删除任务和审计。",
                    actions: [
                        { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                        { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                    ],
                });
            }
            else {
                task.state = "done";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.notifyTaskAction({
                    title: "任务完成",
                    task,
                    detail: `目录：${worktree}\n${review?.text ? `${review.text}\n` : ""}${execution.diffStat}`,
                    footer: "任务已完成；可以归档，不会删除审计和分析。",
                    actions: [{ label: "归档", action: "task_archive", taskId: task.id }],
                });
            }
            await this.options.audit.append({
                actor: { system: true },
                action: "execution_succeeded",
                taskId: task.id,
                details: { worktree },
            });
            await this.options.sessionManager.archiveTaskChildren(task.id);
        }
        catch (error) {
            if (await this.isTaskCanceled(task)) {
                await this.finishCanceledExecution(task, run);
                return;
            }
            await this.finishRun(run, task, "failed");
            task.state = "failed";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.notifyTaskAction({
                title: "任务执行失败",
                task,
                detail: toErrorMessage(error),
                footer: "可直接重新分析或归档；不会删除任务和审计。",
                actions: [
                    { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                    { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                ],
            });
            throw error;
        }
        finally {
            release();
        }
    }
    async reviewExecution(input) {
        if (!this.options.config.subagents.enabled || !this.options.config.subagents.reviewer)
            return undefined;
        const title = `${this.options.config.opencode.sessionTitlePrefix}:execution-review:${input.task.id}`;
        const run = await this.startRun(input.task, "review", "reviewing");
        try {
            const { sessionId, release } = await this.options.sessionManager.createChildSession({
                platform: input.task.platform,
                chatId: input.task.chatId,
                directory: input.directory,
                title,
                role: "review",
                ...(this.options.conversationIdFor?.(input.task.platform, input.task.chatId)
                    ? { conversationId: this.options.conversationIdFor(input.task.platform, input.task.chatId) }
                    : {}),
                permission: this.options.readOnlyPermission,
                taskId: input.task.id,
            });
            await this.attachRun(run, input.task, sessionId);
            try {
                const review = await this.promptWithTimeout(sessionId, {
                    directory: input.directory,
                    title,
                    text: [
                        "你是只读评审。不要修改文件，不要执行写操作。",
                        "检查这次改动是否满足任务验收标准，指出风险或遗漏。",
                        "第一行必须只输出：结论：通过 或 结论：需修改。",
                        "总输出最多 5 行，结论后给发现。",
                        `任务：${input.task.title}`,
                        `验收标准：${input.analysis.acceptanceCriteria.length > 0 ? truncate(input.analysis.acceptanceCriteria.join("；"), 800) : "未提供"}`,
                        `计划文件：${input.analysis.files?.length ? truncate(input.analysis.files.join("；"), 800) : "未提供"}`,
                        `执行计划：${input.analysis.plan.length > 0 ? truncate(input.analysis.plan.map((step) => step.detail ? `${step.step}：${step.detail}` : step.step).join("；"), 800) : "未提供"}`,
                        `执行摘要：${truncate(input.summary, 800)}`,
                        ...(input.diffStat ? [`diff：${truncate(input.diffStat, 1200)}`] : []),
                    ].join("\n"),
                }, { role: "review", chatId: input.task.chatId, taskId: input.task.id });
                const text = truncate(review.trim(), 800);
                const conclusion = /结论\s*[:：]\s*(通过|需修改)/.exec(text)?.[1];
                const verdict = conclusion === "需修改" || /不通过|未通过/.test(text)
                    ? "changes"
                    : "passed";
                await this.finishRun(run, input.task, verdict === "changes" ? "needs_info" : "done");
                return { verdict, text };
            }
            finally {
                release();
                await this.options.sessionManager.finishSession(sessionId, title, input.directory, "task_review");
            }
        }
        catch (error) {
            await this.finishRun(run, input.task, "failed");
            this.options.logger.warn("execution review failed", {
                taskId: input.task.id,
                error: toErrorMessage(error),
            });
            return undefined;
        }
    }
    async runOpenCodeExecution(task, repo, analysis) {
        const startedAt = Date.now();
        let worktree;
        const run = await this.startRun(task, "execution", "executing");
        try {
            worktree = await this.options.executor.prepare(repo, task.id);
            const prompt = this.executionPrompt(task, analysis, worktree.path);
            const executionAgent = this.options.config.opencode.executionAgent ?? this.options.config.opencode.agent;
            const { sessionId, release } = await this.options.sessionManager.createChildSession({
                platform: task.platform,
                chatId: task.chatId,
                directory: worktree.path,
                title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                role: "execution",
                permission: this.options.executionPermission,
                ...(executionAgent ? { agent: executionAgent } : {}),
                taskId: task.id,
            });
            let output = "";
            try {
                output = await this.promptWithTimeout(sessionId, {
                    directory: worktree.path,
                    title: `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`,
                    text: prompt,
                }, { role: "execution", chatId: task.chatId, taskId: task.id });
            }
            finally {
                release();
                await this.options.sessionManager.finishSession(sessionId, `${this.options.config.opencode.sessionTitlePrefix}:exec:${task.id}`, worktree.path, "task_execution");
            }
            const testResult = await this.options.executor.runConfiguredCommands(repo, worktree);
            const diffStat = await this.options.executor.diffStat(worktree);
            const head = await this.options.executor.commitState(worktree);
            void head;
            void output;
            await this.finishRun(run, task, testResult.passed ? "done" : "failed");
            return {
                taskId: task.id,
                approvalPlanHash: analysis.planHash,
                repoId: repo.id,
                worktree: worktree.path,
                branch: worktree.branch,
                baseCommit: worktree.baseCommit,
                status: testResult.passed ? "succeeded" : "failed",
                commands: [...repo.lintCommand, ...repo.testCommand].map((command) => command.join(" ")),
                testResult,
                diffStat,
                deliveries: [
                    {
                        repoId: repo.id,
                        repoPath: repo.path,
                        defaultBranch: repo.defaultBranch,
                        worktree: worktree.path,
                        branch: worktree.branch,
                        baseCommit: worktree.baseCommit,
                        allowPush: repo.allowPush,
                        allowMerge: repo.allowMerge,
                        allowTag: repo.allowTag ?? false,
                    },
                ],
                startedAt,
                finishedAt: Date.now(),
                ...(testResult.passed ? {} : { error: testResult.summary }),
            };
        }
        catch (error) {
            await this.finishRun(run, task, "failed");
            return {
                taskId: task.id,
                approvalPlanHash: analysis.planHash,
                repoId: repo.id,
                worktree: worktree?.path ?? "",
                branch: worktree?.branch ?? "",
                baseCommit: worktree?.baseCommit ?? "",
                status: "failed",
                commands: [...repo.lintCommand, ...repo.testCommand].map((command) => command.join(" ")),
                startedAt,
                finishedAt: Date.now(),
                error: toErrorMessage(error),
            };
        }
    }
    workspaceExecutionPrompt(task, analysis, directory, worktrees, workspaceDocs, readonlyProjects) {
        return [
            "你已获得用户批准，在群工作空间内执行以下任务。",
            "只允许修改下面列出的工作树；不要 push，不要合并，不要打 tag，不要 force push，不要删除仓库。",
            "不同代码项目是平级关系；先判断修改属于哪个项目，再在对应工作树内修改。",
            "完成后检查各项目 diff，并在结果中说明修改了哪些项目。",
            `当前执行目录：${directory}`,
            "本次项目工作树：",
            ...worktrees.map((item) => `- ${item.project.name}: ${item.worktree.path}（base=${item.worktree.baseCommit}${item.project.description ? `，${item.project.description}` : ""}）`),
            ...worktrees.flatMap((item) => {
                const commands = [
                    ...(item.project.lintCommand ?? []).map((command) => `lint: ${command.join(" ")}`),
                    ...(item.project.testCommand ?? []).map((command) => `test: ${command.join(" ")}`),
                ];
                return commands.length > 0
                    ? [`${item.project.name} 执行命令：`, ...commands.map((command) => `- ${command}`)]
                    : [];
            }),
            ...(workspaceDocs?.length
                ? ["关键开发公共文档（可读取，未读不要编造内容）：", ...workspaceDocs.map((path) => `- ${path}`)]
                : []),
            ...(readonlyProjects?.length
                ? ["只读项目（可读不可改）：", ...readonlyProjects.map((path) => `- ${path}`)]
                : []),
            JSON.stringify({
                task: task.title,
                goal: analysis.goal,
                scope: analysis.scope,
                outOfScope: analysis.outOfScope,
                repos: analysis.repos,
                plan: analysis.plan,
                commands: analysis.commands,
                acceptance: analysis.acceptanceCriteria,
            }),
        ].join("\n");
    }
    executionPrompt(task, analysis, directory, workspaceProjects, workspaceDocs, readonlyProjects) {
        return [
            "你已获得用户批准，执行以下任务。",
            "只允许在指定工作目录内修改；不要 push，不要合并，不要打 tag，不要 force push，不要删除仓库。",
            "完成后运行测试与 lint（如已配置），并报告 diff 摘要。",
            workspaceProjects?.length ? `当前工作空间：${directory}` : `当前项目目录：${directory}`,
            ...(workspaceProjects?.length
                ? [
                    "工作空间内代码项目（平级，按任务选择涉及项目）：",
                    ...workspaceProjects.map((project) => `- ${project.name}: ${project.path}${project.description ? `（${project.description}）` : ""}`),
                ]
                : []),
            ...(workspaceDocs?.length
                ? ["关键开发公共文档（可读取，未读不要编造内容）：", ...workspaceDocs.map((path) => `- ${path}`)]
                : []),
            ...(readonlyProjects?.length
                ? ["只读项目（可读不可改）：", ...readonlyProjects.map((path) => `- ${path}`)]
                : []),
            JSON.stringify({
                task: task.title,
                goal: analysis.goal,
                scope: analysis.scope,
                outOfScope: analysis.outOfScope,
                plan: analysis.plan,
                commands: analysis.commands,
                acceptance: analysis.acceptanceCriteria,
            }),
        ].join("\n");
    }
}
//# sourceMappingURL=execution-service.js.map