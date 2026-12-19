import type { IncomingMessage } from "./types.js";
import type { PlatformAdapter } from "./ports.js";
import type { CursorStore } from "./cursor.js";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";

export interface PollingOptions {
  enabled: boolean;
  platform: PlatformAdapter;
  cursors: CursorStore;
  groups: Array<{ chatId: string; name?: string; enabled: boolean }>;
  intervalMs: number;
  overlapMs: number;
  lookbackMs: number;
  pageSize: number;
  maxPages: number;
  maxMessagesPerRun: number;
  onBatch(messages: IncomingMessage[]): Promise<void>;
  logger?: Logger;
}

export class PollingService {
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly logger: Logger;
  private readonly enabledGroups: Array<{ chatId: string; name?: string }>;
  private readonly pendingPages = new Map<
    string,
    { cursor: string; startTime: number; endTime: number }
  >();

  private getPendingPage(chatId: string): { cursor: string; startTime: number; endTime: number } | undefined {
    const stored = this.options.cursors.getPendingPage?.(chatId);
    if (stored) return { cursor: stored.cursor, startTime: stored.startTime, endTime: stored.endTime };
    return this.pendingPages.get(chatId);
  }

  private async setPendingPage(
    chatId: string,
    page: { cursor: string; startTime: number; endTime: number },
  ): Promise<void> {
    this.pendingPages.set(chatId, page);
    this.options.cursors.setPendingPage?.(chatId, page);
    await this.options.cursors.flush();
  }

  private async clearPendingPage(chatId: string): Promise<void> {
    this.pendingPages.delete(chatId);
    this.options.cursors.clearPendingPage?.(chatId);
    await this.options.cursors.flush();
  }

  constructor(private readonly options: PollingOptions) {
    this.logger = options.logger ?? createLogger({ scope: "poller" });
    this.enabledGroups = options.groups
      .filter((group) => group.enabled)
      .map((group) => ({ chatId: group.chatId, ...(group.name ? { name: group.name } : {}) }));
  }

  start(): void {
    if (this.timer) return;
    if (!this.options.enabled) {
      this.logger.info("polling disabled by config");
      return;
    }
    if (!this.options.platform.capabilities().groupHistory) {
      this.logger.warn("platform has no groupHistory capability; polling disabled");
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.logger.warn("polling tick skipped: previous tick still running");
      return;
    }
    this.running = true;
    try {
      for (const group of this.enabledGroups) {
        await this.pollGroup(group.chatId, group.name);
      }
    } finally {
      this.running = false;
    }
  }

  private async pollGroup(chatId: string, name?: string): Promise<void> {
    const pending = this.getPendingPage(chatId);
    const endTime = pending?.endTime ?? Date.now();
    const cursor = pending ? undefined : this.options.cursors.get(chatId);
    const startTime = pending
      ? pending.startTime
      : cursor !== undefined
        ? Math.max(0, cursor - this.options.overlapMs)
        : endTime - this.options.lookbackMs;
    if (startTime >= endTime) return;
    try {
      const result = await this.options.platform.listMessages({
        chatId,
        startTime,
        endTime,
        pageSize: this.options.pageSize,
        ...(pending ? { cursor: pending.cursor } : {}),
        maxPages: this.options.maxPages,
        maxMessages: this.options.maxMessagesPerRun,
      });
      if (result.messages.length > 0) {
        await this.options.onBatch(result.messages);
      }
      if (result.nextCursor && !(pending && result.messages.length === 0 && pending.cursor === result.nextCursor)) {
        await this.setPendingPage(chatId, {
          cursor: result.nextCursor,
          startTime,
          endTime,
        });
        this.logger.info("poll page truncated; continuing pagination next tick", {
          chatId,
          name,
          messages: result.messages.length,
          nextCursor: result.nextCursor,
          windowMs: endTime - startTime,
        });
        return;
      }
      await this.clearPendingPage(chatId);
      const last = result.messages.reduce<IncomingMessage | undefined>(
        (latest, message) =>
          !latest || message.createdAt >= latest.createdAt ? message : latest,
        undefined,
      );
      this.options.cursors.set(chatId, endTime, {
        ...(last ? { messageId: last.messageId, messageTime: last.createdAt } : {}),
      });
      await this.options.cursors.flush();
      if (result.messages.length > 0) {
        this.logger.info("poll completed", {
          chatId,
          name,
          messages: result.messages.length,
          lastMessageId: last?.messageId,
          lastMessageTime: last?.createdAt,
          windowMs: endTime - startTime,
        });
      } else {
        this.logger.debug("poll idle", { chatId, name, windowMs: endTime - startTime });
      }
    } catch (error) {
      const data = (error as { response?: { data?: { code?: number; msg?: string } } })
        .response?.data;
      this.logger.error("poll failed; cursor not advanced", {
        chatId,
        name,
        ...(data?.code !== undefined ? { code: data.code } : {}),
        ...(data?.msg ? { detail: data.msg } : {}),
        error: toErrorMessage(error),
      });
    }
  }
}
