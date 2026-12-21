import { readJsonFile, sha256, stableUuid, toErrorMessage, writeJsonAtomic } from "./util.js";
const VIEW_TTL_MS = 14 * 24 * 3600_000;
const MAX_VIEWS = 300;
export class NotificationService {
    options;
    views = new Map();
    persistChain = Promise.resolve();
    constructor(options) {
        this.options = options;
    }
    async loadViews() {
        if (!this.options.viewsFile)
            return;
        try {
            const data = await readJsonFile(this.options.viewsFile, {
                version: 1,
                views: {},
            });
            const cutoff = Date.now() - VIEW_TTL_MS;
            const entries = Object.entries(data.views ?? {})
                .filter(([, entry]) => entry?.view && Number(entry.savedAt ?? 0) >= cutoff)
                .sort((a, b) => Number(a[1].savedAt ?? 0) - Number(b[1].savedAt ?? 0))
                .slice(-MAX_VIEWS);
            for (const [messageId, entry] of entries)
                this.views.set(messageId, entry.view);
        }
        catch (error) {
            this.options.logger.warn("failed to load notification views", {
                error: toErrorMessage(error),
            });
        }
    }
    getNotificationView(messageId) {
        return this.views.get(messageId);
    }
    listNotificationViews() {
        return [...this.views.entries()].map(([messageId, view]) => ({ messageId, view }));
    }
    removeNotificationView(messageId) {
        if (!this.views.delete(messageId))
            return;
        this.persistViews();
    }
    setNotificationView(messageId, view) {
        this.views.set(messageId, view);
        while (this.views.size > MAX_VIEWS) {
            const oldest = this.views.keys().next().value;
            if (!oldest)
                break;
            this.views.delete(oldest);
        }
        this.persistViews();
    }
    persistViews() {
        const file = this.options.viewsFile;
        if (!file)
            return;
        const views = {};
        const now = Date.now();
        for (const [messageId, view] of this.views) {
            views[messageId] = { view, savedAt: now };
        }
        this.persistChain = this.persistChain
            .catch(() => undefined)
            .then(async () => {
            await writeJsonAtomic(file, { version: 1, views });
        })
            .catch((error) => {
            this.options.logger.warn("failed to persist notification views", {
                error: toErrorMessage(error),
            });
        });
    }
    async sendToOwner(text, sourceMessageId) {
        const openId = this.options.ownerOpenId();
        if (!openId)
            return false;
        try {
            await this.options.sendLimiter.take();
            const result = await this.options.platform.send({ kind: "user", userId: openId }, {
                kind: "text",
                text,
                uuid: stableUuid("owner", openId, sha256(text).slice(0, 16)),
            });
            if (sourceMessageId) {
                try {
                    await this.options.sentReplies.add({
                        platform: "feishu",
                        chatId: `user:${openId}`,
                        senderLabel: "机器人",
                        sourceMessageId,
                        sentMessageId: result.messageId,
                        text,
                        sourceText: "",
                        sentAt: Date.now(),
                    });
                }
                catch (error) {
                    this.options.logger.warn("failed to record owner message", {
                        error: toErrorMessage(error),
                    });
                }
            }
            return true;
        }
        catch (error) {
            this.options.logger.error("failed to send to owner", {
                error: toErrorMessage(error),
            });
            return false;
        }
    }
    async sendOwnerReply(message, text, replyToMessageId) {
        return (await this.sendOwnerReplyResult(message, text, replyToMessageId)).ok;
    }
    async sendOwnerReplyResult(message, text, replyToMessageId) {
        const openId = this.options.ownerOpenId();
        if (!openId)
            return { ok: false };
        try {
            const previous = this.options.sentReplies.latestBySource?.(message.messageId);
            await this.options.sendLimiter.take();
            const result = await this.options.platform.reply({ chatId: message.chat.id, messageId: replyToMessageId ?? message.messageId }, { kind: "text", text, uuid: stableUuid("owner-reply", message.messageId, sha256(text).slice(0, 16)) });
            this.options.archiveOutbound?.(message, {
                text,
                sentMessageId: result.messageId,
                replyToMessageId: replyToMessageId ?? message.messageId,
                sourceMessageId: message.messageId,
                ...(previous ? { replacesMessageId: previous.sentMessageId } : {}),
            });
            try {
                await this.options.sentReplies.add({
                    platform: message.platform,
                    chatId: `user:${openId}`,
                    senderLabel: "机器人",
                    sourceMessageId: message.messageId,
                    sentMessageId: result.messageId,
                    text,
                    sourceText: message.text,
                    sentAt: Date.now(),
                });
            }
            catch (error) {
                this.options.logger.warn("failed to record owner reply", {
                    error: toErrorMessage(error),
                });
            }
            return { ok: true, messageId: result.messageId };
        }
        catch (error) {
            this.options.logger.warn("failed to reply to owner thread", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
            return { ok: await this.sendToOwner(text, message.messageId) };
        }
    }
    async sendOwnerNotification(view) {
        return (await this.sendOwnerNotificationResult(view)).ok;
    }
    async sendOwnerNotificationResult(view) {
        const openId = this.options.ownerOpenId();
        if (!openId)
            return { ok: false };
        const rendered = this.options.platform.renderNotification?.(view);
        const headerMeta = [view.headerMeta?.left, view.headerMeta?.right]
            .filter((value) => Boolean(value))
            .join(" · ");
        const fallback = [
            view.title,
            ...(headerMeta ? [headerMeta] : []),
            ...(view.subtitle ? [view.subtitle] : []),
            "",
            ...view.sections.flatMap((section) => [
                `━━━━━━━━━━`,
                `${section.title}${section.meta ? ` · ${section.meta}` : ""}`,
                ...(section.quote ? [`> ${section.quote}`] : []),
                ...(section.detail ? [section.detail] : []),
                ...(section.link ? [`${section.link.label}：${section.link.url}`] : []),
            ]),
            ...(view.footer ? ["", view.footer] : []),
            ...(view.link ? [`${view.link.label}：${view.link.url}`] : []),
        ].join("\n");
        const message = rendered ?? { kind: "text", text: fallback };
        try {
            await this.options.sendLimiter.take();
            const result = await this.options.platform.send({ kind: "user", userId: openId }, { ...message, uuid: stableUuid("owner", openId, sha256(fallback).slice(0, 16)) });
            if (result.messageId)
                this.setNotificationView(result.messageId, view);
            return { ok: true, ...(result.messageId ? { messageId: result.messageId } : {}) };
        }
        catch (error) {
            this.options.logger.warn("failed to send owner notification card", {
                error: toErrorMessage(error),
            });
            return { ok: false };
        }
    }
    sendToApprover(text) {
        return this.sendToOwner(text);
    }
    sentReplyMeta(message) {
        const isDirect = message.chat.kind === "direct";
        const chatName = message.chat.name ?? (isDirect ? "私聊" : undefined);
        const fallbackName = isDirect
            ? this.options.config.platforms.feishu.me.name
            : undefined;
        const senderLabel = message.sender.displayName ?? fallbackName ?? message.sender.id;
        return {
            ...(chatName ? { chatName } : {}),
            senderLabel,
        };
    }
    async recordReplyCard(message, text, sentMessageId, replyToMessageId) {
        const replyTo = replyToMessageId ?? message.messageId;
        const previous = this.options.sentReplies.latestBySource?.(message.messageId);
        this.options.archiveOutbound?.(message, {
            text,
            sentMessageId,
            replyToMessageId: replyTo,
            sourceMessageId: message.messageId,
            ...(previous && previous.sentMessageId !== sentMessageId
                ? { replacesMessageId: previous.sentMessageId }
                : {}),
        });
        const key = `reply:${message.platform}:${message.messageId}:${sha256(text).slice(0, 12)}`;
        this.options.outbound.add(key, message.chat.id);
        await this.options.outbound.flush().catch(() => undefined);
        try {
            const meta = this.sentReplyMeta(message);
            await this.options.sentReplies.add({
                platform: message.platform,
                chatId: message.chat.id,
                ...(meta.chatName ? { chatName: meta.chatName } : {}),
                senderLabel: meta.senderLabel,
                sourceMessageId: message.messageId,
                sentMessageId,
                text,
                sourceText: message.text,
                sentAt: Date.now(),
            });
        }
        catch (error) {
            this.options.logger.warn("failed to record owner card reply", {
                error: toErrorMessage(error),
            });
        }
        await this.options.evidence.append({
            ts: Date.now(),
            platform: message.platform,
            chatId: message.chat.id,
            ...(message.chat.name ? { chatName: message.chat.name } : {}),
            messageId: message.messageId,
            direction: "outbound",
            origin: "reply",
            text,
        });
    }
    async safeReply(message, text, mentions, replyToMessageId, signal) {
        return (await this.safeReplyResult(message, text, mentions, replyToMessageId, signal)).ok;
    }
    async safeReplyResult(message, text, mentions, replyToMessageId, signal, canSend) {
        if (!text.trim()) {
            this.options.logger.warn("skip empty reply", { messageId: message.messageId });
            return { ok: false };
        }
        if (signal?.aborted) {
            this.options.logger.info("skip cancelled reply", { messageId: message.messageId });
            return { ok: false };
        }
        const mentionKey = mentions?.map((item) => item.id).join(",") ?? "";
        const key = `reply:${message.platform}:${message.messageId}:${sha256(`${text}:${mentionKey}`).slice(0, 12)}`;
        if (this.options.outbound.has(key, message.chat.id)) {
            this.options.logger.info("skip duplicate reply", {
                messageId: message.messageId,
            });
            return { ok: true };
        }
        try {
            const previous = this.options.sentReplies.latestBySource?.(message.messageId);
            await this.options.sendLimiter.take(1, signal);
            if (signal?.aborted) {
                this.options.logger.info("skip reply cancelled while waiting to send", {
                    messageId: message.messageId,
                });
                return { ok: false };
            }
            if (canSend && !canSend())
                return { ok: false };
            const result = await this.options.platform.reply({ chatId: message.chat.id, messageId: replyToMessageId ?? message.messageId }, { kind: "text", text, ...(mentions?.length ? { mentions } : {}), uuid: stableUuid(key) });
            this.options.archiveOutbound?.(message, {
                text,
                sentMessageId: result.messageId,
                replyToMessageId: replyToMessageId ?? message.messageId,
                sourceMessageId: message.messageId,
                ...(previous ? { replacesMessageId: previous.sentMessageId } : {}),
            });
            this.options.outbound.add(key, message.chat.id);
            await this.options.outbound.flush();
            try {
                const meta = this.sentReplyMeta(message);
                await this.options.sentReplies.add({
                    platform: message.platform,
                    chatId: message.chat.id,
                    ...(meta.chatName ? { chatName: meta.chatName } : {}),
                    senderLabel: meta.senderLabel,
                    sourceMessageId: message.messageId,
                    sentMessageId: result.messageId,
                    text,
                    sourceText: message.text,
                    sentAt: Date.now(),
                });
            }
            catch (error) {
                this.options.logger.warn("failed to record sent reply", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
            }
            await this.options.evidence.append({
                ts: Date.now(),
                platform: message.platform,
                chatId: message.chat.id,
                ...(message.chat.name ? { chatName: message.chat.name } : {}),
                messageId: message.messageId,
                direction: "outbound",
                origin: "reply",
                text,
            });
            return { ok: true, messageId: result.messageId };
        }
        catch (error) {
            if (signal?.aborted) {
                this.options.logger.info("reply cancelled before send", {
                    messageId: message.messageId,
                });
                return { ok: false };
            }
            const detail = error?.response?.data;
            this.options.logger.error("failed to reply", {
                messageId: message.messageId,
                textLength: text.length,
                ...(detail ? { detail } : {}),
                error: toErrorMessage(error),
            });
            return { ok: false };
        }
    }
    async chatLabel(message) {
        const chatId = message.chat.id;
        const cached = this.options.chatNames.get(chatId);
        if (cached && Date.now() - cached.at < 6 * 3600_000)
            return cached.name;
        if (message.chat.name) {
            this.rememberChatName(chatId, message.chat.name);
            return message.chat.name;
        }
        const configured = this.options.config.platforms.feishu.groups.find((group) => group.chatId === chatId);
        if (configured?.name && configured.name !== chatId) {
            this.rememberChatName(chatId, configured.name);
            return configured.name;
        }
        const name = await this.fetchChatName(chatId);
        if (name) {
            this.rememberChatName(chatId, name);
            return name;
        }
        return chatId;
    }
    rememberChatName(chatId, name) {
        this.options.chatNames.set(chatId, { name, at: Date.now() });
    }
    async fetchChatName(chatId) {
        const client = this.options.bridge.getClient?.();
        if (!client)
            return undefined;
        try {
            const response = await client.im.v1.chat.get({
                path: { chat_id: chatId },
            });
            if (response?.data?.chat_mode === "p2p")
                return "私聊";
            if (typeof response?.data?.name === "string" && response.data.name) {
                return response.data.name;
            }
        }
        catch (error) {
            this.options.logger.debug("chat.get failed; trying raw request", {
                chatId,
                error: toErrorMessage(error),
            });
        }
        try {
            const raw = await client.request({
                method: "GET",
                url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
            });
            if (raw?.data?.chat_mode === "p2p")
                return "私聊";
            if (typeof raw?.data?.name === "string" && raw.data.name)
                return raw.data.name;
        }
        catch (error) {
            this.options.logger.debug("raw chat lookup failed", {
                chatId,
                error: toErrorMessage(error),
            });
        }
        return undefined;
    }
}
//# sourceMappingURL=notification-service.js.map