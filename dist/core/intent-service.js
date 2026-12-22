import { buildBotIntentPrompt, parseBotIntent, parseJsonLoose } from "./relevance.js";
import { detectReplyStyle } from "./reply-style.js";
import { toErrorMessage, truncate } from "./util.js";
export class IntentService {
    options;
    constructor(options) {
        this.options = options;
    }
    async classifyOne(message, signal) {
        if (!this.options.filterEnabled)
            return undefined;
        try {
            const history = this.options.config.context.enabled
                ? this.options.chatContext
                    .recent(`${message.platform}:${message.chat.id}`, 50, message.messageId)
                    .map((item) => ({
                    messageId: item.messageId,
                    sender: item.senderName ?? item.senderId,
                    senderId: item.senderId,
                    text: item.text,
                    time: item.at,
                    mentionMe: item.mentionMe,
                    mentionBot: item.mentionBot,
                    addressedToOther: (item.addressedTo?.length ?? 0) > 0 && !item.mentionMe && !item.mentionBot,
                    ...(item.replyToMessageId ? { replyToMessageId: item.replyToMessageId } : {}),
                    ...(item.threadId ? { threadId: item.threadId } : {}),
                }))
                : [];
            const extra = this.options.historyFor?.(message.chat.id, [message.messageId]) ?? [];
            const byId = new Map();
            for (const item of [...history, ...extra]) {
                byId.set(item.messageId ?? `${item.time}:${item.text}`, item);
            }
            const merged = [...byId.values()].sort((a, b) => a.time - b.time);
            const { items } = await this.options.relevance().classify([message], signal, merged);
            return items.find((item) => item.messageId === message.messageId);
        }
        catch (error) {
            this.options.logger.error("classification failed; falling back to approval", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
            return undefined;
        }
    }
    async classifyOwnerInstruction(message, signal) {
        const recent = this.options.config.context.enabled
            ? this.options.chatContext
                .recent(`${message.platform}:${message.chat.id}`, 6, message.messageId)
                .map((item) => `${item.senderName ?? item.senderId}: ${truncate(item.text, 160)}`)
            : [];
        let lastError;
        try {
            const completion = await this.options.llm.complete([
                {
                    role: "system",
                    content: [
                        "判断这条消息对 owner 是什么动作，不要只看关键词。消息可能是中文、英文或中英混合；按语义判断。",
                        "hold：暂缓、停止、取消、不改、先别动、等确认、后续再说；",
                        "task：明确要求开发、修改、修复、执行、部署；",
                        "question：向 owner 提问或请求确认；",
                        "chat：通知、状态同步、闲聊、已知结论。",
                        "结合最近上下文判断；不确定时选 question/chat，不要选 task。",
                        '只输出严格 JSON：{"action":"hold|task|question|chat","confidence":0-1,"reason":"..."}',
                    ].join("\n"),
                },
                {
                    role: "user",
                    content: JSON.stringify({ text: message.text, recent }),
                },
            ], signal, { sessionKey: message.chat.id, chatId: message.chat.id });
            const parsed = parseJsonLoose(completion.text);
            const action = parsed?.action;
            if (action === "hold" || action === "task" || action === "question" || action === "chat") {
                return {
                    action,
                    confidence: Number(parsed?.confidence ?? 0.5),
                    reason: String(parsed?.reason ?? "llm instruction decision"),
                };
            }
        }
        catch (error) {
            lastError = error;
            this.options.logger.warn("owner instruction classification failed", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
        }
        const messageText = toErrorMessage(lastError);
        const fatalProviderError = /没钱|余额|insufficient|quota|forbidden|unauthorized|401|403|provider error/i.test(messageText);
        const reason = /没钱|余额|insufficient|quota|billing|payment|credit/i.test(messageText)
            ? "余额不足"
            : /forbidden|unauthorized|invalid.{0,12}(api.?)?key|authentication|401|403/i.test(messageText)
                ? "鉴权失败"
                : /rate.?limit|too many requests|429/i.test(messageText)
                    ? "被限流"
                    : "服务异常";
        return {
            action: "chat",
            confidence: 0.2,
            reason: "llm unavailable; no local instruction fallback",
            ...(fatalProviderError
                ? { error: `模型服务暂时不可用（${reason}），当前消息未自动处理；请检查模型余额/配置后重试。` }
                : {}),
        };
    }
    async decideSupplementGroupReply(message, taskTitle) {
        try {
            const completion = await this.options.llm.complete([
                {
                    role: "system",
                    content: [
                        "owner 刚在群里补充了一个任务。判断是否需要机器人在群里再追加一条简短回复。",
                        "需要：补充改变了结论、需要原 @ 成员看到、需要明确确认或纠正。",
                        "不需要：只是内部记录、信息已足够、再回复只会刷屏。",
                        "不确定时选择不需要。",
                        '只输出严格 JSON：{"reply":true|false,"text":"需要时给群的简短回复","reason":"..."}',
                    ].join("\n"),
                },
                {
                    role: "user",
                    content: JSON.stringify({ task: taskTitle, message: message.text }),
                },
            ], undefined, { sessionKey: message.chat.id, chatId: message.chat.id });
            const parsed = parseJsonLoose(completion.text);
            if (parsed?.reply === true && typeof parsed.text === "string" && parsed.text.trim()) {
                return { reply: true, text: parsed.text.trim(), reason: String(parsed.reason ?? "") };
            }
            return { reply: false, reason: String(parsed?.reason ?? "model declined") };
        }
        catch (error) {
            this.options.logger.warn("supplement group reply decision failed; staying silent", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
            return { reply: false, reason: "decision failed" };
        }
    }
    async decideBotIntent(message, signal) {
        const config = this.options.config;
        if (!config.botReply.enabled) {
            return {
                action: "answer",
                kind: "question",
                style: detectReplyStyle(message, this.options.replyOptions),
                confidence: 1,
                reason: "necessity check disabled",
            };
        }
        if (!config.filter.enabled) {
            const trivial = /^(谢谢|收到|好的| ok|ok|测试一下|test)[！!。.\s]*$/i.test(message.text.trim());
            return {
                action: trivial ? "no_reply" : "answer",
                kind: trivial ? "chat" : "question",
                style: detectReplyStyle(message, this.options.replyOptions),
                confidence: 0.5,
                reason: trivial ? "寒暄/确认，无需回复" : "未启用筛选模型，按普通问题回答",
            };
        }
        const recent = config.context.enabled
            ? this.options.chatContext
                .recent(`${message.platform}:${message.chat.id}`, 6, message.messageId)
                .map((item) => `${item.senderName ?? item.senderId}: ${truncate(item.text, 160)}`)
            : [];
        const profile = {
            name: config.filter.profile.name,
            role: config.filter.profile.role,
            keywords: config.filter.profile.keywords,
            projects: config.filter.profile.projects,
            tasks: config.filter.profile.tasks,
        };
        const intentText = message.replyToMessageId
            ? `${message.text}\n（这条消息引用了上一条消息/文件；请认为引用内容可读取，不要仅因正文没有文件就判定信息不足。）`
            : message.text;
        try {
            this.options.logger.info("bot intent llm start", { messageId: message.messageId });
            const completion = await this.options.llm.complete(buildBotIntentPrompt({
                text: intentText,
                history: recent,
                profile,
                allowNoReply: config.botReply.allowNoReply,
            }), signal, { sessionKey: message.chat.id, chatId: message.chat.id });
            this.options.logger.info("bot intent llm done", {
                messageId: message.messageId,
                chars: completion.text.length,
            });
            const intent = parseBotIntent(completion.text, {
                text: message.text,
                history: recent,
                profile,
                allowNoReply: config.botReply.allowNoReply,
            });
            if (intent.action === "need_decision" && isLearningOnlyRequest(message.text)) {
                return {
                    ...intent,
                    action: "answer",
                    reason: `${intent.reason}（仅学习/阅读/分析，不涉及承诺或变更，直接回答）`,
                };
            }
            if (intent.action === "answer" &&
                intent.confidence < config.botReply.minAnswerConfidence) {
                return {
                    ...intent,
                    action: config.botReply.escalateWhenUnsure ? "need_decision" : "no_reply",
                    reason: `${intent.reason} (low confidence ${intent.confidence.toFixed(2)})`,
                };
            }
            return intent;
        }
        catch (error) {
            this.options.logger.warn("bot intent classification failed", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
            return {
                action: config.botReply.escalateWhenUnsure ? "need_decision" : "no_reply",
                kind: "other",
                style: detectReplyStyle(message, this.options.replyOptions),
                confidence: 0,
                reason: "intent classification failed",
            };
        }
    }
}
function isLearningOnlyRequest(text) {
    const head = text.split("\n")[0] ?? text;
    const learning = /(先学习|学习下|学习一下|先看看|看一下|理解一下|阅读|熟悉|分析一下|总结一下|看看.{0,6}原型|读一下)/;
    const committing = /(实现|开发|修改|提交|部署|上线|排期|承诺|合并|发版|执行)/;
    return learning.test(head) && !committing.test(head);
}
//# sourceMappingURL=intent-service.js.map