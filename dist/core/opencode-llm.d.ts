import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
import type { SessionMeta, SessionRecord } from "./session-store.js";
import type { LlmErrorContext } from "./llm-error.js";
import type { ModelAttempt } from "./model-health.js";
export interface FilterSessionStore {
    get(key: string): SessionRecord | undefined;
    set(key: string, sessionId: string, directory: string, meta?: SessionMeta): void;
    delete(key: string, expectedId?: string): void;
    taskChatId?(taskId: string): Promise<string | undefined>;
    list?(kind?: string): Array<[string, SessionRecord]>;
    touch?(sessionId: string): boolean;
    flush?(): Promise<void>;
}
export interface OpenCodeLlmOptions {
    bridge: OpenCodeBridge;
    directory: string;
    titlePrefix: string;
    agent?: string;
    model?: {
        providerID: string;
        modelID: string;
    };
    timeoutMs?: number;
    tools?: Record<string, boolean>;
    systemMode?: "merge" | "override";
    persistentSession?: boolean;
    sessionRole?: "filter" | "core";
    discardOnTimeout?: boolean;
    onCriticalError?(error: unknown, context: LlmErrorContext): void;
    onAttempt?(input: ModelAttempt): void;
    canSpendTokens?(): boolean;
    sessionHistoryMessages?: number;
    sessionStore?: FilterSessionStore;
    logger?: Logger;
}
export declare class OpenCodeLlmClient implements LlmClient {
    private readonly options;
    private readonly logger;
    private resolvedModel?;
    private readonly persistentSessions;
    private static readonly sharedKeyLocks;
    constructor(options: OpenCodeLlmOptions);
    complete(messages: LlmMessage[], signal?: AbortSignal, options?: {
        sessionKey?: string;
        chatId?: string;
    }): Promise<LlmCompletion>;
    private sessionRole;
    private lockMap;
    private withKeyLock;
    private waitForTurn;
    private flushSessionStore;
    private persistentSessionUsable;
    private runComplete;
    private sessionState;
    private switchFilterModel;
    private abortFilterSession;
    private waitForFilterSessionIdle;
    private clearFilterSession;
    private deleteFilterSession;
    private resolveModel;
}
