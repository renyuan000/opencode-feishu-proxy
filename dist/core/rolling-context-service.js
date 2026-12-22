import { parseJsonLoose } from "./relevance.js";
import { toErrorMessage, truncateMiddle } from "./util.js";
export class RollingContextService {
    options;
    refreshing = new Set();
    failedUntil = new Map();
    constructor(options) {
        this.options = options;
    }
    async invalidateSource(chatId, messageId) {
        await this.options.store.forChat(chatId).invalidateSource(messageId);
    }
    summaryFor(chatId) {
        const current = this.options.store.forChat(chatId).get();
        if (!current)
            return undefined;
        return [
            current.summary,
            ...(current.decisions.length > 0 ? [`决策：${current.decisions.join("；")}`] : []),
            ...(current.openItems.length > 0 ? [`未完成：${current.openItems.join("；")}`] : []),
        ].join("\n");
    }
    async refresh(chatId) {
        if (this.refreshing.has(chatId))
            return;
        const cooldownUntil = this.failedUntil.get(chatId) ?? 0;
        if (Date.now() < cooldownUntil)
            return;
        const recent = this.options.archives.forChat(chatId).recent(chatId, 80);
        if (recent.length < 20)
            return;
        const current = this.options.store.forChat(chatId).get();
        const coversTo = current?.coversTo ?? 0;
        const fresh = current
            ? recent.filter((message) => message.at > coversTo)
            : recent;
        if (current && fresh.length < 20)
            return;
        const messages = fresh.slice(0, 40);
        if (messages.length === 0)
            return;
        this.refreshing.add(chatId);
        const latest = messages.at(-1)?.at ?? 0;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("rolling context timed out")), 60_000);
        timer.unref?.();
        try {
            let parsed;
            let lastError;
            let lastText = "";
            let needsJsonRepair = false;
            for (let attempt = 1; attempt <= 2; attempt += 1) {
                try {
                    const prompt = [
                        {
                            role: "system",
                            content: [
                                "你是群聊上下文记录员。只维护最近一段时间的滚动摘要，不回答问题、不执行操作。",
                                "只保留：发生了什么、结论、未完成事项、未决问题。",
                                "不要写寒暄、重复原文、敏感凭据；不要覆盖已有事实。",
                                "summary 不超过 500 字；decisions/open_items 各最多 8 条。",
                                '输出严格 JSON：{"summary":"","decisions":[],"open_items":[]}',
                            ].join("\n"),
                        },
                        {
                            role: "user",
                            content: JSON.stringify({
                                existing: current ?? null,
                                messages: messages.map((message) => ({
                                    id: message.messageId,
                                    at: message.at,
                                    sender: message.senderName ?? message.senderId,
                                    text: truncateMiddle(message.text, 200),
                                })),
                            }),
                        },
                    ];
                    if (needsJsonRepair) {
                        prompt.push({
                            role: "user",
                            content: [
                                "上一条输出不是合法 JSON：",
                                truncateMiddle(lastText, 1000),
                                "请只输出合法 JSON，不要 Markdown 代码块或解释；保持 summary/decisions/open_items 字段。",
                            ].join("\n"),
                        });
                    }
                    const completion = await this.options.llm.complete(prompt, controller.signal, {
                        sessionKey: chatId,
                        chatId,
                    });
                    lastText = completion.text;
                    parsed = parseJsonLoose(completion.text);
                    break;
                }
                catch (error) {
                    lastError = error;
                    if (error?.kind === "output_parse") {
                        needsJsonRepair = true;
                    }
                    const messageText = toErrorMessage(error);
                    this.options.logger.warn("rolling context model attempt failed", {
                        chatId,
                        attempt,
                        error: messageText,
                    });
                    if (/timed out|timeout/i.test(messageText))
                        break;
                    if (attempt < 2)
                        await new Promise((resolve) => setTimeout(resolve, 300));
                }
            }
            if (!parsed)
                throw lastError ?? new Error("rolling context returned no JSON");
            const summary = typeof parsed?.summary === "string" ? parsed.summary.trim() : "";
            if (!summary)
                return;
            await this.options.store.forChat(chatId).set({
                version: 1,
                chatId,
                summary: truncateMiddle(summary, 500),
                decisions: stringArray(parsed?.decisions).slice(0, 8),
                openItems: stringArray(parsed?.open_items).slice(0, 8),
                coversFrom: current?.coversFrom ?? messages[0]?.at ?? latest,
                coversTo: latest,
                sourceMessageIds: [
                    ...new Set([
                        ...(current?.sourceMessageIds ?? []),
                        ...messages.map((message) => message.messageId),
                    ]),
                ].slice(-80),
                updatedAt: Date.now(),
            });
            await this.options.audit.append({
                actor: { system: true },
                action: "rolling_context_updated",
                details: { chatId, messages: messages.length },
            });
            this.failedUntil.delete(chatId);
        }
        catch (error) {
            this.failedUntil.set(chatId, Date.now() + 300_000);
            this.options.logger.warn("rolling context refresh backed off", {
                chatId,
                retryAfterSeconds: 300,
                error: toErrorMessage(error),
            });
            throw error;
        }
        finally {
            clearTimeout(timer);
            this.refreshing.delete(chatId);
        }
    }
}
function stringArray(value) {
    return Array.isArray(value)
        ? value.filter((item) => typeof item === "string")
        : [];
}
//# sourceMappingURL=rolling-context-service.js.map