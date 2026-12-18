import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
import { TaskStateDb } from "./task-state-db.js";
function emptyFile() {
    return { version: 1, byMessage: {}, bySession: {} };
}
export class TaskLinkStore {
    path;
    file = emptyFile();
    dirty = false;
    logger;
    constructor(path, logger) {
        this.path = path;
        this.logger = logger ?? createLogger({ scope: "task-links" });
    }
    async load() {
        try {
            const data = await readJsonFile(this.path, emptyFile());
            this.file = {
                version: 1,
                byMessage: data.byMessage ?? {},
                bySession: data.bySession ?? {},
            };
        }
        catch (error) {
            this.logger.warn("failed to load task links", { path: this.path, error: toErrorMessage(error) });
            this.file = emptyFile();
        }
    }
    async linkMessage(messageId, taskId) {
        if (!messageId || !taskId)
            return;
        if (this.file.byMessage[messageId] === taskId)
            return;
        this.file.byMessage[messageId] = taskId;
        this.dirty = true;
        await this.flush();
    }
    async linkSession(sessionId, taskId, role) {
        if (!sessionId || !taskId)
            return;
        this.file.bySession[sessionId] = { taskId, role };
        this.dirty = true;
        await this.flush();
    }
    async unlinkSession(sessionId) {
        if (!this.file.bySession[sessionId])
            return;
        delete this.file.bySession[sessionId];
        this.dirty = true;
        await this.flush();
    }
    async replaceSession(oldSessionId, newSessionId) {
        if (!oldSessionId || !newSessionId || oldSessionId === newSessionId)
            return;
        const link = this.file.bySession[oldSessionId];
        if (!link)
            return;
        if (!this.file.bySession[newSessionId])
            this.file.bySession[newSessionId] = link;
        delete this.file.bySession[oldSessionId];
        this.dirty = true;
        await this.flush();
    }
    findByMessage(messageId) {
        return this.file.byMessage[messageId];
    }
    findBySession(sessionId) {
        return this.file.bySession[sessionId];
    }
    findByTask(taskId) {
        return Object.entries(this.file.bySession)
            .filter(([, value]) => value.taskId === taskId)
            .map(([sessionId, value]) => ({ sessionId, role: value.role }));
    }
    snapshot() {
        return { version: 1, byMessage: { ...this.file.byMessage }, bySession: { ...this.file.bySession } };
    }
    async flush() {
        if (!this.dirty)
            return;
        await mkdir(join(this.path, ".."), { recursive: true });
        await writeJsonAtomic(this.path, this.file);
        this.dirty = false;
    }
}
export class ScopedTaskLinks {
    layout;
    stores = new Map();
    logger;
    constructor(layout, logger) {
        this.layout = layout;
        this.logger = logger ?? createLogger({ scope: "task-links" });
    }
    async load() {
        for (const info of this.layout.all())
            this.store(info.chatId);
    }
    database(chatId) {
        return this.store(chatId);
    }
    store(chatId) {
        const existing = this.stores.get(chatId);
        if (existing)
            return existing;
        const store = new TaskStateDb(join(this.layout.dirFor(chatId), "cache", "state.db"), chatId, this.logger.child(chatId));
        this.stores.set(chatId, store);
        return store;
    }
    async linkMessage(chatId, messageId, taskId) {
        this.store(chatId).linkMessage(messageId, taskId);
    }
    async linkSession(chatId, sessionId, taskId, role) {
        this.store(chatId).linkSession(sessionId, taskId, role);
    }
    unlinkSession(chatId, sessionId) {
        this.store(chatId).unlinkSession(sessionId);
    }
    replaceSession(chatId, oldSessionId, newSessionId) {
        this.store(chatId).replaceSession(oldSessionId, newSessionId);
    }
    findByMessage(chatId, messageId) {
        return this.store(chatId).findByMessage(messageId);
    }
    findByMessageAny(messageId) {
        for (const store of this.stores.values()) {
            const taskId = store.findByMessage(messageId);
            if (taskId)
                return taskId;
        }
        return undefined;
    }
    findBySession(chatId, sessionId) {
        return this.store(chatId).findBySession(sessionId);
    }
    cancelRuns(taskId) {
        for (const store of this.stores.values())
            store.cancelRuns(taskId);
    }
    startRun(input) {
        return this.store(input.chatId).startRun(input);
    }
    attachRunSession(chatId, runId, sessionId) {
        this.store(chatId).attachRunSession(runId, sessionId);
    }
    finishRun(chatId, runId, status) {
        this.store(chatId).finishRun(runId, status);
    }
    touchRun(chatId, runId) {
        this.store(chatId).touchRun(runId);
    }
    staleRuns(stallMs) {
        return [...this.stores.entries()].flatMap(([chatId, store]) => store.staleRuns(stallMs).map((run) => ({ ...run, chatId })));
    }
    markRunStalled(chatId, runId) {
        this.store(chatId).markRunStalled(runId);
    }
    currentRun(taskId) {
        return [...this.stores.values()].map((store) => store.currentRun(taskId)).filter((run) => Boolean(run))[0];
    }
    recordNotification(input) {
        return this.store(input.chatId).recordNotification(input);
    }
    upsertNotification(input) {
        return this.store(input.chatId).upsertNotification(input);
    }
    notificationForTask(taskId, kind) {
        for (const store of this.stores.values()) {
            const found = store.notificationForTask(taskId, kind);
            if (found)
                return found;
        }
        return undefined;
    }
    clearNotificationCard(taskId, kind) {
        for (const store of this.stores.values())
            store.clearNotificationCard(taskId, kind);
    }
    notificationsForTask(taskId, limit = 20) {
        return [...this.stores.values()].flatMap((store) => store.notificationsForTask(taskId, limit));
    }
    recentNotifications(limit = 5) {
        return [...this.stores.values()]
            .flatMap((store) => store.recentNotifications(limit))
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, limit);
    }
    findByTask(taskId) {
        return [...this.stores.entries()].flatMap(([chatId, store]) => store.findByTask(taskId).map((item) => ({ chatId, ...item })));
    }
    async flush() { }
    purgeTaskIds(taskIds, reason = "owner_delete", extraCardMessageIds = []) {
        return [...this.stores.entries()].flatMap(([chatId, store]) => store.purgeTaskIds(taskIds, reason, extraCardMessageIds).map((taskId) => ({ chatId, taskId })));
    }
    findTombstoneByMessageAny(messageId) {
        for (const store of this.stores.values()) {
            const tombstone = store.findTombstoneByMessage(messageId);
            if (tombstone)
                return tombstone;
        }
        return undefined;
    }
    findTombstoneByTask(taskId) {
        for (const store of this.stores.values()) {
            const tombstone = store.findTombstoneByTask(taskId);
            if (tombstone)
                return tombstone;
        }
        return undefined;
    }
    purgeTasks(input) {
        return [...this.stores.entries()].flatMap(([chatId, store]) => store.purgeTasks(input).map((taskId) => ({ chatId, taskId })));
    }
    listTombstones(limit = 500) {
        return [...this.stores.values()]
            .flatMap((store) => store.listTombstones(limit))
            .sort((a, b) => b.purgedAt - a.purgedAt)
            .slice(0, limit);
    }
    cleanupTombstones(days) {
        return [...this.stores.values()].reduce((sum, store) => sum + store.cleanupTombstones(days), 0);
    }
    cleanup(linkDays, eventDays) {
        let links = 0;
        let events = 0;
        for (const store of this.stores.values()) {
            const result = store.cleanup({ linkDays, eventDays });
            links += result.links;
            events += result.events;
        }
        return { links, events };
    }
    close() {
        for (const store of this.stores.values())
            store.close();
        this.stores.clear();
    }
}
//# sourceMappingURL=task-links.js.map