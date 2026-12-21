import type { ActorRef, IncomingMessage, OutboundMessage, OutboundTarget, PlatformActionResult, ReplyManagementView } from "../../core/types.js";
import type { PlatformAdapter } from "../../core/ports.js";
import type { FeishuConfig } from "../../core/config.js";
import type { Logger } from "../../core/logger.js";
export { parseCardAction, renderApprovalCard, renderCancelConfirmCard, renderNotificationCard, renderPermissionCard, renderReplyManagementCard, } from "./cards.js";
interface FeishuRawMessage {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    create_time?: string;
    parent_id?: string;
    root_id?: string;
    thread_id?: string;
    message_app_link?: string;
    message_position?: string;
    mentions?: Array<{
        key?: string;
        id?: {
            open_id?: string;
            user_id?: string;
            union_id?: string;
        };
        name?: string;
    }>;
    sender?: {
        sender_id?: {
            open_id?: string;
            user_id?: string;
            union_id?: string;
        };
        sender_type?: string;
        sender_name?: string;
        sender_i18n_names?: Record<string, string>;
    };
}
export declare function mapFeishuMessage(raw: FeishuRawMessage): IncomingMessage | undefined;
export interface FeishuAdapterOptions {
    config: FeishuConfig;
    appSecret: string;
    logger?: Logger;
    client?: LarkClientLike;
    backupDir?: string;
}
export interface LarkClientLike {
    request(params: Record<string, unknown>): Promise<any>;
}
export declare class FeishuAdapter implements PlatformAdapter {
    private readonly options;
    readonly platform = "feishu";
    private readonly logger;
    private readonly client;
    private readonly documentReader;
    private botOpenId?;
    private botName?;
    private handlers?;
    constructor(options: FeishuAdapterOptions);
    capabilities(): {
        realtimeMentions: boolean;
        allGroupMessages: boolean;
        groupHistory: boolean;
        directMessage: boolean;
        reply: boolean;
        interactiveCard: boolean;
        buttons: boolean;
        threads: boolean;
        attachmentsInbound: boolean;
        identityVerify: boolean;
    };
    start(handlers: Parameters<PlatformAdapter["start"]>[0]): Promise<void>;
    stop(): Promise<void>;
    healthCheck(): Promise<{
        ok: boolean;
        detail?: string;
    }>;
    getBotOpenId(): string | undefined;
    getBotName(): string | undefined;
    listGroups(): Promise<Array<{
        chatId: string;
        name?: string;
    }>>;
    fetchUserName(openId: string): Promise<string | undefined>;
    forwardMessage(messageId: string, target: OutboundTarget): Promise<{
        messageId: string;
    }>;
    fetchMessage(messageId: string): Promise<IncomingMessage | undefined>;
    listMessages(input: Parameters<PlatformAdapter["listMessages"]>[0]): Promise<{
        nextCursor?: string | undefined;
        messages: IncomingMessage[];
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
    renderNotification(view: Parameters<NonNullable<PlatformAdapter["renderNotification"]>>[0]): OutboundMessage;
    renderApproval(view: Parameters<PlatformAdapter["renderApproval"]>[0]): OutboundMessage;
    renderPermissionRequest(view: Parameters<NonNullable<PlatformAdapter["renderPermissionRequest"]>>[0]): OutboundMessage;
    renderReplyManagement(view: ReplyManagementView): OutboundMessage;
    renderCancelConfirm(input: {
        taskId: string;
        planHash: string;
        draft?: string;
    }): OutboundMessage;
    recallMessage(_chatId: string, messageId: string): Promise<void>;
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
    }>;
    verifyActor(actor: ActorRef): Promise<boolean>;
    acknowledge(messageId: string, emojiType?: string): Promise<void>;
    private requireMessageId;
    private resolveBotOpenId;
}
export type { PlatformActionResult };
