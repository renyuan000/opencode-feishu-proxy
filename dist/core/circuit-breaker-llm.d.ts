import type { Logger } from "./logger.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
export interface CircuitBreakerLlmOptions {
    inner: LlmClient;
    logger: Logger;
    threshold?: number;
    cooldownMs?: number;
    label?: string;
}
export declare class CircuitBreakerLlmClient implements LlmClient {
    private readonly options;
    private failures;
    private blockedUntil;
    private readonly threshold;
    private readonly cooldownMs;
    private readonly label;
    constructor(options: CircuitBreakerLlmOptions);
    complete(messages: LlmMessage[], signal?: AbortSignal, options?: {
        sessionKey?: string;
    }): Promise<LlmCompletion>;
}
