import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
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
    logger?: Logger;
}
export declare class OpenCodeLlmClient implements LlmClient {
    private readonly options;
    private readonly logger;
    private resolvedModel?;
    private readonly persistentSessions;
    constructor(options: OpenCodeLlmOptions);
    complete(messages: LlmMessage[], signal?: AbortSignal, options?: {
        sessionKey?: string;
    }): Promise<LlmCompletion>;
    private findExistingFilterSession;
    private clearFilterSession;
    private deleteFilterSession;
    private resolveModel;
}
