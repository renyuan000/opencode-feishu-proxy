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
            ? `filter:${agentToken}:${modelToken}:${persistentKey}`
            : undefined;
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
                const record = this.options.sessionStore?.get(registryKey);
                if (record?.sessionId &&
                    (!record.directory || record.directory === this.options.directory)) {
                    sessionId = record.sessionId;
                    this.persistentSessions.set(persistentKey, sessionId);
                    this.options.sessionStore?.set(registryKey, record.sessionId, record.directory, {
                        kind: "filter",
                        ...(sessionChatId ? { chatId: sessionChatId } : {}),
                        modelKey: modelToken,
                        ...(record.createdAt ? { createdAt: record.createdAt } : {}),
                    });
                    this.logger.info("reusing persistent filter session", {
                        sessionId,
                        registryKey,
                    });
                }
            }
            if (sessionId) {
                const state = await this.sessionState(sessionId);
                if (state === "busy" || state === "retry") {
                    sessionBusy = true;
                    const error = new Error(`filter session is ${state}`);
                    Object.assign(error, { kind: "session_busy", sessionId });
                    throw error;
                }
                try {
                    await this.clearFilterSession(sessionId);
                }
                catch (error) {
                    this.persistentSessions.delete(persistentKey);
                    if (registryKey)
                        this.options.sessionStore?.delete(registryKey);
                    this.logger.warn("failed to prepare persistent filter session; recreating", {
                        sessionId,
                        sessionKey: persistentKey,
                        error: toErrorMessage(error),
                    });
                    await this.deleteFilterSession(sessionId).catch(() => { });
                    sessionId = undefined;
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
            if (sessionId && !sessionBusy) {
                if (!persistentKey) {
                    await this.deleteFilterSession(sessionId).catch((error) => {
                        this.logger.warn("failed to delete filter session", {
                            sessionId,
                            error: toErrorMessage(error),
                        });
                    });
                }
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