import { assertTransition, canTransition } from "./task-state.js";
import { formatLocalTime, sha256, toErrorMessage } from "./util.js";
export class ApprovalService {
    options;
    constructor(options) {
        this.options = options;
    }
    inflight = new Set();
    nameCache = new Map();
    replyNoticeTimers = new Map();
    async sweepExpiredApprovals() {
        const ttlMs = this.options.config.policy.approvalTimeoutHours * 3600_000;
        const now = Date.now();
        for (const [key, card] of this.options.pending.snapshot()) {
            if (now - card.createdAt < ttlMs)
                continue;
            const task = await this.options.tasks.get(card.taskId);
            if (task && canTransition(task.state, "expired")) {
                task.state = "expired";
                task.updatedAt = now;
                await this.options.tasks.save(task);
            }
            this.options.pending.delete(key);
            await this.options.audit.append({
                actor: { system: true },
                action: "approval_expired",
                taskId: card.taskId,
                details: { planHash: card.planHash },
            });
            if (task && this.options.sendOwnerNotification) {
                const configuredName = this.options.config.platforms.feishu.groups.find((group) => group.chatId === task.chatId)?.name;
                const group = task.chatName?.trim() ||
                    configuredName ||
                    (await this.options.chatLabelFor?.(task.chatId).catch(() => undefined)) ||
                    "群";
                const sourceAt = formatLocalTime(task.sourceAt ?? task.createdAt);
                const sourceLink = task.messageLink ??
                    (task.messageIds[0]
                        ? (await this.options.platform.fetchMessage?.(task.messageIds[0]).catch(() => undefined))
                            ?.messageLink
                        : undefined) ??
                    `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(task.chatId)}`;
                try {
                    const view = {
                        title: `审批超时 · ${group}`,
                        headerMeta: { left: sourceAt, right: task.state },
                        sections: [
                            {
                                title: task.title,
                                meta: task.state,
                                detail: [
                                    `来源群：${group}（${task.chatId}）`,
                                    `任务创建时间：${sourceAt}`,
                                    ...(task.approvalMessageId ? [`原审批消息：${task.approvalMessageId}`] : []),
                                    "审批卡已过期，不会执行；可重新分析、归档或删除。",
                                ].join("\n"),
                                link: {
                                    label: task.messageLink ? "查看原消息" : "打开群聊",
                                    url: sourceLink,
                                },
                            },
                        ],
                        footer: `任务ID：${task.id}`,
                        actions: [
                            { label: "重新分析", action: "task_reanalyze", taskId: task.id },
                            { label: "归档/不再提醒", action: "task_archive", taskId: task.id },
                            { label: "删除", action: "task_delete_request", taskId: task.id, type: "danger" },
                        ],
                    };
                    const result = this.options.sendOwnerNotificationResult
                        ? await this.options.sendOwnerNotificationResult(view)
                        : { ok: await this.options.sendOwnerNotification(view) };
                    if (result.ok) {
                        if (result.messageId) {
                            await this.options.linkTaskMessage?.(task.chatId, result.messageId, task.id);
                        }
                        continue;
                    }
                }
                catch {
                    // fall through to text
                }
            }
            await this.options.sendToApprover(`审批已超时：${task?.title ?? card.taskId}`);
        }
        await this.options.pending.flush();
    }
    async isAuthorizedActor(actor) {
        const ownerId = this.options.ownerOpenId();
        if (ownerId && actor.id === ownerId)
            return true;
        if (this.options.config.platforms.feishu.approvers.some((approver) => approver.openId === actor.id)) {
            return true;
        }
        return this.options.platform.verifyActor(actor);
    }
    async onAction(action) {
        if (action.action === "reply_manage") {
            return this.handleAction(action);
        }
        const key = action.action === "recall_reply"
            ? `recall:${action.replyId ?? "missing"}`
            : action.action === "cancel_pending"
                ? `cancel:${action.taskId}`
                : `approval:${action.taskId}:${action.action}`;
        if (this.inflight.has(key)) {
            return { ok: true, toast: "处理中，请稍候" };
        }
        this.inflight.add(key);
        try {
            return await this.handleAction(action);
        }
        finally {
            this.inflight.delete(key);
        }
    }
    async handleAction(action) {
        if (action.action === "reply_manage") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            return (await this.sendReplyManagementCard(false))
                ? { ok: true, toast: "已发送" }
                : { ok: false, toast: "发送失败" };
        }
        if (action.action === "cancel_pending") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            const pending = this.options.pending.get(`${action.taskId}:reply`);
            if (!pending)
                return { ok: false, toast: "草稿不存在或已处理" };
            if (action.planHash && action.planHash !== pending.planHash) {
                return { ok: false, toast: "草稿已变更，请刷新列表" };
            }
            const confirm = this.options.platform.renderCancelConfirm?.({
                taskId: pending.taskId,
                planHash: pending.planHash,
                ...(pending.draft ? { draft: pending.draft } : {}),
            });
            if (confirm?.kind === "card") {
                return { ok: true, toast: "请确认取消", card: confirm.card };
            }
            return this.cancelPendingNow(action, pending);
        }
        if (action.action === "cancel_pending_confirm") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            const pending = this.options.pending.get(`${action.taskId}:reply`);
            if (!pending)
                return { ok: false, toast: "草稿不存在或已处理" };
            if (action.planHash && action.planHash !== pending.planHash) {
                return { ok: false, toast: "草稿已变更，请刷新列表" };
            }
            return this.cancelPendingNow(action, pending);
        }
        if (action.action === "restore_approval") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            const pending = this.options.pending.get(`${action.taskId}:reply`);
            if (!pending)
                return { ok: false, toast: "草稿不存在或已处理" };
            const task = await this.options.tasks.get(action.taskId);
            return {
                ok: true,
                toast: "已返回审批",
                card: this.pendingApprovalCard(pending, task),
            };
        }
        if (action.action === "reply_done") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            return { ok: true, toast: "已完成", deleteMessage: true };
        }
        if (action.action === "reply_undo") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            if (!action.replyId)
                return { ok: false, toast: "缺少回复标识" };
            const record = this.options.sentReplies.get(action.replyId);
            if (!record)
                return { ok: false, toast: "找不到这条回复" };
            if (record.status === "recalled") {
                return { ok: true, toast: "该回复已撤销", deleteMessage: true };
            }
            if (!this.options.platform.recallMessage) {
                return { ok: false, toast: "当前平台不支持撤回" };
            }
            try {
                await this.options.platform.recallMessage(record.chatId, record.sentMessageId);
            }
            catch (error) {
                return {
                    ok: false,
                    toast: `撤销失败：${error instanceof Error ? error.message : String(error)}`,
                };
            }
            await this.options.sentReplies.markRecalled(record.id);
            const task = await this.options.tasks.findByMessageId(record.sourceMessageId);
            if (task && this.isReapprovableTask(task)) {
                task.state = "awaiting_approval";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.restorePendingDraft(task, record);
            }
            await this.options.audit.append({
                actor: action.actor,
                action: "reply_recalled",
                details: {
                    messageId: record.sentMessageId,
                    chatId: record.chatId,
                    ...(task ? { taskId: task.id } : {}),
                },
            });
            return { ok: true, toast: "已撤销代答", deleteMessage: true };
        }
        if (action.action === "recall_reply") {
            if (!(await this.isAuthorizedActor(action.actor))) {
                return { ok: false, toast: "无权操作" };
            }
            if (!action.replyId)
                return { ok: false, toast: "缺少回复标识" };
            const record = this.options.sentReplies.get(action.replyId);
            if (!record)
                return { ok: false, toast: "找不到这条回复" };
            if (record.status === "recalled") {
                return this.replyManagementResult("该回复已撤回", {
                    ...(action.messageId ? { messageId: action.messageId } : {}),
                    notice: { text: "该回复已撤回", tone: "success" },
                });
            }
            if (!this.options.platform.recallMessage) {
                return { ok: false, toast: "当前平台不支持撤回" };
            }
            try {
                await this.options.platform.recallMessage(record.chatId, record.sentMessageId);
            }
            catch (error) {
                return {
                    ok: false,
                    toast: `撤回失败：${error instanceof Error ? error.message : String(error)}`,
                };
            }
            await this.options.sentReplies.markRecalled(record.id);
            const task = await this.options.tasks.findByMessageId(record.sourceMessageId);
            let restoredDraft = false;
            if (task && this.isReapprovableTask(task)) {
                task.state = "awaiting_approval";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
                await this.restorePendingDraft(task, record);
                restoredDraft = true;
            }
            await this.options.audit.append({
                actor: action.actor,
                action: "reply_recalled",
                details: {
                    messageId: record.sentMessageId,
                    chatId: record.chatId,
                    ...(task ? { taskId: task.id } : {}),
                },
            });
            return this.replyManagementResult("已撤回回复", {
                ...(action.messageId ? { messageId: action.messageId } : {}),
                notice: {
                    text: restoredDraft
                        ? `已撤回此回复，草稿已放回待审批（${this.replyNoticeTtlText()}）`
                        : `已撤回此回复（${this.replyNoticeTtlText()}）`,
                    tone: "success",
                },
            });
        }
        const actorOk = await this.isAuthorizedActor(action.actor);
        if (!actorOk) {
            await this.options.audit.append({
                actor: action.actor,
                action: "approval_denied",
                taskId: action.taskId,
                details: { reason: "unauthorized actor" },
            });
            return { ok: false, toast: "无权操作" };
        }
        const pending = this.options.pending.get(`${action.taskId}:develop`) ??
            this.options.pending.get(`${action.taskId}:reply`);
        if (!pending) {
            const closed = this.closedApprovalResult("任务不存在或已处理", "该审批卡片对应的任务已处理或不存在，卡片已关闭。");
            return {
                ok: true,
                toast: "任务不存在或已处理，卡片已关闭",
                deleteMessage: true,
                ...closed,
            };
        }
        if (action.planHash && action.planHash !== pending.planHash) {
            const closed = this.closedApprovalResult("计划已变更", "这张审批卡片已过期（草稿或计划已更新），卡片已关闭；请使用最新卡片重新确认。");
            if (action.action === "approve" || action.action === "revise") {
                return {
                    ok: false,
                    toast: "计划已变更，旧卡片已关闭，请使用最新卡片重新确认",
                    deleteMessage: true,
                    ...closed,
                };
            }
            return {
                ok: true,
                toast: "旧卡片已关闭（计划已变更）",
                deleteMessage: true,
                ...closed,
            };
        }
        if (action.action === "approve") {
            const approved = await this.approveTask(action);
            if (!approved) {
                return { ok: false, toast: "发送失败，草稿已保留" };
            }
            return {
                ok: true,
                toast: "已批准",
                card: this.resolvedCardFor(pending, "approved"),
            };
        }
        if (action.action === "reject") {
            await this.rejectTask(action);
            if (pending.mode === "reply") {
                const closed = this.closedApprovalResult("已忽略代答", "已忽略这条代答，不会再发送到群里。");
                return { ok: true, toast: "已忽略", deleteMessage: true, ...closed };
            }
            return {
                ok: true,
                toast: "已拒绝",
                card: this.resolvedCardFor(pending, "rejected"),
            };
        }
        if (action.action === "revise") {
            return {
                ok: true,
                toast: "请回复补充信息",
                card: this.resolvedCardFor(pending, "revised"),
            };
        }
        if (action.action === "self") {
            const task = await this.options.tasks.get(action.taskId);
            if (task) {
                task.state = "done";
                task.updatedAt = Date.now();
                await this.options.tasks.save(task);
            }
            this.options.pending.deleteForTask(action.taskId);
            await this.options.pending.flush();
            return {
                ok: true,
                toast: "已标记为我自己回",
                card: this.resolvedCardFor(pending, "self"),
            };
        }
        return { ok: false, toast: "未知操作" };
    }
    closedApprovalResult(title, detail) {
        const message = this.options.platform.renderNotification?.({
            title,
            sections: [{ title: "审批卡片已关闭", detail }],
            footer: "该卡片不会再响应操作。",
        });
        return message?.kind === "card" ? { card: message.card } : {};
    }
    resolvedCardFor(pending, resolution) {
        const taskId = pending.taskId;
        const fallbackTitle = pending.mode === "reply"
            ? pending.style === "detailed"
                ? "对方要求详细回答"
                : "代答"
            : `任务 ${taskId}`;
        const view = {
            ...(pending.view ?? {
                taskId,
                planHash: pending.planHash,
                mode: pending.mode,
                title: fallbackTitle,
                summary: pending.draft ?? "（无草稿）",
                repo: "—",
                baseBranch: "—",
                targetBranch: "—",
                commands: [],
                risks: [],
                acceptanceCriteria: [],
                openQuestions: [],
            }),
            taskId,
            planHash: pending.planHash,
            mode: pending.mode,
            resolution,
            ...(pending.sentReplyId ? { replyId: pending.sentReplyId } : {}),
        };
        const rendered = this.options.platform.renderApproval(view);
        return rendered.kind === "card" ? rendered.card : undefined;
    }
    async cancelPendingNow(action, pending) {
        this.options.pending.delete(`${action.taskId}:reply`);
        await this.options.pending.flush();
        const task = await this.options.tasks.get(action.taskId);
        if (task && canTransition(task.state, "canceled")) {
            task.state = "canceled";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
        }
        await this.options.audit.append({
            actor: action.actor,
            action: "question_cancelled",
            taskId: action.taskId,
            details: { messageId: pending.sourceMessageId },
        });
        return this.replyManagementResult("已取消草稿", {
            ...(action.messageId ? { messageId: action.messageId } : {}),
            notice: { text: `已取消草稿（${this.replyNoticeTtlText()}）`, tone: "success" },
        });
    }
    pendingApprovalCard(pending, task) {
        const view = {
            taskId: pending.taskId,
            planHash: pending.planHash,
            mode: "reply",
            title: pending.style === "detailed"
                ? "对方要求详细回答，将给出完整信息"
                : "将用极简格式代答",
            summary: task?.title ?? pending.draft ?? "代答草稿",
            ...(pending.draft ? { draft: pending.draft } : {}),
            chatId: pending.chatId ?? "",
            sourceMessageId: pending.sourceMessageId ?? "",
            senderId: pending.actorId,
            repo: "—",
            baseBranch: "—",
            targetBranch: "—",
            commands: [],
            risks: ["代答会以机器人身份发送并标注（助手代答）"],
            acceptanceCriteria: ["引用原消息", "简洁回复，除非对方要求详细"],
            openQuestions: [],
        };
        const rendered = this.options.platform.renderApproval(view);
        return rendered.kind === "card" ? rendered.card : undefined;
    }
    async sendReplyManagementCard(withNames = true, replyTo) {
        const ownerId = this.options.ownerOpenId();
        if (!ownerId)
            return false;
        const view = await this.replyManagementView(withNames);
        const message = this.options.platform.renderReplyManagement?.(view);
        if (!message)
            return false;
        try {
            if (replyTo) {
                await this.options.platform.reply(replyTo, message);
            }
            else {
                await this.options.platform.send({ kind: "user", userId: ownerId }, message);
            }
            return true;
        }
        catch (error) {
            this.options.logger.warn("failed to send reply management card", {
                error: error instanceof Error ? error.message : String(error),
            });
            return false;
        }
    }
    explicitChatLabel(value) {
        const trimmed = value?.trim();
        if (!trimmed)
            return undefined;
        if (trimmed === "dm" || trimmed.startsWith("user:"))
            return "私聊";
        if (/^ou_/.test(trimmed))
            return "未知成员";
        if (/^oc_/.test(trimmed))
            return undefined;
        if (trimmed === "未知群" || trimmed === "群")
            return undefined;
        return trimmed;
    }
    async resolveChatLabel(chatId, stored) {
        const explicit = this.explicitChatLabel(stored);
        if (explicit)
            return explicit;
        if (!chatId)
            return "未知群";
        const idLabel = this.explicitChatLabel(chatId);
        if (idLabel === "私聊" || idLabel === "未知成员")
            return idLabel;
        const configured = this.options.config.platforms.feishu.groups.find((group) => group.chatId === chatId)?.name;
        if (configured)
            return configured;
        const lookedUp = await this.options.chatLabelFor?.(chatId).catch(() => undefined);
        const explicitLookup = this.explicitChatLabel(lookedUp);
        if (explicitLookup)
            return explicitLookup;
        return /^oc_/.test(chatId) ? "未知群" : chatId;
    }
    cleanPersonName(value) {
        const trimmed = value?.trim();
        if (!trimmed || trimmed === "unknown" || /^ou_/.test(trimmed))
            return undefined;
        return trimmed;
    }
    replyNoticeTtlMs(override) {
        return override ?? this.options.config.cards?.noticeTtlMs ?? 3000;
    }
    replyNoticeTtlText() {
        const seconds = Math.max(1, Math.round(this.replyNoticeTtlMs() / 1000));
        return `${seconds} 秒后消失`;
    }
    cancelReplyNoticeTimer(messageId) {
        const existing = this.replyNoticeTimers.get(messageId);
        if (!existing)
            return;
        clearTimeout(existing);
        this.replyNoticeTimers.delete(messageId);
    }
    async replyManagementResult(toast, options = {}) {
        const view = await this.replyManagementView(false, options.notice);
        const message = this.options.platform.renderReplyManagement?.(view);
        if (options.messageId && options.notice && this.options.platform.updateMessage) {
            const messageId = options.messageId;
            this.cancelReplyNoticeTimer(messageId);
            const timer = setTimeout(() => {
                this.replyNoticeTimers.delete(messageId);
                void (async () => {
                    const fresh = await this.replyManagementView(false);
                    const rendered = this.options.platform.renderReplyManagement?.(fresh);
                    if (rendered?.kind === "card") {
                        await this.options.platform.updateMessage(messageId, rendered);
                    }
                })().catch((error) => {
                    this.options.logger.warn("failed to clear reply management notice", {
                        messageId,
                        error: toErrorMessage(error),
                    });
                });
            }, this.replyNoticeTtlMs(options.ttlMs));
            timer.unref?.();
            this.replyNoticeTimers.set(messageId, timer);
        }
        return {
            ok: true,
            toast,
            suppressToast: true,
            ...(message?.kind === "card" ? { card: message.card } : {}),
        };
    }
    async resolveSenderLabel(value, sourceMessageId) {
        if (!/^ou_/.test(value))
            return value;
        const cached = this.nameCache.get(value);
        if (cached)
            return cached;
        if (sourceMessageId) {
            try {
                const message = await this.options.platform.fetchMessage?.(sourceMessageId);
                const name = this.cleanPersonName(message?.sender.displayName);
                if (name) {
                    this.nameCache.set(value, name);
                    return name;
                }
            }
            catch (error) {
                this.options.logger.debug("source message sender name lookup failed", {
                    senderId: value,
                    sourceMessageId,
                    error: toErrorMessage(error),
                });
            }
        }
        try {
            const name = this.cleanPersonName(await this.options.platform.fetchUserName?.(value));
            if (name) {
                this.nameCache.set(value, name);
                return name;
            }
        }
        catch (error) {
            this.options.logger.debug("sender name lookup failed", {
                senderId: value,
                error: toErrorMessage(error),
            });
        }
        this.options.logger.warn("sender name unavailable; using placeholder", {
            senderId: value,
            sourceMessageId,
        });
        return "未知成员";
    }
    isStaleTask(task) {
        if (task.archivedAt)
            return true;
        return ["done", "rejected", "canceled", "expired"].includes(task.state);
    }
    isReapprovableTask(task) {
        if (task.archivedAt)
            return false;
        return !["rejected", "canceled", "expired"].includes(task.state);
    }
    async pruneStalePending() {
        let removed = 0;
        for (const [key, card] of this.options.pending.snapshot()) {
            const task = await this.options.tasks.get(card.taskId).catch(() => undefined);
            if (!task || !this.isStaleTask(task))
                continue;
            this.options.pending.delete(key);
            removed += 1;
        }
        if (removed > 0)
            await this.options.pending.flush();
        return removed;
    }
    async restorePendingDraft(task, record) {
        if (this.options.pending.get(`${task.id}:reply`) || this.options.pending.findForTask(task.id)) {
            return;
        }
        const draft = record.text
            .replace(/^（(?:助手代答|代答|自动回复)(?:\s*·\s*置信度\s*\d+%)?）\s*/, "")
            .trim();
        const planHash = sha256(`${task.id}:${record.sourceMessageId}:concise:${draft}`).slice(0, 16);
        this.options.pending.set(`${task.id}:reply`, {
            platform: record.platform,
            taskId: task.id,
            planHash,
            analysisVersion: 1,
            actorId: task.requester.id,
            mode: "reply",
            chatId: record.chatId,
            sourceMessageId: record.sourceMessageId,
            style: "concise",
            draft,
            createdAt: Date.now(),
        });
        await this.options.pending.flush();
    }
    async reopenRecalledReply(replyId) {
        const record = this.options.sentReplies.get(replyId);
        if (!record)
            return { restored: false };
        const task = await this.options.tasks.findByMessageId(record.sourceMessageId);
        if (!task)
            return { restored: false };
        if (!this.isReapprovableTask(task))
            return { restored: false, taskId: task.id };
        if (!this.options.pending.get(`${task.id}:reply`) &&
            !this.options.pending.findForTask(task.id)) {
            task.state = "awaiting_approval";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            await this.restorePendingDraft(task, record);
        }
        return { restored: true, taskId: task.id };
    }
    async replyManagementView(withNames = true, notice) {
        await this.pruneStalePending();
        const pending = [];
        const cards = this.options.pending
            .snapshot()
            .filter(([key, card]) => key.endsWith(":reply") && card.mode === "reply")
            .sort((a, b) => b[1].createdAt - a[1].createdAt);
        for (const [, card] of cards) {
            const task = await this.options.tasks.get(card.taskId);
            const sender = task?.requester.displayName ?? task?.requester.id ?? card.actorId;
            pending.push({
                taskId: card.taskId,
                planHash: card.planHash,
                chatLabel: await this.resolveChatLabel(task?.chatId ?? card.chatId, task?.chatName),
                senderLabel: withNames
                    ? await this.resolveSenderLabel(sender, card.sourceMessageId)
                    : /^ou_/.test(sender)
                        ? "未知成员"
                        : sender,
                draft: card.draft ?? "（无草稿）",
                excerpt: task?.excerpt ?? "",
                createdAt: card.createdAt,
            });
        }
        const sent = [];
        for (const item of this.options.sentReplies.listRecallable(8)) {
            sent.push({
                id: item.id,
                chatLabel: await this.resolveChatLabel(item.chatId, item.chatName),
                senderLabel: withNames
                    ? await this.resolveSenderLabel(item.senderLabel, item.sourceMessageId)
                    : /^ou_/.test(item.senderLabel)
                        ? "未知成员"
                        : item.senderLabel,
                text: item.text,
                sourceText: item.sourceText,
                sentAt: item.sentAt,
                status: item.status,
            });
        }
        return { pending, sent, ...(notice ? { notice } : {}) };
    }
    async approveTask(action) {
        const pending = this.options.pending.get(`${action.taskId}:develop`) ??
            this.options.pending.get(`${action.taskId}:reply`);
        if (!pending)
            return false;
        if (pending.mode === "reply") {
            return this.options.approveReply(action, pending);
        }
        const task = await this.options.tasks.get(action.taskId);
        if (!task)
            return false;
        assertTransition(task.state, "approved");
        task.state = "approved";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        await this.options.approvals.append({
            taskId: task.id,
            analysisVersion: pending.analysisVersion,
            planHash: pending.planHash,
            kind: "develop",
            decision: "approved",
            approvedBy: action.actor,
            decidedAt: Date.now(),
            createdAt: Date.now(),
        });
        await this.options.audit.append({
            actor: action.actor,
            action: "task_approved",
            taskId: task.id,
            details: { planHash: pending.planHash },
        });
        this.options.pending.deleteForTask(task.id);
        await this.options.pending.flush();
        this.options.startExecution(task, pending.planHash);
        return true;
    }
    async rejectTask(action) {
        const task = await this.options.tasks.get(action.taskId);
        if (!task)
            return;
        if (task.state !== "rejected" && canTransition(task.state, "rejected")) {
            task.state = "rejected";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
        }
        this.options.pending.deleteForTask(task.id);
        await this.options.pending.flush();
        await this.options.audit.append({
            actor: action.actor,
            action: "task_rejected",
            taskId: task.id,
            details: {},
        });
    }
}
//# sourceMappingURL=approval-service.js.map