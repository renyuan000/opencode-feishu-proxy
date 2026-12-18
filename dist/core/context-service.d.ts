import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { EvidenceStore } from "./evidence-store.js";
import type { GroupContextStore } from "./group-context.js";
import type { MemoryStore } from "./memory-store.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, TaskRecord } from "./types.js";
import { type SecurityReview } from "./security.js";
import type { ArchivedMessage } from "./message-archive.js";
import type { DocumentBundle, DocumentSelectCandidate, DocumentSelection, DocumentStore } from "./document-store.js";
export interface ContextServiceOptions {
    config: AppConfig;
    chatContext: ChatContextStore;
    memory: MemoryStore;
    tasks: TaskStore;
    groupContext: GroupContextStore;
    evidence: EvidenceStore;
    documentStore?: DocumentStore;
    documentSelectFor?(input: {
        task: TaskRecord;
        maxChars: number;
        documents: DocumentSelectCandidate[];
    }): Promise<DocumentSelection | undefined>;
    documentSummaryFor?(input: {
        task: TaskRecord;
        bundle: DocumentBundle;
    }): Promise<string | undefined>;
    archiveFor?(chatId: string): {
        find(chatId: string, messageIds: string[]): ArchivedMessage[];
        recent(chatId: string, limit: number, since?: number): ArchivedMessage[];
        replyChain(chatId: string, messageId: string, maxDepth?: number): ArchivedMessage[];
    } | undefined;
    groupProfileFor?(chatId: string): {
        summary?: string;
        product?: string;
        initialDirection?: string;
        currentDirection?: string;
        auxiliaryDirections?: string[];
        features?: string[];
        ownerDirection?: string;
        ownerKeywords?: string[];
    } | undefined;
    rollingContextFor?(chatId: string): string | undefined;
    instructionSearch?(text: string): Array<{
        project: string;
        kind: string;
        path: string;
        name: string;
        description: string;
    }>;
    memberProfileFor?(chatId: string, userId: string): {
        userId?: string;
        groupName?: string;
        names?: string[];
        aliases?: string[];
        summary?: string;
        profile?: string;
        roleHint?: string;
    } | undefined;
    membersFor?(chatId: string): Array<{
        userId?: string;
        groupName?: string;
        names?: string[];
        aliases?: string[];
        summary?: string;
        profile?: string;
        roleHint?: string;
    }>;
}
export interface SourceCandidate {
    chatId: string;
    name: string;
    score: number;
    evidence: string[];
}
export interface SourceCandidates {
    groups: SourceCandidate[];
    projects: string[];
}
export interface AnalysisContext {
    sourceMessages: string[];
    supplements: string[];
    recentContext: string[];
    documents: string[];
    documentHandled: boolean;
    pinned: string[];
    memory: string[];
    openTasks: string[];
    summary: string;
    layered: string;
    security: SecurityReview;
    corpus: string;
}
export declare class ContextService {
    private readonly options;
    constructor(options: ContextServiceOptions);
    memoryBlock(platform: string, chatId: string | undefined, text: string): string;
    summaryText(_platform: string, chatId: string): string;
    sourceCandidates(text: string, currentChatId?: string): SourceCandidates;
    instructionBlock(text: string): string;
    layeredContext(message: IncomingMessage): Promise<string>;
    layeredTaskContext(task: TaskRecord): Promise<string>;
    archivedQuote(message: IncomingMessage): Promise<string[]>;
    recentConversation(platform: string, chatId: string, excludeMessageId?: string, limit?: number): Promise<string[]>;
    quotedContext(message: IncomingMessage): Promise<string[]>;
    evidenceRecall(message: IncomingMessage): Promise<string[]>;
    ownerOverview(message: IncomingMessage): Promise<string>;
    analysisContext(task: TaskRecord): Promise<AnalysisContext>;
}
