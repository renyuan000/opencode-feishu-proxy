import type { AppConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { AssistantMessageResult, OpenCodeBridge, PromptAttachment, PromptUsage, SessionContextMessage, SessionPromptInput } from "./opencode.js";
import type { SessionRecord, SessionStore } from "./session-store.js";
export interface SessionPermission {
    permission: string;
    pattern: string;
    action: "allow" | "deny" | "ask";
}
export type WorkerRole = "reply" | "analysis" | "review" | "shallow";
export type ChildRole = WorkerRole | "execution";
export interface WorkerInput {
    platform: string;
    chatId: string;
    directory: string;
    title: string;
    role: WorkerRole;
    agent?: string;
    permission?: SessionPermission[];
    model?: {
        providerID: string;
        modelID: string;
    };
    web?: boolean;
    webFetch?: boolean;
    conversationId?: string;
    taskId?: string;
    contextKey?: string;
    sourceMessageIds?: string[];
    onSession?: (sessionId: string) => void | Promise<void>;
    onTextDelta?: (text: string) => void;
}
export interface WorkerPromptContext {
    hydrate: boolean;
    sessionId: string;
}
export type WorkerPrompt = string | ((context: WorkerPromptContext) => string | Promise<string>);
export interface ChildInput {
    platform: string;
    chatId: string;
    directory: string;
    title: string;
    role: ChildRole;
    agent?: string;
    permission?: SessionPermission[];
    taskId?: string;
    model?: {
        providerID: string;
        modelID: string;
    };
    signal?: AbortSignal;
    conversationId?: string;
}
export interface SessionManagerOptions {
    bridge: OpenCodeBridge;
    sessions: SessionStore;
    recalled?(messageId: string): boolean;
    taskChatId?(taskId: string): Promise<string | undefined>;
    config: AppConfig;
    logger: Logger;
    readOnlyPermission: SessionPermission[];
    linkTaskSession?(input: {
        chatId: string;
        taskId: string;
        role: string;
        sessionId: string;
    }): Promise<void>;
    replaceTaskSession?(input: {
        chatId: string;
        oldSessionId: string;
        newSessionId: string;
    }): void | Promise<void>;
    unlinkTaskSession?(input: {
        chatId: string;
        sessionId: string;
    }): void | Promise<void>;
    beforeCompact?(sessionId: string, directory: string): Promise<void>;
    onSessionMemory?(input: {
        sessionId: string;
        directory: string;
        role: string;
        chatId?: string;
        taskId?: string;
        model?: {
            providerID: string;
            modelID: string;
        };
        signal?: AbortSignal;
        messages: SessionContextMessage[];
    }): Promise<void> | void;
    subscribeSessionText?(sessionId: string, listener: (text: string) => void): () => void;
    canSpendTokens?(): boolean;
    onTokenUsage?(input: {
        role: string;
        chatId?: string;
        taskId?: string;
        usage: PromptUsage;
    }): void;
}
export declare class SessionManager {
    private readonly options;
    private readonly coordinatorLocks;
    private readonly groupLocks;
    private readonly workerLocks;
    private readonly taskChildCounts;
    private readonly promptCounts;
    private readonly pendingCompactionReasons;
    private providerContextLimits?;
    private readonly sessionModels;
    private readonly childSlots;
    private readonly visionSlots;
    private lastLegacyFilterSweepAt;
    constructor(options: SessionManagerOptions);
    requestCompaction(chatId: string, reason: string): void;
    private findPersistentSession;
    prompt(sessionId: string, input: SessionPromptInput, meta?: {
        role: string;
        chatId?: string;
        taskId?: string;
        worker?: WorkerInput;
        sourceMessageIds?: string[];
    }): Promise<string>;
    private promptOnce;
    invalidateMemorySource(chatId: string, messageId: string): Promise<void>;
    private probeSession;
    private sessionKey;
    private permissionKey;
    private modelKey;
    private syncPermission;
    private syncAgent;
    private syncModel;
    private withLock;
    private retireSession;
    coordinatorSession(platform: string, chatId: string, directory: string, title: string, conversationId?: string): Promise<string>;
    createGroupSession(platform: string, chatId: string, directory: string, conversationId?: string, title?: string): Promise<string>;
    private workerKey;
    createWorkerSession(input: WorkerInput): Promise<string>;
    readSessionContext(sessionId: string, directory?: string): Promise<SessionContextMessage[]>;
    private consolidateMemoryForCompaction;
    private clearPendingCompactionReason;
    private resetSessionContext;
    private maybeCompactSession;
    private projectedContextTokens;
    private estimateSessionContextTokens;
    private compactThreshold;
    private computeKeepRecent;
    private recoverOverflowingSession;
    private loadProviderContextLimits;
    private resolveSessionModel;
    private resolveModelLimit;
    private compactionModels;
    private summarizeSessionWithModels;
    private abortOnPromptFailure;
    private waitForSessionIdle;
    runWorker(input: WorkerInput, promptText: WorkerPrompt, signal?: AbortSignal, attachments?: PromptAttachment[]): Promise<string>;
    recoverStuckSession(sessionId: string, reason: string): Promise<{
        key: string;
        record: SessionRecord;
        archived: boolean;
    } | undefined>;
    abortSession(sessionId: string, directory?: string): Promise<void>;
    readLastAssistantMessage(sessionId: string, directory?: string): Promise<AssistantMessageResult | undefined>;
    clearSessionMessages(sessionId: string, directory?: string, keepRecent?: number): Promise<void>;
    sessionStatus(sessionId: string, directory?: string): Promise<"idle" | "busy" | "retry" | "unknown">;
    runEphemeral(input: WorkerInput, promptText: string, signal?: AbortSignal, attachments?: PromptAttachment[]): Promise<string>;
    createChildSession(input: ChildInput): Promise<{
        sessionId: string;
        release: () => void;
    }>;
    archiveTaskChildren(taskId: string): Promise<void>;
    migrateLegacySessions(): Promise<number>;
    reconcileSessions(legacyOnly?: boolean): Promise<number>;
    private sweepLegacyFilterSessions;
    sweepSessions(): Promise<void>;
    finishSession(sessionId: string, title: string, directory: string, purpose: string): Promise<void>;
}
