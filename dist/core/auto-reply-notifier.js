import { formatLocalTime, readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
const MAX_ITEMS = 500;
const MAX_CARDS = 50;
const DEFAULT_DISMISS_DELAY_MS = 3000;
export class AutoReplyNotifier {
    options;
    items = new Map();
    byReply = new Map();
    pending = new Set();
    progressPending = new Set();
    chatCards = new Map();
    dismissTimers = new Map();
    cardChains = new Map();
    flushTimer;
    progressTimer;
    persistChain = Promise.resolve();
    loading = false;
    constructor(options) {
        this.options = options;
    }
    async load() {
        const file = this.options.stateFile;
        if (!file)
            return;
        this.loading = true;
        try {
            const data = await readJsonFile(file, {
                version: 1,
                items: [],
                cards: [],
            });
            this.items.clear();
            this.byReply.clear();
            this.chatCards.clear();
            for (const raw of data.items ?? []) {
                if (!raw || typeof raw.replyId !== "string" || typeof raw.chatId !== "string")
                    continue;
                const item = {
                    ...raw,
                    state: raw.state === "generating"
                        ? "skipped"
                        : raw.state ?? "sent",
                    ...(raw.state === "generating"
                        ? { skipReason: raw.skipReason ?? "服务重启，已中断" }
                        : {}),
                };
                this.store(item);
            }
            for (const card of data.cards ?? []) {
                if (!card || typeof card.messageId !== "string" || typeof card.chatId !== "string")
                    continue;
                if (!Array.isArray(card.keys))
                    continue;
                this.chatCards.set(card.chatId, {
                    messageId: card.messageId,
                    chatId: card.chatId,
                    keys: card.keys.filter((key) => typeof key === "string"),
                    createdAt: Number(card.createdAt ?? Date.now()),
                });
            }
            while (this.chatCards.size > MAX_CARDS) {
                const oldest = this.chatCards.keys().next().value;
                if (!oldest)
                    break;
                this.chatCards.delete(oldest);
            }
        }
        catch (error) {
            this.options.logger.warn("failed to load auto reply notice state", {
                error: toErrorMessage(error),
            });
        }
        finally {
            this.loading = false;
        }
    }
    schedulePersist() {
        const file = this.options.stateFile;
        if (!file || this.loading)
            return;
        const state = {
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
    keyOf(item) {
        return item.key ?? item.replyId;
    }
    store(item) {
        const key = this.keyOf(item);
        if (this.items.has(key))
            return false;
        this.items.set(key, item);
        this.byReply.set(item.replyId, item);
        while (this.items.size > MAX_ITEMS) {
            const oldest = this.items.keys().next().value;
            if (!oldest)
                break;
            this.removeItem(oldest);
        }
        return true;
    }
    removeItem(key) {
        const item = this.items.get(key);
        if (!item)
            return;
        this.items.delete(key);
        if (this.byReply.get(item.replyId) === item)
            this.byReply.delete(item.replyId);
        this.pending.delete(key);
        this.progressPending.delete(key);
    }
    cancelDismiss(chatId) {
        const timer = this.dismissTimers.get(chatId);
        if (!timer)
            return;
        clearTimeout(timer);
        this.dismissTimers.delete(chatId);
    }
    cardItems(card) {
        return card.keys
            .map((key) => this.items.get(key))
            .filter((item) => Boolean(item));
    }
    hasUnresolved(items) {
        return items.some((item) => {
            const state = item.state ?? "sent";
            return state === "generating" || (state === "sent" && !item.recalled);
        });
    }
    async dismissCard(chatId, attempt = 1) {
        const card = this.chatCards.get(chatId);
        if (!card)
            return;
        if (!this.options.recallCard) {
            this.chatCards.delete(chatId);
            this.schedulePersist();
            return;
        }
        try {
            await this.options.recallCard(card.messageId);
            this.chatCards.delete(chatId);
            this.schedulePersist();
        }
        catch (error) {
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
    scheduleDismissIfResolved(chatId) {
        const card = this.chatCards.get(chatId);
        if (!card)
            return;
        const items = this.cardItems(card);
        if (this.hasUnresolved(items)) {
            this.cancelDismiss(chatId);
            return;
        }
        if (!items.some((item) => item.recalled) || !this.options.recallCard)
            return;
        if (this.dismissTimers.has(chatId))
            return;
        const delay = this.options.dismissDelayMs ?? DEFAULT_DISMISS_DELAY_MS;
        const timer = setTimeout(() => {
            this.dismissTimers.delete(chatId);
            void this.dismissCard(chatId);
        }, Math.max(0, delay));
        timer.unref?.();
        this.dismissTimers.set(chatId, timer);
    }
    forgetCardByMessageId(messageId) {
        for (const [chatId, card] of this.chatCards) {
            if (card.messageId !== messageId)
                continue;
            this.cancelDismiss(chatId);
            this.chatCards.delete(chatId);
            this.schedulePersist();
        }
    }
    enqueueCardUpdate(card) {
        const chatId = card.chatId;
        const previous = this.cardChains.get(chatId) ?? Promise.resolve();
        const next = previous
            .catch(() => undefined)
            .then(() => this.updateCardView(card));
        this.cardChains.set(chatId, next);
        void next.finally(() => {
            if (this.cardChains.get(chatId) === next)
                this.cardChains.delete(chatId);
        });
        return next;
    }
    async flushPersist() {
        await this.persistChain.catch(() => undefined);
    }
    scheduleFlush() {
        if (this.flushTimer)
            return;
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
    scheduleProgressFlush() {
        if (this.progressTimer)
            return;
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
    enqueue(item) {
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
            if (this.byReply.get(oldReplyId) === existing)
                this.byReply.delete(oldReplyId);
            this.byReply.set(existing.replyId, existing);
            this.progressPending.delete(key);
            this.pending.delete(key);
            this.cancelDismiss(existing.chatId);
            this.schedulePersist();
            const card = this.chatCards.get(existing.chatId);
            if (card) {
                if (!card.keys.includes(key))
                    card.keys.push(key);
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
        const stored = { ...item, state: item.state ?? "sent" };
        if (!this.store(stored))
            return;
        this.cancelDismiss(stored.chatId);
        this.schedulePersist();
        const card = this.chatCards.get(stored.chatId);
        if (card) {
            if (!card.keys.includes(key))
                card.keys.push(key);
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
    begin(input) {
        if (this.items.has(input.key))
            return;
        const item = {
            ...input,
            replyId: input.key,
            sentMessageId: "",
            replyText: "",
            state: "generating",
        };
        if (!this.store(item))
            return;
        this.cancelDismiss(item.chatId);
        this.schedulePersist();
        const card = this.chatCards.get(item.chatId);
        if (card) {
            if (!card.keys.includes(input.key))
                card.keys.push(input.key);
            void this.enqueueCardUpdate(card);
            return;
        }
        this.progressPending.add(input.key);
        this.scheduleProgressFlush();
    }
    cancel(key, reason) {
        const item = this.items.get(key);
        if (!item)
            return;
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
    find(replyId) {
        return this.byReply.get(replyId) ?? this.items.get(replyId);
    }
    async flush() {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
        await this.flushProgress();
        const keys = [...this.pending];
        this.pending.clear();
        if (keys.length === 0)
            return;
        const byChat = new Map();
        for (const key of keys) {
            const item = this.items.get(key);
            if (!item)
                continue;
            const list = byChat.get(item.chatId) ?? [];
            list.push(key);
            byChat.set(item.chatId, list);
        }
        for (const [chatId, list] of byChat) {
            const card = this.chatCards.get(chatId);
            if (card) {
                for (const key of list) {
                    if (!card.keys.includes(key))
                        card.keys.push(key);
                }
                await this.enqueueCardUpdate(card);
                continue;
            }
            await this.sendNewCard(chatId, list);
        }
    }
    async flushProgress() {
        if (this.progressTimer) {
            clearTimeout(this.progressTimer);
            this.progressTimer = undefined;
        }
        const keys = [...this.progressPending];
        this.progressPending.clear();
        if (keys.length === 0)
            return;
        const byChat = new Map();
        for (const key of keys) {
            const item = this.items.get(key);
            if (!item || item.state !== "generating")
                continue;
            const list = byChat.get(item.chatId) ?? [];
            list.push(key);
            byChat.set(item.chatId, list);
        }
        for (const [chatId, list] of byChat) {
            const card = this.chatCards.get(chatId);
            if (card) {
                for (const key of list) {
                    if (!card.keys.includes(key))
                        card.keys.push(key);
                }
                await this.enqueueCardUpdate(card);
                continue;
            }
            await this.sendNewCard(chatId, list);
        }
    }
    async sendNewCard(chatId, keys) {
        const items = keys
            .map((key) => this.items.get(key))
            .filter((item) => Boolean(item));
        if (items.length === 0)
            return;
        const view = this.buildView(items);
        const sent = await this.options.send(view).catch((error) => {
            this.options.logger.warn("failed to send auto reply notice card", {
                error: toErrorMessage(error),
            });
            return { ok: false };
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
                const oldest = this.chatCards.keys().next().value;
                if (!oldest)
                    break;
                this.chatCards.delete(oldest);
            }
            this.schedulePersist();
        }
    }
    async updateCardView(card) {
        if (this.chatCards.get(card.chatId) !== card)
            return;
        const items = this.cardItems(card);
        if (items.length === 0)
            return;
        this.schedulePersist();
        const view = this.buildView(items);
        if (!this.options.updateCard)
            return;
        try {
            await this.options.updateCard(card.messageId, view);
            this.scheduleDismissIfResolved(card.chatId);
        }
        catch (error) {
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
    async markRecalled(replyId) {
        const item = this.find(replyId);
        if (!item)
            return undefined;
        item.recalled = true;
        this.schedulePersist();
        const card = this.chatCards.get(item.chatId);
        if (card) {
            if (this.options.updateCard) {
                await this.enqueueCardUpdate(card);
            }
            else {
                this.scheduleDismissIfResolved(item.chatId);
            }
        }
        return item;
    }
    dispose() {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
        if (this.progressTimer) {
            clearTimeout(this.progressTimer);
            this.progressTimer = undefined;
        }
        for (const timer of this.dismissTimers.values())
            clearTimeout(timer);
        this.dismissTimers.clear();
    }
    buildView(items) {
        const groups = [...new Set(items.map((item) => item.chatLabel))];
        const groupLabel = groups.length === 1 ? groups[0] : `${groups.length} 个群`;
        const showConfidence = this.options.policy.showConfidence;
        const generating = items.some((item) => (item.state ?? "sent") === "generating");
        const activeItems = items.filter((item) => (item.state ?? "sent") === "sent" && !item.recalled);
        const anySent = activeItems.length > 0;
        const anyRecalled = items.some((item) => item.recalled);
        const sections = items.map((item) => {
            const kindLabel = item.kind === "owner" ? "代答" : "自动回复";
            const confidence = showConfidence && typeof item.confidence === "number"
                ? ` · 置信度 ${Math.round(Math.max(0, Math.min(1, item.confidence)) * 100)}%`
                : "";
            const state = item.state ?? "sent";
            const stateSuffix = state === "generating"
                ? " · 生成中…"
                : state === "skipped"
                    ? ` · 未发送${item.skipReason ? `（${item.skipReason}）` : ""}`
                    : item.recalled
                        ? " · 已撤回"
                        : "";
            const actions = state === "sent" && !item.recalled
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
            const detail = state === "generating"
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
                                type: "primary",
                            },
                        ]
                        : []),
                    {
                        label: "关闭",
                        action: "card_dismiss",
                        taskId: "__notice__",
                        type: "default",
                    },
                ],
        };
    }
}
//# sourceMappingURL=auto-reply-notifier.js.map