import type { FeishuConfig } from "../../core/config.js";
import type { Logger } from "../../core/logger.js";
import type { PlatformAction, PlatformActionResult } from "../../core/types.js";
import type { FeishuAdapter } from "./adapter.js";
import type { AdapterHandlers } from "../../core/ports.js";
export interface FeishuEventSourceOptions {
    config: FeishuConfig;
    appSecret: string;
    adapter: FeishuAdapter;
    logger?: Logger;
}
export declare class FeishuEventSource {
    private readonly options;
    private readonly logger;
    private wsClient?;
    private handlers?;
    private started;
    constructor(options: FeishuEventSourceOptions);
    start(handlers: AdapterHandlers): Promise<void>;
    stop(): Promise<void>;
    handleAction(action: PlatformAction): Promise<PlatformActionResult>;
}
export declare const CARD_ACTION_FAST_ACK_MS = 1500;
export interface CardActionAdapterLike {
    recallMessage(chatId: string, messageId: string): Promise<void>;
    updateMessage?(messageId: string, message: import("../../core/types.js").OutboundMessage): Promise<void>;
}
export declare function runCardActionWithFastAck(input: {
    action: PlatformAction;
    run: () => Promise<PlatformActionResult>;
    adapter: CardActionAdapterLike;
    logger: Logger;
    timeoutMs?: number;
    onError?: (error: unknown) => void;
    onBackgroundFailure?: (input: {
        action: PlatformAction;
        message: string;
    }) => void | Promise<void>;
}): Promise<Record<string, unknown>>;
export declare function toCardResponse(result: PlatformActionResult): Record<string, unknown>;
