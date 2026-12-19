import { Semaphore } from "./rate-limit.js";
import { toErrorMessage } from "./util.js";
export class SessionManager {
    options;
    coordinatorLocks = new Map();
    groupLocks = new Map();
    workerLocks = new Map();
    taskChildCounts = new Map();
    promptCounts = new Map();
    childSlots;
    visionSlots;
    lastLegacyFilterSweepAt = 0;
    constructor(options) {
        this.options = options;
        this.childSlots = new Semaphore(options.config.subagents.maxChildrenGlobal);
        this.visionSlots = new Semaphore(Math.min(2, options.config.subagents.maxChildrenGlobal));
    }
    async prompt(sessionId, input, meta = { role: "session" }) {
        if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
            throw new Error("今日 token 预算已用完（budget.maxTokensPerDay），已停止新的模型调用。");
        }
        if (this.options.bridge.promptWithUsage) {
            const result = await this.options.bridge.promptWithUsage(sessionId, input);
            this.options.onTokenUsage?.({
                role: meta.role,
                ...(meta.chatId ? { chatId: meta.chatId } : {}),
                ...(meta.taskId ? { taskId: meta.taskId } : {}),
                usage: result.usage,
            });
            return result.text;
        }
        return this.options.bridge.prompt(sessionId, input);
    }
    async probeSession(sessionId, directory) {
        const probe = this.options.bridge.getSession;
        if (!probe)
            return "unsupported";
        try {
            return await probe.call(this.options.bridge, sessionId, directory);
        }
        catch (error) {
            this.options.logger.warn("session probe failed; keeping existing session", {
                sessionId,
                error: toErrorMessage(error),
            });
            return "unknown";
        }
    }
    epochFor(chatId) {
        const value = this.options.epochFor?.(chatId) ?? 1;
        return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
    }
    sessionKey(prefix, platform, chatId, conversationId) {
        const conversation = conversationId ?? `${platform}:${chatId}`;
        return `${prefix}:${conversation}:e${this.epochFor(chatId)}`;
    }
    permissionKey(permission) {
        const sorted = [...permission].sort((a, b) => `${a.permission}\u0000${a.pattern}\u0000${a.action}`.localeCompare(`${b.permission}\u0000${b.pattern}\u0000${b.action}`));
        return JSON.stringify(sorted);
    }
    modelKey(model) {
        return JSON.stringify(model);
    }
    async syncPermission(sessionId, permission, directory, scope) {
        if (!this.options.bridge.updatePermission)
            return "unsupported";
        try {
            await this.options.bridge.updatePermission(sessionId, permission, directory);
            return "ok";
        }
        catch (error) {
            this.options.logger.warn("session permission sync failed", {
                sessionId,
                scope,
                error: toErrorMessage(error),
            });
            return "failed";
        }
    }
    async syncAgent(sessionId, agent, scope) {
        if (!this.options.bridge.switchAgent)
            return "unsupported";
        try {
            await this.options.bridge.switchAgent(sessionId, agent);
            return "ok";
        }
        catch (error) {
            this.options.logger.warn("session agent switch failed", {
                sessionId,
                scope,
                agent,
                error: toErrorMessage(error),
            });
            return "failed";
        }
    }
    async syncModel(sessionId, model, scope) {
        if (!this.options.bridge.switchModel)
            return "unsupported";
        try {
            await this.options.bridge.switchModel(sessionId, model);
            return "ok";
        }
        catch (error) {
            this.options.logger.warn("session model switch failed; reusing old model", {
                sessionId,
                scope,
                model,
                error: toErrorMessage(error),
            });
            return "failed";
        }
    }
    async withLock(locks, key, run) {
        const inflight = locks.get(key);
        if (inflight)
            return inflight;
        const promise = run();
        locks.set(key, promise);
        try {
            return await promise;
        }
        finally {
            if (locks.get(key) === promise)
                locks.delete(key);
        }
    }
    async retireSession(record, newSessionId, reason) {
        if (record.chatId && record.sessionId !== newSessionId) {
            try {
                if (this.options.replaceTaskSession) {
                    await this.options.replaceTaskSession({
                        chatId: record.chatId,
                        oldSessionId: record.sessionId,
                        newSessionId,
                    });
                }
                else {
                    await this.options.unlinkTaskSession?.({
                        chatId: record.chatId,
                        sessionId: record.sessionId,
                    });
                }
            }
            catch (error) {
                this.options.logger.warn("failed to move replaced session task links", {
                    sessionId: record.sessionId,
                    newSessionId,
                    reason,
                    error: toErrorMessage(error),
                });
            }
        }
        if (record.kind !== "worker" && record.kind !== "child") {
            this.options.logger.info("replaced session kept for active prompt safety", {
                sessionId: record.sessionId,
                newSessionId,
                kind: record.kind,
                reason,
            });
            return;
        }
        try {
            if (!this.options.bridge.archiveSession) {
                this.options.logger.warn("replaced session could not be archived", {
                    sessionId: record.sessionId,
                    reason,
                });
                return;
            }
            await this.options.bridge.archiveSession(record.sessionId, record.directory);
        }
        catch (error) {
            this.options.logger.warn("failed to archive replaced session", {
                sessionId: record.sessionId,
                reason,
                error: toErrorMessage(error),
            });
        }
    }
    async coordinatorSession(platform, chatId, directory, title, conversationId) {
        const key = this.sessionKey("coordinator", platform, chatId, conversationId);
        return this.withLock(this.coordinatorLocks, key, async () => {
            const existing = this.options.sessions.get(key);
            let replaced;
            if (existing) {
                const alive = await this.probeSession(existing.sessionId, existing.directory);
                if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
                    const desiredPermissionKey = this.permissionKey(this.options.readOnlyPermission);
                    let permissionOk = true;
                    if (existing.permissionKey !== desiredPermissionKey) {
                        const result = await this.syncPermission(existing.sessionId, this.options.readOnlyPermission, existing.directory, "coordinator");
                        if (result === "failed") {
                            permissionOk = false;
                        }
                        else if (result === "ok") {
                            this.options.sessions.set(key, existing.sessionId, existing.directory, {
                                kind: "coordinator",
                                chatId,
                                ...(conversationId ? { conversationId } : {}),
                                permissionKey: desiredPermissionKey,
                            });
                            await this.options.sessions.flush();
                        }
                    }
                    if (permissionOk) {
                        this.options.sessions.touch(existing.sessionId);
                        await this.options.sessions.flush();
                        return existing.sessionId;
                    }
                    replaced = existing;
                    this.options.logger.warn("coordinator permission sync failed; recreating session", {
                        sessionId: existing.sessionId,
                    });
                }
                else {
                    this.options.logger.warn("session probe reported unavailable; keeping mapping", {
                        sessionId: existing.sessionId,
                        archived: Boolean(alive?.timeArchived),
                    });
                    return existing.sessionId;
                }
            }
            const sessionId = await this.options.bridge.createSession({
                directory,
                title,
                permission: this.options.readOnlyPermission,
                ...(this.options.config.opencode.agent
                    ? { agent: this.options.config.opencode.agent }
                    : {}),
            });
            this.options.sessions.set(key, sessionId, directory, {
                kind: "coordinator",
                chatId,
                ...(conversationId ? { conversationId } : {}),
                permissionKey: this.permissionKey(this.options.readOnlyPermission),
                createdAt: Date.now(),
            });
            await this.options.sessions.flush();
            if (replaced) {
                await this.retireSession(replaced, sessionId, "coordinator_permission_sync_failed");
            }
            this.options.logger.info("coordinator session ready", { sessionId, chatId, directory });
            return sessionId;
        });
    }
    async createGroupSession(platform, chatId, directory, conversationId, title) {
        const key = this.sessionKey("group", platform, chatId, conversationId);
        return this.withLock(this.groupLocks, key, async () => {
            const existing = this.options.sessions.get(key);
            let replaced;
            if (existing) {
                const alive = await this.probeSession(existing.sessionId, existing.directory);
                if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
                    const desiredPermissionKey = this.permissionKey(this.options.readOnlyPermission);
                    let permissionOk = true;
                    if (existing.permissionKey !== desiredPermissionKey) {
                        const result = await this.syncPermission(existing.sessionId, this.options.readOnlyPermission, existing.directory, "group");
                        if (result === "failed") {
                            permissionOk = false;
                        }
                        else if (result === "ok") {
                            this.options.sessions.set(key, existing.sessionId, existing.directory, {
                                kind: "group",
                                chatId,
                                ...(conversationId ? { conversationId } : {}),
                                permissionKey: desiredPermissionKey,
                            });
                            await this.options.sessions.flush();
                        }
                    }
                    if (permissionOk) {
                        this.options.sessions.touch(existing.sessionId);
                        await this.options.sessions.flush();
                        return existing.sessionId;
                    }
                    replaced = existing;
                    this.options.logger.warn("group permission sync failed; recreating session", {
                        sessionId: existing.sessionId,
                    });
                }
                else {
                    this.options.logger.warn("session probe reported unavailable; keeping mapping", {
                        sessionId: existing.sessionId,
                        archived: Boolean(alive?.timeArchived),
                    });
                    return existing.sessionId;
                }
            }
            const sessionId = await this.options.bridge.createSession({
                directory,
                title: title ?? `${this.options.config.opencode.sessionTitlePrefix}:group:${chatId}`,
                permission: this.options.readOnlyPermission,
                ...(this.options.config.opencode.agent
                    ? { agent: this.options.config.opencode.agent }
                    : {}),
            });
            this.options.sessions.set(key, sessionId, directory, {
                kind: "group",
                chatId,
                ...(conversationId ? { conversationId } : {}),
                permissionKey: this.permissionKey(this.options.readOnlyPermission),
                createdAt: Date.now(),
            });
            await this.options.sessions.flush();
            if (replaced) {
                await this.retireSession(replaced, sessionId, "group_permission_sync_failed");
            }
            return sessionId;
        });
    }
    workerKey(input) {
        return `${this.sessionKey(`worker:${input.role}`, input.platform, input.chatId, input.conversationId)}${input.webFetch ? ":web:fetch" : input.web ? ":web" : ""}`;
    }
    async createWorkerSession(input) {
        const key = this.workerKey(input);
        const roleAgent = input.agent ??
            (input.role === "analysis"
                ? this.options.config.subagents.analyst
                : input.role === "review"
                    ? this.options.config.subagents.reviewer
                    : undefined);
        const desiredPermissionKey = input.permission
            ? this.permissionKey(input.permission)
            : undefined;
        const desiredModelKey = input.model ? this.modelKey(input.model) : undefined;
        const existing = this.options.sessions.get(key);
        let replaced;
        if (existing && existing.directory === input.directory) {
            const alive = await this.probeSession(existing.sessionId, existing.directory);
            if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
                let agentOk = true;
                if (roleAgent && existing.agentKey !== roleAgent) {
                    const result = await this.syncAgent(existing.sessionId, roleAgent, `worker:${input.role}`);
                    if (result === "failed") {
                        agentOk = false;
                    }
                    else if (result === "ok") {
                        this.options.sessions.set(key, existing.sessionId, existing.directory, {
                            kind: "worker",
                            chatId: input.chatId,
                            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                            ...(input.taskId ? { taskId: input.taskId } : {}),
                            agentKey: roleAgent,
                        });
                        await this.options.sessions.flush();
                    }
                }
                let permissionOk = true;
                if (input.permission &&
                    desiredPermissionKey &&
                    existing.permissionKey !== desiredPermissionKey) {
                    const result = await this.syncPermission(existing.sessionId, input.permission, input.directory, `worker:${input.role}`);
                    if (result === "failed") {
                        permissionOk = false;
                    }
                    else if (result === "ok") {
                        this.options.sessions.set(key, existing.sessionId, existing.directory, {
                            kind: "worker",
                            chatId: input.chatId,
                            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                            ...(input.taskId ? { taskId: input.taskId } : {}),
                            permissionKey: desiredPermissionKey,
                        });
                        await this.options.sessions.flush();
                    }
                }
                let modelOk = true;
                if (agentOk &&
                    permissionOk &&
                    input.model &&
                    desiredModelKey &&
                    existing.modelKey !== desiredModelKey) {
                    const result = await this.syncModel(existing.sessionId, input.model, `worker:${input.role}`);
                    if (result === "failed") {
                        modelOk = false;
                    }
                    else if (result === "ok") {
                        this.options.sessions.set(key, existing.sessionId, existing.directory, {
                            kind: "worker",
                            chatId: input.chatId,
                            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                            ...(input.taskId ? { taskId: input.taskId } : {}),
                            modelKey: desiredModelKey,
                        });
                        await this.options.sessions.flush();
                    }
                }
                if (agentOk && permissionOk && modelOk) {
                    if (input.taskId) {
                        await this.options.linkTaskSession?.({
                            chatId: input.chatId,
                            taskId: input.taskId,
                            role: input.role,
                            sessionId: existing.sessionId,
                        });
                    }
                    this.options.sessions.touch(existing.sessionId);
                    await this.options.sessions.flush();
                    await input.onSession?.(existing.sessionId);
                    return existing.sessionId;
                }
                replaced = existing;
                if (!permissionOk) {
                    this.options.logger.warn("worker permission sync failed; recreating session", {
                        sessionId: existing.sessionId,
                        role: input.role,
                    });
                }
                if (!agentOk) {
                    this.options.logger.warn("worker agent sync failed; recreating session", {
                        sessionId: existing.sessionId,
                        role: input.role,
                    });
                }
                if (!modelOk) {
                    this.options.logger.warn("worker model sync failed; recreating session", {
                        sessionId: existing.sessionId,
                        role: input.role,
                    });
                }
            }
            else {
                this.options.logger.warn("session probe reported unavailable; keeping mapping", {
                    sessionId: existing.sessionId,
                    archived: Boolean(alive?.timeArchived),
                });
                if (input.taskId) {
                    await this.options.linkTaskSession?.({
                        chatId: input.chatId,
                        taskId: input.taskId,
                        role: input.role,
                        sessionId: existing.sessionId,
                    });
                }
                await input.onSession?.(existing.sessionId);
                return existing.sessionId;
            }
        }
        else if (existing) {
            replaced = existing;
        }
        const coordinator = await this.coordinatorSession(input.platform, input.chatId, input.directory, `${this.options.config.opencode.sessionTitlePrefix}:chat:${input.chatId}`, input.conversationId);
        const sessionId = await this.options.bridge.createSession({
            directory: input.directory,
            title: input.web ? `${input.title}:web` : input.title,
            parentID: coordinator,
            ...(roleAgent ? { agent: roleAgent } : {}),
            ...(input.permission ? { permission: input.permission } : {}),
            ...(input.model ? { model: input.model } : {}),
        });
        this.options.sessions.set(key, sessionId, input.directory, {
            kind: "worker",
            chatId: input.chatId,
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            ...(input.taskId ? { taskId: input.taskId } : {}),
            ...(desiredPermissionKey ? { permissionKey: desiredPermissionKey } : {}),
            ...(roleAgent ? { agentKey: roleAgent } : {}),
            ...(desiredModelKey ? { modelKey: desiredModelKey } : {}),
            createdAt: Date.now(),
        });
        await this.options.sessions.flush();
        if (input.taskId) {
            await this.options.linkTaskSession?.({
                chatId: input.chatId,
                taskId: input.taskId,
                role: input.role,
                sessionId,
            });
        }
        await input.onSession?.(sessionId);
        if (replaced)
            await this.retireSession(replaced, sessionId, "worker_session_replaced");
        return sessionId;
    }
    async maybeCompactSession(sessionId, input) {
        const count = (this.promptCounts.get(sessionId) ?? 0) + 1;
        const threshold = this.options.config.opencode.compactEveryPrompts ?? 12;
        if (count < threshold) {
            this.promptCounts.set(sessionId, count);
            return;
        }
        if (!this.options.bridge.summarizeSession) {
            this.options.logger.warn("session compaction unavailable", {
                sessionId,
                role: input.role,
            });
            this.promptCounts.set(sessionId, count);
            return;
        }
        try {
            await this.options.beforeCompact?.(sessionId, input.directory);
            await this.options.bridge.summarizeSession(sessionId, input.model, input.directory);
            this.promptCounts.set(sessionId, 0);
            this.options.logger.info("session compacted", {
                sessionId,
                role: input.role,
                prompts: count,
            });
        }
        catch (error) {
            this.promptCounts.set(sessionId, count);
            this.options.logger.warn("session compaction failed", {
                sessionId,
                role: input.role,
                error: toErrorMessage(error),
            });
        }
    }
    async resetWorkerSession(key, sessionId, reason) {
        const record = this.options.sessions.get(key);
        if (!record || record.sessionId !== sessionId)
            return;
        this.options.sessions.delete(key);
        await this.options.sessions.flush();
        try {
            await this.options.bridge.archiveSession?.(sessionId, record.directory);
        }
        catch (error) {
            this.options.logger.warn("failed to archive unstuck worker session", {
                sessionId,
                reason,
                error: toErrorMessage(error),
            });
        }
        this.options.logger.warn("worker session reset after failure", {
            sessionId,
            role: record.kind,
            reason,
        });
    }
    async abortOnPromptFailure(sessionId, directory) {
        if (!this.options.bridge.abort)
            return;
        try {
            await this.abortSession(sessionId, directory);
        }
        catch (error) {
            this.options.logger.warn("session abort after prompt failure failed", {
                sessionId,
                error: toErrorMessage(error),
            });
        }
    }
    async runWorker(input, promptText, signal, attachments) {
        if (!this.options.config.subagents.enabled) {
            const { sessionId, release } = await this.createChildSession({
                ...input,
                ...(signal ? { signal } : {}),
            });
            try {
                const text = typeof promptText === "function"
                    ? await promptText({ hydrate: true, sessionId })
                    : promptText;
                const unsubscribeText = input.onTextDelta && this.options.subscribeSessionText
                    ? this.options.subscribeSessionText(sessionId, input.onTextDelta)
                    : undefined;
                try {
                    return await this.prompt(sessionId, {
                        directory: input.directory,
                        title: input.title,
                        text,
                        ...(attachments ? { attachments } : {}),
                        ...(signal ? { signal } : {}),
                    }, { role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) });
                }
                catch (error) {
                    if (signal?.aborted)
                        await this.abortOnPromptFailure(sessionId, input.directory);
                    throw error;
                }
                finally {
                    unsubscribeText?.();
                }
            }
            finally {
                release();
                await this.finishSession(sessionId, input.title, input.directory, "worker_fallback");
            }
        }
        const key = this.workerKey(input);
        const run = async () => {
            let sessionId = await this.createWorkerSession(input);
            if (this.options.bridge.sessionStatus) {
                const status = await this.sessionStatus(sessionId, input.directory).catch(() => "unknown");
                if (status === "busy" || status === "retry") {
                    this.options.logger.warn("worker session busy before prompt; resetting", {
                        sessionId,
                        role: input.role,
                        chatId: input.chatId,
                        status,
                    });
                    await this.abortOnPromptFailure(sessionId, input.directory);
                    await this.resetWorkerSession(key, sessionId, `busy_before_prompt:${status}`);
                    sessionId = await this.createWorkerSession(input);
                }
            }
            const hydrate = Boolean(input.contextKey) && this.options.sessions.get(key)?.contextKey !== input.contextKey;
            const text = typeof promptText === "function"
                ? await promptText({ hydrate, sessionId })
                : promptText;
            this.options.logger.info("worker prompt started", {
                sessionId,
                role: input.role,
                chatId: input.chatId,
                promptChars: text.length,
            });
            let result;
            const unsubscribeText = input.onTextDelta && this.options.subscribeSessionText
                ? this.options.subscribeSessionText(sessionId, input.onTextDelta)
                : undefined;
            try {
                result = await this.prompt(sessionId, {
                    directory: input.directory,
                    title: input.title,
                    text,
                    ...(attachments ? { attachments } : {}),
                    ...(signal ? { signal } : {}),
                }, { role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) });
            }
            catch (error) {
                const message = toErrorMessage(error);
                const aborted = Boolean(signal?.aborted) ||
                    /abort(?:ed)?|timed out|timeout|busy|permission/i.test(message);
                this.options.logger.warn("worker prompt failed", {
                    sessionId,
                    role: input.role,
                    chatId: input.chatId,
                    aborted,
                    error: message,
                });
                if (aborted) {
                    await this.abortOnPromptFailure(sessionId, input.directory);
                    await this.resetWorkerSession(key, sessionId, "prompt_failed");
                }
                throw error;
            }
            finally {
                unsubscribeText?.();
            }
            await this.maybeCompactSession(sessionId, input);
            if (input.contextKey) {
                this.options.sessions.set(key, sessionId, input.directory, {
                    kind: "worker",
                    chatId: input.chatId,
                    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                    ...(input.taskId ? { taskId: input.taskId } : {}),
                    contextKey: input.contextKey,
                    createdAt: this.options.sessions.get(key)?.createdAt ?? Date.now(),
                });
                await this.options.sessions.flush();
            }
            return result;
        };
        const previous = this.workerLocks.get(key) ?? Promise.resolve();
        const current = previous.then(run, run);
        const tail = current.then(() => undefined, () => undefined);
        this.workerLocks.set(key, tail);
        try {
            return await current;
        }
        finally {
            if (this.workerLocks.get(key) === tail)
                this.workerLocks.delete(key);
        }
    }
    async recoverStuckSession(sessionId, reason) {
        const entry = this.options.sessions
            .list()
            .find(([, record]) => record.sessionId === sessionId);
        if (!entry)
            return undefined;
        const [key, record] = entry;
        try {
            await this.abortSession(sessionId, record.directory);
        }
        catch (error) {
            this.options.logger.warn("stuck session abort failed", {
                sessionId,
                reason,
                error: toErrorMessage(error),
            });
        }
        this.options.sessions.delete(key);
        await this.options.sessions.flush();
        let archived = false;
        if (this.options.bridge.archiveSession) {
            try {
                await this.options.bridge.archiveSession(sessionId, record.directory);
                archived = true;
            }
            catch (error) {
                this.options.logger.warn("stuck session archive failed", {
                    sessionId,
                    reason,
                    error: toErrorMessage(error),
                });
            }
        }
        this.options.logger.warn("stuck session recovered", {
            key,
            sessionId,
            reason,
            kind: record.kind,
            chatId: record.chatId,
            archived,
        });
        return { key, record, archived };
    }
    async abortSession(sessionId, directory) {
        if (this.options.bridge.abort) {
            await this.options.bridge.abort(sessionId, directory);
        }
    }
    async readLastAssistantMessage(sessionId, directory) {
        if (!this.options.bridge.readLastAssistantMessage)
            return undefined;
        return this.options.bridge.readLastAssistantMessage(sessionId, directory);
    }
    async clearSessionMessages(sessionId, directory, keepRecent = 0) {
        if (this.options.bridge.clearSessionMessages) {
            await this.options.bridge.clearSessionMessages(sessionId, directory, keepRecent);
        }
    }
    async sessionStatus(sessionId, directory) {
        if (!this.options.bridge.sessionStatus)
            return "unknown";
        return this.options.bridge.sessionStatus(sessionId, directory);
    }
    async runEphemeral(input, promptText, signal, attachments) {
        const releaseSlot = await this.visionSlots.acquire(signal);
        let sessionId;
        try {
            sessionId = await this.options.bridge.createSession({
                directory: input.directory,
                title: input.title,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.permission ? { permission: input.permission } : {}),
                ...(input.model ? { model: input.model } : {}),
            });
            try {
                return await this.prompt(sessionId, {
                    directory: input.directory,
                    title: input.title,
                    text: promptText,
                    ...(attachments ? { attachments } : {}),
                    ...(signal ? { signal } : {}),
                }, { role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) });
            }
            catch (error) {
                if (signal?.aborted)
                    await this.abortOnPromptFailure(sessionId, input.directory);
                throw error;
            }
        }
        finally {
            releaseSlot();
            if (sessionId) {
                try {
                    if (this.options.config.opencode.keepSessions && this.options.bridge.archiveSession) {
                        await this.options.bridge.archiveSession(sessionId, input.directory);
                    }
                    else {
                        await this.options.bridge.deleteSession(sessionId);
                    }
                }
                catch (error) {
                    this.options.logger.warn("ephemeral session cleanup failed", {
                        sessionId,
                        error: toErrorMessage(error),
                    });
                }
            }
        }
    }
    async createChildSession(input) {
        if (!this.options.config.subagents.enabled) {
            const sessionId = await this.options.bridge.createSession({
                directory: input.directory,
                title: input.title,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.permission ? { permission: input.permission } : {}),
                ...(input.model ? { model: input.model } : {}),
            });
            const key = `child:${sessionId}`;
            this.options.sessions.set(key, sessionId, input.directory, {
                kind: "child",
                chatId: input.chatId,
                ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                ...(input.taskId ? { taskId: input.taskId } : {}),
                createdAt: Date.now(),
            });
            await this.options.sessions.flush();
            if (input.taskId) {
                await this.options.linkTaskSession?.({
                    chatId: input.chatId,
                    taskId: input.taskId,
                    role: input.role,
                    sessionId,
                });
            }
            return { sessionId, release: () => { } };
        }
        if (input.taskId) {
            const current = this.taskChildCounts.get(input.taskId) ?? 0;
            if (current >= this.options.config.subagents.maxChildrenPerTask) {
                throw new Error(`task ${input.taskId} already has ${current} active children (max ${this.options.config.subagents.maxChildrenPerTask})`);
            }
        }
        const releaseSlot = await this.childSlots.acquire(input.signal);
        let released = false;
        const release = () => {
            if (released)
                return;
            released = true;
            releaseSlot();
            if (input.taskId) {
                const next = (this.taskChildCounts.get(input.taskId) ?? 1) - 1;
                if (next <= 0)
                    this.taskChildCounts.delete(input.taskId);
                else
                    this.taskChildCounts.set(input.taskId, next);
            }
        };
        if (input.taskId) {
            this.taskChildCounts.set(input.taskId, (this.taskChildCounts.get(input.taskId) ?? 0) + 1);
        }
        try {
            const coordinator = await this.coordinatorSession(input.platform, input.chatId, input.directory, `${this.options.config.opencode.sessionTitlePrefix}:chat:${input.chatId}`, input.conversationId);
            const roleAgent = input.agent ??
                (input.role === "analysis"
                    ? this.options.config.subagents.analyst
                    : input.role === "execution"
                        ? this.options.config.subagents.executor
                        : input.role === "review"
                            ? this.options.config.subagents.reviewer
                            : undefined);
            const sessionId = await this.options.bridge.createSession({
                directory: input.directory,
                title: input.title,
                parentID: coordinator,
                ...(roleAgent ? { agent: roleAgent } : {}),
                ...(input.permission ? { permission: input.permission } : {}),
                ...(input.model ? { model: input.model } : {}),
            });
            this.options.sessions.set(`child:${sessionId}`, sessionId, input.directory, {
                kind: "child",
                chatId: input.chatId,
                ...(input.conversationId ? { conversationId: input.conversationId } : {}),
                createdAt: Date.now(),
                ...(input.taskId ? { taskId: input.taskId } : {}),
            });
            await this.options.sessions.flush();
            if (input.taskId) {
                await this.options.linkTaskSession?.({
                    chatId: input.chatId,
                    taskId: input.taskId,
                    role: input.role,
                    sessionId,
                });
            }
            return { sessionId, release };
        }
        catch (error) {
            release();
            throw error;
        }
    }
    async archiveTaskChildren(taskId) {
        if (!this.options.config.subagents.enabled)
            return;
        for (const [key, record] of this.options.sessions.findByTask(taskId)) {
            if (record.archivedAt)
                continue;
            try {
                await this.options.bridge.archiveSession?.(record.sessionId, record.directory);
                this.options.sessions.set(key, record.sessionId, record.directory, {
                    ...(record.taskId ? { taskId: record.taskId } : {}),
                    ...(record.chatId ? { chatId: record.chatId } : {}),
                    ...(record.conversationId ? { conversationId: record.conversationId } : {}),
                    kind: "child",
                    createdAt: record.createdAt,
                    archivedAt: Date.now(),
                });
            }
            catch (error) {
                this.options.logger.warn("failed to archive task child session", {
                    sessionId: record.sessionId,
                    taskId,
                    error: toErrorMessage(error),
                });
            }
        }
        await this.options.sessions.flush();
    }
    async reconcileSessions() {
        if (!this.options.bridge.getSession)
            return 0;
        let removed = 0;
        for (const [key, record] of this.options.sessions.list()) {
            const probe = await this.probeSession(record.sessionId, record.directory);
            if (probe !== undefined)
                continue;
            this.options.sessions.delete(key);
            removed += 1;
            this.options.logger.info("removed stale session mapping", {
                key,
                sessionId: record.sessionId,
                kind: record.kind,
            });
        }
        if (removed > 0)
            await this.options.sessions.flush();
        return removed;
    }
    async sweepLegacyFilterSessions(now) {
        if (now - this.lastLegacyFilterSweepAt < 6 * 3600_000)
            return 0;
        this.lastLegacyFilterSweepAt = now;
        const client = this.options.bridge.getClient?.();
        const list = client?.experimental?.session?.list;
        if (typeof list !== "function")
            return 0;
        const prefix = this.options.config.opencode?.sessionTitlePrefix ?? "atme";
        const search = `${prefix}:filter:`;
        let result;
        try {
            result = await list({ search, limit: 200 });
        }
        catch (error) {
            this.options.logger.warn("legacy filter session list failed", {
                error: toErrorMessage(error),
            });
            return 0;
        }
        if (result?.error || !Array.isArray(result?.data))
            return 0;
        const stored = new Set(this.options.sessions.list().map(([, record]) => record.sessionId));
        const active = new Set((this.options.bridge.activePrompts?.() ?? []).map((item) => item.sessionId));
        const statuses = this.options.bridge.sessionStatuses
            ? await this.options.bridge.sessionStatuses().catch(() => ({}))
            : {};
        const deleteMs = (this.options.config.subagents?.deleteAfterDays ?? 30) * 86_400_000;
        let archived = 0;
        let deleted = 0;
        for (const raw of result.data) {
            if (typeof raw?.id !== "string" || typeof raw?.title !== "string")
                continue;
            if (!raw.title.startsWith(search) || !/:\d{10,}$/.test(raw.title))
                continue;
            if (raw.time?.archived)
                continue;
            if (stored.has(raw.id) || active.has(raw.id))
                continue;
            const status = statuses[raw.id];
            if (status === "busy" || status === "retry")
                continue;
            const updatedAt = raw.time?.updated ?? raw.time?.created ?? 0;
            if (!updatedAt || now - updatedAt < 3600_000)
                continue;
            const directory = typeof raw.directory === "string" ? raw.directory : undefined;
            try {
                if (now - updatedAt >= deleteMs) {
                    await this.options.bridge.deleteSession(raw.id);
                    deleted++;
                }
                else if (this.options.bridge.archiveSession) {
                    await this.options.bridge.archiveSession(raw.id, directory);
                    archived++;
                }
            }
            catch (error) {
                this.options.logger.warn("legacy filter session cleanup failed", {
                    sessionId: raw.id,
                    error: toErrorMessage(error),
                });
            }
        }
        if (archived > 0 || deleted > 0) {
            this.options.logger.info("legacy filter sessions cleaned", { archived, deleted });
        }
        return archived + deleted;
    }
    async sweepSessions() {
        const now = Date.now();
        await this.sweepLegacyFilterSessions(now);
        const archiveMs = this.options.config.subagents.archiveAfterDays * 86_400_000;
        const deleteMs = this.options.config.subagents.deleteAfterDays * 86_400_000;
        for (const [key, record] of this.options.sessions.list()) {
            if (record.kind !== "coordinator" && record.kind !== "group" && record.kind !== "worker") {
                continue;
            }
            const lastActive = record.updatedAt || record.createdAt || 0;
            if (now - lastActive < archiveMs)
                continue;
            if (this.options.bridge.sessionStatus) {
                const status = await this.options.bridge
                    .sessionStatus(record.sessionId, record.directory)
                    .catch(() => "unknown");
                if (status === "busy" || status === "retry")
                    continue;
            }
            try {
                let archived = false;
                if (this.options.bridge.archiveSession) {
                    archived = await this.options.bridge
                        .archiveSession(record.sessionId, record.directory)
                        .then(() => true)
                        .catch(() => false);
                }
                if (!archived) {
                    if (now - lastActive < deleteMs)
                        continue;
                    await this.options.bridge.deleteSession(record.sessionId);
                }
                this.options.sessions.delete(key);
                this.options.logger.info("idle persistent session retired", {
                    key,
                    sessionId: record.sessionId,
                    kind: record.kind,
                    idleDays: Math.round((now - lastActive) / 86_400_000),
                    archived,
                });
            }
            catch (error) {
                this.options.logger.warn("persistent session cleanup failed", {
                    sessionId: record.sessionId,
                    kind: record.kind,
                    error: toErrorMessage(error),
                });
            }
        }
        for (const [key, record] of this.options.sessions.list("filter")) {
            const lastActive = record.updatedAt || record.createdAt || 0;
            if (now - lastActive < archiveMs)
                continue;
            if (this.options.bridge.sessionStatus) {
                const status = await this.options.bridge
                    .sessionStatus(record.sessionId, record.directory)
                    .catch(() => "unknown");
                if (status === "busy" || status === "retry")
                    continue;
            }
            try {
                const archived = this.options.bridge.archiveSession
                    ? await this.options.bridge
                        .archiveSession(record.sessionId, record.directory)
                        .then(() => true)
                        .catch(() => false)
                    : false;
                if (!archived) {
                    if (now - lastActive < deleteMs)
                        continue;
                    await this.options.bridge.deleteSession(record.sessionId);
                }
                this.options.sessions.delete(key);
                this.options.logger.info("idle filter session retired", {
                    key,
                    sessionId: record.sessionId,
                    idleDays: Math.round((now - lastActive) / 86_400_000),
                    archived,
                });
            }
            catch (error) {
                this.options.logger.warn("filter session cleanup failed", {
                    sessionId: record.sessionId,
                    error: toErrorMessage(error),
                });
            }
        }
        for (const [key, record] of this.options.sessions.list("child")) {
            const age = now - record.createdAt;
            const archivedAge = record.archivedAt ? now - record.archivedAt : 0;
            if (age < archiveMs && archivedAge < deleteMs)
                continue;
            try {
                if (age >= deleteMs) {
                    await this.options.bridge.deleteSession(record.sessionId);
                    this.options.sessions.delete(key);
                }
                else if (!record.archivedAt) {
                    await this.options.bridge.archiveSession?.(record.sessionId, record.directory);
                    this.options.sessions.set(key, record.sessionId, record.directory, {
                        ...(record.taskId ? { taskId: record.taskId } : {}),
                        ...(record.chatId ? { chatId: record.chatId } : {}),
                        ...(record.conversationId ? { conversationId: record.conversationId } : {}),
                        kind: "child",
                        createdAt: record.createdAt,
                        archivedAt: now,
                    });
                }
            }
            catch (error) {
                this.options.logger.warn("session cleanup failed", {
                    sessionId: record.sessionId,
                    error: toErrorMessage(error),
                });
            }
        }
        await this.options.sessions.flush();
    }
    async finishSession(sessionId, title, directory, purpose) {
        if (this.options.config.opencode.keepSessions) {
            if (this.options.config.opencode.sessionListVisible) {
                this.options.logger.info("session kept for review", {
                    sessionId,
                    title,
                    directory,
                    purpose,
                });
            }
            return;
        }
        await this.options.bridge.deleteSession(sessionId);
        let removed = false;
        for (const [key, record] of this.options.sessions.list()) {
            if (record.sessionId !== sessionId)
                continue;
            this.options.sessions.delete(key);
            removed = true;
        }
        if (removed)
            await this.options.sessions.flush();
    }
}
//# sourceMappingURL=session-manager.js.map