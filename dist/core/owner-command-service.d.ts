import type { AuditLog } from "./audit.js";
import type { Logger } from "./logger.js";
import type { PendingStore } from "./pending-store.js";
import type { PendingCard } from "./pending-store.js";
import type { PlatformAdapter } from "./ports.js";
import type { TokenBucket } from "./rate-limit.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, PlatformAction } from "./types.js";
import type { ReplyStyle } from "./reply-style.js";
import type { OwnerCommand } from "./owner-command.js";
export interface OwnerCommandServiceOptions {
    pending: PendingStore;
    tasks: TaskStore;
    audit: AuditLog;
    platform: PlatformAdapter;
    sendLimiter: TokenBucket;
    ownerOpenId(): string | undefined;
    replyOptions: {
        defaultStyle: ReplyStyle;
    };
    analysisTimeoutMs: number;
    askOpenCode(message: IncomingMessage, style: ReplyStyle, signal: AbortSignal): Promise<string>;
    approveReply(action: PlatformAction, pending: PendingCard): Promise<boolean>;
    sendReplyManagementCard(message: IncomingMessage): Promise<boolean>;
    setGroupResponsibility(arg: string): Promise<string>;
    manageWorkspace(arg: string): Promise<string>;
    diagnoseProject(arg: string): Promise<string>;
    modelReport(): Promise<string>;
    listTasks(arg: string): Promise<string>;
    reanalyzeTasks(arg: string): Promise<string>;
    archiveTasks(arg: string): Promise<string>;
    restoreTask(arg: string): Promise<string>;
    purgeTasks(arg: string): Promise<string>;
    listTombstones(arg: string): Promise<string>;
    cancelTasks(arg: string): Promise<string>;
    taskSessions(arg: string): Promise<string>;
    listSessions(arg: string): Promise<string>;
    allowPermission(arg: string): Promise<string>;
    denyPermission(arg: string): Promise<string>;
    setOwnerFocus(arg: string, kind: "direction" | "keywords"): Promise<string>;
    analyzeTask(arg: string): Promise<string>;
    queryGroupMessages(arg: string): Promise<string>;
    analyzeGroupMessages(arg: string): Promise<string>;
    queryMentions(arg: string): Promise<string>;
    listOwnerTargets(): string;
    selectOwnerTarget(arg: string): string;
    getGroupKnowledge(arg: string): Promise<string>;
    manageMemory?(message: IncomingMessage, arg: string): Promise<string>;
    logger: Logger;
}
export declare class OwnerCommandService {
    private readonly options;
    constructor(options: OwnerCommandServiceOptions);
    handle(message: IncomingMessage, command: OwnerCommand): Promise<string>;
    private replyPendingList;
    private resolveReplyPending;
    private replyOriginal;
    private resendReplyCard;
}
