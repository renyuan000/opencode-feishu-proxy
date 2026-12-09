import type { Logger } from "./logger.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
export interface FallbackLlmOptions {
    primary: LlmClient;
    fallback: LlmClient;
    logger: Logger;
    blockAfter?: number;
    cooldownMs?: number;
    primaryTimeoutMs?: number;
    fallbackTimeoutMs?: number;
    label?: string;
}
export declare class FallbackLlmClient implements LlmClient {
    private readonly options;
    private failures;
    private blockedUntil;
    private readonly blockAfter;
    private readonly cooldownMs;
    private readonly primaryTimeoutMs;
    private readonly fallbackTimeoutMs;
    private readonly label;
    constructor(options: FallbackLlmOptions);
    private runWithTimeout;
    complete(messages: LlmMessage[], signal?: AbortSignal, options?: {
        sessionKey?: string;
        chatId?: string;
    }): Promise<LlmCompletion>;
}
