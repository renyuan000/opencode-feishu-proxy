import type { CursorStore } from "./cursor.js";
import type { AppConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { PendingStore } from "./pending-store.js";
import type { PlatformAdapter } from "./ports.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, NotificationView, TaskRecord } from "./types.js";
export interface RecoveryServiceOptions {
    config: AppConfig;
    logger: Logger;
    platform: PlatformAdapter;
    pending: PendingStore;
    tasks: TaskStore;
    dedup: {
        has(key: string, chatId?: string): boolean;
        delete(key: string, chatId?: string): void;
    };
    historyMentions: {
        has(key: string, chatId?: string): boolean;
        add(key: string, chatId?: string): void;
        flush(): Promise<void>;
    };
    sentReplies: {
        hasSource(messageId: string): boolean;
    };
    groupIds: Set<string>;
    cursors: Pick<CursorStore, "get" | "set" | "getPendingPage" | "setPendingPage" | "clearPendingPage" | "flush">;
    isMention(message: IncomingMessage): boolean;
    shouldScanPlain?(message: IncomingMessage): boolean;
    ingest(message: IncomingMessage, force?: boolean): Promise<void>;
    ingestBatch(messages: IncomingMessage[]): Promise<void>;
    analyzeTask(task: TaskRecord): Promise<void>;
    resumeExecution?(task: TaskRecord): Promise<boolean>;
    track<T>(promise: Promise<T>): Promise<T>;
    cancelTaskRuns?(taskId: string): void;
    sendToOwner(text: string): Promise<boolean>;
    sendOwnerNotification?(view: NotificationView): Promise<boolean>;
    messageLinkFor?(chatId: string, messageId: string): Promise<string | undefined>;
    describeTask?(task: TaskRecord): Promise<{
        chatLabel: string;
        senderLabel: string;
    }>;
}
export declare class RecoveryService {
    private readonly options;
    constructor(options: RecoveryServiceOptions);
    private resolveMessageLink;
    recoverOnStartup(): Promise<void>;
    private pullStartupWindow;
    private resolveOwnerTaskLink;
    private sendPendingTaskNotices;
    private sendTaskNotice;
    private resumeOpenTasks;
}
