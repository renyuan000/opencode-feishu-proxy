import type { Logger } from "./logger.js";
import type { NotificationView } from "./types.js";
export interface StreamingCardTransport {
    send(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    update(messageId: string, view: NotificationView): Promise<void>;
    recall?(messageId: string): Promise<void>;
}
export interface StreamingCardOptions {
    transport: StreamingCardTransport;
    viewFor(text: string, state: "streaming" | "done"): NotificationView;
    logger: Logger;
    intervalMs?: number;
    maxChars?: number;
    now?: () => number;
}
export type StreamingCardFinishResult = "card" | "none" | "failed";
export interface StreamingCardFinalizeResult {
    result: StreamingCardFinishResult;
    truncated: boolean;
}
export declare class StreamingCard {
    private readonly options;
    private intervalMs;
    private readonly maxChars;
    private readonly now;
    private latest;
    private rendered;
    private lastUpdateAt;
    private timer?;
    private chain;
    private cardId?;
    private finished;
    private disabled;
    private failed;
    constructor(options: StreamingCardOptions);
    get messageId(): string | undefined;
    get active(): boolean;
    private schedule;
    push(text: string): void;
    private enqueueFlush;
    private flushLatest;
    private get maxCharsValue();
    finish(finalText: string): Promise<StreamingCardFinishResult>;
    finalize(finalText: string): Promise<StreamingCardFinalizeResult>;
    cancel(): Promise<void>;
}
