import type { Logger } from "./logger.js";
export interface ModelAttempt {
    model: string;
    ok: boolean;
    durationMs: number;
    kind?: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    cacheRead?: number;
    cacheWrite?: number;
}
export interface ModelHealthRecord {
    model: string;
    attempts: number;
    successes: number;
    failures: number;
    timeouts: number;
    parseErrors: number;
    totalDurationMs: number;
    lastDurationMs: number;
    maxDurationMs: number;
    lastSuccessAt?: number;
    lastFailureAt?: number;
    lastKind?: string;
    consecutiveFailures: number;
    recentLatencies: number[];
}
export declare class ModelHealthStore {
    private readonly file;
    private readonly logger;
    private models;
    private dirty;
    constructor(file: string, logger?: Logger);
    load(): Promise<void>;
    record(input: ModelAttempt): void;
    snapshot(): ModelHealthRecord[];
    flush(): Promise<void>;
}
