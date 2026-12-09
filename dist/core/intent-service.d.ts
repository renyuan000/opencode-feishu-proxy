import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { Logger } from "./logger.js";
import type { HistoryMessage, LlmClient, RelevanceService } from "./relevance.js";
import type { ReplyStyleOptions } from "./reply-style.js";
import type { BotIntent, Classification, IncomingMessage } from "./types.js";
export interface IntentServiceOptions {
    config: AppConfig;
    relevance: () => RelevanceService;
    llm: LlmClient;
    filterEnabled: boolean;
    chatContext: ChatContextStore;
    replyOptions: ReplyStyleOptions;
    historyFor?(chatId: string, messageIds: string[]): HistoryMessage[];
    logger: Logger;
}
export interface OwnerInstructionDecision {
    action: "hold" | "task" | "question" | "chat";
    confidence: number;
    reason: string;
    error?: string;
}
export declare class IntentService {
    private readonly options;
    constructor(options: IntentServiceOptions);
    classifyOne(message: IncomingMessage, signal: AbortSignal): Promise<Classification | undefined>;
    classifyOwnerInstruction(message: IncomingMessage, signal: AbortSignal): Promise<OwnerInstructionDecision>;
    decideSupplementGroupReply(message: IncomingMessage, taskTitle: string): Promise<{
        reply: boolean;
        text?: string;
        reason: string;
    }>;
    decideBotIntent(message: IncomingMessage, signal: AbortSignal): Promise<BotIntent>;
}
