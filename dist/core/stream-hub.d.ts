import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
export interface OpenCodeStreamHubOptions {
    bridge: OpenCodeBridge;
    logger: Logger;
    reconnectDelayMs?: number;
}
type StreamListener = (text: string) => void;
export declare class OpenCodeStreamHub {
    private readonly options;
    private readonly sessions;
    private abort?;
    private started;
    private unavailable;
    constructor(options: OpenCodeStreamHubOptions);
    start(): void;
    stop(): void;
    subscribe(sessionId: string, listener: StreamListener): () => void;
    activeSessionCount(): number;
    private reconnect;
    private consume;
    handleEvent(event: any): void;
    private combinedText;
    private emit;
}
export {};
