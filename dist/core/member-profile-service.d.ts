import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { LlmClient } from "./relevance.js";
import type { Logger } from "./logger.js";
import type { PlatformAdapter } from "./ports.js";
import type { ScopedMemberProfiles } from "./member-profile.js";
import type { ScopedMessageArchives } from "./message-archive.js";
export interface MemberProfileServiceOptions {
    config: AppConfig;
    chatContext: ChatContextStore;
    archives: ScopedMessageArchives;
    memberProfiles: ScopedMemberProfiles;
    platform: PlatformAdapter;
    coreLlm: LlmClient;
    llm: LlmClient;
    logger: Logger;
}
export declare class MemberProfileService {
    private readonly options;
    private readonly displayNames;
    private readonly messageAt;
    private readonly refreshing;
    private readonly failedUntil;
    constructor(options: MemberProfileServiceOptions);
    learnFromArchives(chatId: string): Promise<void>;
    observeMessage(chatId: string, message: {
        messageId: string;
        senderId: string;
        senderName?: string;
        mentions: Array<{
            id?: string;
            displayName?: string;
        }>;
    }): Promise<void>;
    private refresh;
    maybeRefresh(chatId: string): void;
}
