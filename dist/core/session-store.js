import { createLogger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";
function normalizeSessionKey(key) {
    return key
        .replace(/:p[0-9a-f]+(?=(?::|$))/gi, "")
        .replace(/:e\d+(?=(?::web(?::fetch)?|:active)?$)/gi, "");
}
export function parseLegacyLlmSessionKey(key) {
    if (!key.startsWith("filter:"))
        return undefined;
    const marker = ":v3:";
    const index = key.lastIndexOf(marker);
    if (index < 0)
        return undefined;
    const head = key.slice("filter:".length, index);
    if (!head)
        return undefined;
    const role = head === "compaction" ? "core" : "filter";
    if (role === "filter" && head !== "explore" && !head.startsWith("explore:")) {
        // Unknown legacy role namespace: keep it out of automatic migration.
        return undefined;
    }
    const tail = key.slice(index + marker.length);
    if (!tail)
        return undefined;
    const chatId = tail.slice(tail.lastIndexOf(":") + 1);
    if (!chatId)
        return undefined;
    const defaultScoped = chatId === "default";
    return {
        role,
        chatId,
        defaultScoped,
        targetKey: defaultScoped ? "" : `${role}:${chatId}`,
    };
}
export class SessionStore {
    file;
    sessions = new Map();
    dirty = false;
    flushing;
    logger;
    constructor(file, logger) {
        this.file = file;
        this.logger = logger ?? createLogger({ scope: "sessions" });
    }
    async load() {
        try {
            const data = await readJsonFile(this.file, { version: 1, sessions: {} });
            for (const [key, value] of Object.entries(data.sessions ?? {})) {
                if (value && typeof value.sessionId === "string") {
                    const record = {
                        sessionId: value.sessionId,
                        directory: typeof value.directory === "string" ? value.directory : "",
                        updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
                        createdAt: typeof value.createdAt === "number"
                            ? value.createdAt
                            : typeof value.updatedAt === "number"
                                ? value.updatedAt
                                : 0,
                        kind: value.kind === "coordinator" ||
                            value.kind === "group" ||
                            value.kind === "worker" ||
                            value.kind === "child" ||
                            value.kind === "filter" ||
                            value.kind === "core"
                            ? value.kind
                            : "coordinator",
                        ...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
                        ...(typeof value.chatId === "string" ? { chatId: value.chatId } : {}),
                        ...(typeof value.conversationId === "string"
                            ? { conversationId: value.conversationId }
                            : {}),
                        ...(typeof value.contextKey === "string" ? { contextKey: value.contextKey } : {}),
                        ...(typeof value.permissionKey === "string"
                            ? { permissionKey: value.permissionKey }
                            : {}),
                        ...(typeof value.agentKey === "string" ? { agentKey: value.agentKey } : {}),
                        ...(typeof value.modelKey === "string" ? { modelKey: value.modelKey } : {}),
                        ...(typeof value.archivedAt === "number" ? { archivedAt: value.archivedAt } : {}),
                    };
                    const normalizedKey = normalizeSessionKey(key);
                    const existing = this.sessions.get(normalizedKey);
                    if (!existing || record.updatedAt > existing.updatedAt) {
                        this.sessions.set(normalizedKey, record);
                    }
                    if (normalizedKey !== key)
                        this.dirty = true;
                }
            }
        }
        catch (error) {
            this.logger.error("failed to load sessions; starting empty", {
                error: toErrorMessage(error),
            });
        }
    }
    get(key) {
        return this.sessions.get(key);
    }
    set(key, sessionId, directory, meta) {
        const now = Date.now();
        const existing = this.sessions.get(key);
        const previous = existing?.sessionId === sessionId ? existing : undefined;
        this.sessions.set(key, {
            sessionId,
            directory,
            updatedAt: now,
            createdAt: meta?.createdAt ?? previous?.createdAt ?? now,
            kind: meta?.kind ?? previous?.kind ?? "coordinator",
            ...(meta?.taskId ?? previous?.taskId ? { taskId: meta?.taskId ?? previous?.taskId } : {}),
            ...(meta?.chatId ?? previous?.chatId ? { chatId: meta?.chatId ?? previous?.chatId } : {}),
            ...(meta?.conversationId ?? previous?.conversationId
                ? { conversationId: meta?.conversationId ?? previous?.conversationId }
                : {}),
            ...(meta?.contextKey ?? previous?.contextKey
                ? { contextKey: meta?.contextKey ?? previous?.contextKey }
                : {}),
            ...(meta?.permissionKey ?? previous?.permissionKey
                ? { permissionKey: meta?.permissionKey ?? previous?.permissionKey }
                : {}),
            ...(meta?.agentKey ?? previous?.agentKey
                ? { agentKey: meta?.agentKey ?? previous?.agentKey }
                : {}),
            ...(meta?.modelKey ?? previous?.modelKey
                ? { modelKey: meta?.modelKey ?? previous?.modelKey }
                : {}),
            ...(meta?.archivedAt ?? previous?.archivedAt
                ? { archivedAt: meta?.archivedAt ?? previous?.archivedAt }
                : {}),
        });
        this.dirty = true;
    }
    list(kind) {
        const entries = [...this.sessions.entries()];
        return kind ? entries.filter(([, record]) => record.kind === kind) : entries;
    }
    delete(key) {
        if (this.sessions.delete(key))
            this.dirty = true;
    }
    touch(sessionId) {
        let touched = false;
        for (const [key, record] of this.sessions.entries()) {
            if (record.sessionId !== sessionId)
                continue;
            this.sessions.set(key, { ...record, updatedAt: Date.now() });
            this.dirty = true;
            touched = true;
        }
        return touched;
    }
    markContextDirty(sessionId) {
        for (const [key, record] of this.sessions.entries()) {
            if (record.sessionId !== sessionId || !record.contextKey)
                continue;
            const { contextKey: _contextKey, ...rest } = record;
            this.sessions.set(key, { ...rest, updatedAt: Date.now() });
            this.dirty = true;
            return true;
        }
        return false;
    }
    findByTask(taskId, kind = "child") {
        return [...this.sessions.entries()].filter(([, record]) => record.kind === kind && record.taskId === taskId);
    }
    async flush() {
        while (this.flushing || this.dirty) {
            if (!this.flushing) {
                const snapshot = new Map(this.sessions);
                this.dirty = false;
                this.flushing = writeJsonAtomic(this.file, {
                    version: 1,
                    sessions: Object.fromEntries(snapshot),
                })
                    .catch((error) => {
                    this.dirty = true;
                    throw error;
                })
                    .finally(() => {
                    this.flushing = undefined;
                });
            }
            await this.flushing;
        }
    }
}
//# sourceMappingURL=session-store.js.map