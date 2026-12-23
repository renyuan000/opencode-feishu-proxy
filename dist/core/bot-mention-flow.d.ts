import type { AppConfig } from "./config.js";
import type { AuditLog } from "./audit.js";
import type { IntentService } from "./intent-service.js";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { PlatformAdapter } from "./ports.js";
import type { TokenBucket } from "./rate-limit.js";
import type { ReplyService } from "./reply-service.js";
import type { SessionManager, SessionPermission } from "./session-manager.js";
import type { BotIntent, IncomingMessage } from "./types.js";
export interface BotMentionFlowOptions {
    config: AppConfig;
    logger: Logger;
    intentService: IntentService;
    replyService: ReplyService;
    sessionManager: SessionManager;
    bridge: OpenCodeBridge;
    platform: PlatformAdapter;
    sendLimiter: TokenBucket;
    audit: AuditLog;
    readOnlyPermission: SessionPermission[];
    ownerOpenId(): string | undefined;
    ownerName(): string;
    resolveProject(chatId: string): Promise<{
        worktree: string;
        resolved: boolean;
    }>;
    conversationIdFor?(message: IncomingMessage): string;
    sendToOwner(text: string, sourceMessageId?: string): Promise<boolean>;
    sendToApprover(text: string): Promise<boolean>;
    sendDecisionCard?(message: IncomingMessage, intent: BotIntent, mode: "decision" | "notify", analysis?: string): Promise<boolean>;
    safeReply(message: IncomingMessage, text: string): Promise<boolean>;
    safeReplyResult?(message: IncomingMessage, text: string): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    beginAutoReply?(input: {
        message: IncomingMessage;
    }): void | Promise<void>;
    cancelAutoReply?(input: {
        message: IncomingMessage;
        reason?: string;
    }): void | Promise<void>;
    notifyAutoReply?(input: {
        message: IncomingMessage;
        reply: string;
        sentMessageId?: string;
        confidence?: number;
    }): Promise<void>;
    collectMentionThreads?(message: IncomingMessage, knownIds: Set<string>): Promise<{
        followups: IncomingMessage[];
        extraThreads: IncomingMessage[][];
    }>;
    handleExtraThreads?(threads: IncomingMessage[][], signal: AbortSignal): Promise<void>;
    markProcessed(message: IncomingMessage): Promise<void>;
    rememberFromMention(message: IncomingMessage, intent: BotIntent, analysis?: string): void;
    rememberOwnerTarget(message: IncomingMessage): void;
    notifyMention?(input: {
        kind: "bot";
        message: IncomingMessage;
        reason?: string;
        analysis?: string;
        action: string;
        followups?: IncomingMessage[];
        extraThreads?: IncomingMessage[][];
    }): Promise<void> | void;
}
export declare class BotMentionFlow {
    private readonly options;
    constructor(options: BotMentionFlowOptions);
    private readonly missingContextNotified;
    handle(message: IncomingMessage, signal: AbortSignal): Promise<void>;
    private expectsAttachment;
    private withTimeout;
    private analyzeBotRequest;
    private sendOwnerDecisionCard;
    private sanitize;
}
