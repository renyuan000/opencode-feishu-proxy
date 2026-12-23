import type { PlatformAdapter } from "./ports.js";
import type { Classification, IncomingMessage, NotificationView } from "./types.js";
export interface OwnerDigestServiceOptions {
    platform: PlatformAdapter;
    sendOwnerNotification?(view: NotificationView): Promise<boolean>;
    sendToOwner(text: string): Promise<boolean>;
    ownerOpenId(): string | undefined;
    minAttentionConfidence?: number;
    minUncertainConfidence?: number;
    groupLabel(chatId: string, fallback?: string): Promise<string>;
    resolveSenderLabel(message: IncomingMessage): Promise<string>;
    rememberAttention(message: IncomingMessage, classification: Classification): Promise<string>;
    stateFile?: string;
    reviewDue?(messages: IncomingMessage[], items: Classification[]): Promise<Classification[]>;
}
export declare class OwnerDigestService {
    private readonly options;
    private readonly pendingUncertain;
    private flushingPending;
    private retries;
    private loaded;
    private persistChain;
    private flushingRetries;
    constructor(options: OwnerDigestServiceOptions);
    load(): Promise<void>;
    private schedulePersist;
    flushPersist(): Promise<void>;
    forgetPending(chatId: string, messageId: string): Promise<void>;
    flushPending(): Promise<number>;
    private deliver;
    flushRetries(): Promise<number>;
    private textView;
    private viewText;
    private enqueueRetry;
    queueNoticeRetry(view: NotificationView, text: string): Promise<boolean>;
    private updatePending;
    send(messages: IncomingMessage[], items: Classification[], options?: {
        force?: boolean;
        escalate?: boolean;
    }): Promise<void>;
    private chatLink;
    private resolveMessageLink;
}
