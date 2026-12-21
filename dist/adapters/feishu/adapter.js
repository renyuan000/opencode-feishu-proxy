import * as Lark from "@larksuiteoapi/node-sdk";
import { createLogger } from "../../core/logger.js";
import { toErrorMessage } from "../../core/util.js";
import { FeishuDocumentReader } from "./documents.js";
import { renderApprovalCard, renderCancelConfirmCard, renderNotificationCard, renderPermissionCard, renderReplyManagementCard, } from "./cards.js";
export { parseCardAction, renderApprovalCard, renderCancelConfirmCard, renderNotificationCard, renderPermissionCard, renderReplyManagementCard, } from "./cards.js";
function senderDisplayName(sender) {
    if (!sender)
        return undefined;
    const i18n = sender.sender_i18n_names;
    const localized = i18n && typeof i18n === "object"
        ? i18n.zh_cn?.trim() ||
            i18n.en_us?.trim() ||
            Object.values(i18n).find((value) => typeof value === "string" && value.trim())?.trim()
        : undefined;
    const name = localized || sender.sender_name?.trim() || undefined;
    return name && !name.startsWith("ou_") && name !== "unknown" ? name : undefined;
}
function normalizeAppLink(value) {
    const trimmed = value?.trim();
    if (!trimmed)
        return undefined;
    if (/^https?:\/\//i.test(trimmed))
        return trimmed;
    if (trimmed.startsWith("//"))
        return `https:${trimmed}`;
    return `https://${trimmed.replace(/^\/+/, "")}`;
}
function isMessageAppLink(value) {
    return /\/client\/message\/link\/open\?/.test(value) || /[?&](position|thread_position)=/.test(value);
}
function buildMessageLink(chatId, raw) {
    const appLink = normalizeAppLink(raw.message_app_link);
    if (appLink && isMessageAppLink(appLink))
        return appLink;
    const position = raw.message_position == null ? "" : String(raw.message_position).trim();
    if (position) {
        return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}&position=${encodeURIComponent(position)}`;
    }
    return undefined;
}
export function mapFeishuMessage(raw) {
    const messageId = raw.message_id;
    const chatId = raw.chat_id;
    if (!messageId || !chatId)
        return undefined;
    const senderId = raw.sender?.sender_id?.open_id ?? raw.sender?.sender_id?.user_id ?? "unknown";
    const senderType = normalizeSenderType(raw.sender?.sender_type);
    const mentions = (raw.mentions ?? []).map((mention) => ({
        platform: "feishu",
        id: mention.id?.open_id ?? mention.id?.user_id ?? mention.id?.union_id ?? "",
        ...(mention.name ? { displayName: mention.name } : {}),
    }));
    const text = extractText(raw, mentions);
    const attachments = extractAttachments(raw);
    const messageLink = buildMessageLink(chatId, raw);
    return {
        platform: "feishu",
        messageId,
        chat: {
            id: chatId,
            kind: raw.chat_type === "p2p" ? "direct" : "group",
        },
        sender: {
            platform: "feishu",
            id: senderId,
            ...(senderDisplayName(raw.sender) ? { displayName: senderDisplayName(raw.sender) } : {}),
        },
        senderType,
        text,
        mentions,
        ...(raw.parent_id ? { replyToMessageId: raw.parent_id } : {}),
        ...(raw.root_id ?? raw.thread_id ? { threadId: raw.root_id ?? raw.thread_id } : {}),
        ...(messageLink ? { messageLink } : {}),
        createdAt: Number(raw.create_time ?? Date.now()),
        rawType: raw.message_type ?? "unknown",
        ...(attachments.length > 0 ? { attachments } : {}),
    };
}
function mapHistoryItem(item) {
    return mapFeishuMessage({
        message_id: item?.message_id,
        chat_id: item?.chat_id,
        chat_type: item?.chat_type,
        message_type: item?.msg_type ?? item?.message_type,
        content: item?.body?.content ?? item?.content,
        create_time: item?.create_time,
        parent_id: item?.parent_id,
        root_id: item?.root_id,
        thread_id: item?.thread_id,
        message_app_link: item?.message_app_link,
        message_position: item?.message_position,
        sender: item?.sender
            ? {
                sender_id: {
                    open_id: item.sender.sender_id?.open_id ?? item.sender.id,
                },
                sender_type: item.sender.sender_type,
                sender_name: senderDisplayName(item.sender),
            }
            : undefined,
        mentions: Array.isArray(item?.mentions)
            ? item.mentions.map((mention) => ({
                key: mention.key,
                id: { open_id: mention.id },
                name: mention.name,
            }))
            : undefined,
    });
}
function normalizeSenderType(value) {
    if (value === "bot" || value === "app")
        return "bot";
    if (value === "system")
        return "system";
    return "user";
}
function extractText(raw, mentions) {
    const type = raw.message_type ?? "";
    if (!raw.content)
        return type ? `[${type}]` : "";
    if (type === "image")
        return "[图片]";
    if (type === "file")
        return "[文件]";
    if (type === "audio")
        return "[音频]";
    if (type === "media" || type === "video")
        return "[视频]";
    if (type === "interactive") {
        try {
            const parsed = JSON.parse(raw.content);
            const parts = [];
            collectCardText(parsed, parts);
            return parts.join(" ").trim() || "[interactive]";
        }
        catch {
            return "[interactive]";
        }
    }
    if (type !== "text" && type !== "post")
        return `[${type}]`;
    try {
        const parsed = JSON.parse(raw.content);
        let text = typeof parsed.text === "string" ? parsed.text : "";
        if (!text && typeof parsed.content === "string")
            text = parsed.content;
        if (!text && Array.isArray(parsed.content)) {
            text = extractPostText(parsed.content);
        }
        const rawMentions = raw.mentions ?? [];
        for (const mention of rawMentions) {
            const key = mention.key;
            if (key && mention.name) {
                text = text.replace(new RegExp(escapeRegExp(key), "g"), `@${mention.name}`);
            }
        }
        return text.trim() || (type ? `[${type}]` : "");
    }
    catch {
        return type ? `[${type}]` : "";
    }
}
function collectCardText(value, parts) {
    if (typeof value === "string") {
        if (value.trim())
            parts.push(value.trim());
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value)
            collectCardText(item, parts);
        return;
    }
    if (!value || typeof value !== "object")
        return;
    for (const [key, item] of Object.entries(value)) {
        if (key === "text" || key === "content" || key === "title") {
            collectCardText(item, parts);
        }
        else if (typeof item === "object") {
            collectCardText(item, parts);
        }
    }
}
function extractPostText(content) {
    const parts = [];
    for (const block of content) {
        if (!Array.isArray(block))
            continue;
        for (const item of block) {
            if (!item || typeof item !== "object")
                continue;
            const record = item;
            if (typeof record.text === "string") {
                parts.push(record.text);
                continue;
            }
            if (record.tag === "img") {
                const width = typeof record.width === "number" ? record.width : undefined;
                const height = typeof record.height === "number" ? record.height : undefined;
                parts.push(width && height ? `[图片 ${width}x${height}]` : "[图片]");
                continue;
            }
            if (record.tag === "media") {
                parts.push("[视频]");
                continue;
            }
            if (record.tag === "file") {
                const name = typeof record.file_name === "string" ? record.file_name : "";
                parts.push(name ? `[文件 ${name}]` : "[文件]");
            }
        }
    }
    return parts.join("");
}
function extractAttachments(raw) {
    const type = raw.message_type ?? "";
    if (!raw.content)
        return [];
    try {
        const parsed = JSON.parse(raw.content);
        if (type === "image") {
            const key = typeof parsed.image_key === "string" ? parsed.image_key : undefined;
            return [{ kind: "image", ...(key ? { key } : {}) }];
        }
        if (type === "file") {
            const key = typeof parsed.file_key === "string" ? parsed.file_key : undefined;
            const name = typeof parsed.file_name === "string" ? parsed.file_name : undefined;
            return [{ kind: "file", ...(key ? { key } : {}), ...(name ? { name } : {}) }];
        }
        if (type === "audio")
            return [{ kind: "audio" }];
        if (type === "media" || type === "video")
            return [{ kind: "video" }];
        if (type === "post" && Array.isArray(parsed.content)) {
            const result = [];
            for (const block of parsed.content) {
                if (!Array.isArray(block))
                    continue;
                for (const item of block) {
                    if (!item || typeof item !== "object")
                        continue;
                    const record = item;
                    if (record.tag === "img") {
                        const key = typeof record.image_key === "string" ? record.image_key : undefined;
                        result.push({ kind: "image", ...(key ? { key } : {}) });
                    }
                    else if (record.tag === "file") {
                        const key = typeof record.file_key === "string" ? record.file_key : undefined;
                        const name = typeof record.file_name === "string" ? record.file_name : undefined;
                        result.push({ kind: "file", ...(key ? { key } : {}), ...(name ? { name } : {}) });
                    }
                }
            }
            return result;
        }
    }
    catch {
        return [];
    }
    return [];
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export class FeishuAdapter {
    options;
    platform = "feishu";
    logger;
    client;
    documentReader;
    botOpenId;
    botName;
    handlers;
    constructor(options) {
        this.options = options;
        this.logger = options.logger ?? createLogger({ scope: "feishu" });
        this.client = options.client ?? createLarkClient(options.config, options.appSecret);
        this.documentReader = new FeishuDocumentReader({
            client: this.client,
            logger: this.logger.child("documents"),
            ...(options.backupDir ? { backupDir: options.backupDir } : {}),
        });
    }
    capabilities() {
        return {
            realtimeMentions: true,
            allGroupMessages: this.options.config.receiveAllGroupMessages,
            groupHistory: true,
            directMessage: true,
            reply: true,
            interactiveCard: true,
            buttons: true,
            threads: false,
            attachmentsInbound: true,
            identityVerify: true,
        };
    }
    async start(handlers) {
        this.handlers = handlers;
        await this.resolveBotOpenId();
        this.logger.info("bot identity resolved", {
            hasOpenId: Boolean(this.botOpenId),
            botName: this.botName ?? null,
        });
    }
    async stop() {
        this.handlers = undefined;
    }
    async healthCheck() {
        try {
            const response = await this.client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
            return { ok: response?.code === 0, detail: response?.msg };
        }
        catch (error) {
            return { ok: false, detail: toErrorMessage(error) };
        }
    }
    getBotOpenId() {
        return this.botOpenId;
    }
    getBotName() {
        return this.botName;
    }
    async listGroups() {
        const groups = [];
        let pageToken;
        do {
            const response = await this.client.request({
                method: "GET",
                url: "/open-apis/im/v1/chats",
                params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
            });
            if (response?.code !== 0) {
                throw new Error(`Feishu chat list failed: ${response?.msg ?? "unknown"}`);
            }
            const items = Array.isArray(response?.data?.items) ? response.data.items : [];
            for (const item of items) {
                if (typeof item?.chat_id === "string" && item.chat_id) {
                    groups.push({
                        chatId: item.chat_id,
                        ...(typeof item.name === "string" ? { name: item.name } : {}),
                    });
                }
            }
            pageToken = response?.data?.has_more ? response.data.page_token : undefined;
        } while (pageToken);
        return groups;
    }
    async fetchUserName(openId) {
        const response = await this.client.request({
            method: "GET",
            url: `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`,
            params: { user_id_type: "open_id" },
        });
        if (response?.code !== 0) {
            this.logger.warn("feishu user name lookup failed", {
                openId,
                code: response?.code,
                msg: response?.msg,
            });
            return undefined;
        }
        const name = response?.data?.user?.name;
        if (typeof name !== "string" || !name) {
            this.logger.warn("feishu user name lookup returned no name", { openId });
            return undefined;
        }
        return name;
    }
    async forwardMessage(messageId, target) {
        const receiveIdType = target.kind === "chat" ? "chat_id" : "open_id";
        const receiveId = target.kind === "chat" ? target.chatId : target.userId;
        const response = await this.client.request({
            method: "POST",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/forward`,
            params: { receive_id_type: receiveIdType },
            data: { receive_id: receiveId },
        });
        return this.requireMessageId(response, "forward");
    }
    async fetchMessage(messageId) {
        const response = await this.client.request({
            method: "GET",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
            params: { with_sender_name: true },
        });
        if (response?.code !== 0) {
            throw new Error(`Feishu get message failed: ${response?.msg ?? "unknown"}`);
        }
        const item = response?.data?.items?.[0];
        if (!item)
            return undefined;
        return mapHistoryItem(item);
    }
    async listMessages(input) {
        const messages = [];
        let pageToken = input.cursor;
        let nextCursor;
        for (let page = 0; page < input.maxPages; page++) {
            const response = await this.client.request({
                method: "GET",
                url: "/open-apis/im/v1/messages",
                params: {
                    container_id_type: "chat",
                    container_id: input.chatId,
                    start_time: String(Math.floor(input.startTime / 1000)),
                    end_time: String(Math.floor(input.endTime / 1000)),
                    sort_type: "ByCreateTimeAsc",
                    page_size: Math.max(1, Math.min(50, input.pageSize ?? 50)),
                    ...(pageToken ? { page_token: pageToken } : {}),
                },
            });
            if (response?.code !== 0) {
                throw new Error(`Feishu listMessages failed: ${response?.msg ?? "unknown"}`);
            }
            const items = Array.isArray(response?.data?.items) ? response.data.items : [];
            for (const item of items) {
                const mapped = mapHistoryItem(item);
                if (mapped)
                    messages.push(mapped);
            }
            const nextPageToken = response?.data?.has_more && typeof response?.data?.page_token === "string"
                ? response.data.page_token
                : undefined;
            nextCursor = nextPageToken;
            if (messages.length >= input.maxMessages)
                break;
            if (!nextPageToken)
                break;
            pageToken = nextPageToken;
        }
        return { messages, ...(nextCursor ? { nextCursor } : {}) };
    }
    async send(target, message) {
        const receiveIdType = target.kind === "chat" ? "chat_id" : "open_id";
        const receiveId = target.kind === "chat" ? target.chatId : target.userId;
        const response = await this.client.request({
            method: "POST",
            url: "/open-apis/im/v1/messages",
            params: { receive_id_type: receiveIdType },
            data: toFeishuPayload(receiveId, message),
        });
        return this.requireMessageId(response, "send");
    }
    async updateMessage(messageId, message) {
        if (message.kind !== "card") {
            throw new Error("only card messages can be updated");
        }
        const response = await this.client.request({
            method: "PATCH",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
            data: { content: JSON.stringify(message.card) },
        });
        if (response?.code !== 0) {
            throw new Error(`Feishu card update failed: ${response?.msg ?? "unknown"}`);
        }
    }
    async reply(target, message) {
        const response = await this.client.request({
            method: "POST",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`,
            data: toFeishuPayload(undefined, message),
        });
        return this.requireMessageId(response, "reply");
    }
    renderNotification(view) {
        return renderNotificationCard(view);
    }
    renderApproval(view) {
        return renderApprovalCard(view);
    }
    renderPermissionRequest(view) {
        return renderPermissionCard(view);
    }
    renderReplyManagement(view) {
        return renderReplyManagementCard(view);
    }
    renderCancelConfirm(input) {
        return renderCancelConfirmCard(input);
    }
    async recallMessage(_chatId, messageId) {
        const response = await this.client.request({
            method: "DELETE",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        });
        if (response?.code !== 0) {
            throw new Error(`Feishu recall failed: ${response?.msg ?? "unknown"}`);
        }
    }
    async fetchDocumentText(url) {
        return this.documentReader.fetchDocumentText(url);
    }
    inspectOnlineDocument(url) {
        return this.documentReader.inspectDocument(url);
    }
    readOnlineSheet(url, sheet, range, forWrite = false) {
        return this.documentReader.readSheetRange(url, sheet, range, forWrite);
    }
    async writeOnlineSheet(url, sheet, range, values, expected) {
        const result = await this.documentReader.writeSheetRange(url, sheet, range, values, expected);
        return result ?? { url, sheetId: sheet ?? "", range: range ?? "", verification: "not_written" };
    }
    async appendOnlineSheetRows(url, sheet, values) {
        const result = await this.documentReader.appendSheetRows(url, sheet, values);
        return result ?? { url, sheetId: sheet ?? "", verification: "not_written" };
    }
    async fetchResource(messageId, key, kind = "image") {
        const resource = this.client.im?.v1?.messageResource;
        if (!resource || typeof resource.get !== "function") {
            throw new Error("Feishu SDK does not expose messageResource.get");
        }
        let response;
        try {
            response = await resource.get({
                params: { type: kind },
                path: { message_id: messageId, file_key: key },
            });
        }
        catch (error) {
            const httpError = error;
            this.logger.warn("Feishu resource download failed", {
                messageId,
                fileKey: key,
                status: httpError.response?.status,
                code: httpError.response?.data?.code,
                msg: httpError.response?.data?.msg,
                error: toErrorMessage(error),
            });
            throw error;
        }
        const stream = response?.getReadableStream?.();
        if (!stream)
            throw new Error("Feishu resource response has no stream");
        const chunks = [];
        let total = 0;
        for await (const chunk of stream) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > 8 * 1024 * 1024) {
                throw new Error("image exceeds 8MB limit");
            }
            chunks.push(buffer);
        }
        const headerType = response?.headers?.["content-type"] ?? response?.headers?.["Content-Type"];
        const mime = typeof headerType === "string" && headerType.startsWith("image/")
            ? headerType.split(";")[0]
            : "image/png";
        return { data: Buffer.concat(chunks), mime };
    }
    async verifyActor(actor) {
        if (actor.platform !== "feishu")
            return false;
        return this.options.config.approvers.some((approver) => approver.openId === actor.id);
    }
    async acknowledge(messageId, emojiType = "OK") {
        const response = await this.client.request({
            method: "POST",
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
            data: { reaction_type: { emoji_type: emojiType } },
        });
        if (response?.code !== 0) {
            throw new Error(`Feishu reaction failed: ${response?.msg ?? "unknown"}`);
        }
    }
    requireMessageId(response, operation) {
        if (response?.code !== 0) {
            throw new Error(`Feishu ${operation} failed: ${response?.msg ?? "unknown"}`);
        }
        const messageId = response?.data?.message_id;
        if (typeof messageId !== "string" || !messageId) {
            throw new Error(`Feishu ${operation} returned no message_id`);
        }
        return { messageId };
    }
    async resolveBotOpenId() {
        if (this.options.config.botOpenId) {
            this.botOpenId = this.options.config.botOpenId;
        }
        try {
            const response = await this.client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
            const bot = response?.bot ?? response?.data?.bot;
            const openId = bot?.open_id;
            if (typeof openId === "string") {
                this.botOpenId = openId;
            }
            else if (!this.botOpenId) {
                this.logger.warn("bot open_id not found in /bot/v3/info response");
            }
            const name = bot?.app_name ?? bot?.name;
            if (typeof name === "string" && name)
                this.botName = name;
        }
        catch (error) {
            this.logger.warn("failed to resolve bot open_id", { error: toErrorMessage(error) });
        }
    }
}
function toFeishuPayload(receiveId, message) {
    const uuid = message.uuid;
    if (message.kind === "text") {
        const mentions = (message.mentions ?? []).filter((mention) => mention.id);
        const atTags = mentions
            .map((mention) => `<at user_id="${mention.id}">${mention.name ?? ""}</at>`)
            .join(" ");
        const text = atTags ? `${atTags} ${message.text}` : message.text;
        return {
            ...(receiveId ? { receive_id: receiveId } : {}),
            ...(uuid ? { uuid } : {}),
            msg_type: "text",
            content: JSON.stringify({ text }),
        };
    }
    if (message.kind === "menu") {
        const lines = [message.text, ...message.options.map((option, index) => `${index + 1}. ${option.label}`)];
        return {
            ...(receiveId ? { receive_id: receiveId } : {}),
            ...(uuid ? { uuid } : {}),
            msg_type: "text",
            content: JSON.stringify({ text: lines.join("\n") }),
        };
    }
    return {
        ...(receiveId ? { receive_id: receiveId } : {}),
        ...(uuid ? { uuid } : {}),
        msg_type: "interactive",
        content: JSON.stringify(message.card),
    };
}
function createLarkClient(config, appSecret) {
    return new Lark.Client({
        appId: config.appId,
        appSecret,
        domain: config.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu,
        logger: { error: () => { }, warn: () => { }, info: () => { }, debug: () => { }, trace: () => { } },
    });
}
//# sourceMappingURL=adapter.js.map