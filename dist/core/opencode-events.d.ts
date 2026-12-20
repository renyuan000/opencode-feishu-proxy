import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
export declare function normalizeOpenCodeEvent(raw: unknown): unknown;
export declare function consumeOpenCodeEvents(bridge: OpenCodeBridge, signal: AbortSignal, logger: Logger, handle: (event: unknown) => void | Promise<void>, reconnectDelayMs?: number): Promise<void>;
