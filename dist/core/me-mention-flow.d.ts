import type { AppConfig } from "./config.js";
import type { AuditLog } from "./audit.js";
import type { IntentService } from "./intent-service.js";
import type { Logger } from "./logger.js";
import type { ReplyService } from "./reply-service.js";
import type { TaskService } from "./task-service.js";
import type { TaskStore } from "./task-store.js";
import type { Classification, IncomingMessage, TaskRecord } from "./types.js";
export interface MeMentionFlowOptions {
    config: AppConfig;
    logger: Logger;
    intentService: IntentService;
    replyService: ReplyService;
    taskService: TaskService;
    tasks: TaskStore;
    audit: AuditLog;
    prepare(message: IncomingMessage, signal: AbortSignal): Promise<{
        enriched: IncomingMessage;
        burst: IncomingMessage[];
    }>;
    collectFollowups?(message: IncomingMessage, knownIds: Set<string>): Promise<IncomingMessage[]>;
    collectMentionThreads?(message: IncomingMessage, knownIds: Set<string>): Promise<{
        followups: IncomingMessage[];
        extraThreads: IncomingMessage[][];
    }>;
    handleExtraThreads?(threads: IncomingMessage[][], signal: AbortSignal): Promise<void>;
    routeRemainingParts?(message: IncomingMessage, parts: Classification[]): Promise<boolean>;
    linkMatterTask?(message: IncomingMessage, task: TaskRecord): Promise<void>;
    markProcessed(message: IncomingMessage): Promise<void>;
    safeReply(message: IncomingMessage, text: string): Promise<boolean>;
    safeReplyResult?(message: IncomingMessage, text: string): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    beginAutoReply?(input: {
        task: TaskRecord;
        message: IncomingMessage;
        confidence?: number;
    }): void | Promise<void>;
    cancelAutoReply?(input: {
        task: TaskRecord;
        message: IncomingMessage;
        reason?: string;
    }): void | Promise<void>;
    notifyAutoReply?(input: {
        task: TaskRecord;
        message: IncomingMessage;
        reply: string;
        sentMessageId?: string;
        kind?: "owner" | "auto";
        confidence?: number;
    }): Promise<void>;
    sendToApprover(text: string): Promise<boolean>;
    notifyMention?(input: {
        kind: "owner";
        message: IncomingMessage;
        classification?: Classification;
        reason?: string;
        analysis?: string;
        action: string;
        followups?: IncomingMessage[];
        extraThreads?: IncomingMessage[][];
    }): Promise<void> | void;
}
export declare class MeMentionFlow {
    private readonly options;
    constructor(options: MeMentionFlowOptions);
    handle(message: IncomingMessage, signal: AbortSignal): Promise<void>;
    private complete;
    private sanitize;
}
