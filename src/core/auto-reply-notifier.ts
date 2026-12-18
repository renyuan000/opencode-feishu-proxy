import type { Logger } from "./logger.js";
import type { AutoReplyNotifyPolicy } from "./auto-reply.js";
import type { NotificationAction, NotificationView } from "./types.js";
import { formatLocalTime, toErrorMessage } from "./util.js";

export interface AutoReplyNoticeItem {
  key?: string;
  replyId: string;
  sentMessageId: string;
  taskId?: string;
  chatId: string;
  chatLabel: string;
  senderLabel: string;
  sourceText: string;
  replyText: string;
  kind: "owner" | "bot" | "auto";
  confidence?: number;
  sourceAt?: number;
  sourceLink?: string;
  recalled?: boolean;
  state?: "generating" | "sent" | "skipped";
  skipReason?: string;
}

export interface AutoReplyNotifierOptions {
  logger: Logger;
  policy: AutoReplyNotifyPolicy;
  send(view: NotificationView): Promise<{ ok: boolean; messageId?: string }>;
  updateCard?(messageId: string, view: NotificationView): Promise<void>;
}

interface CardState {
  messageId: string;
  chatId: string;
  keys: string[];
  createdAt: number;
}

const MAX_ITEMS = 500;
const MAX_CARDS = 50;

export class AutoReplyNotifier {
  private readonly items = new Map<string, AutoReplyNoticeItem>();
  private readonly byReply = new Map<string, AutoReplyNoticeItem>();
  private readonly pending = new Set<string>();
  private readonly progressPending = new Set<string>();
  private readonly chatCards = new Map<string, CardState>();
  private flushTimer?: NodeJS.Timeout;
  private progressTimer?: NodeJS.Timeout;

  constructor(private readonly options: AutoReplyNotifierOptions) {}

  private keyOf(item: AutoReplyNoticeItem): string {
    return item.key ?? item.replyId;
  }

  private store(item: AutoReplyNoticeItem): boolean {
    const key = this.keyOf(item);
    if (this.items.has(key)) return false;
    this.items.set(key, item);
    this.byReply.set(item.replyId, item);
    while (this.items.size > MAX_ITEMS) {
      const oldest = this.items.keys().next().value as string | undefined;
      if (!oldest) break;
      this.removeItem(oldest);
    }
    return true;
  }

  private removeItem(key: string): void {
    const item = this.items.get(key);
    if (!item) return;
    this.items.delete(key);
    if (this.byReply.get(item.replyId) === item) this.byReply.delete(item.replyId);
    this.pending.delete(key);
    this.progressPending.delete(key);
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    const delay = this.options.policy.batchMs;
    if (delay <= 0) {
      void this.flush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delay);
    this.flushTimer.unref?.();
  }

  private scheduleProgressFlush(): void {
    if (this.progressTimer) return;
    const delay = this.options.policy.progressMs ?? 1500;
    if (delay <= 0) {
      void this.flushProgress();
      return;
    }
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      void this.flushProgress();
    }, delay);
    this.progressTimer.unref?.();
  }

  enqueue(item: AutoReplyNoticeItem): void {
    const key = this.keyOf(item);
    const existing = this.items.get(key);
    if (existing) {
      const oldReplyId = existing.replyId;
      existing.state = "sent";
      existing.replyId = item.replyId || existing.replyId;
      existing.sentMessageId = item.sentMessageId || existing.sentMessageId;
      existing.replyText = item.replyText || existing.replyText;
      existing.taskId = item.taskId ?? existing.taskId;
      existing.confidence = item.confidence ?? existing.confidence;
      existing.sourceText = item.sourceText || existing.sourceText;
      existing.senderLabel = item.senderLabel || existing.senderLabel;
      existing.chatLabel = item.chatLabel || existing.chatLabel;
      existing.sourceLink = item.sourceLink ?? existing.sourceLink;
      existing.sourceAt = item.sourceAt ?? existing.sourceAt;
      delete existing.skipReason;
      if (this.byReply.get(oldReplyId) === existing) this.byReply.delete(oldReplyId);
      this.byReply.set(existing.replyId, existing);
      this.progressPending.delete(key);
      this.pending.delete(key);
      const card = this.chatCards.get(existing.chatId);
      if (card) {
        if (!card.keys.includes(key)) card.keys.push(key);
        void this.updateCardView(card);
        return;
      }
      this.pending.add(key);
      if (this.options.policy.maxItems > 0 && this.pending.size >= this.options.policy.maxItems) {
        void this.flush();
        return;
      }
      this.scheduleFlush();
      return;
    }
    const stored: AutoReplyNoticeItem = { ...item, state: item.state ?? "sent" };
    if (!this.store(stored)) return;
    const card = this.chatCards.get(stored.chatId);
    if (card) {
      if (!card.keys.includes(key)) card.keys.push(key);
      void this.updateCardView(card);
      return;
    }
    this.pending.add(key);
    if (this.options.policy.maxItems > 0 && this.pending.size >= this.options.policy.maxItems) {
      void this.flush();
      return;
    }
    this.scheduleFlush();
  }

  begin(input: Omit<AutoReplyNoticeItem, "replyId" | "sentMessageId" | "replyText" | "state"> & { key: string }): void {
    if (this.items.has(input.key)) return;
    const item: AutoReplyNoticeItem = {
      ...input,
      replyId: input.key,
      sentMessageId: "",
      replyText: "",
      state: "generating",
    };
    if (!this.store(item)) return;
    const card = this.chatCards.get(item.chatId);
    if (card) {
      if (!card.keys.includes(input.key)) card.keys.push(input.key);
      void this.updateCardView(card);
      return;
    }
    this.progressPending.add(input.key);
    this.scheduleProgressFlush();
  }

  cancel(key: string, reason?: string): void {
    const item = this.items.get(key);
    if (!item) return;
    this.progressPending.delete(key);
    this.pending.delete(key);
    const card = this.chatCards.get(item.chatId);
    if (card && card.keys.includes(key)) {
      item.state = "skipped";
      item.skipReason = reason;
      void this.updateCardView(card);
      return;
    }
    this.removeItem(key);
  }

  find(replyId: string): AutoReplyNoticeItem | undefined {
    return this.byReply.get(replyId) ?? this.items.get(replyId);
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    await this.flushProgress();
    const keys = [...this.pending];
    this.pending.clear();
    if (keys.length === 0) return;
    const byChat = new Map<string, string[]>();
    for (const key of keys) {
      const item = this.items.get(key);
      if (!item) continue;
      const list = byChat.get(item.chatId) ?? [];
      list.push(key);
      byChat.set(item.chatId, list);
    }
    for (const [chatId, list] of byChat) {
      const card = this.chatCards.get(chatId);
      if (card) {
        for (const key of list) {
          if (!card.keys.includes(key)) card.keys.push(key);
        }
        await this.updateCardView(card);
        continue;
      }
      await this.sendNewCard(chatId, list);
    }
  }

  private async flushProgress(): Promise<void> {
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
    const keys = [...this.progressPending];
    this.progressPending.clear();
    if (keys.length === 0) return;
    const byChat = new Map<string, string[]>();
    for (const key of keys) {
      const item = this.items.get(key);
      if (!item || item.state !== "generating") continue;
      const list = byChat.get(item.chatId) ?? [];
      list.push(key);
      byChat.set(item.chatId, list);
    }
    for (const [chatId, list] of byChat) {
      const card = this.chatCards.get(chatId);
      if (card) {
        for (const key of list) {
          if (!card.keys.includes(key)) card.keys.push(key);
        }
        await this.updateCardView(card);
        continue;
      }
      await this.sendNewCard(chatId, list);
    }
  }

  private async sendNewCard(chatId: string, keys: string[]): Promise<void> {
    const items = keys
      .map((key) => this.items.get(key))
      .filter((item): item is AutoReplyNoticeItem => Boolean(item));
    if (items.length === 0) return;
    const view = this.buildView(items);
    const sent = await this.options.send(view).catch((error) => {
      this.options.logger.warn("failed to send auto reply notice card", {
        error: toErrorMessage(error),
      });
      return { ok: false } as { ok: boolean; messageId?: string };
    });
    if (!sent.ok) {
      this.options.logger.warn("auto reply notice card not delivered", {
        items: items.map((item) => this.keyOf(item)),
      });
      return;
    }
    if (sent.messageId) {
      this.chatCards.set(chatId, {
        messageId: sent.messageId,
        chatId,
        keys: [...keys],
        createdAt: Date.now(),
      });
      while (this.chatCards.size > MAX_CARDS) {
        const oldest = this.chatCards.keys().next().value as string | undefined;
        if (!oldest) break;
        this.chatCards.delete(oldest);
      }
    }
  }

  private async updateCardView(card: CardState): Promise<void> {
    const items = card.keys
      .map((key) => this.items.get(key))
      .filter((item): item is AutoReplyNoticeItem => Boolean(item));
    if (items.length === 0) return;
    const view = this.buildView(items);
    if (!this.options.updateCard) return;
    try {
      await this.options.updateCard(card.messageId, view);
    } catch (error) {
      this.options.logger.warn("failed to update auto reply notice card; sending a new card", {
        messageId: card.messageId,
        error: toErrorMessage(error),
      });
      this.chatCards.delete(card.chatId);
      await this.sendNewCard(card.chatId, card.keys);
    }
  }

  async markRecalled(replyId: string): Promise<AutoReplyNoticeItem | undefined> {
    const item = this.find(replyId);
    if (!item) return undefined;
    item.recalled = true;
    const card = this.chatCards.get(item.chatId);
    if (card && this.options.updateCard) {
      await this.updateCardView(card);
    }
    return item;
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = undefined;
    }
  }

  private buildView(items: AutoReplyNoticeItem[]): NotificationView {
    const groups = [...new Set(items.map((item) => item.chatLabel))];
    const groupLabel = groups.length === 1 ? groups[0] : `${groups.length} 个群`;
    const showConfidence = this.options.policy.showConfidence;
    const generating = items.some((item) => (item.state ?? "sent") === "generating");
    const anySent = items.some((item) => (item.state ?? "sent") === "sent");
    const sections = items.map((item) => {
      const kindLabel = item.kind === "owner" ? "代答" : "自动回复";
      const confidence =
        showConfidence && typeof item.confidence === "number"
          ? ` · 置信度 ${Math.round(Math.max(0, Math.min(1, item.confidence)) * 100)}%`
          : "";
      const state = item.state ?? "sent";
      const stateSuffix =
        state === "generating"
          ? " · 生成中…"
          : state === "skipped"
            ? ` · 未发送${item.skipReason ? `（${item.skipReason}）` : ""}`
            : item.recalled
              ? " · 已撤回"
              : "";
      const actions: NotificationAction[] =
        state === "sent" && !item.recalled
          ? [
              {
                label: "撤回",
                action: "auto_reply_recall",
                taskId: item.taskId ?? "__notice__",
                replyId: item.replyId,
                type: "danger",
              },
            ]
          : [];
      const detail =
        state === "generating"
          ? "正在生成代答内容…"
          : state === "skipped"
            ? `未发送：${item.skipReason ?? "已跳过"}`
            : `回复：${item.replyText}`;
      return {
        title: item.senderLabel,
        meta: `[${item.chatLabel}] ${formatLocalTime(item.sourceAt ?? Date.now())} · ${kindLabel}${confidence}${stateSuffix}`,
        quote: item.sourceText,
        detail,
        ...(item.sourceLink
          ? { link: { label: "查看原消息", url: item.sourceLink } }
          : {}),
        ...(actions.length > 0 ? { actions } : {}),
      };
    });
    return {
      title: generating
        ? `机器人正在回复 · ${groupLabel}`
        : anySent
          ? `机器人已自动回复 · ${groupLabel}`
          : `机器人未发送 · ${groupLabel}`,
      headerMeta: {
        right: generating ? "生成中" : anySent ? `${items.length} 条` : "未发送",
      },
      sections,
      footer: generating
        ? "生成完成后会原地更新这张卡片；点击「撤回」会直接从群里撤回。"
        : anySent
          ? "确认无误点「接受」；不合适点「撤回」会直接从群里撤回。"
          : "本轮没有回复发送到群里；需要时请自行回复。",
      actions:
        generating || !anySent
          ? []
          : [{ label: "接受", action: "auto_reply_accept", taskId: "__notice__", type: "primary" }],
    };
  }
}
