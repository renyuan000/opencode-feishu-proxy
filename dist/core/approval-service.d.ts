import type { AppConfig } from "./config.js";
import type { AuditLog } from "./audit.js";
import type { ApprovalStore } from "./approval-store.js";
import type { Logger } from "./logger.js";
import type { PendingStore } from "./pending-store.js";
import type { PendingCard } from "./pending-store.js";
import type { PlatformAdapter } from "./ports.js";
import type { SentReplyStore } from "./sent-reply-store.js";
import type { TaskStore } from "./task-store.js";
import type { PlatformAction, PlatformActionResult, TaskRecord } from "./types.js";
export interface ApprovalServiceOptions {
    config: AppConfig;
    pending: PendingStore;
    tasks: TaskStore;
    approvals: ApprovalStore;
    audit: AuditLog;
    platform: PlatformAdapter;
    logger: Logger;
    ownerOpenId(): string | undefined;
    sendToApprover(text: string): Promise<boolean>;
    sendOwnerNotification?(view: import("./types.js").NotificationView): Promise<boolean>;
    sendOwnerNotificationResult?(view: import("./types.js").NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    chatLabelFor?(chatId: string): Promise<string | undefined>;
    linkTaskMessage?(chatId: string, messageId: string, taskId: string): Promise<void>;
    approveReply(action: PlatformAction, pending: PendingCard): Promise<boolean>;
    sentReplies: SentReplyStore;
    startExecution(task: TaskRecord, planHash: string): void;
}
export declare class ApprovalService {
    private readonly options;
    constructor(options: ApprovalServiceOptions);
    private readonly inflight;
    private readonly nameCache;
    private readonly replyNoticeTimers;
    sweepExpiredApprovals(): Promise<void>;
    isAuthorizedActor(actor: {
        platform: string;
        id: string;
    }): Promise<boolean>;
    onAction(action: PlatformAction): Promise<PlatformActionResult>;
    private handleAction;
    private closedApprovalResult;
    private resolvedCardFor;
    private cancelPendingNow;
    private pendingApprovalCard;
    sendReplyManagementCard(withNames?: boolean, replyTo?: {
        chatId: string;
        messageId: string;
    }): Promise<boolean>;
    private explicitChatLabel;
    private resolveChatLabel;
    private cleanPersonName;
    private replyNoticeTtlMs;
    private replyNoticeTtlText;
    private cancelReplyNoticeTimer;
    private replyManagementResult;
    private resolveSenderLabel;
    private isStaleTask;
    private isReapprovableTask;
    pruneStalePending(): Promise<number>;
    private restorePendingDraft;
    reopenRecalledReply(replyId: string): Promise<{
        restored: boolean;
        taskId?: string;
    }>;
    private replyManagementView;
    private approveTask;
    private rejectTask;
}
