import type { AuditLog } from "./audit.js";
import type { LlmClient } from "./relevance.js";
import type { Logger } from "./logger.js";
import type { ScopedMessageArchives } from "./message-archive.js";
import type { ScopedRollingContext } from "./rolling-context.js";
export interface RollingContextServiceOptions {
    archives: ScopedMessageArchives;
    store: ScopedRollingContext;
    llm: LlmClient;
    audit: AuditLog;
    logger: Logger;
}
export declare class RollingContextService {
    private readonly options;
    private readonly refreshing;
    private readonly failedUntil;
    constructor(options: RollingContextServiceOptions);
    invalidateSource(chatId: string, messageId: string): Promise<void>;
    summaryFor(chatId: string): string | undefined;
    refresh(chatId: string): Promise<void>;
}
