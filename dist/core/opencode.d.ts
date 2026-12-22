import type { OpencodeClient as LegacyClient } from "@opencode-ai/sdk";
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";
import type { Logger } from "./logger.js";
import type { RepoConfig } from "./config.js";
export interface SessionCreateInput {
    directory: string;
    title: string;
    agent?: string;
    parentID?: string;
    model?: {
        providerID: string;
        modelID: string;
    };
    permission?: Array<{
        permission: string;
        pattern: string;
        action: "allow" | "deny" | "ask";
    }>;
    signal?: AbortSignal;
}
export interface SessionContextMessage {
    sourceMessageIds?: string[];
    id: string;
    role: "user" | "assistant" | "other";
    text: string;
    at: number;
}
export interface SessionInfo {
    id: string;
    title: string;
    directory: string;
    parentID?: string;
    timeArchived?: number;
    model?: {
        providerID: string;
        modelID: string;
    };
}
export interface AssistantMessageResult {
    state: "none" | "running" | "completed" | "aborted";
    text?: string;
    error?: string;
}
export interface SessionPromptInput extends SessionCreateInput {
    text: string;
    attachments?: PromptAttachment[];
    tools?: Record<string, boolean>;
    system?: string;
    signal?: AbortSignal;
}
export interface PromptAttachment {
    mime: string;
    url: string;
    filename?: string;
}
export interface PromptUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheRead?: number;
    cacheWrite?: number;
    contextTokens?: number;
}
export interface PromptResult {
    messageIds?: string[];
    text: string;
    usage: PromptUsage;
}
export interface OpenCodeBridge {
    createSession(input: SessionCreateInput): Promise<string>;
    prompt(sessionId: string, input: SessionPromptInput): Promise<string>;
    switchModel?(sessionId: string, model: {
        providerID: string;
        modelID: string;
    }): Promise<void>;
    switchAgent?(sessionId: string, agent: string): Promise<void>;
    updatePermission?(sessionId: string, permission: Array<{
        permission: string;
        pattern: string;
        action: "allow" | "deny" | "ask";
    }>, directory?: string): Promise<void>;
    promptWithUsage?(sessionId: string, input: SessionPromptInput): Promise<PromptResult>;
    deleteSession(sessionId: string): Promise<void>;
    sessionMessageIds?(sessionId: string, directory?: string): Promise<string[]>;
    clearSessionMessages?(sessionId: string, directory?: string, keepRecent?: number, protectedIds?: string[]): Promise<void>;
    getClient(): OpencodeClient;
    getInfo?(): {
        baseUrl: string;
        mode: "http" | "injected";
    };
    healthCheck?(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    getSession?(sessionId: string, directory?: string): Promise<SessionInfo | undefined>;
    archiveSession?(sessionId: string, directory?: string): Promise<void>;
    renameSession?(sessionId: string, title: string, directory?: string): Promise<void>;
    summarizeSession?(sessionId: string, model?: {
        providerID: string;
        modelID: string;
    }, directory?: string): Promise<void>;
    readSessionContext?(sessionId: string, directory?: string): Promise<SessionContextMessage[]>;
    listChildren?(sessionId: string, directory?: string): Promise<SessionInfo[]>;
    abort?(sessionId: string, directory?: string): Promise<void>;
    readLastAssistantMessage?(sessionId: string, directory?: string): Promise<AssistantMessageResult>;
    sessionStatus?(sessionId: string, directory?: string): Promise<"idle" | "busy" | "retry" | "unknown">;
    sessionStatuses?(): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">>;
    activePrompts?(): Array<{
        sessionId: string;
        startedAt: number;
    }>;
}
declare abstract class SdkOpenCodeBridge implements OpenCodeBridge {
    protected readonly client: OpencodeClient;
    private readonly logger;
    private readonly promptTracker;
    constructor(client: OpencodeClient, logger?: Logger);
    getClient(): OpencodeClient;
    createSession(input: SessionCreateInput): Promise<string>;
    prompt(sessionId: string, input: SessionPromptInput): Promise<string>;
    promptWithUsage(sessionId: string, input: SessionPromptInput): Promise<PromptResult>;
    summarizeSession(sessionId: string, model?: {
        providerID: string;
        modelID: string;
    }, directory?: string): Promise<void>;
    readSessionContext(sessionId: string, _directory?: string): Promise<SessionContextMessage[]>;
    updatePermission(sessionId: string, permission: Array<{
        permission: string;
        pattern: string;
        action: "allow" | "deny" | "ask";
    }>, directory?: string): Promise<void>;
    switchAgent(sessionId: string, agent: string): Promise<void>;
    switchModel(sessionId: string, model: {
        providerID: string;
        modelID: string;
    }): Promise<void>;
    getSession(sessionId: string, directory?: string): Promise<SessionInfo | undefined>;
    archiveSession(sessionId: string, directory?: string): Promise<void>;
    renameSession(sessionId: string, title: string, directory?: string): Promise<void>;
    listChildren(sessionId: string, directory?: string): Promise<SessionInfo[]>;
    deleteSession(sessionId: string): Promise<void>;
    sessionStatuses(): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">>;
    activePrompts(): Array<{
        sessionId: string;
        startedAt: number;
    }>;
    abort(sessionId: string, directory?: string): Promise<void>;
    readLastAssistantMessage(sessionId: string, directory?: string): Promise<AssistantMessageResult>;
    sessionStatus(sessionId: string, directory?: string): Promise<"idle" | "busy" | "retry" | "unknown">;
    sessionMessageIds(sessionId: string, directory?: string): Promise<string[]>;
    clearSessionMessages(sessionId: string, directory?: string, keepRecent?: number, protectedIds?: string[]): Promise<void>;
}
export declare class HttpOpenCodeBridge extends SdkOpenCodeBridge {
    private readonly options;
    constructor(options: {
        baseUrl: string;
        password?: string;
        logger?: Logger;
    });
    getInfo(): {
        baseUrl: string;
        mode: "http" | "injected";
    };
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
}
export declare class InjectedOpenCodeBridge extends SdkOpenCodeBridge {
    constructor(client: OpencodeClient | LegacyClient, logger?: Logger);
    getInfo(): {
        baseUrl: string;
        mode: "http" | "injected";
    };
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
}
export interface ExecutorOptions {
    bridge: OpenCodeBridge;
    repo: RepoConfig;
    worktreeRoot: string;
    timeoutMs: number;
    logger?: Logger;
}
export interface ExecutionResult {
    success: boolean;
    diffStat: string;
    testSummary: string;
    branch: string;
    worktree: string;
    error?: string;
}
export declare function repoById(repos: RepoConfig[], id: string): RepoConfig | undefined;
export {};
