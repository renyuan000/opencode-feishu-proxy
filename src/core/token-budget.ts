import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { localTimestamp, readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";

interface TokenBudgetFile {
  version: 1;
  date: string;
  total: number;
  byRole: Record<string, number>;
  alertedDate?: string;
}

export interface TokenBudgetAlert {
  date: string;
  used: number;
  limit: number;
  byRole: Record<string, number>;
}

export class TokenBudgetStore {
  private date = "";
  private total = 0;
  private byRole: Record<string, number> = {};
  private alertedDate?: string;
  private readonly logger: Logger;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "token-budget" });
  }

  private today(): string {
    return localTimestamp(new Date()).slice(0, 10);
  }

  private ensureDate(): void {
    const today = this.today();
    if (this.date === today) return;
    this.date = today;
    this.total = 0;
    this.byRole = {};
  }

  async load(): Promise<void> {
    try {
      const data = await readJsonFile<TokenBudgetFile>(this.file, {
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
    } catch (error) {
      this.logger.warn("failed to load token budget", { error: toErrorMessage(error) });
    }
  }

  used(): number {
    this.ensureDate();
    return this.total;
  }

  summary(): { date: string; total: number; byRole: Record<string, number> } {
    this.ensureDate();
    return { date: this.date, total: this.total, byRole: { ...this.byRole } };
  }

  canSpend(limit?: number): boolean {
    if (!limit || limit <= 0) return true;
    return this.used() < limit;
  }

  record(role: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.ensureDate();
    const amount = Math.round(tokens);
    this.total += amount;
    this.byRole[role] = (this.byRole[role] ?? 0) + amount;
    this.persist();
  }

  takeAlert(limit?: number): TokenBudgetAlert | undefined {
    if (!limit || limit <= 0) return undefined;
    this.ensureDate();
    if (this.total < limit) return undefined;
    if (this.alertedDate === this.date) return undefined;
    this.alertedDate = this.date;
    this.persist();
    return {
      date: this.date,
      used: this.total,
      limit,
      byRole: { ...this.byRole },
    };
  }

  private persist(): void {
    const snapshot: TokenBudgetFile = {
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

  async flush(): Promise<void> {
    await this.chain.catch(() => undefined);
  }
}
