import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";
export class OpenCodeLlmClient {
    options;
    logger;
    resolvedModel;
    persistentSessions = new Map();
    constructor(options) {
        this.options = options;
        this.logger = options.logger ?? createLogger({ scope: "opencode-llm" });
    }
    async complete(messages, signal, options) {
        if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
            throw new Error("今日 token 预算已用完（budget.maxTokensPerDay），已停止新的模型调用。");
        }
        const system = messages.find((message) => message.role === "system")?.content ?? "";
        const user = messages.find((message) => message.role === "user")?.content ?? "";
        const persistentKey = this.options.persistentSession
            ? options?.sessionKey ?? "default"
            : undefined;
        const model = this.options.model ?? (await this.resolveModel());
        const modelLabel = model ? `${model.providerID}/${model.modelID}` : "opencode/default";
        const modelToken = model ? `${model.providerID}-${model.modelID}` : "default";
        const agentToken = `${this.options.agent ?? "default"}:v3`;
        const registryKey = persistentKey
            ? `filter:${agentToken}:${persistentKey}`
            : undefined;
        const legacyPrefix = `filter:${agentToken}:`;
        const legacySuffix = persistentKey ? `:${persistentKey}` : undefined;
        const sessionChatId = options?.chatId ?? persistentKey;
        const title = `${this.options.titlePrefix}:filter:${agentToken}:${modelToken}:${persistentKey ?? Date.now()}`;
        const timeoutMs = this.options.timeoutMs ?? 60_000;
        const startedAt = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => {
            const error = new Error(`筛选模型请求超时（${timeoutMs}ms）`);
            Object.assign(error, { kind: "model_timeout", model: modelLabel, timeoutMs });
            controller.abort(error);
        }, timeoutMs);
        const onAbort = () => controller.abort(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        let sessionId;
        let createdSession = false;
        let timedOut = false;
        let sessionBusy = false;
        try {
            if (persistentKey)
                sessionId = this.persistentSessions.get(persistentKey);
            if (sessionId && registryKey && this.options.sessionStore) {
                const record = this.options.sessionStore.get(registryKey);
                if (!record || record.sessionId !== sessionId) {
                    this.persistentSessions.delete(persistentKey);
                    sessionId = undefined;
                }
            }
            if (!sessionId && registryKey) {
                const store = this.options.sessionStore;
                let record = store?.get(registryKey);
                if (!record && store?.list && legacyPrefix && legacySuffix) {
                    const legacy = store
                        .list("filter")
                        .find(([key, item]) => {
                        if (!key.startsWith(legacyPrefix) || !key.endsWith(legacySuffix))
                            return false;
                        const middle = key.slice(legacyPrefix.length, key.length - legacySuffix.length);
                        if (!middle || middle.includes(":"))
                            return false;
                        return !item.directory || item.directory === this.options.directory;
                    });
                    if (legacy) {
                        record = legacy[1];
                        store.set(registryKey, legacy[1].sessionId, legacy[1].directory, {
                            kind: "filter",
                            ...(sessionChatId ? { chatId: sessionChatId } : {}),
                            modelKey: legacy[1].modelKey,
                            ...(legacy[1].createdAt ? { createdAt: legacy[1].createdAt } : {}),
                        });
                        store.delete(legacy[0]);
                        this.logger.info("migrated legacy filter session key", {
                            from: legacy[0],
                            to: registryKey,
                            sessionId: legacy[1].sessionId,
                        });
                    }
                }
                if (record?.sessionId &&
                    (!record.directory || record.directory === this.options.directory)) {
                    sessionId = record.sessionId;
                    this.persistentSessions.set(persistentKey, sessionId);
                    let modelKey = record.modelKey ?? modelToken;
                    if (model && record.modelKey && record.modelKey !== modelToken) {
                        const switched = await this.switchFilterModel(sessionId, model);
                        if (switched)
                            modelKey = modelToken;
                    }
                    this.options.sessionStore?.set(registryKey, record.sessionId, record.directory, {
                        kind: "filter",
                        ...(sessionChatId ? { chatId: sessionChatId } : {}),
                        modelKey,
                        ...(record.createdAt ? { createdAt: record.createdAt } : {}),
                    });
                    this.logger.info("reusing persistent filter session", {
                        sessionId,
                        registryKey,
                    });
                }
            }
            if (sessionId) {
                let state = await this.sessionState(sessionId);
                if (state === "busy" || state === "retry") {
                    await this.abortFilterSession(sessionId);
                    const idle = await this.waitForFilterSessionIdle(sessionId);
                    if (!idle) {
                        sessionBusy = true;
                        const error = new Error(`filter session is ${state}`);
                        Object.assign(error, { kind: "session_busy", sessionId });
                        throw error;
                    }
                }
                try {
                    await this.clearFilterSession(sessionId);
                }
                catch (error) {
                    const message = toErrorMessage(error);
                    if (/busy|SessionBusyError|aborted|timed out|timeout/i.test(message)) {
                        await this.abortFilterSession(sessionId);
                        await this.waitForFilterSessionIdle(sessionId);
                        try {
                            await this.clearFilterSession(sessionId);
                        }
                        catch (retryError) {
                            this.logger.warn("failed to clear persistent filter session; reusing session without clearing", {
                                sessionId,
                                sessionKey: persistentKey,
                                error: toErrorMessage(retryError),
                            });
                        }
                    }
                    else {
                        this.logger.warn("failed to clear persistent filter session; reusing session without clearing", {
                            sessionId,
                            sessionKey: persistentKey,
                            error: message,
                        });
                    }
                }
            }
            if (!sessionId) {
                createdSession = true;
                sessionId = await this.options.bridge.createSession({
                    directory: this.options.directory,
                    title,
                    ...(this.options.agent ? { agent: this.options.agent } : {}),
                    ...(model ? { model } : {}),
                    permission: [
                        { permission: "edit", pattern: "*", action: "deny" },
                        { permission: "bash", pattern: "*", action: "deny" },
                        { permission: "webfetch", pattern: "*", action: "deny" },
                        { permission: "websearch", pattern: "*", action: "deny" },
                        { permission: "external_directory", pattern: "*", action: "deny" },
                        { permission: "question", pattern: "*", action: "deny" },
                    ],
                    signal: controller.signal,
                });
                if (persistentKey) {
                    this.persistentSessions.set(persistentKey, sessionId);
                    if (registryKey) {
                        this.options.sessionStore?.set(registryKey, sessionId, this.options.directory, {
                            kind: "filter",
                            ...(sessionChatId ? { chatId: sessionChatId } : {}),
                            modelKey: modelToken,
                        });
                    }
                }
            }
            const input = {
                directory: this.options.directory,
                title,
                ...(this.options.agent ? { agent: this.options.agent } : {}),
                ...(model ? { model } : {}),
                text: this.options.systemMode === "override" ? user : system ? `${system}\n\n${user}` : user,
                ...(this.options.systemMode === "override" && system ? { system } : {}),
                ...(this.options.tools ? { tools: this.options.tools } : {}),
                signal: controller.signal,
            };
            const result = this.options.bridge.promptWithUsage
                ? await this.options.bridge.promptWithUsage(sessionId, input)
                : {
                    text: await this.options.bridge.prompt(sessionId, input),
                    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
                };
            const durationMs = Date.now() - startedAt;
            this.logger.info("filter attempt complete", {
                model: modelLabel,
                sessionId,
                durationMs,
                timeoutMs,
                persistent: Boolean(persistentKey),
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                totalTokens: result.usage.totalTokens,
                cacheRead: result.usage.cacheRead ?? 0,
                cacheWrite: result.usage.cacheWrite ?? 0,
            });
            try {
                this.options.onAttempt?.({
                    model: modelLabel,
                    ok: true,
                    durationMs,
                    promptTokens: result.usage.promptTokens,
                    completionTokens: result.usage.completionTokens,
                    totalTokens: result.usage.totalTokens,
                    cacheRead: result.usage.cacheRead ?? 0,
                    cacheWrite: result.usage.cacheWrite ?? 0,
                });
            }
            catch {
                // metrics must never break the filter path
            }
            return {
                text: result.text,
                model: modelLabel,
                usage: result.usage,
            };
        }
        catch (error) {
            const wrapped = new Error(`filter ${modelLabel}: ${toErrorMessage(error)}`);
            const rawKind = error?.kind ??
                signal?.reason?.kind;
            const timeoutMessage = /筛选模型请求超时|timed out|timeout|超时/i.test(toErrorMessage(error));
            const kind = rawKind === "model_timeout" || timeoutMessage || controller.signal.aborted
                ? "model_timeout"
                : typeof rawKind === "string"
                    ? rawKind
                    : "model_error";
            timedOut = kind === "model_timeout";
            if (sessionId) {
                await this.abortFilterSession(sessionId);
            }
            try {
                this.options.onCriticalError?.(error, {
                    model: modelLabel,
                    ...(sessionId ? { sessionId } : {}),
                    kind,
                });
            }
            catch {
                // reporting must never break the filter path
            }
            const durationMs = Date.now() - startedAt;
            this.logger.warn(sessionBusy ? "filter attempt skipped: session busy" : "filter attempt failed", {
                model: modelLabel,
                sessionId,
                durationMs,
                timeoutMs,
                persistent: Boolean(persistentKey),
                kind,
                error: toErrorMessage(error),
            });
            try {
                this.options.onAttempt?.({
                    model: modelLabel,
                    ok: false,
                    durationMs,
                    kind,
                });
            }
            catch {
                // metrics must never break the filter path
            }
            Object.assign(wrapped, {
                kind,
                model: modelLabel,
                timeoutMs: error?.timeoutMs,
            });
            throw wrapped;
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (sessionId && !sessionBusy && !persistentKey) {
                if (timedOut)
                    await this.abortFilterSession(sessionId);
                await this.deleteFilterSession(sessionId).catch((error) => {
                    this.logger.warn("failed to delete filter session", {
                        sessionId,
                        error: toErrorMessage(error),
                    });
                });
            }
        }
    }
    async sessionState(sessionId) {
        try {
            const client = this.options.bridge.getClient();
            const result = await client.session?.status?.({});
            if (!result || result.error)
                return undefined;
            const data = result.data ?? result;
            const status = data?.[sessionId] ?? data?.sessions?.[sessionId];
            const type = typeof status === "string" ? status : status?.type ?? status?.status;
            return typeof type === "string" ? type : undefined;
        }
        catch {
            return undefined;
        }
    }
    async switchFilterModel(sessionId, model) {
        if (!this.options.bridge.switchModel)
            return false;
        try {
            await this.options.bridge.switchModel(sessionId, model);
            return true;
        }
        catch (error) {
            this.logger.warn("filter model switch failed; using existing session", {
                sessionId,
                model: `${model.providerID}/${model.modelID}`,
                error: toErrorMessage(error),
            });
            return false;
        }
    }
    async abortFilterSession(sessionId) {
        if (!this.options.bridge.abort)
            return;
        try {
            await this.options.bridge.abort(sessionId, this.options.directory);
        }
        catch (error) {
            this.logger.warn("filter session abort failed", {
                sessionId,
                error: toErrorMessage(error),
            });
        }
    }
    async waitForFilterSessionIdle(sessionId, timeoutMs = 10_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const state = await this.sessionState(sessionId);
            if (!state || state === "idle" || state === "unknown")
                return true;
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 250);
                timer.unref?.();
            });
        }
        return false;
    }
    async clearFilterSession(sessionId) {
        const keepRecent = this.options.persistentSession
            ? Math.max(0, this.options.sessionHistoryMessages ?? 0)
            : 0;
        if (!this.options.bridge.clearSessionMessages) {
            throw new Error("clearSessionMessages is not supported by bridge");
        }
        let lastError;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
                await this.options.bridge.clearSessionMessages(sessionId, this.options.directory, keepRecent);
                return;
            }
            catch (error) {
                lastError = error;
                if (attempt < 3)
                    await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
        throw lastError;
    }
    async deleteFilterSession(sessionId) {
        let lastError;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
                await this.options.bridge.deleteSession(sessionId);
                return;
            }
            catch (error) {
                lastError = error;
                if (attempt < 3)
                    await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
        throw lastError;
    }
    async resolveModel() {
        if (this.resolvedModel)
            return this.resolvedModel;
        try {
            const client = this.options.bridge.getClient();
            const result = await client.session?.list();
            const sessions = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
            const candidates = sessions
                .filter((session) => session.model?.providerID && session.model.id)
                .filter((session) => !String(session.title ?? "").includes(":filter:"))
                .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
            const directSessions = candidates.filter((session) => !String(session.title ?? "").startsWith("atme:"));
            const model = (directSessions[0] ?? candidates[0])?.model;
            if (model?.providerID && model.id) {
                this.resolvedModel = { providerID: model.providerID, modelID: model.id };
                this.logger.info("filter model resolved", this.resolvedModel);
            }
            else {
                this.logger.warn("filter model unresolved; using OpenCode default");
            }
        }
        catch (error) {
            this.logger.debug("failed to resolve filter model", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
        return this.resolvedModel;
    }
}
//# sourceMappingURL=opencode-llm.js.map