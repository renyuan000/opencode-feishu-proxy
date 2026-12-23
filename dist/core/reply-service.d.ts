import type { AppConfig } from "./config.js";
import type { AuditLog } from "./audit.js";
import type { ChatContextStore } from "./chat-context.js";
import type { ContextService } from "./context-service.js";
import type { LlmClient } from "./relevance.js";
import type { Logger } from "./logger.js";
import type { PendingStore } from "./pending-store.js";
import type { PromptAttachment } from "./opencode.js";
import type { PlatformAdapter } from "./ports.js";
import type { TokenBucket } from "./rate-limit.js";
import type { SessionManager, SessionPermission } from "./session-manager.js";
import type { TaskStore } from "./task-store.js";
import type { Classification, IncomingMessage, TaskRecord } from "./types.js";
import type { ReplyDepth, ReplyStyle, ReplyStyleOptions } from "./reply-style.js";
import type { TaskNotification } from "./task-state-db.js";
export interface ReplyServiceOptions {
    config: AppConfig;
    contextService: ContextService;
    chatContext: ChatContextStore;
    sessionManager: SessionManager;
    tasks: TaskStore;
    pending: PendingStore;
    audit: AuditLog;
    platform: PlatformAdapter;
    sendLimiter: TokenBucket;
    llm: LlmClient;
    logger: Logger;
    replyOptions: ReplyStyleOptions;
    model?: {
        providerID: string;
        modelID: string;
    };
    readOnlyPermission: SessionPermission[];
    ownerDmPermission?: SessionPermission[];
    webSearchPermission?: SessionPermission[];
    webFetchPermission?: SessionPermission[];
    ownerOpenId(): string | undefined;
    ownerName?(): string;
    chatLabelFor?(chatId: string): Promise<string | undefined>;
    senderLabelFor?(userId: string, messageId?: string): Promise<string | undefined>;
    resolveProject(chatId: string): Promise<{
        worktree: string;
        resolved: boolean;
        secondaryWorktrees?: string[];
        coreProjects?: string[];
        referenceProjects?: string[];
        workspace?: boolean;
        workspaceRoot?: string;
        workspaceProjects?: Array<{
            name: string;
            path: string;
            description?: string;
        }>;
        workspaceDocs?: string[];
    }>;
    refreshSummary(platform: string, chatId: string): Promise<void>;
    ownerOverview?(message: IncomingMessage): string | Promise<string>;
    responsibilityFor?(chatId: string): string;
    conversationIdFor?(message: IncomingMessage): string;
    dmNotificationsFor?(): TaskNotification[];
    dmContextFor?(chatId: string): {
        summary?: string;
        preferences?: string[];
        decisions?: string[];
        ongoingGoals?: string[];
        openQuestions?: string[];
        sessionEpoch?: number;
    } | undefined;
    groupKnowledgeFor?(chatId: string): {
        product?: string;
        summary?: string;
        features?: string[];
        dependsOn?: string[];
        excludes?: string[];
        terms?: Record<string, string>;
        ownerDirection?: string;
        ownerKeywords?: string[];
        sessionEpoch?: number;
    } | undefined;
    documentCache?: {
        get(chatId: string, url: string): {
            title?: string;
            text: string;
        } | undefined;
        set(chatId: string, entry: {
            url: string;
            title?: string;
            text: string;
        }): void;
    };
    documentRelevance?(chatId: string, doc: {
        title?: string;
        text: string;
    }): boolean | undefined;
    notifyOwner?(text: string): Promise<boolean>;
    documentRefs?: {
        record(chatId: string, input: {
            url: string;
            title?: string;
            messageId?: string;
            senderId?: string;
            status?: "indexed" | "fetched" | "failed" | "skipped";
            cached?: boolean;
        }): void;
    };
}
export interface UnifiedReply {
    parts?: Array<Omit<UnifiedReply, "parts"> & {
        source: string;
    }>;
    action: "answer" | "no_reply" | "need_decision" | "notify_owner";
    reply?: string;
    reason: string;
    summary?: string;
    analysis?: string;
    kind?: "question" | "task" | "reminder" | "notification" | "chat" | "other";
    style?: ReplyStyle;
    confidence?: number;
}
export declare function buildReplyDirectionInstruction(input: {
    chatKind: "group" | "direct";
    senderIsOwner: boolean;
    senderName: string;
}): string[];
export declare function isReversedMaterialRequest(draft: string, sourceText: string): boolean;
export declare class ReplyService {
    private readonly options;
    private readonly replyContext;
    constructor(options: ReplyServiceOptions);
    private replyTarget;
    private isAnswerToOwner;
    shouldReplyToMention(message: IncomingMessage, classification: Classification | undefined): Promise<{
        reply: boolean;
        reason: string;
    }>;
    createReplyTask(message: IncomingMessage, classification: Classification | undefined): Promise<TaskRecord>;
    sendReplyApproval(task: TaskRecord, message: IncomingMessage, draftSource?: IncomingMessage, depth?: ReplyDepth): Promise<void>;
    respond(message: IncomingMessage, signal: AbortSignal): Promise<UnifiedReply>;
    enrichWithQuoted(message: IncomingMessage): Promise<{
        message: IncomingMessage;
        found: boolean;
    }>;
    draft(message: IncomingMessage, style: ReplyStyle, signal: AbortSignal, depth?: ReplyDepth, unified?: boolean, options?: {
        shallow?: boolean;
        stream?: (text: string) => void;
        toolInstructions?: string;
        toolResults?: string[];
        skipLengthEnforce?: boolean;
        onSession?: (sessionId: string) => void | Promise<void>;
    }): Promise<string>;
    loadTaskMedia(task: TaskRecord): Promise<{
        attachments: PromptAttachment[];
        documents: string[];
    }>;
}
