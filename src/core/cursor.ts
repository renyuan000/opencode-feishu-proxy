import { createLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";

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

interface CursorFile {
  version: 1;
  cursors: Record<string, CursorRecord>;
  pendingPages?: Record<string, PendingPage>;
}

export interface CursorStoreOptions {
  file: string;
  logger?: Logger;
  now?: () => number;
}

export class CursorStore {
  private cursors = new Map<string, CursorRecord>();
  private pendingPages = new Map<string, PendingPage>();
  private dirty = false;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(private readonly options: CursorStoreOptions) {
    this.logger = options.logger ?? createLogger({ scope: "cursor" });
    this.now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    try {
      const data = await readJsonFile<CursorFile>(this.options.file, {
        version: 1,
        cursors: {},
      });
      for (const [key, value] of Object.entries(data.cursors ?? {})) {
        if (
          value &&
          typeof value.lastEndTime === "number" &&
          typeof value.updatedAt === "number"
        ) {
          this.cursors.set(key, value);
        }
      }
      for (const [key, value] of Object.entries(data.pendingPages ?? {})) {
        if (
          value &&
          typeof value.cursor === "string" &&
          typeof value.startTime === "number" &&
          typeof value.endTime === "number"
        ) {
          this.pendingPages.set(key, value);
        }
      }
    } catch (error) {
      this.logger.error("failed to load cursors; starting empty", {
        error: toErrorMessage(error),
      });
    }
  }

  get(chatId: string): number | undefined {
    return this.cursors.get(chatId)?.lastEndTime;
  }

  record(chatId: string): CursorRecord | undefined {
    return this.cursors.get(chatId);
  }

  set(
    chatId: string,
    lastEndTime: number,
    last?: { messageId?: string; messageTime?: number },
  ): void {
    const existing = this.cursors.get(chatId);
    this.cursors.set(chatId, {
      lastEndTime,
      updatedAt: this.now(),
      ...(last?.messageId ?? existing?.lastMessageId
        ? { lastMessageId: last?.messageId ?? existing?.lastMessageId }
        : {}),
      ...(last?.messageTime ?? existing?.lastMessageTime
        ? { lastMessageTime: last?.messageTime ?? existing?.lastMessageTime }
        : {}),
    });
    this.dirty = true;
  }

  getPendingPage(chatId: string): PendingPage | undefined {
    return this.pendingPages.get(chatId);
  }

  setPendingPage(chatId: string, page: PendingPage): void {
    this.pendingPages.set(chatId, { ...page, updatedAt: this.now() });
    this.dirty = true;
  }

  clearPendingPage(chatId: string): void {
    if (this.pendingPages.delete(chatId)) this.dirty = true;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    await writeJsonAtomic(this.options.file, {
      version: 1,
      cursors: Object.fromEntries(this.cursors),
      ...(this.pendingPages.size > 0
        ? { pendingPages: Object.fromEntries(this.pendingPages) }
        : {}),
    } satisfies CursorFile);
    this.dirty = false;
  }
}
