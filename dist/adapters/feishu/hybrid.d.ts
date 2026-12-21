import type { PlatformAdapter } from "../../core/ports.js";
import type { ApprovalView, CapabilitySet, IncomingMessage, OutboundMessage, OutboundTarget } from "../../core/types.js";
import type { FeishuAdapter } from "./adapter.js";
import type { FeishuEventSource } from "./events.js";
export declare class HybridFeishuAdapter implements PlatformAdapter {
    private readonly adapter;
    private readonly events;
    readonly platform = "feishu";
    constructor(adapter: FeishuAdapter, events: FeishuEventSource);
    capabilities(): CapabilitySet;
    start(handlers: Parameters<PlatformAdapter["start"]>[0]): Promise<void>;
    stop(): Promise<void>;
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    listMessages(input: Parameters<PlatformAdapter["listMessages"]>[0]): Promise<{
        nextCursor?: string | undefined;
        messages: IncomingMessage[];
    }>;
    listGroups(): Promise<Array<{
        chatId: string;
        name?: string;
    }>>;
    fetchMessage(messageId: string): Promise<IncomingMessage | undefined>;
    fetchUserName(openId: string): Promise<string | undefined>;
    forwardMessage(messageId: string, target: OutboundTarget): Promise<{
        messageId: string;
    }>;
    send(target: OutboundTarget, message: OutboundMessage): Promise<{
        messageId: string;
    }>;
    updateMessage(messageId: string, message: OutboundMessage): Promise<void>;
    reply(target: {
        chatId: string;
        messageId: string;
    }, message: OutboundMessage): Promise<{
        messageId: string;
    }>;
    renderApproval(view: ApprovalView): OutboundMessage;
    renderPermissionRequest(view: Parameters<NonNullable<PlatformAdapter["renderPermissionRequest"]>>[0]): OutboundMessage;
    renderNotification(view: Parameters<NonNullable<PlatformAdapter["renderNotification"]>>[0]): OutboundMessage;
    renderReplyManagement(view: Parameters<NonNullable<PlatformAdapter["renderReplyManagement"]>>[0]): OutboundMessage;
    renderCancelConfirm(input: Parameters<NonNullable<PlatformAdapter["renderCancelConfirm"]>>[0]): OutboundMessage;
    recallMessage(chatId: string, messageId: string): Promise<void>;
    fetchDocumentText(url: string): Promise<{
        title?: string;
        text: string;
        url: string;
    } | undefined>;
    inspectOnlineDocument(url: string): Promise<import("../../core/online-doc.js").OnlineDocumentInfo | undefined>;
    readOnlineSheet(url: string, sheet: string | undefined, range: string | undefined, forWrite?: boolean): Promise<import("../../core/online-doc.js").OnlineSheetReadResult | undefined>;
    writeOnlineSheet(url: string, sheet: string | undefined, range: string | undefined, values: unknown[][], expected?: import("../../core/online-doc.js").OnlineSheetReadResult): Promise<import("../../core/online-doc.js").OnlineSheetWriteResult | undefined>;
    appendOnlineSheetRows(url: string, sheet: string | undefined, values: unknown[][]): Promise<import("../../core/online-doc.js").OnlineSheetAppendResult | undefined>;
    fetchResource(messageId: string, key: string, kind?: "image" | "file"): Promise<{
        data: Buffer;
        mime: string;
        filename?: string;
    }>;
    acknowledge(messageId: string, emojiType?: string): Promise<void>;
    verifyActor(actor: {
        platform: string;
        id: string;
        displayName?: string;
    }): Promise<boolean>;
    getBotOpenId(): string | undefined;
    getBotName(): string | undefined;
}
