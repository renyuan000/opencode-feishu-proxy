import type { ActorRef, ApprovalView, CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget, NotificationView, PlatformAction, PlatformActionResult, ReplyManagementView } from "./types.js";
export interface ChatMembershipEvent {
    platform: string;
    chatId: string;
    change: "bot_added" | "bot_removed";
    actorId?: string;
    at: number;
}
export interface ChatUpdatedEvent {
    platform: string;
    chatId: string;
    name?: string;
    at: number;
}
export interface MessageRecalledEvent {
    platform: string;
    messageId: string;
    chatId?: string;
    at: number;
}
export interface AdapterHandlers {
    onMessage(message: IncomingMessage): Promise<void>;
    onAction(action: PlatformAction): Promise<PlatformActionResult>;
    onCardActionFailure?(input: {
        action: PlatformAction;
        message: string;
    }): void | Promise<void>;
    onChatMembership?(event: ChatMembershipEvent): Promise<void>;
    onChatUpdated?(event: ChatUpdatedEvent): Promise<void>;
    onMessageRecalled?(event: MessageRecalledEvent): Promise<void>;
    onReconnected?(): Promise<void>;
}
export interface ListMessagesInput {
    chatId: string;
    startTime: number;
    endTime: number;
    cursor?: string;
    pageSize?: number;
    maxPages: number;
    maxMessages: number;
}
export interface ListMessagesResult {
    messages: IncomingMessage[];
    nextCursor?: string;
}
export interface PlatformAdapter {
    readonly platform: string;
    capabilities(): CapabilitySet;
    start(handlers: AdapterHandlers): Promise<void>;
    stop(): Promise<void>;
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    listMessages(input: ListMessagesInput): Promise<ListMessagesResult>;
    listGroups?(): Promise<Array<{
        chatId: string;
        name?: string;
    }>>;
    fetchMessage?(messageId: string): Promise<IncomingMessage | undefined>;
    fetchUserName?(openId: string): Promise<string | undefined>;
    forwardMessage?(messageId: string, target: OutboundTarget): Promise<{
        messageId: string;
    }>;
    getBotName?(): string | undefined;
    send(target: OutboundTarget, message: OutboundMessage): Promise<{
        messageId: string;
    }>;
    updateMessage?(messageId: string, message: OutboundMessage): Promise<void>;
    reply(target: {
        chatId: string;
        messageId: string;
    }, message: OutboundMessage): Promise<{
        messageId: string;
    }>;
    renderApproval(view: ApprovalView): OutboundMessage;
    renderPermissionRequest?(view: import("./types.js").PermissionView): OutboundMessage;
    renderNotification?(view: NotificationView): OutboundMessage;
    fetchResource?(messageId: string, key: string, kind?: "image" | "file"): Promise<{
        data: Buffer;
        mime: string;
        filename?: string;
    }>;
    fetchDocumentText?(url: string): Promise<{
        title?: string;
        text: string;
        url: string;
    } | undefined>;
    inspectOnlineDocument?(url: string): Promise<import("./online-doc.js").OnlineDocumentInfo | undefined>;
    readOnlineSheet?(url: string, sheet: string | undefined, range: string | undefined, forWrite?: boolean): Promise<import("./online-doc.js").OnlineSheetReadResult | undefined>;
    writeOnlineSheet?(url: string, sheet: string | undefined, range: string | undefined, values: unknown[][], expected?: import("./online-doc.js").OnlineSheetReadResult): Promise<import("./online-doc.js").OnlineSheetWriteResult | undefined>;
    appendOnlineSheetRows?(url: string, sheet: string | undefined, values: unknown[][]): Promise<import("./online-doc.js").OnlineSheetAppendResult | undefined>;
    acknowledge?(messageId: string, emojiType?: string): Promise<void>;
    renderReplyManagement?(view: ReplyManagementView): OutboundMessage;
    renderCancelConfirm?(input: {
        taskId: string;
        planHash: string;
        draft?: string;
    }): OutboundMessage;
    recallMessage?(chatId: string, messageId: string): Promise<void>;
    verifyActor(actor: ActorRef): Promise<boolean>;
}
