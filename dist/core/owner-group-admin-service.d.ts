import type { AppConfig } from "./config.js";
import type { ScopedGroupKnowledge } from "./group-knowledge.js";
import type { GroupKnowledgeService } from "./group-knowledge-service.js";
import type { GroupWorkspaceLayout } from "./group-workspace.js";
import type { Logger } from "./logger.js";
import type { OwnerTargetStore } from "./owner-target.js";
import type { PlatformAdapter } from "./ports.js";
export interface OwnerGroupAdminServiceOptions {
    config: AppConfig;
    configPath?: string;
    platform: PlatformAdapter;
    ownerTargets: OwnerTargetStore;
    groupKnowledge: ScopedGroupKnowledge;
    groupKnowledgeService: GroupKnowledgeService;
    ensureWorkspace(chatId: string, name?: string, project?: {
        primary?: string[];
        core?: string[];
        reference?: string[];
        secondary?: string[];
    }, workspace?: GroupWorkspaceLayout): Promise<void>;
    matchGroups(key: string): AppConfig["platforms"]["feishu"]["groups"];
    ownerOpenId(): string | undefined;
    onDirectionChanged?(chatId: string, reason: string): Promise<void> | void;
    logger: Logger;
}
export declare class OwnerGroupAdminService {
    private readonly options;
    constructor(options: OwnerGroupAdminServiceOptions);
    getGroupKnowledge(arg: string): Promise<string>;
    listOwnerTargets(): string;
    selectOwnerTarget(arg: string): string;
    setGroupResponsibility(arg: string): Promise<string>;
    queryGroupMessages(arg: string): Promise<string>;
    queryMentions(arg: string): Promise<string>;
    setOwnerFocus(arg: string, kind: "direction" | "keywords"): Promise<string>;
    private persistGroupOwnerFocus;
    private queryConversationMessages;
}
