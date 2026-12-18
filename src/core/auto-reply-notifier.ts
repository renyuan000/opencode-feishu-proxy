import type { Logger } from "./logger.js";
import type { AutoReplyNotifyPolicy } from "./auto-reply.js";
import type { NotificationAction, NotificationView } from "./types.js";
import { formatLocalTime, readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";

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
  recallCard?(messageId: string): Promise<void>;
  stateFile?: string;
  dismissDelayMs?: number;
}

interface CardState {
  messageId: string;
  chatId: string;
  keys: string[];
  createdAt: number;
}

interface NotifierStateFile {
  version: 1;
  items: AutoReplyNoticeItem[];
  cards: CardState[];
}

const MAX_ITEMS = 500;
const MAX_CARDS = 50;
const DEFAULT_DISMISS_DELAY_MS = 3000;

export class AutoReplyNotifier {
  private readonly items = new Map<string, AutoReplyNoticeItem>();
  private readonly byReply = new Map<string, AutoReplyNoticeItem>();
  private readonly pending = new Set<string>();
  private readonly progressPending = new Set<string>();
  private readonly chatCards = new Map<string, CardState>();
  private readonly dismissTimers = new Map<string, NodeJS.Timeout>();
  private readonly cardChains = new Map<string, Promise<void>>();
  private flushTimer?: NodeJS.Timeout;
  private progressTimer?: NodeJS.Timeout;
  private persistChain: Promise<void> = Promise.resolve();
  private loading = false;

  constructor(private readonly options: AutoReplyNotifierOptions) {}

  async load(): Promise<void> {
    const file = this.options.stateFile;
    if (!file) return;
    this.loading = true;
    try {
      const data = await readJsonFile<NotifierStateFile>(file, {
        version: 1,
        items: [],
        cards: [],
      });
      this.items.clear();
      this.byReply.clear();
      this.chatCards.clear();
      for (const raw of data.items ?? []) {
        if (!raw || typeof raw.replyId !== "string" || typeof raw.chatId !== "string") continue;
        const item: AutoReplyNoticeItem = {
          ...raw,
          state:
            raw.state === "generating"
              ? "skipped"
              : raw.state ?? "sent",
          ...(raw.state === "generating"
            ? { skipReason: raw.skipReason ?? "服务重启，已中断" }
            : {}),
        };
        this.store(item);
      }
      for (const card of data.cards ?? []) {
        if (!card || typeof card.messageId !== "string" || typeof card.chatId !== "string") continue;
        if (!Array.isArray(card.keys)) continue;
        this.chatCards.set(card.chatId, {
          messageId: card.messageId,
          chatId: card.chatId,
          keys: card.keys.filter((key): key is string => typeof key === "string"),
          createdAt: Number(card.createdAt ?? Date.now()),
        });
      }
      while (this.chatCards.size > MAX_CARDS) {
        const oldest = this.chatCards.keys().next().value as string | undefined;
        if (!oldest) break;
        this.chatCards.delete(oldest);
      }
    } catch (error) {
      this.options.logger.warn("failed to load auto reply notice state", {
        error: toErrorMessage(error),
      });
    } finally {
      this.loading = false;
    }
  }

  private schedulePersist(): void {
    const file = this.options.stateFile;
    if (!file || this.loading) return;
    const state: NotifierStateFile = {
      version: 1,
      items: [...this.items.values()],
      cards: [...this.chatCards.values()],
    };
    this.persistChain = this.persistChain
      .catch(() => undefined)
      .then(async () => {
        await writeJsonAtomic(file, state);
      })
      .catch((error) => {
        this.options.logger.warn("failed to persist auto reply notice state", {
          error: toErrorMessage(error),
        });
      });
  }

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

  private cancelDismiss(chatId: string): void {
    const timer = this.dismissTimers.get(chatId);
    if (!timer) return;
    clearTimeout(timer);
    this.dismissTimers.delete(chatId);
  }

  private cardItems(card: CardState): AutoReplyNoticeItem[] {
    return card.keys
      .map((key) => this.items.get(key))
      .filter((item): item is AutoReplyNoticeItem => Boolean(item));
  }

  private hasUnresolved(items: AutoReplyNoticeItem[]): boolean {
    return items.some((item) => {
      const state = item.state ?? "sent";
      return state === "generating" || (state === "sent" && !item.recalled);
    });
  }

  private async dismissCard(chatId: string, attempt = 1): Promise<void> {
    const card = this.chatCards.get(chatId);
    if (!card) return;
    if (!this.options.recallCard) {
      this.chatCards.delete(chatId);
      this.schedulePersist();
      return;
    }
    try {
      await this.options.recallCard(card.messageId);
      this.chatCards.delete(chatId);
      this.schedulePersist();
    } catch (error) {
      this.options.logger.warn("failed to recall resolved auto reply notice card", {
        messageId: card.messageId,
        attempt,
        error: toErrorMessage(error),
      });
      if (attempt >= 3) {
        this.chatCards.delete(chatId);
        this.schedulePersist();
        return;
      }
      const delay = Math.max(50, (this.options.dismissDelayMs ?? DEFAULT_DISMISS_DELAY_MS) * attempt);
      const timer = setTimeout(() => {
        this.dismissTimers.delete(chatId);
        void this.dismissCard(chatId, attempt + 1);
      }, delay);
      timer.unref?.();
      this.dismissTimers.set(chatId, timer);
    }
  }

  private scheduleDismissIfResolved(chatId: string): void {
    const card = this.chatCards.get(chatId);
    if (!card) return;
    const items = this.cardItems(card);
    if (this.hasUnresolved(items)) {
      this.cancelDismiss(chatId);
      return;
    }
    if (!items.some((item) => item.recalled) || !this.options.recallCard) return;
    if (this.dismissTimers.has(chatId)) return;
    const delay = this.options.dismissDelayMs ?? DEFAULT_DISMISS_DELAY_MS;
    const timer = setTimeout(() => {
      this.dismissTimers.delete(chatId);
      void this.dismissCard(chatId);
    }, Math.max(0, delay));
    timer.unref?.();
    this.dismissTimers.set(chatId, timer);
  }

  forgetCardByMessageId(messageId: string): void {
    for (const [chatId, card] of this.chatCards) {
      if (card.messageId !== messageId) continue;
      this.cancelDismiss(chatId);
      this.chatCards.delete(chatId);
      this.schedulePersist();
    }
  }

  private enqueueCardUpdate(card: CardState): Promise<void> {
    const chatId = card.chatId;
    const previous = this.cardChains.get(chatId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.updateCardView(card));
    this.cardChains.set(chatId, next);
    void next.finally(() => {
      if (this.cardChains.get(chatId) === next) this.cardChains.delete(chatId);
    });
    return next;
  }

  async flushPersist(): Promise<void> {
    await this.persistChain.catch(() => undefined);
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
      this.cancelDismiss(existing.chatId);
      this.schedulePersist();
      const card = this.chatCards.get(existing.chatId);
      if (card) {
        if (!card.keys.includes(key)) card.keys.push(key);
        void this.enqueueCardUpdate(card);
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
    this.cancelDismiss(stored.chatId);
    this.schedulePersist();
    const card = this.chatCards.get(stored.chatId);
    if (card) {
      if (!card.keys.includes(key)) card.keys.push(key);
      void this.enqueueCardUpdate(card);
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
    this.cancelDismiss(item.chatId);
    this.schedulePersist();
    const card = this.chatCards.get(item.chatId);
    if (card) {
      if (!card.keys.includes(input.key)) card.keys.push(input.key);
      void this.enqueueCardUpdate(card);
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
      this.schedulePersist();
      void this.enqueueCardUpdate(card);
      return;
    }
    this.removeItem(key);
    this.schedulePersist();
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
        await this.enqueueCardUpdate(card);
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
        await this.enqueueCardUpdate(card);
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
      this.schedulePersist();
    }
  }

  private async updateCardView(card: CardState): Promise<void> {
    if (this.chatCards.get(card.chatId) !== card) return;
    const items = this.cardItems(card);
    if (items.length === 0) return;
    this.schedulePersist();
    const view = this.buildView(items);
    if (!this.options.updateCard) return;
    try {
      await this.options.updateCard(card.messageId, view);
      this.scheduleDismissIfResolved(card.chatId);
    } catch (error) {
      const resolved = !this.hasUnresolved(items);
      this.options.logger.warn("failed to update auto reply notice card", {
        messageId: card.messageId,
        resolved,
        error: toErrorMessage(error),
      });
      this.chatCards.delete(card.chatId);
      this.schedulePersist();
      if (resolved && this.options.recallCard) {
        await this.options.recallCard(card.messageId).catch(() => undefined);
        return;
      }
      await this.sendNewCard(card.chatId, card.keys);
    }
  }

  async markRecalled(replyId: string): Promise<AutoReplyNoticeItem | undefined> {
    const item = this.find(replyId);
    if (!item) return undefined;
    item.recalled = true;
    this.schedulePersist();
    const card = this.chatCards.get(item.chatId);
    if (card) {
      if (this.options.updateCard) {
        await this.enqueueCardUpdate(card);
      } else {
        this.scheduleDismissIfResolved(item.chatId);
      }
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
    for (const timer of this.dismissTimers.values()) clearTimeout(timer);
    this.dismissTimers.clear();
  }

  private buildView(items: AutoReplyNoticeItem[]): NotificationView {
    const groups = [...new Set(items.map((item) => item.chatLabel))];
    const groupLabel = groups.length === 1 ? groups[0] : `${groups.length} 个群`;
    const showConfidence = this.options.policy.showConfidence;
    const generating = items.some((item) => (item.state ?? "sent") === "generating");
    const activeItems = items.filter(
      (item) => (item.state ?? "sent") === "sent" && !item.recalled,
    );
    const anySent = activeItems.length > 0;
    const anyRecalled = items.some((item) => item.recalled);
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
      noticeType: "auto_reply",
      title: generating
        ? `机器人正在回复 · ${groupLabel}`
        : anySent
          ? `机器人已自动回复 · ${groupLabel}`
          : anyRecalled
            ? `机器人已撤回回复 · ${groupLabel}`
            : `机器人未发送 · ${groupLabel}`,
      headerMeta: {
        right: generating
          ? "生成中"
          : anySent
            ? `${activeItems.length} 条`
            : anyRecalled
              ? "已撤回"
              : "未发送",
      },
      sections,
      footer: generating
        ? "生成完成后会原地更新这张卡片；点击「撤回」会直接从群里撤回。"
        : anySent
          ? "确认无误点「接受」；不合适点「撤回」会直接从群里撤回。"
          : anyRecalled
            ? "回复已撤回；卡片即将自动关闭。"
            : "本轮没有回复发送到群里；需要时请自行回复。",
      actions: generating
        ? []
        : [
            ...(anySent
              ? [
                  {
                    label: "接受",
                    action: "auto_reply_accept",
                    taskId: "__notice__",
                    type: "primary" as const,
                  },
                ]
              : []),
            {
              label: "关闭",
              action: "card_dismiss",
              taskId: "__notice__",
              type: "default" as const,
            },
          ],
    };
  }
}
