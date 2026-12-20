import type { Logger } from "./logger.js";
import type { NotificationView } from "./types.js";
export interface FlowCardTransport {
    send(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    update(messageId: string, view: NotificationView): Promise<void>;
    recall?(messageId: string): Promise<void>;
}
export interface FlowPermissionItem {
    requestId: string;
    permission: string;
    patterns: string[];
    sessionId?: string;
}
export type FlowCardState = "streaming" | "waiting" | "done";
export interface FlowCardViewInput {
    text: string;
    finalText?: string;
    state: FlowCardState;
    expanded: boolean;
    permissions: FlowPermissionItem[];
}
export interface FlowCardOptions {
    transport: FlowCardTransport;
    viewFor(input: FlowCardViewInput): NotificationView;
    logger: Logger;
    intervalMs?: number;
    previewChars?: number;
    maxChars?: number;
    caveman?: boolean;
    now?: () => number;
}
export interface FlowCardFinalizeResult {
    result: "card" | "none" | "failed";
    truncated: boolean;
}
export declare class FlowCard {
    private readonly options;
    private readonly intervalMs;
    private readonly previewChars;
    private readonly maxChars;
    private readonly caveman;
    private readonly now;
    private latest;
    private permissions;
    private renderedKey;
    private lastUpdateAt;
    private timer?;
    private chain;
    private cardId?;
    private finished;
    private disabled;
    private failed;
    private expanded;
    private lastError;
    private finalizedText?;
    constructor(options: FlowCardOptions);
    get messageId(): string | undefined;
    get active(): boolean;
    get isExpanded(): boolean;
    get lastUpdateError(): string | undefined;
    private schedule;
    push(text: string): void;
    private permissionsKey;
    setPermissions(permissions: FlowPermissionItem[]): void;
    private nextDelay;
    private viewText;
    private state;
    private view;
    private keyFor;
    private enqueueFlush;
    private flushLatest;
    flushNow(): Promise<void>;
    toggleExpanded(): Promise<boolean>;
    finalize(finalText: string): Promise<FlowCardFinalizeResult>;
    cancel(): Promise<void>;
}
