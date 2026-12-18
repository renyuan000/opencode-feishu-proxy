import type { Logger } from "./logger.js";
import type { AutoReplyNotifyPolicy } from "./auto-reply.js";
import type { NotificationView } from "./types.js";
export interface AutoReplyNoticeItem {
    key?: string;
    replyId: string;
    sentMessageId: string;
    taskId?: string;
    chatId: string;
    chatLabel: string;
    senderLabel: string;
    sourceText: string;
    replyText: string;
    kind: "owner" | "bot" | "auto";
    confidence?: number;
    sourceAt?: number;
    sourceLink?: string;
    recalled?: boolean;
    state?: "generating" | "sent" | "skipped";
    skipReason?: string;
}
export interface AutoReplyNotifierOptions {
    logger: Logger;
    policy: AutoReplyNotifyPolicy;
    send(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    updateCard?(messageId: string, view: NotificationView): Promise<void>;
    recallCard?(messageId: string): Promise<void>;
    stateFile?: string;
    dismissDelayMs?: number;
}
export declare class AutoReplyNotifier {
    private readonly options;
    private readonly items;
    private readonly byReply;
    private readonly pending;
    private readonly progressPending;
    private readonly chatCards;
    private readonly dismissTimers;
    private readonly cardChains;
    private flushTimer?;
    private progressTimer?;
    private persistChain;
    private loading;
    constructor(options: AutoReplyNotifierOptions);
    load(): Promise<void>;
    private schedulePersist;
    private keyOf;
    private store;
    private removeItem;
    private cancelDismiss;
    private cardItems;
    private hasUnresolved;
    private dismissCard;
    private scheduleDismissIfResolved;
    forgetCardByMessageId(messageId: string): void;
    private enqueueCardUpdate;
    flushPersist(): Promise<void>;
    private scheduleFlush;
    private scheduleProgressFlush;
    enqueue(item: AutoReplyNoticeItem): void;
    begin(input: Omit<AutoReplyNoticeItem, "replyId" | "sentMessageId" | "replyText" | "state"> & {
        key: string;
    }): void;
    cancel(key: string, reason?: string): void;
    find(replyId: string): AutoReplyNoticeItem | undefined;
    flush(): Promise<void>;
    private flushProgress;
    private sendNewCard;
    private updateCardView;
    markRecalled(replyId: string): Promise<AutoReplyNoticeItem | undefined>;
    dispose(): void;
    private buildView;
}
