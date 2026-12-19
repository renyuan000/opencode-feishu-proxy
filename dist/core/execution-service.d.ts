import type { AppConfig } from "./config.js";
import type { ApprovalStore } from "./approval-store.js";
import type { AuditLog } from "./audit.js";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { SessionManager, SessionPermission } from "./session-manager.js";
import type { TaskStore } from "./task-store.js";
import type { ActorRef, NotificationView, TaskAnalysis, TaskRecord } from "./types.js";
import type { GitExecutor } from "./executor.js";
import type { TaskRun } from "./task-state-db.js";
export interface ExecutionServiceOptions {
    config: AppConfig;
    stateDir: string;
    stateDirFor?(chatId: string): string;
    workspaceDirFor?(chatId: string): string | undefined;
    tasks: TaskStore;
    approvals: ApprovalStore;
    audit: AuditLog;
    executor: GitExecutor;
    bridge: OpenCodeBridge;
    sessionManager: SessionManager;
    logger: Logger;
    executionPermission: SessionPermission[];
    executionPermissionFor?(input: {
        writableProjects?: string[];
        referenceProjects?: string[];
    }): SessionPermission[];
    readOnlyPermission: SessionPermission[];
    conversationIdFor?(platform: string, chatId: string): string;
    latestAnalysis(taskId: string): Promise<TaskAnalysis | undefined>;
    resolveProject(chatId: string): Promise<{
        worktree: string;
        resolved: boolean;
        workspace?: boolean;
        workspaceRoot?: string;
        workspaceProjects?: Array<{
            name: string;
            path: string;
            description?: string;
            defaultBranch?: string;
            testCommand?: string[][];
            lintCommand?: string[][];
            allowPush?: boolean;
            allowMerge?: boolean;
            allowTag?: boolean;
        }>;
        workspaceDocs?: string[];
        writableProjects?: string[];
        referenceProjects?: string[];
    }>;
    sendToApprover(text: string): Promise<boolean>;
    sendToOwner(text: string): Promise<boolean>;
    sendOwnerNotification?(view: NotificationView): Promise<boolean>;
    sendOwnerNotificationResult?(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    sendTaskStatusCard?(taskId: string, view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    onExecutionStage?(task: TaskRecord, stage: string, detail?: string): Promise<void>;
    linkTaskMessage?(chatId: string, messageId: string, taskId: string): Promise<void>;
    startTaskRun?(input: {
        taskId: string;
        chatId: string;
        role: string;
        stage: string;
    }): Promise<TaskRun>;
    attachTaskRunSession?(runId: string, sessionId: string, chatId: string): Promise<unknown>;
    finishTaskRun?(runId: string, chatId: string, status: string): Promise<unknown>;
    touchTaskRun?(runId: string, chatId: string): Promise<unknown>;
    canSpendTokens?(): boolean;
    onTokenUsage?(input: {
        role: string;
        chatId?: string;
        taskId?: string;
        usage: import("./opencode.js").PromptUsage;
    }): void;
}
export declare class ExecutionService {
    private readonly options;
    private readonly slots;
    private readonly runHeartbeats;
    constructor(options: ExecutionServiceOptions);
    private notifyTaskAction;
    private deliveryActions;
    private finishAfterReview;
    private executionPath;
    private readExecution;
    private writeExecution;
    sweepWorktrees(input: {
        tasks: TaskRecord[];
        ttlMs: number;
        now?: number;
    }): Promise<{
        removed: number;
        skipped: Record<string, number>;
    }>;
    deliverTask(task: TaskRecord, kind: "push" | "merge" | "tag" | "hold", actor: ActorRef): Promise<{
        ok: boolean;
        text: string;
    }>;
    createPullRequest(task: TaskRecord, actor: ActorRef): Promise<{
        ok: boolean;
        text: string;
    }>;
    private startRun;
    private attachRun;
    private finishRun;
    private promptWithTimeout;
    private reserveExecutionBudget;
    private ensureExecutionBudget;
    executeTask(task: TaskRecord, planHash: string): Promise<void>;
    resumePostExecution(task: TaskRecord): Promise<boolean>;
    private isTaskCanceled;
    private finishCanceledExecution;
    private executeInWorkspace;
    private executeInWorktree;
    private reviewExecution;
    private runOpenCodeExecution;
    private workspaceExecutionPrompt;
    private executionPrompt;
}
