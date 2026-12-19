import type { Logger } from "./logger.js";
export interface CursorRecord {
    lastEndTime: number;
    updatedAt: number;
    lastMessageId?: string;
    lastMessageTime?: number;
}
export interface PendingPage {
    cursor: string;
    startTime: number;
    endTime: number;
    updatedAt?: number;
}
export interface CursorStoreOptions {
    file: string;
    logger?: Logger;
    now?: () => number;
}
export declare class CursorStore {
    private readonly options;
    private cursors;
    private pendingPages;
    private dirty;
    private readonly logger;
    private readonly now;
    constructor(options: CursorStoreOptions);
    load(): Promise<void>;
    get(chatId: string): number | undefined;
    record(chatId: string): CursorRecord | undefined;
    set(chatId: string, lastEndTime: number, last?: {
        messageId?: string;
        messageTime?: number;
    }): void;
    getPendingPage(chatId: string): PendingPage | undefined;
    setPendingPage(chatId: string, page: PendingPage): void;
    clearPendingPage(chatId: string): void;
    flush(): Promise<void>;
}
