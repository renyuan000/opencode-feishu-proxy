import type { AppConfig } from "./config.js";
import type { EvidenceStore } from "./evidence-store.js";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { PlatformAdapter } from "./ports.js";
import type { TokenBucket } from "./rate-limit.js";
import type { IncomingMessage, NotificationView } from "./types.js";
import type { SentReplyStore } from "./sent-reply-store.js";
export interface NotificationServiceOptions {
    config: AppConfig;
    logger: Logger;
    platform: PlatformAdapter;
    bridge: OpenCodeBridge;
    sendLimiter: TokenBucket;
    evidence: EvidenceStore;
    outbound: {
        has(key: string, chatId?: string): boolean;
        add(key: string, chatId?: string): void;
        flush(): Promise<void>;
        delete(key: string, chatId?: string): void;
    };
    sentReplies: SentReplyStore;
    chatNames: Map<string, {
        name: string;
        at: number;
    }>;
    viewsFile?: string;
    ownerOpenId(): string | undefined;
    archiveOutbound?(message: IncomingMessage, input: {
        text: string;
        sentMessageId: string;
        replyToMessageId?: string;
        sourceMessageId?: string;
        replacesMessageId?: string;
    }): void;
}
export declare class NotificationService {
    private readonly options;
    private readonly views;
    private persistChain;
    constructor(options: NotificationServiceOptions);
    loadViews(): Promise<void>;
    getNotificationView(messageId: string): NotificationView | undefined;
    listNotificationViews(): Array<{
        messageId: string;
        view: NotificationView;
    }>;
    removeNotificationView(messageId: string): void;
    setNotificationView(messageId: string, view: NotificationView): void;
    private persistViews;
    sendToOwner(text: string, sourceMessageId?: string): Promise<boolean>;
    sendOwnerReply(message: IncomingMessage, text: string, replyToMessageId?: string): Promise<boolean>;
    sendOwnerReplyResult(message: IncomingMessage, text: string, replyToMessageId?: string): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    sendOwnerNotification(view: NotificationView): Promise<boolean>;
    sendOwnerNotificationResult(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    sendToApprover(text: string): Promise<boolean>;
    private sentReplyMeta;
    recordReplyCard(message: IncomingMessage, text: string, sentMessageId: string, replyToMessageId?: string): Promise<void>;
    safeReply(message: IncomingMessage, text: string, mentions?: Array<{
        id: string;
        name?: string;
    }>, replyToMessageId?: string, signal?: AbortSignal): Promise<boolean>;
    safeReplyResult(message: IncomingMessage, text: string, mentions?: Array<{
        id: string;
        name?: string;
    }>, replyToMessageId?: string, signal?: AbortSignal, canSend?: () => boolean): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    chatLabel(message: IncomingMessage): Promise<string>;
    rememberChatName(chatId: string, name: string): void;
    fetchChatName(chatId: string): Promise<string | undefined>;
}
