import type { BotIntent, Classification, FilterStats, IncomingMessage } from "./types.js";
import type { Logger } from "./logger.js";
export interface HistoryMessage {
    messageId?: string;
    sender: string;
    senderId?: string;
    text: string;
    time: number;
    mentionMe?: boolean;
    mentionBot?: boolean;
    addressedToOther?: boolean;
    replyToMessageId?: string;
    threadId?: string;
    contextRole?: "reply" | "thread" | "recent" | "keyword";
}
export interface LlmMessage {
    role: "system" | "user";
    content: string;
}
export interface LlmUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheRead?: number;
    cacheWrite?: number;
}
export interface LlmCompletion {
    text: string;
    usage: LlmUsage;
    model: string;
}
export interface LlmClient {
    complete(messages: LlmMessage[], signal?: AbortSignal, options?: {
        sessionKey?: string;
        chatId?: string;
    }): Promise<LlmCompletion>;
}
export interface OpenAiCompatibleOptions {
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    onCriticalError?(error: unknown, context: {
        model?: string;
    }): void;
    logger?: Logger;
}
export declare class OpenAiCompatibleClient implements LlmClient {
    private readonly options;
    private readonly logger;
    constructor(options: OpenAiCompatibleOptions);
    complete(messages: LlmMessage[], signal?: AbortSignal): Promise<LlmCompletion>;
    private post;
}
export interface Profile {
    name?: string;
    role?: string;
    keywords: string[];
    projects: string[];
    tasks: string[];
}
export interface KeywordRule {
    include: string[];
    exclude: string[];
}
export interface RelevanceOptions {
    llm: LlmClient;
    profile: Profile;
    keywords: KeywordRule;
    meOpenId?: string;
    botOpenId?: string;
    keywordPrefilter: boolean;
    maxMessagesPerBatch: number;
    maxCharsPerMessage: number;
    minTaskConfidence: number;
    minReviewConfidence: number;
    projectContext?(chatId: string): {
        core: string[];
        reference: string[];
        direction?: string;
        ownerDirection?: string;
        ownerKeywords?: string[];
        ownProjects?: string[];
        excludedProjects?: string[];
        groupSummary?: string;
        ownerFeedback?: string[];
        terms?: Record<string, string>;
        members?: Array<{
            userId: string;
            name: string;
            groupName?: string;
            aliases?: string[];
            summary?: string;
            profile?: string;
            roleHint?: string;
            confidence?: number;
        }>;
        responsibility?: {
            summary: string;
            owns: string[];
            dependsOn: string[];
            excludes: string[];
            notes: string;
        };
    };
    logger?: Logger;
}
export interface BotIntentInput {
    text: string;
    history: string[];
    profile: Profile;
    allowNoReply: boolean;
}
export declare function parseBotIntent(raw: string, input: BotIntentInput): BotIntent;
export declare function buildBotIntentPrompt(input: BotIntentInput): LlmMessage[];
export declare class RelevanceService {
    private readonly options;
    private readonly logger;
    private compactUntil;
    constructor(options: RelevanceOptions);
    prefilter(message: IncomingMessage): {
        hit: boolean;
        matched: string[];
    };
    classify(messages: IncomingMessage[], signal?: AbortSignal, history?: HistoryMessage[]): Promise<{
        items: Classification[];
        stats: FilterStats;
    }>;
    private chunk;
    private hasBlockContinuation;
    private classifyBatch;
}
export declare function selectHistory(history: HistoryMessage[], current: IncomingMessage[], maxMessages?: number, maxChars?: number): HistoryMessage[];
export declare function parseClassification(raw: string, batch: IncomingMessage[], options: Pick<RelevanceOptions, "minTaskConfidence" | "minReviewConfidence">): {
    items: Classification[];
    missingIds: string[];
};
export declare function expandClassification(classification: Classification): Classification[];
export declare function parseJsonLoose(raw: string): any;
export declare function makeDedupKey(input: {
    platform: string;
    chatId: string;
    title: string;
    topic?: string;
    project?: string;
    requesterId: string;
}): string;
