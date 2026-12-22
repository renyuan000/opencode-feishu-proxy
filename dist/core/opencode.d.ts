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
    clearSessionMessages?(sessionId: string, directory?: string, keepRecent?: number): Promise<void>;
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
export declare class HttpOpenCodeBridge implements OpenCodeBridge {
    private readonly options;
    private readonly logger;
    private readonly client;
    private readonly promptTracker;
    constructor(options: {
        baseUrl: string;
        password?: string;
        logger?: Logger;
    });
    getClient(): OpencodeClient;
    getInfo(): {
        baseUrl: string;
        mode: "http" | "injected";
    };
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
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
    clearSessionMessages(sessionId: string, directory?: string, keepRecent?: number): Promise<void>;
}
export declare class InjectedOpenCodeBridge implements OpenCodeBridge {
    private readonly client;
    private readonly logger;
    private readonly promptTracker;
    constructor(client: OpencodeClient, logger?: Logger);
    getInfo(): {
        baseUrl: string;
        mode: "http" | "injected";
    };
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    getClient(): OpencodeClient;
    createSession(input: SessionCreateInput): Promise<string>;
    prompt(sessionId: string, input: SessionPromptInput): Promise<string>;
    promptWithUsage(sessionId: string, input: SessionPromptInput): Promise<PromptResult>;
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
    clearSessionMessages(sessionId: string, directory?: string, keepRecent?: number): Promise<void>;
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
