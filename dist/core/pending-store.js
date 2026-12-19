import { createLogger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";
export class PendingStore {
    file;
    sqlite;
    cards = new Map();
    dirty = false;
    logger;
    constructor(file, logger, sqlite) {
        this.file = file;
        this.sqlite = sqlite;
        this.logger = logger ?? createLogger({ scope: "pending" });
    }
    async loadLegacyFile() {
        const cards = new Map();
        try {
            const data = await readJsonFile(this.file, { version: 1, cards: {} });
            for (const [key, card] of Object.entries(data.cards ?? {})) {
                if (card && typeof card.taskId === "string" && typeof card.planHash === "string") {
                    cards.set(key, card);
                }
            }
        }
        catch (error) {
            this.logger.error("failed to load pending cards; starting empty", {
                error: toErrorMessage(error),
            });
        }
        return cards;
    }
    async load() {
        const legacy = await this.loadLegacyFile();
        if (!this.sqlite) {
            this.cards = legacy;
            return;
        }
        const rows = this.sqlite.listPendingCards();
        if (rows.length > 0) {
            const cards = new Map();
            for (const [key, raw] of rows) {
                const card = raw;
                if (card && typeof card.taskId === "string" && typeof card.planHash === "string") {
                    cards.set(key, card);
                }
            }
            this.cards = cards;
            if (legacy.size > 0) {
                // JSON mirror may contain a newer key if SQLite was partially migrated; prefer union.
                for (const [key, card] of legacy) {
                    if (!this.cards.has(key))
                        this.cards.set(key, card);
                }
            }
            return;
        }
        this.cards = legacy;
        if (legacy.size > 0) {
            this.dirty = true;
            await this.flush();
        }
    }
    get(key) {
        return this.cards.get(key);
    }
    findForTask(taskId) {
        for (const card of this.cards.values()) {
            if (card.taskId === taskId)
                return card;
        }
        return undefined;
    }
    set(key, card) {
        this.cards.set(key, card);
        this.dirty = true;
    }
    delete(key) {
        if (this.cards.delete(key))
            this.dirty = true;
    }
    snapshot() {
        return [...this.cards.entries()];
    }
    deleteForTask(taskId) {
        for (const [key, card] of this.cards) {
            if (card.taskId === taskId) {
                this.cards.delete(key);
                this.dirty = true;
            }
        }
    }
    async flush() {
        if (!this.dirty)
            return;
        this.sqlite?.replacePendingCards([...this.cards.entries()].map(([key, card]) => [key, card]));
        await writeJsonAtomic(this.file, {
            version: 1,
            cards: Object.fromEntries(this.cards),
        });
        this.dirty = false;
    }
}
//# sourceMappingURL=pending-store.js.map