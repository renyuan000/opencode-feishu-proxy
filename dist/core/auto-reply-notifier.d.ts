import type { Logger } from "./logger.js";
import type { AutoReplyNotifyPolicy } from "./auto-reply.js";
import type { NotificationView } from "./types.js";
export interface AutoReplyNoticeItem {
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
}
export interface AutoReplyNotifierOptions {
    logger: Logger;
    policy: AutoReplyNotifyPolicy;
    send(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    updateCard?(messageId: string, view: NotificationView): Promise<void>;
}
export declare class AutoReplyNotifier {
    private readonly options;
    private pending;
    private timer?;
    private readonly itemsByReply;
    private readonly cards;
    constructor(options: AutoReplyNotifierOptions);
    enqueue(item: AutoReplyNoticeItem): void;
    find(replyId: string): AutoReplyNoticeItem | undefined;
    flush(): Promise<void>;
    markRecalled(replyId: string): Promise<AutoReplyNoticeItem | undefined>;
    dispose(): void;
    private buildView;
}
