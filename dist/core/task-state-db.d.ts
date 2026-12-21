import type { Logger } from "./logger.js";
import type { TaskEvent } from "./task-events.js";
import type { ApprovalRecord } from "./types.js";
export interface TaskRun {
    id: string;
    taskId: string;
    chatId: string;
    sessionId?: string;
    role: string;
    stage: string;
    status: string;
    startedAt: number;
    heartbeatAt: number;
    leaseUntil: number;
}
export interface TaskNotification {
    id: string;
    taskId: string;
    chatId: string;
    kind: "candidate" | "approval" | "result" | "reminder" | "progress" | "execution_progress" | "status";
    title: string;
    summary: string;
    cardMessageId?: string;
    sourceMessageId?: string;
    sourceUrl?: string;
    createdAt: number;
}
export interface TaskTombstoneRecord {
    taskId: string;
    chatId: string;
    title: string;
    state?: string;
    createdAt?: number;
    archivedAt?: number;
    purgedAt: number;
    reason: string;
    sourceMessageIds: string[];
    sourceUrl?: string;
    cardMessageIds: string[];
    data?: string;
}
export declare class TaskStateDb {
    private readonly path;
    private readonly chatId;
    private readonly logger;
    private readonly db;
    constructor(path: string, chatId: string, logger?: Logger);
    listPendingCards(): Array<[string, Record<string, unknown>]>;
    replacePendingCards(entries: Array<[string, Record<string, unknown>]>): void;
    listApprovals(taskId: string): ApprovalRecord[];
    appendApproval(record: ApprovalRecord): void;
    replaceLatestApproval(record: ApprovalRecord): void;
    markLegacyTasksImported(): void;
    private ensureTombstoneColumns;
    private ensureTaskColumns;
    private ensureLinkIndexes;
    private backupBeforeMigration;
    hasMigration(name: string): boolean;
    markMigration(name: string): void;
    private migrateLegacy;
    linkMessage(messageId: string, taskId: string): void;
    linkSession(sessionId: string, taskId: string, role: string): void;
    unlinkSession(sessionId: string): void;
    replaceSession(oldSessionId: string, newSessionId: string): void;
    findByMessage(messageId: string): string | undefined;
    findBySession(sessionId: string): {
        taskId: string;
        role: string;
    } | undefined;
    findByTask(taskId: string): Array<{
        sessionId: string;
        role: string;
    }>;
    getTask(taskId: string): string | undefined;
    listTaskData(): string[];
    taskCount(): number;
    startRun(input: {
        taskId: string;
        chatId: string;
        role: string;
        stage: string;
        sessionId?: string;
        status?: string;
    }): TaskRun;
    attachRunSession(runId: string, sessionId: string): void;
    cancelRuns(taskId: string): void;
    staleRuns(stallMs: number): TaskRun[];
    markRunStalled(runId: string): void;
    touchRun(runId: string): void;
    finishRun(runId: string, status: string): void;
    currentRun(taskId: string): TaskRun | undefined;
    activeRuns(): TaskRun[];
    private mapRun;
    recordNotification(input: Omit<TaskNotification, "id" | "createdAt"> & Partial<Pick<TaskNotification, "id" | "createdAt">>): TaskNotification;
    upsertNotification(input: Omit<TaskNotification, "id" | "createdAt"> & Partial<Pick<TaskNotification, "id" | "createdAt">>): TaskNotification;
    notificationForTask(taskId: string, kind: TaskNotification["kind"]): TaskNotification | undefined;
    clearNotificationCard(taskId: string, kind: TaskNotification["kind"]): void;
    notificationsForTask(taskId: string, limit?: number): TaskNotification[];
    recentNotifications(limit?: number): TaskNotification[];
    private mapNotification;
    saveTask(taskId: string, data: string, updatedAt: number, dedupKey: string): void;
    taskIndex(): Array<{
        dedupKey: string;
        taskId: string;
    }>;
    saveTaskWithLinks(taskId: string, data: string, updatedAt: number, dedupKey: string, messageIds: string[]): void;
    linkMessageAndTask(messageId: string, taskId: string, data: string, updatedAt: number, dedupKey: string): void;
    publish(event: TaskEvent): void;
    purgeTaskIds(taskIds: string[], reason?: string, extraCardMessageIds?: string[]): string[];
    purgeTasks(input: {
        candidateDays: number;
        needsInfoDays: number;
        awaitingApprovalDays: number;
        terminalDays: number;
        archivedDays: number;
    }): string[];
    purgedTaskIds(): string[];
    listTombstones(limit?: number): TaskTombstoneRecord[];
    findTombstoneByMessage(messageId: string): TaskTombstoneRecord | undefined;
    findTombstoneByTask(taskId: string): TaskTombstoneRecord | undefined;
    cleanupTombstones(days: number): number;
    cleanup(input: {
        linkDays: number;
        eventDays: number;
    }): {
        links: number;
        events: number;
    };
    backup(path: string): Promise<void>;
    close(): void;
}
