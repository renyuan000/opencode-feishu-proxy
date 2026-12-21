import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { NotificationView, QuestionItemView, QuestionView } from "./types.js";
export interface QuestionBridgeOptions {
    bridge: OpenCodeBridge;
    send(view: NotificationView): Promise<{
        ok: boolean;
        messageId?: string;
    }>;
    updateCard?(messageId: string, view: NotificationView): Promise<void>;
    notifyOwner?(text: string): Promise<boolean>;
    isKnownSession?(sessionId: string): boolean;
    directoryFor?(sessionId: string): string | undefined;
    knownDirectories?(): string[];
    questionTimeoutMs?: number;
    logger: Logger;
}
export interface QuestionActionResult {
    ok: boolean;
    message: string;
}
export declare function parseQuestionText(text: string, questions: QuestionItemView[]): string[][] | undefined;
export declare class QuestionBridge {
    private readonly options;
    private readonly states;
    private readonly timers;
    private readonly submitting;
    private abort?;
    private started;
    constructor(options: QuestionBridgeOptions);
    start(): Promise<void>;
    stop(): void;
    private scheduleTimeout;
    private clearTimer;
    private expireQuestion;
    pendingCount(): number;
    pendingSessionIds(): Set<string>;
    view(requestId: string): QuestionView | undefined;
    selectOption(requestId: string, choice: string): Promise<QuestionActionResult>;
    submit(requestId: string): Promise<QuestionActionResult>;
    reject(requestId: string): Promise<QuestionActionResult>;
    answerText(text: string): Promise<{
        handled: boolean;
        message?: string;
    }>;
    private submitAnswers;
    private apiReply;
    private apiReject;
    reconcilePending(): Promise<void>;
    private handleEvent;
    private handleAsked;
    private sendStateCard;
    private handleReplied;
    private handleRejected;
    private refresh;
    private buildView;
}
