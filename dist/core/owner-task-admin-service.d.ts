import type { AuditLog } from "./audit.js";
import type { AppConfig } from "./config.js";
import type { ScopedSessions } from "./group-state.js";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { PendingStore } from "./pending-store.js";
import type { SessionManager } from "./session-manager.js";
import type { ScopedTaskEvents } from "./task-events.js";
import type { ScopedTaskLinks } from "./task-links.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, TaskRecord } from "./types.js";
export interface OwnerTaskAdminServiceOptions {
    config: AppConfig;
    tasks: TaskStore;
    pending: PendingStore;
    taskLinks: ScopedTaskLinks;
    taskEvents: ScopedTaskEvents;
    sessions: ScopedSessions;
    sessionManager: SessionManager;
    bridge: OpenCodeBridge;
    audit: AuditLog;
    logger: Logger;
    ownerOpenId(): string | undefined;
    matchGroups(key: string): AppConfig["platforms"]["feishu"]["groups"];
    analyzeTask(task: TaskRecord): Promise<void>;
    track<T>(promise: Promise<T>): Promise<T>;
    forgetTask(chatId: string, taskId: string): void | Promise<void>;
    onTaskCanceled?(task: TaskRecord): Promise<void> | void;
}
export declare class OwnerTaskAdminService {
    private readonly options;
    constructor(options: OwnerTaskAdminServiceOptions);
    taskGroupFromKey(key: string): AppConfig["platforms"]["feishu"]["groups"][number] | undefined;
    taskScope(arg: string, defaultStates?: string[]): {
        group?: AppConfig["platforms"]["feishu"]["groups"][number];
        groupKey?: string;
        states: string[];
        limit: number;
        olderThanDays?: number;
        includeArchived: boolean;
        confirm: boolean;
        taskId?: string;
    };
    taskMatchesScope(task: TaskRecord, scope: ReturnType<OwnerTaskAdminService["taskScope"]>): boolean;
    listTasks(arg: string): Promise<string>;
    listTombstones(arg: string): Promise<string>;
    reanalyzeTasks(arg: string): Promise<string>;
    archiveTasks(arg: string): Promise<string>;
    listSessions(arg: string): Promise<string>;
    taskSessions(arg: string): Promise<string>;
    restoreTask(taskId: string): Promise<string>;
    taskIdsFrom(text: string): string[];
    handleTaskPurgeIntent(message: IncomingMessage): Promise<string | undefined>;
    cancelTasks(arg: string): Promise<string>;
    handleTaskCancelIntent(message: IncomingMessage): Promise<string | undefined>;
    purgeTasks(arg: string): Promise<string>;
    purgeTaskIds(ids: string[], reason: string, cardMessageIds?: string[]): Promise<string>;
}
