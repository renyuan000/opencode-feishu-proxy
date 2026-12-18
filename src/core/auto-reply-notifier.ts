import type { Logger } from "./logger.js";
import type { AutoReplyNotifyPolicy } from "./auto-reply.js";
import type { NotificationAction, NotificationView } from "./types.js";
import { formatLocalTime, toErrorMessage } from "./util.js";

export interface AutoReplyNoticeItem {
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
}

export interface AutoReplyNotifierOptions {
  logger: Logger;
  policy: AutoReplyNotifyPolicy;
  send(view: NotificationView): Promise<{ ok: boolean; messageId?: string }>;
  updateCard?(messageId: string, view: NotificationView): Promise<void>;
}

interface CardState {
  replyIds: string[];
  items: Map<string, AutoReplyNoticeItem>;
}

export class AutoReplyNotifier {
  private pending: AutoReplyNoticeItem[] = [];
  private timer?: NodeJS.Timeout;
  private readonly itemsByReply = new Map<string, AutoReplyNoticeItem>();
  private readonly cards = new Map<string, CardState>();

  constructor(private readonly options: AutoReplyNotifierOptions) {}

  enqueue(item: AutoReplyNoticeItem): void {
    if (this.itemsByReply.has(item.replyId)) return;
    this.itemsByReply.set(item.replyId, item);
    while (this.itemsByReply.size > 500) {
      const oldest = this.itemsByReply.keys().next().value as string | undefined;
      if (!oldest) break;
      this.itemsByReply.delete(oldest);
    }
    this.pending.push(item);
    if (this.options.policy.maxItems > 0 && this.pending.length >= this.options.policy.maxItems) {
      void this.flush();
      return;
    }
    if (this.options.policy.batchMs <= 0) {
      void this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, this.options.policy.batchMs);
      this.timer.unref?.();
    }
  }

  find(replyId: string): AutoReplyNoticeItem | undefined {
    return this.itemsByReply.get(replyId);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const items = this.pending.splice(0);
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
        items: items.map((item) => item.replyId),
      });
      return;
    }
    if (sent.messageId) {
      this.cards.set(sent.messageId, {
        replyIds: items.map((item) => item.replyId),
        items: new Map(items.map((item) => [item.replyId, item])),
      });
      while (this.cards.size > 50) {
        const oldest = this.cards.keys().next().value as string | undefined;
        if (!oldest) break;
        this.cards.delete(oldest);
      }
    }
  }

  async markRecalled(replyId: string): Promise<AutoReplyNoticeItem | undefined> {
    const item = this.itemsByReply.get(replyId);
    if (!item) return undefined;
    item.recalled = true;
    const card = [...this.cards.entries()].find(([, state]) => state.items.has(replyId));
    if (!card || !this.options.updateCard) return item;
    const [messageId, state] = card;
    const view = this.buildView([...state.items.values()]);
    try {
      await this.options.updateCard(messageId, view);
    } catch (error) {
      this.options.logger.warn("failed to update auto reply notice card", {
        messageId,
        error: toErrorMessage(error),
      });
    }
    return item;
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private buildView(items: AutoReplyNoticeItem[]): NotificationView {
    const groups = [...new Set(items.map((item) => item.chatLabel))];
    const groupLabel = groups.length === 1 ? groups[0] : `${groups.length} 个群`;
    const showConfidence = this.options.policy.showConfidence;
    const sections = items.map((item) => {
      const kindLabel = item.kind === "owner" ? "代答" : "自动回复";
      const confidence =
        showConfidence && typeof item.confidence === "number"
          ? ` · 置信度 ${Math.round(Math.max(0, Math.min(1, item.confidence)) * 100)}%`
          : "";
      const actions: NotificationAction[] = item.recalled
        ? []
        : [
            {
              label: "撤回",
              action: "auto_reply_recall",
              taskId: item.taskId ?? "__notice__",
              replyId: item.replyId,
              type: "danger",
            },
          ];
      return {
        title: item.senderLabel,
        meta: `[${item.chatLabel}] ${formatLocalTime(item.sourceAt ?? Date.now())} · ${kindLabel}${confidence}${item.recalled ? " · 已撤回" : ""}`,
        quote: item.sourceText,
        detail: `回复：${item.replyText}`,
        ...(item.sourceLink
          ? { link: { label: "查看原消息", url: item.sourceLink } }
          : {}),
        ...(actions.length > 0 ? { actions } : {}),
      };
    });
    return {
      title: `机器人已自动回复 · ${groupLabel}`,
      headerMeta: { right: `${items.length} 条` },
      sections,
      footer: "确认无误点「接受」；不合适点「撤回」会直接从群里撤回。",
      actions: [{ label: "接受", action: "auto_reply_accept", taskId: "__notice__", type: "primary" }],
    };
  }
}
