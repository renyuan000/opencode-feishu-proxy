import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { LlmClient } from "./relevance.js";
import type { Logger } from "./logger.js";
import type { PlatformAdapter } from "./ports.js";
import type { SessionManager, SessionPermission } from "./session-manager.js";
import type { IncomingMessage, TaskRecord } from "./types.js";
import type { ReplyStyleOptions } from "./reply-style.js";
import type { PromptAttachment } from "./opencode.js";
export interface ReplyContextServiceOptions {
    config: AppConfig;
    chatContext: ChatContextStore;
    platform: PlatformAdapter;
    sessionManager: SessionManager;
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
    conversationIdFor?(message: IncomingMessage): string;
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
export declare class ReplyContextService {
    private readonly options;
    private readonly visionCache;
    constructor(options: ReplyContextServiceOptions);
    private webMode;
    analyzeImages(message: IncomingMessage, directory: string, images: PromptAttachment[], ocrText: string | undefined, signal: AbortSignal): Promise<string>;
    runReplyWorker(message: IncomingMessage, directory: string, prompt: (hydrate: boolean) => string, contextKey: string, signal: AbortSignal, images: PromptAttachment[], ocrText?: string, options?: {
        shallow?: boolean;
        onTextDelta?: (text: string) => void;
        onSession?: (sessionId: string) => void | Promise<void>;
    }): Promise<string>;
    loadTaskMedia(task: TaskRecord): Promise<{
        attachments: PromptAttachment[];
        documents: string[];
    }>;
    loadMediaContext(message: IncomingMessage): Promise<{
        images: PromptAttachment[];
        currentImages: PromptAttachment[];
        ocrText?: string;
        currentOcr?: string;
        documents?: string;
        clusterIds: string[];
    }>;
    private collectMediaCandidates;
    private loadFilesFrom;
    private hasMeaningfulText;
    private loadImageText;
    private loadImageResources;
    loadRecentHistory(message: IncomingMessage): Promise<string[]>;
    loadQuotedChain(message: IncomingMessage): Promise<string[]>;
    loadRecentDocuments(message: IncomingMessage): Promise<string | undefined>;
    loadLinkedDocuments(message: IncomingMessage, extra?: string[]): Promise<string[]>;
}
