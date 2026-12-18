import type { Logger } from "./logger.js";
export interface TokenBudgetAlert {
    date: string;
    used: number;
    limit: number;
    byRole: Record<string, number>;
}
export declare class TokenBudgetStore {
    private readonly file;
    private date;
    private total;
    private byRole;
    private alertedDate?;
    private readonly logger;
    private chain;
    constructor(file: string, logger?: Logger);
    private today;
    private ensureDate;
    load(): Promise<void>;
    used(): number;
    summary(): {
        date: string;
        total: number;
        byRole: Record<string, number>;
    };
    canSpend(limit?: number): boolean;
    record(role: string, tokens: number): void;
    takeAlert(limit?: number): TokenBudgetAlert | undefined;
    private persist;
    flush(): Promise<void>;
}
