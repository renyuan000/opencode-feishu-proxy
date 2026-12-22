import type { AppConfig } from "./config.js";
import type { GroupWorkspaceLayout, GroupWorkspaceManager } from "./group-workspace.js";
import type { ScopedGroupKnowledge } from "./group-knowledge.js";
import type { Logger } from "./logger.js";
export interface WorkspaceAdminServiceOptions {
    config: AppConfig;
    configPath?: string;
    groupWorkspace: GroupWorkspaceManager;
    groupKnowledge: ScopedGroupKnowledge;
    onDirectionChanged?(chatId: string, reason: string): Promise<void> | void;
    ensureWorkspace(chatId: string, name?: string, project?: {
        primary?: string[];
        core?: string[];
        reference?: string[];
        secondary?: string[];
    }, workspace?: GroupWorkspaceLayout): Promise<void>;
    logger: Logger;
}
export declare class WorkspaceAdminService {
    private readonly options;
    constructor(options: WorkspaceAdminServiceOptions);
    diagnoseProject(arg: string): Promise<string>;
    manageWorkspace(arg: string): Promise<string>;
    private describeWorkspace;
    private persistGroupWorkspace;
}
