import { createLogger } from "./logger.js";
import { localTimestamp, readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
export class TokenBudgetStore {
    file;
    date = "";
    total = 0;
    byRole = {};
    alertedDate;
    logger;
    chain = Promise.resolve();
    constructor(file, logger) {
        this.file = file;
        this.logger = logger ?? createLogger({ scope: "token-budget" });
    }
    today() {
        return localTimestamp(new Date()).slice(0, 10);
    }
    ensureDate() {
        const today = this.today();
        if (this.date === today)
            return;
        this.date = today;
        this.total = 0;
        this.byRole = {};
    }
    async load() {
        try {
            const data = await readJsonFile(this.file, {
                version: 1,
                date: this.today(),
                total: 0,
                byRole: {},
            });
            const today = this.today();
            this.date = today;
            if (data.date === today) {
                this.total = Math.max(0, Number(data.total) || 0);
                this.byRole = data.byRole && typeof data.byRole === "object" ? { ...data.byRole } : {};
                this.alertedDate = data.alertedDate;
            }
        }
        catch (error) {
            this.logger.warn("failed to load token budget", { error: toErrorMessage(error) });
        }
    }
    used() {
        this.ensureDate();
        return this.total;
    }
    summary() {
        this.ensureDate();
        return { date: this.date, total: this.total, byRole: { ...this.byRole } };
    }
    canSpend(limit) {
        if (!limit || limit <= 0)
            return true;
        return this.used() < limit;
    }
    record(role, tokens) {
        if (!Number.isFinite(tokens) || tokens <= 0)
            return;
        this.ensureDate();
        const amount = Math.round(tokens);
        this.total += amount;
        this.byRole[role] = (this.byRole[role] ?? 0) + amount;
        this.persist();
    }
    takeAlert(limit) {
        if (!limit || limit <= 0)
            return undefined;
        this.ensureDate();
        if (this.total < limit)
            return undefined;
        if (this.alertedDate === this.date)
            return undefined;
        this.alertedDate = this.date;
        this.persist();
        return {
            date: this.date,
            used: this.total,
            limit,
            byRole: { ...this.byRole },
        };
    }
    persist() {
        const snapshot = {
            version: 1,
            date: this.date,
            total: this.total,
            byRole: { ...this.byRole },
            ...(this.alertedDate ? { alertedDate: this.alertedDate } : {}),
        };
        this.chain = this.chain
            .catch(() => undefined)
            .then(async () => {
            await writeJsonAtomic(this.file, snapshot);
        })
            .catch((error) => {
            this.logger.warn("failed to persist token budget", { error: toErrorMessage(error) });
        });
    }
    async flush() {
        await this.chain.catch(() => undefined);
    }
}
//# sourceMappingURL=token-budget.js.map