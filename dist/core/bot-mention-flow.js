import { checkDirectReplySafety } from "./direct-reply-guard.js";
import { autoReplyNotifyPolicy, formatAutoReplyBody } from "./auto-reply.js";
import { sha256, toErrorMessage, truncate } from "./util.js";
import { mergeBurst } from "./burst.js";
export class BotMentionFlow {
    options;
    constructor(options) {
        this.options = options;
    }
    missingContextNotified = new Set();
    async handle(message, signal) {
        let outcome = "处理中";
        let noticeReason;
        let splitOutcome = "";
        let noticeAnalysis;
        let noticeFollowups = [];
        let noticeExtraThreads = [];
        let trackProgress = false;
        try {
            const enrichment = await this.options.replyService.enrichWithQuoted(message);
            let enriched = enrichment.message;
            this.options.logger.info("bot mention handling", { messageId: message.messageId });
            const knownIds = new Set([...(message.messageIds ?? []), message.messageId]);
            const collected = this.options.collectMentionThreads
                ? await this.options.collectMentionThreads(message, knownIds)
                : { followups: [], extraThreads: [] };
            if (collected.extraThreads.length > 0 && this.options.handleExtraThreads) {
                try {
                    await this.options.handleExtraThreads(collected.extraThreads, signal);
                }
                catch (error) {
                    this.options.logger.warn("split bot mention threads handling failed", {
                        messageId: message.messageId,
                        error: toErrorMessage(error),
                    });
                }
            }
            const followups = collected.followups;
            noticeFollowups = followups;
            noticeExtraThreads = collected.extraThreads;
            if (followups.length > 0) {
                enriched = mergeBurst(enriched, followups);
            }
            const markHandled = async () => {
                await this.options.markProcessed(message);
                for (const followup of followups)
                    await this.options.markProcessed(followup);
            };
            if (!enrichment.found && this.expectsAttachment(message) && !this.missingContextNotified.has(message.messageId)) {
                this.missingContextNotified.add(message.messageId);
                await this.options.sendToOwner(`没回溯到这条消息的文件或引用内容，请补充文件/链接/路径：\n群：${message.chat.name ?? message.chat.id}\n消息：${message.text.slice(0, 300)}`, message.messageId);
            }
            const wantsPrivate = /(私聊|只发我|不要发群|不要群里|私发我|分析给我)/.test(message.text);
            trackProgress = message.chat.kind === "group" && !wantsPrivate;
            if (trackProgress) {
                await this.options.beginAutoReply?.({ message });
            }
            let decision;
            try {
                decision = await this.withTimeout(signal, wantsPrivate
                    ? 300_000
                    : (this.options.config.concurrency.replyTimeoutMs ?? 120_000), "decision", (child) => this.options.replyService.respond(enriched, child));
            }
            catch (error) {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({ message, reason: "处理失败" });
                }
                this.options.logger.error("bot decision failed", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
                if (message.chat.kind === "direct") {
                    await this.options.safeReply(message, "处理失败，请稍后重试或直接联系我。");
                }
                else {
                    await this.options.sendToOwner(`群 @机器人 处理失败：\n群：${message.chat.name ?? message.chat.id}\n消息：${message.text.slice(0, 300)}\n原因：${toErrorMessage(error)}`, message.messageId);
                }
                outcome = `处理失败：${toErrorMessage(error)}`;
                return;
            }
            noticeReason = decision.reason;
            noticeAnalysis = decision.analysis ?? decision.reply;
            if (decision.parts?.length) {
                const parts = decision.parts;
                noticeAnalysis = parts.map((p, i) => `${i + 1}. ${p.source}：${p.analysis || p.reply || p.reason}`).join("\n");
                if (parts.some((p) => !message.text.includes(p.source))) {
                    decision = { action: "need_decision", reason: "拆分内容不在原始消息中，请人工确认" };
                    noticeReason = decision.reason;
                    noticeAnalysis = undefined;
                }
                else if (wantsPrivate) {
                    decision = { ...decision, analysis: noticeAnalysis };
                }
                else {
                    const allowPublic = decision.action === "answer" && !parts.some((p) => p.action === "need_decision");
                    const answers = [];
                    let sent = 0;
                    let failed = 0;
                    for (const part of parts) {
                        if (signal.aborted)
                            throw signal.reason;
                        if (part.action === "no_reply")
                            continue;
                        if (part.action === "answer" && allowPublic) {
                            answers.push(part.reply);
                            continue;
                        }
                        const mode = part.action === "need_decision" || part.kind === "task" ? "decision" : "notify";
                        const scoped = { ...message, text: part.source };
                        const intent = { splitPart: true, action: mode === "decision" ? "need_decision" : "notify_owner",
                            kind: part.kind ?? "question", style: decision.style ?? "concise", confidence: decision.confidence ?? 0,
                            reason: part.reason, summary: part.source };
                        const analysis = part.analysis || part.reply;
                        try {
                            const ok = this.options.sendDecisionCard
                                ? await this.options.sendDecisionCard(scoped, intent, mode, analysis)
                                : await this.sendOwnerDecisionCard(scoped, intent, mode, analysis);
                            if (ok)
                                sent++;
                            else
                                failed++;
                        }
                        catch {
                            failed++;
                        }
                    }
                    splitOutcome = `共 ${parts.length} 项，私聊成功 ${sent} 项，失败 ${failed} 项；`;
                    if (failed || !answers.length) {
                        if (trackProgress)
                            await this.options.cancelAutoReply?.({ message, reason: "多事项已分流" });
                        if (!failed)
                            await markHandled();
                        outcome = failed ? "未全部送达，未标记完成" : "无需公开回复";
                        return;
                    }
                    decision = { ...decision, reply: answers.join("\n\n") };
                }
            }
            const intent = {
                action: decision.action,
                kind: decision.kind ?? "question",
                style: decision.style ?? "concise",
                confidence: decision.confidence ?? 1,
                reason: decision.reason,
                ...(decision.summary ? { summary: decision.summary } : {}),
            };
            this.options.logger.info("bot decision decided", {
                messageId: message.messageId,
                action: decision.action,
                kind: intent.kind,
                reason: decision.reason,
            });
            if (wantsPrivate) {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({ message, reason: "已私聊分析" });
                }
                const privateText = decision.analysis?.trim() || decision.reply?.trim();
                const text = privateText
                    ? `分析结果：\n${this.sanitize(privateText)}`
                    : `分析结果生成失败：\n消息：${message.text.slice(0, 300)}\n原因：${decision.reason}`;
                const sent = await this.options.sendToOwner(text, message.messageId);
                if (sent)
                    await markHandled();
                this.options.rememberOwnerTarget(message);
                await this.options.audit.append({
                    actor: { system: true },
                    action: "bot_mention_private_answered",
                    details: { messageId: message.messageId, reason: decision.reason, ok: Boolean(privateText) },
                });
                outcome = "已按私聊要求分析";
                return;
            }
            if (decision.action === "no_reply") {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({ message, reason: "无需回复" });
                }
                this.options.logger.info("bot mention skipped by unified decision", {
                    messageId: message.messageId,
                    reason: decision.reason,
                });
                await markHandled();
                await this.options.audit.append({
                    actor: { system: true },
                    action: "bot_mention_skipped",
                    details: { messageId: message.messageId, reason: decision.reason },
                });
                outcome = `无需回复：${decision.reason}`;
                return;
            }
            if (decision.action === "notify_owner" || decision.action === "need_decision") {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({
                        message,
                        reason: decision.action === "notify_owner" ? "仅通知你" : "需要你判断",
                    });
                }
                const mode = decision.action === "notify_owner" ? "notify" : "decision";
                const notified = this.options.sendDecisionCard
                    ? await this.options.sendDecisionCard(message, intent, mode, decision.analysis)
                    : await this.sendOwnerDecisionCard(message, intent, mode, decision.analysis);
                if (notified)
                    this.options.rememberOwnerTarget(message);
                this.options.rememberFromMention(message, intent, decision.analysis);
                if (notified)
                    await markHandled();
                await this.options.audit.append({
                    actor: { system: true },
                    action: decision.action === "notify_owner"
                        ? "bot_mention_owner_notified"
                        : "bot_mention_escalated",
                    details: {
                        messageId: message.messageId,
                        kind: intent.kind,
                        reason: decision.reason,
                        ...(decision.analysis
                            ? { analysisHash: sha256(decision.analysis).slice(0, 12) }
                            : {}),
                    },
                });
                outcome = decision.action === "notify_owner" ? "已私聊通知 owner" : "已私聊请求 owner 判断";
                return;
            }
            const reply = decision.reply?.trim();
            if (!reply) {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({ message, reason: "未生成有效回复" });
                }
                this.options.logger.warn("bot mention produced empty reply; notifying owner", {
                    messageId: message.messageId,
                    reason: decision.reason,
                });
                const notified = await this.options.sendToOwner([
                    "群里有人 @机器人，但模型没有生成有效回复。",
                    `群：${message.chat.name ?? message.chat.id}`,
                    `发送人：${message.sender.displayName ?? message.sender.id}`,
                    `消息：${truncate(message.text, 300)}`,
                    `原因：${decision.reason}`,
                ].join("\n"), message.messageId);
                if (!notified) {
                    await this.options.safeReply(message, "收到，但这次没有生成有效回复；已记录，请稍后重试。");
                }
                await markHandled();
                await this.options.audit.append({
                    actor: { system: true },
                    action: "bot_mention_skipped",
                    details: {
                        messageId: message.messageId,
                        reason: "empty unified reply",
                        notified,
                    },
                });
                outcome = "模型未生成有效回复，已通知 owner";
                return;
            }
            const safeText = this.sanitize(reply);
            if (message.chat.kind === "group") {
                const guard = checkDirectReplySafety(safeText);
                if (!guard.ok) {
                    this.options.logger.warn("bot mention reply blocked by safety guard", {
                        messageId: message.messageId,
                        reasons: guard.reasons,
                    });
                    const notified = await this.options.sendToOwner([
                        "群里 @机器人 的回复被安全校验拦下，未发到群里。",
                        `群：${message.chat.name ?? message.chat.id}`,
                        `发送人：${message.sender.displayName ?? message.sender.id}`,
                        `触发：${guard.reasons.join("、")}`,
                        `待发内容：${truncate(safeText, 500)}`,
                    ].join("\n"), message.messageId);
                    await markHandled();
                    await this.options.audit.append({
                        actor: { system: true },
                        action: "bot_mention_blocked",
                        details: { messageId: message.messageId, reasons: guard.reasons, notified },
                    });
                    outcome = `回复被安全校验拦截：${guard.reasons.join("、")}`;
                    return;
                }
            }
            const body = message.chat.kind === "group"
                ? formatAutoReplyBody({
                    text: safeText,
                    kind: "bot",
                    confidence: decision.confidence ?? intent.confidence,
                    showConfidence: autoReplyNotifyPolicy(this.options.config).showConfidence,
                })
                : safeText;
            try {
                const sent = this.options.safeReplyResult
                    ? await this.options.safeReplyResult(message, body)
                    : { ok: await this.options.safeReply(message, body) };
                const replied = sent.ok;
                this.options.rememberFromMention(message, intent, reply);
                if (replied)
                    await markHandled();
                if (replied && message.chat.kind === "group") {
                    void this.options.notifyAutoReply?.({
                        message,
                        reply: safeText,
                        ...(sent.messageId ? { sentMessageId: sent.messageId } : {}),
                        confidence: decision.confidence ?? intent.confidence,
                    })?.catch((error) => {
                        this.options.logger.warn("failed to notify auto reply", {
                            messageId: message.messageId,
                            error: toErrorMessage(error),
                        });
                    });
                }
                await this.options.audit.append({
                    actor: { system: true },
                    action: "bot_mention_replied",
                    details: { messageId: message.messageId, style: intent.style, reason: decision.reason },
                });
                outcome = replied ? "已在群里回复" : "群回复发送失败";
            }
            catch (error) {
                if (trackProgress) {
                    await this.options.cancelAutoReply?.({ message, reason: "回复失败" });
                }
                this.options.logger.error("bot mention reply failed", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
                outcome = `处理失败：${toErrorMessage(error)}`;
                await this.options.safeReply(message, "处理失败，请稍后重试或直接联系我。");
            }
        }
        finally {
            try {
                await this.options.notifyMention?.({
                    kind: "bot",
                    message,
                    ...(noticeReason ? { reason: noticeReason } : {}),
                    ...(noticeAnalysis ? { analysis: noticeAnalysis } : {}),
                    action: splitOutcome + outcome,
                    followups: noticeFollowups,
                    extraThreads: noticeExtraThreads,
                });
            }
            catch (error) {
                this.options.logger.warn("failed to notify owner bot mention analysis", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
            }
        }
    }
    expectsAttachment(message) {
        if (message.replyToMessageId)
            return true;
        return /(原型|文件|附件|文档|截图|表格|html|pdf|docx?|\/(wiki|docx|docs|sheets)\/)/i.test(message.text);
    }
    async withTimeout(parent, timeoutMs, label, run) {
        if (parent.aborted)
            throw parent.reason;
        const controller = new AbortController();
        const onAbort = () => controller.abort(parent.reason);
        parent.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
        try {
            return await run(controller.signal);
        }
        finally {
            clearTimeout(timer);
            parent.removeEventListener("abort", onAbort);
        }
    }
    async analyzeBotRequest(message, intent, signal) {
        if (!this.options.config.botReply.analyzeBeforeEscalate)
            return undefined;
        try {
            const project = await this.options.resolveProject(message.chat.id);
            const prompt = [
                "你是研发任务助手。请对下面这个群里的请求做简短可行性分析，供主人决策。",
                "只输出 3-5 行：请求实质、影响范围、建议做/不做/先确认什么、风险。",
                "不要执行代码，不要承诺排期，不要编造。",
                `消息类型：${intent.kind}`,
                `发送人：${message.sender.displayName ?? message.sender.id}`,
                `内容：${message.text}`,
                `当前项目目录：${project.worktree}`,
            ].join("\n");
            const title = `${this.options.config.opencode.sessionTitlePrefix}:analyze:${message.messageId}`;
            const { sessionId, release } = await this.options.sessionManager.createChildSession({
                platform: message.platform,
                chatId: message.chat.id,
                directory: project.worktree,
                title,
                role: "analysis",
                ...(this.options.conversationIdFor?.(message)
                    ? { conversationId: this.options.conversationIdFor(message) }
                    : {}),
                permission: this.options.readOnlyPermission,
                signal,
            });
            try {
                const raw = await this.options.sessionManager.prompt(sessionId, {
                    directory: project.worktree,
                    title,
                    text: prompt,
                    signal,
                }, { role: "bot_analysis", chatId: message.chat.id });
                return truncate(raw.trim(), 600);
            }
            finally {
                release();
                await this.options.sessionManager.finishSession(sessionId, title, project.worktree, "bot_request_analysis");
            }
        }
        catch (error) {
            this.options.logger.warn("bot request analysis failed", {
                messageId: message.messageId,
                error: toErrorMessage(error),
            });
            return undefined;
        }
    }
    async sendOwnerDecisionCard(message, intent, mode, analysis) {
        const text = [
            mode === "decision"
                ? "群里有人 @机器人，需要你判断是否要做"
                : "群里有人 @机器人，仅需你知会",
            `类型：${intent.kind}`,
            `来源：${message.chat.name ?? message.chat.id} / ${message.sender.displayName ?? message.sender.id}`,
            `群聊：https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(message.chat.id)}`,
            `内容：${truncate(intent.summary ?? message.text, 240)}`,
            `判断：${intent.reason}`,
            ...(intent.suggestedAction ? [`建议：${intent.suggestedAction}`] : []),
            ...(analysis ? [`分析：\n${analysis}`] : []),
        ].join("\n");
        return this.options.sendToOwner(text, message.messageId);
    }
    sanitize(text) {
        return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
    }
}
//# sourceMappingURL=bot-mention-flow.js.map