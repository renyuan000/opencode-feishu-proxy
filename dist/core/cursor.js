import { createLogger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";
export class CursorStore {
    options;
    cursors = new Map();
    pendingPages = new Map();
    dirty = false;
    logger;
    now;
    constructor(options) {
        this.options = options;
        this.logger = options.logger ?? createLogger({ scope: "cursor" });
        this.now = options.now ?? Date.now;
    }
    async load() {
        try {
            const data = await readJsonFile(this.options.file, {
                version: 1,
                cursors: {},
            });
            for (const [key, value] of Object.entries(data.cursors ?? {})) {
                if (value &&
                    typeof value.lastEndTime === "number" &&
                    typeof value.updatedAt === "number") {
                    this.cursors.set(key, value);
                }
            }
            for (const [key, value] of Object.entries(data.pendingPages ?? {})) {
                if (value &&
                    typeof value.cursor === "string" &&
                    typeof value.startTime === "number" &&
                    typeof value.endTime === "number") {
                    this.pendingPages.set(key, value);
                }
            }
        }
        catch (error) {
            this.logger.error("failed to load cursors; starting empty", {
                error: toErrorMessage(error),
            });
        }
    }
    get(chatId) {
        return this.cursors.get(chatId)?.lastEndTime;
    }
    record(chatId) {
        return this.cursors.get(chatId);
    }
    set(chatId, lastEndTime, last) {
        const existing = this.cursors.get(chatId);
        this.cursors.set(chatId, {
            lastEndTime,
            updatedAt: this.now(),
            ...(last?.messageId ?? existing?.lastMessageId
                ? { lastMessageId: last?.messageId ?? existing?.lastMessageId }
                : {}),
            ...(last?.messageTime ?? existing?.lastMessageTime
                ? { lastMessageTime: last?.messageTime ?? existing?.lastMessageTime }
                : {}),
        });
        this.dirty = true;
    }
    getPendingPage(chatId) {
        return this.pendingPages.get(chatId);
    }
    setPendingPage(chatId, page) {
        this.pendingPages.set(chatId, { ...page, updatedAt: this.now() });
        this.dirty = true;
    }
    clearPendingPage(chatId) {
        if (this.pendingPages.delete(chatId))
            this.dirty = true;
    }
    async flush() {
        if (!this.dirty)
            return;
        await writeJsonAtomic(this.options.file, {
            version: 1,
            cursors: Object.fromEntries(this.cursors),
            ...(this.pendingPages.size > 0
                ? { pendingPages: Object.fromEntries(this.pendingPages) }
                : {}),
        });
        this.dirty = false;
    }
}
//# sourceMappingURL=cursor.js.map