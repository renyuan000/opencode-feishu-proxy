import type { Logger } from "./logger.js";
export type SessionKind = "coordinator" | "group" | "worker" | "child" | "filter" | "core";
export interface SessionMeta {
    kind?: SessionKind;
    taskId?: string;
    chatId?: string;
    conversationId?: string;
    contextKey?: string;
    permissionKey?: string;
    agentKey?: string;
    modelKey?: string;
    contextTokens?: number;
    preserveHistory?: boolean;
    protectedMessageIds?: string[];
    messageSources?: Record<string, string[]>;
    createdAt?: number;
    archivedAt?: number;
}
export interface SessionRecord extends SessionMeta {
    sessionId: string;
    directory: string;
    updatedAt: number;
    createdAt: number;
    kind: SessionKind;
}
export interface LegacyLlmSessionKey {
    role: "filter" | "core";
    chatId: string;
    defaultScoped: boolean;
    targetKey: string;
}
export declare function parseLegacyLlmSessionKey(key: string, taskChatId?: string): LegacyLlmSessionKey | undefined;
export declare function legacySessionOwner(key: string, record: SessionRecord, lookup?: (taskId: string) => Promise<string | undefined>): Promise<LegacyLlmSessionKey | undefined>;
export declare class SessionStore {
    private readonly file;
    private sessions;
    private dirty;
    private flushing?;
    private readonly logger;
    constructor(file: string, logger?: Logger);
    load(): Promise<void>;
    get(key: string): SessionRecord | undefined;
    set(key: string, sessionId: string, directory: string, meta?: SessionMeta): void;
    list(kind?: SessionKind): Array<[string, SessionRecord]>;
    delete(key: string, expectedId?: string): void;
    touch(sessionId: string): boolean;
    markContextDirty(sessionId: string): boolean;
    findByTask(taskId: string, kind?: SessionKind): Array<[string, SessionRecord]>;
    flush(): Promise<void>;
}
