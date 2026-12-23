import { join } from "node:path";
import { deterministicVerification, mergeVerification, parseVerification, } from "./analysis-verify.js";
import { parseAnalysis } from "./analysis.js";
import { buildAnalysisPrompt } from "./prompts.js";
import { classifyLlmCriticalError } from "./llm-error.js";
import { makeDedupKey } from "./relevance.js";
import { formatLocalTime, sha256, sleep, toErrorMessage, truncate, writeJsonAtomic } from "./util.js";
export class TaskService {
    options;
    constructor(options) {
        this.options = options;
    }
    async isAnalysisCanceled(taskId) {
        const current = await this.options.tasks.get(taskId).catch(() => undefined);
        return Boolean(current &&
            (current.state === "canceled" ||
                current.state === "rejected" ||
                current.state === "done" ||
                current.archivedAt));
    }
    buildSupplementFollowupPrompt(supplements) {
        const lines = supplements.map((item) => `- ${item.senderName ?? item.senderId}（${formatLocalTime(item.createdAt)}）：${item.text}`);
        return [
            "分析过程中收到以下新的补充信息：",
            ...lines,
            "请在当前会话已有分析基础上增量更新结论：不要重复已经完成的排查，不要修改文件，不要执行写操作。",
            "仍然只输出严格 JSON（不要 Markdown 代码块，不要额外说明），字段与之前一致：needs_info, deliverable, report, goal, scope, out_of_scope, repos, files, plan, commands, risks, open_questions, acceptance_criteria, estimate, assumptions, checked。",
            "保留仍然成立的结论，并根据补充修正目标、范围、计划、风险、待确认项和验收标准。",
        ].join("\n");
    }
    async analyzeTask(task) {
        const startedAt = Date.now();
        const consumedSupplementIds = new Set((task.supplements ?? []).map((item) => item.messageId));
        task.analysisStartedAt = startedAt;
        task.updatedAt = startedAt;
        await this.options.tasks.save(task);
        const longTimer = setTimeout(() => {
            void this.notifyLongAnalysis(task);
        }, 120_000);
        longTimer.unref?.();
        const run = await this.options.startTaskRun?.({
            taskId: task.id,
            chatId: task.chatId,
            role: "analysis",
            stage: "analyzing",
            status: "queued",
        });
        const heartbeat = run
            ? setInterval(() => {
                void this.options.touchTaskRun?.(run.id, task.chatId).catch(() => undefined);
            }, 15_000)
            : undefined;
        const controller = new AbortController();
        const idleTimeoutMs = this.options.config.concurrency.analysisTimeoutMs;
        const maxTimeoutMs = this.options.config.concurrency.analysisMaxTimeoutMs ?? 30 * 60_000;
        const analysisStartAt = Date.now();
        let lastActiveAt = analysisStartAt;
        let analysisSessionId;
        let analysisDirectory = await this.analysisDirectory(task).catch(() => undefined);
        let statusChecking = false;
        const checkIntervalMs = Math.max(20, Math.min(10_000, Math.floor(idleTimeoutMs / 3)));
        const timer = setInterval(() => {
            if (controller.signal.aborted || statusChecking)
                return;
            const now = Date.now();
            if (now - analysisStartAt > maxTimeoutMs) {
                controller.abort(new Error("analysis hard timed out"));
                return;
            }
            if (!analysisSessionId || !analysisDirectory) {
                if (now - lastActiveAt > idleTimeoutMs) {
                    controller.abort(new Error("analysis idle timed out"));
                }
                return;
            }
            const sessionId = analysisSessionId;
            const directory = analysisDirectory;
            statusChecking = true;
            const statusPromise = this.options.sessionManager.sessionStatus
                ? this.options.sessionManager.sessionStatus(sessionId, directory)
                : Promise.resolve("unknown");
            void statusPromise
                .then((state) => {
                if (state === "busy" || state === "retry") {
                    lastActiveAt = Date.now();
                    return;
                }
                if (Date.now() - lastActiveAt > idleTimeoutMs) {
                    controller.abort(new Error("analysis idle timed out"));
                }
            })
                .catch(() => {
                if (Date.now() - lastActiveAt > idleTimeoutMs) {
                    controller.abort(new Error("analysis idle timed out"));
                }
            })
                .finally(() => {
                statusChecking = false;
            });
        }, checkIntervalMs);
        timer.unref?.();
        let analysis;
        let verification;
        try {
            if (await this.isAnalysisCanceled(task.id)) {
                if (run)
                    await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
                return;
            }
            await this.options.onAnalysisStage?.(task, "读取上下文", "正在整理原消息、群上下文和文件");
            analysis = await this.buildAnalysis(task, controller.signal, async (sessionId) => {
                analysisSessionId = sessionId;
                if (run)
                    await this.options.attachTaskRunSession?.(run.id, sessionId, task.chatId);
            });
            if (await this.isAnalysisCanceled(task.id)) {
                if (run)
                    await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
                return;
            }
            let supplementRounds = 0;
            while (analysisSessionId) {
                const latest = (await this.options.tasks.get(task.id)) ?? task;
                if (latest.supplements)
                    task.supplements = latest.supplements;
                const pendingSupplements = (latest.supplements ?? []).filter((item) => !consumedSupplementIds.has(item.messageId));
                if (pendingSupplements.length === 0)
                    break;
                if (await this.isAnalysisCanceled(task.id)) {
                    if (run)
                        await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
                    return;
                }
                if (supplementRounds >= 4) {
                    this.options.logger.warn("analysis supplement follow-up limit reached", {
                        taskId: task.id,
                        pending: pendingSupplements.length,
                    });
                    break;
                }
                supplementRounds += 1;
                await this.options.onAnalysisStage?.(task, "处理补充", `收到 ${pendingSupplements.length} 条补充，正在同一分析会话中更新结论`);
                const directory = analysisDirectory ?? (await this.analysisDirectory(task).catch(() => undefined));
                if (!directory)
                    break;
                let raw;
                try {
                    raw = await this.options.sessionManager.prompt(analysisSessionId, {
                        directory,
                        title: `${this.options.config.opencode.sessionTitlePrefix}:worker:analysis:${task.chatId}`,
                        text: this.buildSupplementFollowupPrompt(pendingSupplements),
                        signal: controller.signal,
                    }, { role: "analysis", chatId: task.chatId, taskId: task.id,
                        sourceMessageIds: pendingSupplements.map(item => item.messageId) });
                }
                catch (error) {
                    if (controller.signal.aborted)
                        throw error;
                    this.options.logger.warn("analysis supplement follow-up failed; falling back to rerun", {
                        taskId: task.id,
                        error: toErrorMessage(error),
                    });
                    break;
                }
                analysis = parseAnalysis(raw, latest, await this.analysisFallbackRepo(task));
                for (const item of pendingSupplements)
                    consumedSupplementIds.add(item.messageId);
            }
            if (await this.isAnalysisCanceled(task.id)) {
                if (run)
                    await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
                return;
            }
            await this.options.onAnalysisStage?.(task, "核实分析", "正在检查分析结果与证据");
            verification = await this.verifyAnalysis(task, analysis, controller.signal);
        }
        catch (error) {
            if (await this.isAnalysisCanceled(task.id)) {
                if (run)
                    await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
                return;
            }
            const timedOut = controller.signal.aborted;
            if (timedOut && analysisSessionId) {
                const directory = await this.analysisDirectory(task).catch(() => undefined);
                if (directory) {
                    const harvested = await this.harvestLateAnalysis(task, analysisSessionId, directory);
                    if (harvested) {
                        analysis = harvested;
                        verification = await this.verifyAnalysis(task, analysis, controller.signal);
                    }
                }
            }
            if (!analysis) {
                await this.failAnalysis(task, run, error, timedOut, analysisSessionId);
                return;
            }
        }
        finally {
            clearInterval(timer);
            clearTimeout(longTimer);
            if (heartbeat)
                clearInterval(heartbeat);
        }
        if (await this.isAnalysisCanceled(task.id)) {
            if (run)
                await this.options.finishTaskRun?.(run.id, task.chatId, "canceled");
            return;
        }
        analysis.verification = verification;
        const isReport = task.deliverable === "report" ||
            analysis.deliverable === "report" ||
            Boolean(analysis.report?.trim()) ||
            this.isReportTask(task);
        if (isReport) {
            analysis.needsInfo = false;
        }
        else if (verification?.drift === "major") {
            analysis.needsInfo = true;
            analysis.openQuestions = [
                ...new Set([...analysis.openQuestions, ...(verification?.reasons ?? [])]),
            ];
        }
        if (!isReport && (task.actionability ?? "task") === "task") {
            const missing = [];
            if (analysis.scope.length === 0)
                missing.push("缺少任务范围");
            if (analysis.plan.length === 0)
                missing.push("缺少执行计划");
            if (!analysis.files?.length)
                missing.push("缺少计划文件");
            if (analysis.acceptanceCriteria.length === 0)
                missing.push("缺少验收标准");
            if (missing.length > 0) {
                analysis.needsInfo = true;
                analysis.openQuestions = [
                    ...new Set([...analysis.openQuestions, ...missing]),
                ];
            }
        }
        const latestBeforeSave = await this.options.tasks.get(task.id);
        if (latestBeforeSave) {
            const existing = task.supplements ?? [];
            const seen = new Set(existing.map((item) => item.messageId));
            const extra = (latestBeforeSave.supplements ?? []).filter((item) => !seen.has(item.messageId));
            if (extra.length > 0)
                task.supplements = [...existing, ...extra];
            const pendingSupplement = (task.supplements ?? []).some((item) => !consumedSupplementIds.has(item.messageId));
            const legacyPending = Boolean(latestBeforeSave.analysisPendingAt) &&
                (task.supplements ?? []).length === 0;
            if (pendingSupplement || legacyPending) {
                task.analysisPendingAt = latestBeforeSave.analysisPendingAt ?? Date.now();
            }
            else {
                task.analysisPendingAt = undefined;
            }
        }
        await this.options.tasks.save(task);
        const stateDir = this.options.stateDirFor?.(task.chatId) ?? this.options.stateDir;
        await writeJsonAtomic(join(stateDir, "analyses", task.id, `${analysis.version}.json`), analysis);
        await writeJsonAtomic(join(stateDir, "analyses", task.id, "index.json"), { version: analysis.version });
        const workspaceDir = this.options.workspaceDirFor?.(task.chatId);
        if (workspaceDir) {
            await writeJsonAtomic(join(workspaceDir, "analysis", task.id, `${analysis.version}.json`), analysis);
            await writeJsonAtomic(join(workspaceDir, "analysis", task.id, "index.json"), { version: analysis.version });
        }
        this.rememberTaskOutcome(task, analysis);
        task.analysisRetryAt = undefined;
        task.analysisRetryCount = undefined;
        task.analysisLastError = undefined;
        const current = (await this.options.tasks.get(task.id)) ?? task;
        if (current.state === "done" || current.state === "rejected" || current.state === "canceled") {
            this.clearTaskOpenQuestions(current);
            current.lastAnalyzedAt = Date.now();
            current.updatedAt = Date.now();
            await this.options.tasks.save(current);
            await this.options.onAnalysisDone?.(current);
            return;
        }
        if (task.deliverable === "report" ||
            analysis.deliverable === "report" ||
            analysis.report?.trim() ||
            this.isReportTask(task)) {
            task.state = "done";
            this.clearTaskOpenQuestions(task);
            task.lastAnalyzedAt = Date.now();
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            if (run)
                await this.options.finishTaskRun?.(run.id, task.chatId, "done");
            await this.options.audit.append({
                actor: { system: true },
                action: "analysis_reported",
                taskId: task.id,
                details: { deliverable: "report" },
            });
            await this.options.publishTaskEvent?.({
                chatId: task.chatId,
                taskId: task.id,
                type: "analysis.completed",
                payload: { needsInfo: false, deliverable: "report" },
            });
            await this.options.onAnalysisDone?.(task);
            await this.options.sendToApprover(`分析报告：${task.title}
任务ID：${task.id}

${truncate(this.formatReport(analysis), 3800)}`);
            return;
        }
        task.state = analysis.needsInfo ? "needs_info" : "awaiting_approval";
        task.lastAnalyzedAt = Date.now();
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        let latest = await this.options.tasks.get(task.id);
        if (latest?.analysisPendingAt && latest.analysisPendingAt >= startedAt) {
            await sleep(1_500);
            latest = (await this.options.tasks.get(task.id)) ?? latest;
            const reruns = latest.analysisRerunCount ?? 0;
            if (reruns >= 2) {
                latest.analysisPendingAt = undefined;
                latest.updatedAt = Date.now();
                await this.options.tasks.save(latest);
                await this.notifyTaskAction({
                    title: "分析补充重跑已达上限",
                    task: latest,
                    detail: "收到分析中的补充，但自动重跑已达 2 次。",
                    footer: "可重新分析或归档；不会删除任务和审计。",
                    actions: [
                        { label: "重新分析", action: "task_reanalyze", taskId: latest.id },
                        { label: "归档/不再提醒", action: "task_archive", taskId: latest.id },
                    ],
                });
                if (run)
                    await this.options.finishTaskRun?.(run.id, latest.chatId, latest.state);
                return;
            }
            latest.analysisPendingAt = undefined;
            latest.analysisRerunCount = reruns + 1;
            latest.state = "analyzing";
            latest.updatedAt = Date.now();
            await this.options.tasks.save(latest);
            this.options.startAnalysis(latest);
            await this.notifyTaskAction({
                title: "补充后重新分析",
                task: latest,
                detail: `收到分析中的补充，已重新开始分析（${reruns + 1}/2）。`,
                footer: "分析完成后会发送结果；不会静默丢弃。",
                actions: [{ label: "取消任务", action: "task_cancel", taskId: latest.id }],
            });
            if (run)
                await this.options.finishTaskRun?.(run.id, latest.chatId, "analyzing");
            return;
        }
        if (run)
            await this.options.finishTaskRun?.(run.id, task.chatId, task.state);
        await this.options.audit.append({
            actor: { system: true },
            action: "analysis_verified",
            taskId: task.id,
            details: {
                drift: verification?.drift ?? "unknown",
                unverified: verification?.unverifiedIdentifiers.length ?? 0,
            },
        });
        await this.options.publishTaskEvent?.({
            chatId: task.chatId,
            taskId: task.id,
            type: "analysis.completed",
            payload: { needsInfo: analysis.needsInfo, drift: verification?.drift ?? "unknown" },
        });
        if (analysis.needsInfo) {
            task.lastNudgeAt = Date.now();
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.notifyTaskAction({
                title: "任务需要补充信息",
                task,
                detail: analysis.openQuestions.map((question) => `- ${question}`).join("\n"),
                footer: "回复补充后我会重跑；也可以直接重新分析或归档。",
                actions: [
                    { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                    { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                ],
            });
            return;
        }
        if (task.ownerDirect && this.options.autoExecute) {
            await this.options.autoExecute(task, analysis);
            return;
        }
        await this.options.sendApproval(task, analysis);
    }
    async appendSupplement(task, message) {
        const text = message.text.trim();
        if (!text)
            return task.state;
        if (/(清理|归档|删除|标记完成|完事|已完成|任务完成)/.test(text)) {
            return task.state;
        }
        const latest = (await this.options.tasks.get(task.id)) ?? task;
        if (latest.supplements?.some((item) => item.messageId === message.messageId)) {
            return latest.state;
        }
        latest.supplements = [
            ...(latest.supplements ?? []),
            {
                messageId: message.messageId,
                text,
                senderId: message.sender.id,
                ...(message.sender.displayName ? { senderName: message.sender.displayName } : {}),
                createdAt: message.createdAt,
            },
        ];
        latest.updatedAt = Date.now();
        await this.options.tasks.save(latest);
        Object.assign(task, latest);
        await this.options.audit.append({
            actor: { system: true },
            action: "task_supplement",
            taskId: task.id,
            details: { messageId: message.messageId },
        });
        await this.options.publishTaskEvent?.({
            chatId: latest.chatId,
            taskId: latest.id,
            type: "task.supplement",
            payload: { messageId: message.messageId },
        });
        return latest.state;
    }
    mergeRelatedMessages(task, messages) {
        let changed = false;
        const ids = new Set(task.messageIds);
        for (const item of messages) {
            if (!ids.has(item.messageId)) {
                task.messageIds.push(item.messageId);
                ids.add(item.messageId);
                changed = true;
            }
            const text = item.text.trim();
            if (text && !task.excerpt.includes(text)) {
                task.excerpt = truncate(`${task.excerpt}\n${text}`, 500);
                changed = true;
            }
        }
        const attachments = [...(task.attachments ?? [])];
        const seenAttachments = new Set(attachments.map((item) => `${item.kind}:${item.key ?? item.name ?? item.messageId ?? ""}`));
        for (const item of messages) {
            for (const attachment of item.attachments ?? []) {
                const key = `${attachment.kind}:${attachment.key ?? attachment.name ?? attachment.messageId ?? ""}`;
                if (seenAttachments.has(key))
                    continue;
                seenAttachments.add(key);
                attachments.push(attachment);
                changed = true;
            }
        }
        if (attachments.length !== (task.attachments ?? []).length)
            task.attachments = attachments;
        const earliest = Math.min(task.sourceAt ?? task.createdAt, ...messages.map((item) => item.createdAt));
        if (earliest < (task.sourceAt ?? task.createdAt)) {
            task.sourceAt = earliest;
            changed = true;
        }
        return changed;
    }
    async ensureTask(message, classification, source, options) {
        const taskHint = classification?.task;
        if (options?.sameTaskId && source === "group_scan") {
            const prior = await this.options.tasks.get(options.sameTaskId);
            if (prior && prior.chatId === message.chat.id && prior.platform === message.platform &&
                !prior.archivedAt && !prior.ownerDirect && prior.actionability === "task" &&
                ["candidate", "analyzing", "needs_info", "awaiting_approval"].includes(prior.state)) {
                const ids = [...new Set([message.messageId, ...(message.messageIds ?? [])])];
                if (ids.some((id) => !prior.messageIds.includes(id))) {
                    this.mergeRelatedMessages(prior, [message]);
                    prior.messageIds = [...new Set([...prior.messageIds, ...ids])];
                    prior.updatedAt = Date.now();
                    if (prior.state === "analyzing")
                        prior.analysisPendingAt = prior.updatedAt;
                    if (await this.options.tasks.saveWithLinks?.(prior, ids) !== true) {
                        await this.options.tasks.save(prior);
                        for (const id of ids)
                            await this.options.linkTaskMessage?.(prior.chatId, id, prior.id);
                    }
                    await this.options.audit.append({ actor: { system: true }, action: "task_related_merged",
                        taskId: prior.id, details: { messageIds: ids, source: "matter" } });
                }
                return prior;
            }
        }
        const title = taskHint?.title ?? truncate(message.text.split("\n")[0] ?? message.text, 60);
        const relatedRaw = options?.isolated
            ? [message]
            : (await this.options.relatedMergeMessages?.(message)) ?? [message];
        const relatedMessages = [...relatedRaw].sort((a, b) => a.createdAt - b.createdAt);
        const relatedIds = new Set(relatedMessages.map((item) => item.messageId));
        const dedupKey = makeDedupKey({
            platform: message.platform,
            chatId: message.chat.id,
            title,
            ...(taskHint?.topic ? { topic: taskHint.topic } : {}),
            project: taskHint?.project,
            requesterId: message.sender.id,
        });
        const existingId = this.options.tasks.findByDedupKey(dedupKey);
        const now = Date.now();
        if (existingId) {
            const existing = await this.options.tasks.get(existingId);
            if (existing) {
                let changed = this.mergeRelatedMessages(existing, relatedMessages);
                if (!existing.messageIds.includes(message.messageId) || options?.ownerDirect) {
                    if (!existing.messageIds.includes(message.messageId))
                        existing.messageIds.push(message.messageId);
                    if (options?.ownerDirect)
                        existing.ownerDirect = true;
                    if (options?.deliverable)
                        existing.deliverable = options.deliverable;
                    changed = true;
                }
                if (changed) {
                    existing.updatedAt = now;
                    await this.options.tasks.save(existing);
                }
                return existing;
            }
        }
        if (taskHint?.topic) {
            const recent = (await this.options.tasks.list()).find((item) => item.chatId === message.chat.id &&
                item.topic === taskHint.topic &&
                item.requester.id === message.sender.id &&
                now - item.updatedAt < 2 * 3600_000 &&
                !item.archivedAt &&
                !["done", "rejected", "canceled"].includes(item.state));
            if (recent) {
                this.mergeRelatedMessages(recent, relatedMessages);
                recent.messageIds = [...new Set([...recent.messageIds, message.messageId])];
                recent.attachments = [...(recent.attachments ?? []), ...(message.attachments ?? [])];
                recent.updatedAt = now;
                await this.options.tasks.save(recent);
                return recent;
            }
        }
        const activeStates = [
            "candidate",
            "analyzing",
            "needs_info",
            "awaiting_approval",
            "failed",
            "expired",
        ];
        const relatedTask = options?.isolated ? undefined : (await this.options.tasks.list()).find((item) => !item.archivedAt &&
            item.chatId === message.chat.id &&
            activeStates.includes(item.state) &&
            item.requester.id === message.sender.id &&
            item.messageIds.some((id) => relatedIds.has(id)) &&
            item.messageIds.some((id) => id !== message.messageId));
        if (relatedTask) {
            this.mergeRelatedMessages(relatedTask, relatedMessages);
            if (!relatedTask.messageIds.includes(message.messageId)) {
                relatedTask.messageIds.push(message.messageId);
            }
            relatedTask.updatedAt = now;
            await this.options.tasks.save(relatedTask);
            return relatedTask;
        }
        const task = {
            id: `task_${sha256(`${dedupKey}:${message.messageId}`).slice(0, 12)}`,
            platform: message.platform,
            chatId: message.chat.id,
            ...(this.options.conversationIdFor?.(message.platform, message.chat.id)
                ? {
                    conversationId: this.options.conversationIdFor(message.platform, message.chat.id),
                }
                : {}),
            ...(message.chat.name ? { chatName: message.chat.name } : {}),
            messageIds: [
                ...new Set([
                    ...relatedMessages.map((item) => item.messageId),
                    ...(message.messageIds ?? []),
                    message.messageId,
                ]),
            ],
            ...(message.messageLink ? { messageLink: message.messageLink } : {}),
            sourceAt: Math.min(message.createdAt, ...relatedMessages.map((item) => item.createdAt)),
            source,
            requester: message.sender,
            title,
            excerpt: truncate([...new Set(relatedMessages.map((item) => item.text.trim()).filter(Boolean))].join("\n"), 500) || truncate(message.text, 500),
            ...(taskHint?.topic ? { topic: taskHint.topic } : {}),
            ...(() => {
                const attachments = new Map();
                for (const item of relatedMessages) {
                    for (const attachment of item.attachments ?? []) {
                        const key = `${attachment.kind}:${attachment.key ?? attachment.name ?? attachment.messageId ?? ""}`;
                        if (!attachments.has(key))
                            attachments.set(key, attachment);
                    }
                }
                return attachments.size > 0 ? { attachments: [...attachments.values()] } : {};
            })(),
            ...(taskHint?.project ? { project: taskHint.project } : {}),
            ...(taskHint?.deadline ? { deadline: taskHint.deadline } : {}),
            keywords: this.options.config.filter.profile.keywords.filter((keyword) => message.text.includes(keyword)),
            relevance: {
                reason: classification?.reason ?? "mentioned",
                confidence: classification?.confidence ?? 1,
            },
            actionability: classification?.actionability ?? "task",
            ...(options?.ownerDirect ? { ownerDirect: true } : {}),
            dedupKey,
            state: "analyzing",
            createdAt: now,
            updatedAt: now,
        };
        const skipLinks = options?.noMessageLink === true;
        const atomicSave = skipLinks
            ? false
            : await this.options.tasks.saveWithLinks?.(task, task.messageIds);
        if (atomicSave !== true) {
            await this.options.tasks.save(task);
            if (!skipLinks) {
                for (const messageId of task.messageIds) {
                    await this.options.linkTaskMessage?.(task.chatId, messageId, task.id);
                }
            }
        }
        await this.options.audit.append({
            actor: { system: true },
            action: "task_created",
            taskId: task.id,
            details: { source, messageId: message.messageId },
        });
        await this.options.publishTaskEvent?.({
            chatId: task.chatId,
            taskId: task.id,
            type: "task.created",
            payload: { source },
        });
        const autoAnalyze = options?.autoAnalyze ??
            (source === "group_scan" ? false : this.options.config.policy.autoAnalyzeTasks);
        if (!autoAnalyze) {
            task.state = "candidate";
            task.updatedAt = Date.now();
            let group = task.chatName?.trim();
            if (!group && this.options.chatLabelFor) {
                try {
                    group = (await this.options.chatLabelFor(task.chatId))?.trim();
                }
                catch (error) {
                    this.options.logger.warn("failed to resolve task chat name", {
                        chatId: task.chatId,
                        error: toErrorMessage(error),
                    });
                }
            }
            group = group || "未知群";
            let sender = task.requester.displayName?.trim();
            if (!sender && this.options.senderLabelFor) {
                try {
                    sender = (await this.options.senderLabelFor(task.requester.id, task.messageIds[0]))?.trim();
                }
                catch (error) {
                    this.options.logger.warn("failed to resolve task sender name", {
                        userId: task.requester.id,
                        error: toErrorMessage(error),
                    });
                }
            }
            sender = sender || "成员";
            let messageLink = task.messageLink;
            if (!messageLink && this.options.messageLinkFor) {
                try {
                    messageLink = await this.options.messageLinkFor(task.chatId, task.messageIds[0]);
                }
                catch (error) {
                    this.options.logger.warn("failed to resolve task message link", {
                        chatId: task.chatId,
                        error: toErrorMessage(error),
                    });
                }
            }
            if (!task.chatName && group !== "未知群")
                task.chatName = group;
            if (!task.requester.displayName && sender !== "成员") {
                task.requester.displayName = sender;
            }
            if (!task.messageLink && messageLink)
                task.messageLink = messageLink;
            await this.options.tasks.save(task);
            const mentionLabels = [
                ...new Set((message.mentions ?? [])
                    .map((mention) => mention.displayName?.trim() || "成员")
                    .filter(Boolean)),
            ];
            const mentionMeta = mentionLabels.length > 0
                ? ` · ${mentionLabels.map((name) => `@${name}`).join(" ")}`
                : "";
            const meta = `${formatLocalTime(task.sourceAt ?? message.createdAt)} ${sender}${mentionMeta} · task`;
            const link = {
                label: messageLink ? "打开原消息" : "打开群聊",
                url: messageLink ??
                    `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(task.chatId)}`,
            };
            if (this.options.sendOwnerNotificationResult) {
                const result = await this.options.sendOwnerNotificationResult({
                    title: `候选任务 · ${group}`,
                    headerMeta: { right: meta },
                    sections: [
                        {
                            title: task.title,
                            meta: "待确认",
                            ...(task.excerpt
                                ? { quote: truncate(task.excerpt.replace(/\s+/g, " "), 160) }
                                : {}),
                            detail: "暂不自动分析",
                        },
                    ],
                    link,
                    footer: `如需分析，回复 /分析 ${task.id}`,
                    actions: [
                        { label: "开始分析", action: "candidate_analyze", taskId: task.id, type: "primary" },
                        { label: "暂不分析", action: "candidate_skip", taskId: task.id },
                        { label: "删除", action: "task_delete_request", taskId: task.id, type: "danger" },
                    ],
                });
                if (result.messageId) {
                    task.candidateMessageId = result.messageId;
                    await this.options.tasks.save(task);
                    await this.options.linkTaskMessage?.(task.chatId, result.messageId, task.id);
                    await this.options.recordTaskNotification?.({
                        taskId: task.id,
                        chatId: task.chatId,
                        kind: "candidate",
                        title: `候选任务 · ${group}`,
                        summary: truncate(task.title, 160),
                        cardMessageId: result.messageId,
                        ...(task.messageIds[0] ? { sourceMessageId: task.messageIds[0] } : {}),
                        ...(task.messageLink ? { sourceUrl: task.messageLink } : {}),
                    });
                }
            }
            else if (this.options.sendOwnerNotification) {
                await this.options.sendOwnerNotification({
                    title: `候选任务 · ${group}`,
                    headerMeta: { right: meta },
                    sections: [
                        {
                            title: task.title,
                            meta: "待确认",
                            ...(task.excerpt
                                ? { quote: truncate(task.excerpt.replace(/\s+/g, " "), 160) }
                                : {}),
                            detail: "暂不自动分析",
                        },
                    ],
                    link,
                    footer: `如需分析，回复 /分析 ${task.id}`,
                    actions: [
                        { label: "开始分析", action: "candidate_analyze", taskId: task.id, type: "primary" },
                        { label: "暂不分析", action: "candidate_skip", taskId: task.id },
                        { label: "删除", action: "task_delete_request", taskId: task.id, type: "danger" },
                    ],
                });
            }
            else {
                await this.options.sendToApprover([
                    "已记录候选任务，暂不自动分析",
                    `群：${group}`,
                    `${meta}`,
                    `任务：${task.title}`,
                    `如需分析，回复 /分析 ${task.id}`,
                    `群聊：${link.url}`,
                ].join("\n"));
            }
            return task;
        }
        this.options.startAnalysis(task);
        return task;
    }
    async notifyLongAnalysis(task) {
        await this.notifyTaskAction({
            title: "任务分析中",
            task,
            detail: "任务分析耗时较长，仍在进行。",
            footer: "完成后会发送结果；不会静默丢弃。",
            actions: [{ label: "取消任务", action: "task_cancel", taskId: task.id }],
        });
    }
    isReportTask(task) {
        const text = `${task.title}\n${task.excerpt}`;
        const reportWords = /(分析|评估|梳理|盘点|对比|调研|总结|报告|review|analy[sz]e|assess|survey|comparison|report)/i;
        const executeWords = /(修复|修改|开发|实现|添加|删除|重构|部署|上线|fix|implement|add|remove|refactor|deploy)/i;
        return reportWords.test(text) && !executeWords.test(text);
    }
    formatReport(analysis) {
        if (analysis.report?.trim())
            return analysis.report.trim();
        const sections = [];
        sections.push(`目标：${analysis.goal}`);
        if (analysis.scope.length > 0)
            sections.push(`范围：\n${analysis.scope.map((item) => `- ${item}`).join("\n")}`);
        if (analysis.checked?.length)
            sections.push(`已核实：\n${analysis.checked.map((item) => `- ${item}`).join("\n")}`);
        if (analysis.risks.length > 0)
            sections.push(`风险/缺口：\n${analysis.risks.map((item) => `- ${item}`).join("\n")}`);
        if (analysis.assumptions?.length)
            sections.push(`假设：\n${analysis.assumptions.map((item) => `- ${item}`).join("\n")}`);
        if (analysis.acceptanceCriteria.length > 0)
            sections.push(`验收/判断标准：\n${analysis.acceptanceCriteria.map((item) => `- ${item}`).join("\n")}`);
        return sections.join("\n\n");
    }
    async notifyTaskAction(input) {
        const group = input.task.chatName?.trim() ||
            (await this.options.chatLabelFor?.(input.task.chatId))?.trim() ||
            "群";
        const sourceAt = formatLocalTime(input.task.sourceAt ?? input.task.createdAt);
        const sourceLink = input.task.messageLink ??
            `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(input.task.chatId)}`;
        const association = [
            `来源群：${group}（${input.task.chatId}）`,
            `原消息时间：${sourceAt}`,
        ].join("\n");
        if (this.options.sendOwnerNotification || this.options.sendOwnerNotificationResult) {
            const view = {
                title: `${input.title} · ${group}`,
                headerMeta: { left: sourceAt, right: input.task.state },
                sections: [
                    {
                        title: input.task.title,
                        meta: input.task.state,
                        detail: `${association}\n${input.detail}`,
                        link: {
                            label: input.task.messageLink ? "查看原消息" : "打开群聊",
                            url: sourceLink,
                        },
                    },
                ],
                footer: `${input.footer}\n任务ID：${input.task.id}`,
                actions: [
                    ...input.actions,
                    { label: "删除", action: "task_delete_request", taskId: input.task.id, type: "danger" },
                ],
            };
            try {
                const result = this.options.sendTaskStatusCard
                    ? await this.options.sendTaskStatusCard(input.task.id, view)
                    : this.options.sendOwnerNotificationResult
                        ? await this.options.sendOwnerNotificationResult(view)
                        : { ok: await this.options.sendOwnerNotification(view) };
                if (result.ok) {
                    if (result.messageId) {
                        await this.options.linkTaskMessage?.(input.task.chatId, result.messageId, input.task.id);
                        await this.options.recordTaskNotification?.({
                            taskId: input.task.id,
                            chatId: input.task.chatId,
                            kind: "reminder",
                            title: input.title,
                            summary: truncate(input.task.title, 160),
                            cardMessageId: result.messageId,
                            ...(input.task.messageIds[0] ? { sourceMessageId: input.task.messageIds[0] } : {}),
                            ...(input.task.messageLink ? { sourceUrl: input.task.messageLink } : {}),
                        });
                    }
                    return;
                }
            }
            catch {
                // fall through to text
            }
        }
        await this.options.sendToApprover([
            `${input.title}：${input.task.title}`,
            association,
            input.detail,
            input.footer,
            `任务ID：${input.task.id}`,
        ].join("\n"));
    }
    rememberTaskOutcome(task, analysis) {
        if (!this.options.config.memory.enabled || !this.options.config.memory.extract)
            return;
        if (!this.options.config.memory.autoExtractFromAnalysis)
            return;
        const projectId = this.options.projectId(task.chatId);
        this.options.memory.upsert({
            platform: task.platform,
            chatId: task.chatId,
            ...(projectId ? { projectId } : {}),
            kind: "task",
            key: `task:${task.id}`,
            value: `${task.title}\n目标：${analysis.goal}\n验收：${analysis.acceptanceCriteria.join("；")}`,
            sourceMessageIds: task.messageIds,
            tags: ["task", ...(task.project ? [task.project] : []), ...task.keywords],
            confidence: 0.9,
            pinned: false,
        });
        if (analysis.openQuestions.length > 0) {
            this.options.memory.upsert({
                platform: task.platform,
                chatId: task.chatId,
                ...(projectId ? { projectId } : {}),
                kind: "decision",
                key: `task:${task.id}:open`,
                value: `待确认：${analysis.openQuestions.join("；")}`,
                sourceMessageIds: task.messageIds,
                tags: ["open_question"],
                confidence: 0.8,
                pinned: false,
            });
        }
        else {
            this.clearTaskOpenQuestions(task);
        }
        if (task.state === "done" || task.state === "rejected" || task.state === "canceled") {
            this.clearTaskOpenQuestions(task);
        }
        void this.options.memory.flush();
    }
    clearTaskOpenQuestions(task) {
        this.options.memory.deleteByKey?.(task.platform, task.chatId, "decision", `task:${task.id}:open`);
    }
    async buildAnalysis(task, signal, onSession) {
        const media = (await this.options.loadMedia?.(task)) ?? {
            attachments: [],
            documents: [],
        };
        const attachments = media.attachments;
        const mediaDocuments = media.documents;
        const workspaceConfig = this.options.config.platforms.feishu.groups.find((group) => group.chatId === task.chatId)?.workspace;
        if (workspaceConfig) {
            const project = await this.options.resolveProject(task.chatId);
            if (!project.resolved) {
                return this.missingProjectAnalysis(task);
            }
            return this.buildAnalysisInWorktree(task, project.worktree, signal, project.workspaceProjects, project.workspaceDocs, attachments, mediaDocuments, project.writableProjects, project.referenceProjects, onSession);
        }
        const repo = this.options.config.repos[0];
        if (!repo) {
            const project = await this.options.resolveProject(task.chatId);
            if (!project.resolved) {
                return this.missingProjectAnalysis(task);
            }
            return this.buildAnalysisInWorktree(task, project.worktree, signal, undefined, undefined, attachments, mediaDocuments, project.writableProjects, project.referenceProjects, onSession);
        }
        const ctx = await this.options.contextService.analysisContext(task);
        const attachmentTexts = ctx.documentHandled
            ? mediaDocuments.filter((text) => text.startsWith("[图片 OCR]"))
            : mediaDocuments;
        const prompt = buildAnalysisPrompt({
            task,
            repositoryIds: this.options.config.repos.map((item) => item.id),
            directory: repo.path,
            context: ctx,
            ...(attachmentTexts.length > 0 ? { attachmentTexts } : {}),
        });
        const analysisAgent = this.options.config.opencode.analysisAgent ?? this.options.config.opencode.agent;
        const raw = await this.options.sessionManager.runWorker({
            platform: task.platform,
            chatId: task.chatId,
            directory: repo.path,
            title: `${this.options.config.opencode.sessionTitlePrefix}:worker:analysis:${task.chatId}`,
            role: "analysis",
            taskId: task.id,
            sourceMessageIds: task.messageIds,
            ...(onSession ? { onSession } : {}),
            ...(this.options.conversationIdFor?.(task.platform, task.chatId)
                ? { conversationId: this.options.conversationIdFor(task.platform, task.chatId) }
                : {}),
            permission: this.options.readOnlyPermission,
            ...(analysisAgent ? { agent: analysisAgent } : {}),
            ...(this.options.config.analysis.model
                ? { model: this.options.config.analysis.model }
                : {}),
        }, prompt, signal, attachments);
        return parseAnalysis(raw, task, repo.id);
    }
    async buildAnalysisInWorktree(task, worktree, signal, workspaceProjects, workspaceDocs, attachments = [], mediaDocuments = [], writableProjects = [], referenceProjects = [], onSession) {
        const ctx = await this.options.contextService.analysisContext(task);
        const attachmentTexts = ctx.documentHandled
            ? mediaDocuments.filter((text) => text.startsWith("[图片 OCR]"))
            : mediaDocuments;
        const prompt = buildAnalysisPrompt({
            task,
            repositoryIds: workspaceProjects?.length
                ? workspaceProjects.map((project) => project.name)
                : this.options.config.repos.map((item) => item.id),
            directory: worktree,
            context: ctx,
            ...(workspaceProjects ? { workspaceProjects } : {}),
            ...(workspaceDocs ? { workspaceDocs } : {}),
            ...(writableProjects.length > 0 ? { writableProjects } : {}),
            ...(referenceProjects.length > 0 ? { readonlyProjects: referenceProjects } : {}),
            ...(task.attachments?.length
                ? { attachmentNames: task.attachments.map((item) => item.name ?? item.kind) }
                : {}),
            ...(attachmentTexts.length > 0 ? { attachmentTexts } : {}),
        });
        const analysisAgent = this.options.config.opencode.analysisAgent ?? this.options.config.opencode.agent;
        const raw = await this.options.sessionManager.runWorker({
            platform: task.platform,
            chatId: task.chatId,
            directory: worktree,
            title: `${this.options.config.opencode.sessionTitlePrefix}:worker:analysis:${task.chatId}`,
            role: "analysis",
            taskId: task.id,
            sourceMessageIds: task.messageIds,
            ...(onSession ? { onSession } : {}),
            ...(this.options.conversationIdFor?.(task.platform, task.chatId)
                ? { conversationId: this.options.conversationIdFor(task.platform, task.chatId) }
                : {}),
            permission: this.options.readOnlyPermission,
            ...(analysisAgent ? { agent: analysisAgent } : {}),
            ...(this.options.config.analysis.model
                ? { model: this.options.config.analysis.model }
                : {}),
        }, prompt, signal, attachments);
        return parseAnalysis(raw, task, workspaceProjects?.[0]?.name ?? "workspace");
    }
    async verifyAnalysis(task, analysis, signal) {
        const context = await this.options.contextService.analysisContext(task);
        const base = deterministicVerification(analysis, context.corpus);
        if (!this.options.config.subagents.enabled ||
            !this.options.config.subagents.reviewer) {
            return base;
        }
        const directory = await this.analysisDirectory(task);
        const project = await this.options.resolveProject(task.chatId);
        const title = `${this.options.config.opencode.sessionTitlePrefix}:analysis-check:${task.chatId}`;
        try {
            const raw = await this.options.sessionManager.runWorker({
                platform: task.platform,
                chatId: task.chatId,
                directory,
                title,
                role: "review",
                taskId: task.id,
                sourceMessageIds: task.messageIds,
                ...(this.options.conversationIdFor?.(task.platform, task.chatId)
                    ? { conversationId: this.options.conversationIdFor(task.platform, task.chatId) }
                    : {}),
                permission: this.options.readOnlyPermission,
                agent: this.options.config.subagents.reviewer,
            }, [
                "你是只读核实器。不要修改文件，不要执行写操作。",
                "核对任务分析是否忠于群上下文，是否跑偏、扩大范围或把假设写成事实。",
                "表名 / 接口 / 字段 / 配置要能在上下文或仓库找到；找不到就列出。",
                '输出严格 JSON：{drift: "none"|"minor"|"major", reasons: [], unverified_identifiers: [], checked: [], assumptions: []}。',
                "上下文：",
                JSON.stringify({
                    title: task.title,
                    excerpt: task.excerpt,
                    messageIds: task.messageIds,
                    sourceMessages: context.sourceMessages,
                    recentContext: context.recentContext,
                    pinned: context.pinned,
                    memory: context.memory,
                    openTasks: context.openTasks,
                    writableProjects: project.writableProjects ?? [],
                    readonlyProjects: project.referenceProjects ?? [],
                }),
                "分析：",
                JSON.stringify(analysis),
            ].join("\n"), signal);
            return mergeVerification(base, parseVerification(raw));
        }
        catch (error) {
            this.options.logger.warn("analysis verification failed; keeping deterministic checks", {
                taskId: task.id,
                error: toErrorMessage(error),
            });
            return base;
        }
    }
    async analysisDirectory(task) {
        const workspaceConfig = this.options.config.platforms.feishu.groups.find((group) => group.chatId === task.chatId)?.workspace;
        if (workspaceConfig) {
            return (await this.options.resolveProject(task.chatId)).worktree;
        }
        const repo = this.options.config.repos[0];
        if (repo)
            return repo.path;
        const project = await this.options.resolveProject(task.chatId);
        return project.worktree;
    }
    async analysisFallbackRepo(task) {
        const workspaceConfig = this.options.config.platforms.feishu.groups.find((group) => group.chatId === task.chatId)?.workspace;
        if (workspaceConfig) {
            const project = await this.options.resolveProject(task.chatId);
            return project.workspaceProjects?.[0]?.name ?? "workspace";
        }
        const repo = this.options.config.repos[0];
        if (repo)
            return repo.id;
        const project = await this.options.resolveProject(task.chatId);
        return project.workspaceProjects?.[0]?.name ?? "workspace";
    }
    async harvestLateAnalysis(task, sessionId, directory) {
        const graceMs = this.options.config.concurrency.analysisLateResultGraceMs ?? 45_000;
        if (graceMs <= 0)
            return undefined;
        const deadline = Date.now() + graceMs;
        while (Date.now() < deadline) {
            let result;
            try {
                result = await this.options.sessionManager.readLastAssistantMessage(sessionId, directory);
            }
            catch (error) {
                this.options.logger.warn("analysis late-result read failed", {
                    taskId: task.id,
                    error: toErrorMessage(error),
                });
            }
            if (result?.state === "completed" && result.text) {
                this.options.logger.info("analysis late-result harvested", { taskId: task.id, sessionId });
                const fallbackRepo = await this.analysisFallbackRepo(task);
                return parseAnalysis(result.text, task, fallbackRepo);
            }
            if (result?.state === "aborted")
                return undefined;
            await sleep(5_000);
        }
        return undefined;
    }
    async failAnalysis(task, run, error, timedOut, sessionId) {
        if (timedOut && sessionId) {
            const directory = await this.analysisDirectory(task).catch(() => undefined);
            if (directory) {
                await this.options.sessionManager
                    .abortSession(sessionId, directory)
                    .catch(() => undefined);
                await this.options.sessionManager
                    .clearSessionMessages(sessionId, directory, 0)
                    .catch(() => undefined);
            }
        }
        const critical = classifyLlmCriticalError(error);
        const retryCount = (task.analysisRetryCount ?? 0) + 1;
        task.state = critical && retryCount <= 4 ? "failed" : "needs_info";
        if (critical && retryCount <= 4) {
            task.analysisRetryCount = retryCount;
            task.analysisRetryAt = Date.now() + [30_000, 60_000, 120_000, 300_000][retryCount - 1];
            task.analysisLastError = toErrorMessage(error);
        }
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        await this.options.audit.append({
            actor: { system: true },
            action: "analysis_failed",
            taskId: task.id,
            details: { error: toErrorMessage(error), timedOut },
        });
        await this.options.publishTaskEvent?.({
            chatId: task.chatId,
            taskId: task.id,
            type: "analysis.failed",
            payload: { error: toErrorMessage(error), timedOut },
        });
        await this.notifyTaskAction({
            title: timedOut ? "任务分析超时" : "任务分析失败",
            task,
            detail: timedOut
                ? [
                    `分析长时间没有进展（或超过最大时长），已停止后台任务并回收会话。`,
                    ...(critical && retryCount <= 4
                        ? [`已安排自动重试（${retryCount}/4）；下次尝试：${new Date(task.analysisRetryAt ?? Date.now()).toLocaleString()}`]
                        : []),
                ].join("\n")
                : [
                    `原因：${toErrorMessage(error)}`,
                    ...(critical && retryCount <= 4
                        ? [`已安排自动重试（${retryCount}/4）；下次尝试：${new Date(task.analysisRetryAt ?? Date.now()).toLocaleString()}`]
                        : []),
                ].join("\n"),
            footer: "可直接重新分析或归档；不会删除任务和审计。",
            actions: [
                { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
            ],
        });
        if (run)
            await this.options.finishTaskRun?.(run.id, task.chatId, "failed");
    }
    missingProjectAnalysis(task) {
        return {
            taskId: task.id,
            version: 1,
            needsInfo: true,
            goal: task.title,
            scope: [],
            outOfScope: [],
            repos: [],
            plan: [],
            commands: [],
            risks: [],
            openQuestions: ["未定位到当前工作空间，请配置 group.workspace 或 project.worktree"],
            acceptanceCriteria: [],
            model: "none",
            createdAt: Date.now(),
            planHash: "",
        };
    }
}
//# sourceMappingURL=task-service.js.map