import { formatLocalTime, toErrorMessage } from "./util.js";
const MAX_ITEMS = 500;
const MAX_CARDS = 50;
export class AutoReplyNotifier {
    options;
    items = new Map();
    byReply = new Map();
    pending = new Set();
    progressPending = new Set();
    chatCards = new Map();
    flushTimer;
    progressTimer;
    constructor(options) {
        this.options = options;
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
            const card = this.chatCards.get(existing.chatId);
            if (card) {
                if (!card.keys.includes(key))
                    card.keys.push(key);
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
        const stored = { ...item, state: item.state ?? "sent" };
        if (!this.store(stored))
            return;
        const card = this.chatCards.get(stored.chatId);
        if (card) {
            if (!card.keys.includes(key))
                card.keys.push(key);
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
        const card = this.chatCards.get(item.chatId);
        if (card) {
            if (!card.keys.includes(input.key))
                card.keys.push(input.key);
            void this.updateCardView(card);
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
            void this.updateCardView(card);
            return;
        }
        this.removeItem(key);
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
                await this.updateCardView(card);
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
                await this.updateCardView(card);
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
        }
    }
    async updateCardView(card) {
        const items = card.keys
            .map((key) => this.items.get(key))
            .filter((item) => Boolean(item));
        if (items.length === 0)
            return;
        const view = this.buildView(items);
        if (!this.options.updateCard)
            return;
        try {
            await this.options.updateCard(card.messageId, view);
        }
        catch (error) {
            this.options.logger.warn("failed to update auto reply notice card; sending a new card", {
                messageId: card.messageId,
                error: toErrorMessage(error),
            });
            this.chatCards.delete(card.chatId);
            await this.sendNewCard(card.chatId, card.keys);
        }
    }
    async markRecalled(replyId) {
        const item = this.find(replyId);
        if (!item)
            return undefined;
        item.recalled = true;
        const card = this.chatCards.get(item.chatId);
        if (card && this.options.updateCard) {
            await this.updateCardView(card);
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
    }
    buildView(items) {
        const groups = [...new Set(items.map((item) => item.chatLabel))];
        const groupLabel = groups.length === 1 ? groups[0] : `${groups.length} 个群`;
        const showConfidence = this.options.policy.showConfidence;
        const generating = items.some((item) => (item.state ?? "sent") === "generating");
        const anySent = items.some((item) => (item.state ?? "sent") === "sent");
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
            actions: generating || !anySent
                ? []
                : [{ label: "接受", action: "auto_reply_accept", taskId: "__notice__", type: "primary" }],
        };
    }
}
//# sourceMappingURL=auto-reply-notifier.js.map