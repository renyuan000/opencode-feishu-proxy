import { extractDocumentText } from "./document.js";
import { expandClassification } from "./relevance.js";
import { formatLocalTime, readJsonFile, toErrorMessage, truncate, writeJsonAtomic } from "./util.js";
import { describeFilterFailure } from "./filter-error.js";
import { OwnerDigestService } from "./owner-digest-service.js";
import { DOCUMENT_STORE_MAX_CHARS, } from "./document-store.js";
export class ScanService {
    options;
    failedFilterBatches = new Map();
    attentionBatches = new Map();
    filterFailureNotifiedAt = new Map();
    filterFailureCooldownLoaded = false;
    failedBatchesLoaded = false;
    attentionBatchesLoaded = false;
    ownerDigest;
    constructor(options) {
        this.options = options;
        this.ownerDigest = new OwnerDigestService({
            reviewDue: options.filterEnabled && options.matters
                ? (messages, items) => options.matters.reviewDue(messages, items) : undefined,
            platform: options.platform,
            ownerOpenId: options.ownerOpenId,
            minAttentionConfidence: options.config.filter.minAttentionConfidence ?? 0.75,
            minUncertainConfidence: options.config.filter.minUncertainConfidence ?? 0.65,
            ...(options.sendOwnerNotification ? { sendOwnerNotification: options.sendOwnerNotification } : {}),
            sendToOwner: options.sendToOwner,
            groupLabel: (chatId, fallback) => this.groupLabel(chatId, fallback),
            resolveSenderLabel: (message) => this.resolveSenderLabel(message),
            rememberAttention: (message, classification) => this.rememberAttention(message, classification),
            ...(options.stateDir ? { stateFile: `${options.stateDir}/owner-digest.json` } : {}),
        });
    }
    async forgetPending(chatId, messageId) {
        await this.ownerDigest.forgetPending(chatId, messageId);
    }
    async flushOwnerDigest() {
        await this.ownerDigest.load();
        await this.ownerDigest.flushRetries();
        await this.ownerDigest.flushPending();
        await this.ownerDigest.flushPersist();
    }
    async groupLabel(chatId, fallback) {
        const cached = this.options.chatContext.get(`feishu:${chatId}`)?.chatName ??
            this.options.config.platforms.feishu.groups.find((group) => group.chatId === chatId)?.name ??
            fallback;
        if (cached && cached !== chatId)
            return cached;
        try {
            const resolved = await this.options.chatLabelFor?.(chatId);
            if (resolved && resolved !== chatId)
                return resolved;
        }
        catch {
            // keep fallback
        }
        return cached ?? chatId;
    }
    async loadFilterFailureCooldown() {
        if (this.filterFailureCooldownLoaded)
            return;
        this.filterFailureCooldownLoaded = true;
        if (!this.options.stateDir)
            return;
        const data = await readJsonFile(`${this.options.stateDir}/filter-failure-notified.json`, { version: 1, notified: {} }).catch(() => ({ version: 1, notified: {} }));
        const cutoff = Date.now() - 24 * 3600_000;
        for (const [key, at] of Object.entries(data.notified ?? {})) {
            if (typeof at === "number" && Number.isFinite(at) && at >= cutoff) {
                this.filterFailureNotifiedAt.set(key, at);
            }
        }
    }
    flushFilterFailureCooldown() {
        if (!this.options.stateDir)
            return;
        void writeJsonAtomic(`${this.options.stateDir}/filter-failure-notified.json`, {
            version: 1,
            notified: Object.fromEntries(this.filterFailureNotifiedAt),
        }).catch(() => undefined);
    }
    async loadAttentionBatches() {
        if (this.attentionBatchesLoaded)
            return;
        this.attentionBatchesLoaded = true;
        if (!this.options.stateDir)
            return;
        try {
            const data = await readJsonFile(`${this.options.stateDir}/attention-batches.json`, { version: 1, batches: [] });
            const now = Date.now();
            for (const batch of data.batches ?? []) {
                if (!batch?.id || !batch.message || !batch.classification)
                    continue;
                if (now - Number(batch.createdAt ?? 0) > 24 * 3600_000)
                    continue;
                this.attentionBatches.set(batch.id, batch);
            }
        }
        catch (error) {
            this.options.logger.warn("failed to load attention batches", {
                error: toErrorMessage(error),
            });
        }
    }
    async flushAttentionBatches() {
        if (!this.options.stateDir)
            return;
        try {
            await writeJsonAtomic(`${this.options.stateDir}/attention-batches.json`, {
                version: 1,
                batches: [...this.attentionBatches.values()],
            });
        }
        catch (error) {
            this.options.logger.warn("failed to persist attention batches", {
                error: toErrorMessage(error),
            });
        }
    }
    async loadFailedBatches() {
        if (this.failedBatchesLoaded)
            return;
        this.failedBatchesLoaded = true;
        if (!this.options.stateDir)
            return;
        try {
            const file = `${this.options.stateDir}/filter-retry.json`;
            const data = await readJsonFile(file, {
                version: 1,
                batches: [],
            });
            const now = Date.now();
            for (const batch of data.batches ?? []) {
                if (!batch?.id || !Array.isArray(batch.messages))
                    continue;
                if (now - Number(batch.createdAt ?? 0) > 3600_000)
                    continue;
                this.failedFilterBatches.set(batch.id, batch);
            }
        }
        catch (error) {
            this.options.logger.warn("failed to load filter retry batches", {
                error: toErrorMessage(error),
            });
        }
    }
    async flushFailedBatches() {
        if (!this.options.stateDir)
            return;
        try {
            await writeJsonAtomic(`${this.options.stateDir}/filter-retry.json`, {
                version: 1,
                batches: [...this.failedFilterBatches.values()],
            });
        }
        catch (error) {
            this.options.logger.warn("failed to persist filter retry batches", {
                error: toErrorMessage(error),
            });
        }
    }
    async rememberFailedBatch(messages, chatId) {
        await this.loadFailedBatches();
        const now = Date.now();
        for (const [key, value] of this.failedFilterBatches) {
            if (now - value.createdAt > 3600_000)
                this.failedFilterBatches.delete(key);
        }
        const id = `filter_${now}_${Math.random().toString(36).slice(2, 8)}`;
        this.failedFilterBatches.set(id, { id, chatId, createdAt: now, messages });
        while (this.failedFilterBatches.size > 10) {
            const oldest = [...this.failedFilterBatches.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
            if (!oldest)
                break;
            this.failedFilterBatches.delete(oldest.id);
        }
        await this.flushFailedBatches();
        return id;
    }
    async retryFilterBatch(id) {
        await this.loadFailedBatches();
        const batch = this.failedFilterBatches.get(id);
        if (!batch)
            return "筛选批次已过期或已操作";
        this.failedFilterBatches.delete(id);
        await this.flushFailedBatches();
        try {
            await this.handlePolledBatchJob(batch.messages, new AbortController().signal);
            return `已重试筛选：${batch.messages.length} 条`;
        }
        catch (error) {
            return `重试失败：${toErrorMessage(error)}`;
        }
    }
    async skipFilterBatchByCard(messageId) {
        await this.loadFailedBatches();
        const batch = [...this.failedFilterBatches.values()].find((item) => item.cardMessageId === messageId);
        if (!batch)
            return undefined;
        return this.skipFilterBatch(batch.id);
    }
    async skipFilterBatch(id) {
        await this.loadFailedBatches();
        const batch = this.failedFilterBatches.get(id);
        if (!batch)
            return "筛选批次已过期或已操作";
        this.failedFilterBatches.delete(id);
        await this.flushFailedBatches();
        for (const message of batch.messages)
            await this.options.markProcessed(message);
        this.options.logger.info("filter batch skipped", {
            batchId: id,
            chatId: batch.chatId,
            count: batch.messages.length,
        });
        return `已跳过本轮：${batch.messages.length} 条（未执行，且不再重试）`;
    }
    async takeFailedMessages(chatId) {
        await this.loadFailedBatches();
        const now = Date.now();
        const merged = [];
        for (const [id, batch] of this.failedFilterBatches) {
            if (batch.chatId !== chatId)
                continue;
            if (now - batch.createdAt > 3600_000) {
                this.failedFilterBatches.delete(id);
                continue;
            }
            merged.push(...batch.messages);
            this.failedFilterBatches.delete(id);
        }
        if (merged.length > 0) {
            await this.flushFailedBatches();
            this.options.logger.info("merged failed filter batch into next poll", {
                chatId,
                messages: merged.length,
            });
        }
        return merged;
    }
    async handlePolledBatch(messages) {
        let failed = false;
        const mergedById = new Map(messages.map((message) => [message.messageId, message]));
        for (const chatId of new Set(messages.map((message) => message.chat.id))) {
            const previous = await this.takeFailedMessages(chatId);
            for (const message of previous)
                mergedById.set(message.messageId, message);
        }
        const mergedMessages = [...mergedById.values()].sort((a, b) => a.createdAt - b.createdAt);
        const candidates = mergedMessages.filter((message) => {
            if (message.senderType !== "user")
                return false;
            if (message.chat.kind !== "group")
                return false;
            if (this.options.config.policy.defaultDenyGroups) {
                if (!this.options.groupIds.has(message.chat.id))
                    return false;
            }
            const mode = this.options.groupModeFor?.(message.chat.id) ?? "work";
            if (mode === "silent")
                return false;
            if (mode === "mention_only" && !this.options.isMention(message))
                return false;
            return true;
        });
        if (candidates.length === 0)
            return;
        for (const message of candidates) {
            if (!this.options.isMention(message))
                continue;
            try {
                await this.options.onMessage(message, true);
            }
            catch (error) {
                failed = true;
                this.options.logger.error("polled mention handling failed", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
            }
        }
        const throwIfFailed = () => {
            if (failed)
                throw new Error("polled batch had failed messages; cursor not advanced");
        };
        const ownerId = this.options.ownerOpenId();
        const plain = candidates.filter((message) => !this.options.isMention(message) && message.sender.id !== ownerId);
        if (plain.length === 0) {
            throwIfFailed();
            return;
        }
        const fresh = plain.filter((message) => {
            const key = `${message.platform}:${message.messageId}`;
            return !this.options.dedup.has(key, message.chat.id) && !this.options.activeMessageIds.has(key);
        });
        if (fresh.length === 0) {
            throwIfFailed();
            return;
        }
        const capped = fresh;
        for (const message of capped) {
            this.options.activeMessageIds.add(`${message.platform}:${message.messageId}`);
        }
        const chatId = capped[0]?.chat.id ?? "unknown";
        const budget = this.options.config.budget.maxMessagesPerRun;
        const limitedMessages = capped.slice(0, budget);
        if (limitedMessages.length < capped.length) {
            await this.options.sendToApprover(`本轮消息超过预算，仅处理 ${limitedMessages.length}/${capped.length} 条；剩余留待下一轮。`);
            failed = true;
        }
        try {
            await this.options.dispatcher.enqueue({
                id: `scan:${chatId}:${limitedMessages[0]?.messageId ?? Date.now()}`,
                key: `${chatId}:scan`,
                keyConcurrency: this.options.config.concurrency.scanConcurrency,
                priority: 5,
                timeoutMs: this.options.config.concurrency.scanTimeoutMs,
                run: async (signal) => {
                    try {
                        await this.handlePolledBatchJob(limitedMessages, signal);
                    }
                    finally {
                        for (const message of capped) {
                            this.options.activeMessageIds.delete(`${message.platform}:${message.messageId}`);
                        }
                    }
                },
            });
        }
        catch (error) {
            for (const message of capped) {
                this.options.activeMessageIds.delete(`${message.platform}:${message.messageId}`);
            }
            this.options.logger.error("polled batch failed", {
                chatId,
                count: capped.length,
                error: toErrorMessage(error),
            });
            throw error;
        }
        if (failed) {
            throw new Error("polled batch had failed messages; cursor not advanced");
        }
    }
    shouldFetchFile(message, fileName) {
        if (message.sender.id === this.options.ownerOpenId())
            return true;
        if (this.options.isMention(message))
            return true;
        if (message.replyToMessageId || message.threadId)
            return true;
        const local = this.options.isFileRelevant?.(message, fileName);
        return local !== false;
    }
    async skipIrrelevantFile(message, content) {
        if ((message.documents?.length ?? 0) > 0)
            return false;
        const files = (message.attachments ?? []).filter((item) => item.kind === "file");
        if (files.length === 0 || !this.options.isFileRelevant)
            return false;
        for (const file of files) {
            const relevant = this.options.isFileRelevant(message, file.name ?? "", content);
            if (relevant === false) {
                await this.options.markProcessed(message);
                this.options.logger.info("irrelevant file skipped", {
                    messageId: message.messageId,
                    fileName: file.name,
                    chatId: message.chat.id,
                });
                return true;
            }
        }
        return false;
    }
    async enrichFile(message, _allowNearDuplicate = false) {
        const files = (message.attachments ?? []).filter((item) => item.kind === "file" && item.key);
        if (files.length === 0 || !this.options.platform.fetchResource) {
            return message;
        }
        const documents = [];
        const parts = [];
        for (const file of files.slice(0, 2)) {
            if (!this.shouldFetchFile(message, file.name ?? ""))
                continue;
            try {
                const resource = await this.options.platform.fetchResource(message.messageId, file.key, "file");
                if (resource.data.length > 8 * 1024 * 1024)
                    continue;
                const preview = await extractDocumentText(resource.data, resource.mime, file.name, {
                    maxChars: Math.min(DOCUMENT_STORE_MAX_CHARS, 12_000),
                    ...(this.options.config.ocr ? { ocr: this.options.config.ocr } : {}),
                });
                if (!preview)
                    continue;
                const messageId = file.messageId ?? message.messageId;
                const inspection = this.options.documentStore?.inspect(messageId, preview);
                const localRelevant = this.options.isFileRelevant?.(message, file.name ?? "", preview);
                const explicitContext = Boolean(message.replyToMessageId || message.threadId) ||
                    this.options.isMention(message) ||
                    message.sender.id === this.options.ownerOpenId();
                let decision;
                if (explicitContext) {
                    decision = "read";
                }
                else if (localRelevant === false) {
                    decision = "ignore";
                }
                else if (this.options.fileDecisionFor && inspection) {
                    decision = await this.options.fileDecisionFor({
                        message,
                        fileName: file.name ?? "未命名文件",
                        preview,
                        outline: inspection.outline.map((item) => item.title),
                        quality: inspection.quality,
                    });
                }
                if (!decision)
                    decision = localRelevant === true ? "read" : "ignore";
                if (decision === "ignore") {
                    this.options.logger.info("file skipped by context gate", {
                        messageId: message.messageId,
                        fileName: file.name,
                        chatId: message.chat.id,
                        previewChars: preview.length,
                        quality: inspection?.quality.score,
                    });
                    continue;
                }
                const text = decision === "read"
                    ? await extractDocumentText(resource.data, resource.mime, file.name, {
                        maxChars: DOCUMENT_STORE_MAX_CHARS,
                        ...(this.options.config.ocr ? { ocr: this.options.config.ocr } : {}),
                    })
                    : preview;
                if (!text)
                    continue;
                if (this.options.documentStore) {
                    const stored = await this.options.documentStore.save(message.chat.id, messageId, file.name, text);
                    documents.push({
                        messageId: stored.messageId,
                        ...(stored.name ? { name: stored.name } : {}),
                        path: stored.path,
                        chars: stored.chars,
                        text,
                    });
                }
                else {
                    parts.push(`[文件 ${file.name ?? ""}]\n${clip(text, 8000, file.name ?? "文件")}`);
                }
            }
            catch (error) {
                this.options.logger.warn("failed to analyze scanned file", {
                    messageId: message.messageId,
                    error: toErrorMessage(error),
                });
            }
        }
        if (documents.length > 0)
            return { ...message, documents };
        return parts.length > 0 ? { ...message, text: `${message.text}\n\n${parts.join("\n\n")}` } : message;
    }
    enrichedFileText(message) {
        return (message.documents
            ?.map((document) => document.text)
            .filter((text) => Boolean(text))
            .join("\n") ?? message.text);
    }
    async enrichFiles(messages, allowNearDuplicate = false) {
        return Promise.all(messages.map((message) => this.enrichFile(message, allowNearDuplicate)));
    }
    async rememberAttention(message, classification) {
        await this.loadAttentionBatches();
        const now = Date.now();
        for (const [key, value] of this.attentionBatches) {
            if (now - value.createdAt > 24 * 3600_000)
                this.attentionBatches.delete(key);
        }
        const id = `attention_${now}_${Math.random().toString(36).slice(2, 8)}`;
        this.attentionBatches.set(id, { id, createdAt: now, message, classification });
        while (this.attentionBatches.size > 50) {
            const oldest = [...this.attentionBatches.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
            if (!oldest)
                break;
            this.attentionBatches.delete(oldest.id);
        }
        await this.flushAttentionBatches();
        return id;
    }
    async sendAttentionNotice(message, classification) {
        const id = await this.rememberAttention(message, classification);
        const group = await this.groupLabel(message.chat.id, message.chat.name);
        const sender = await this.resolveSenderLabel(message);
        const text = [
            "群消息需要你关注",
            `群：${group}`,
            `发送人：${sender}`,
            `内容：${truncate(message.text, 200)}`,
            `判断：${classification.reason}`,
            `建议：${suggestedActionLabel(classification.actionability)}`,
        ].join("\n");
        const view = {
            title: `群消息需要关注 · ${group}`,
            headerMeta: { right: classification.actionability ?? "关注" },
            sections: [
                {
                    title: sender,
                    meta: formatLocalTime(message.createdAt),
                    detail: [
                        `内容：${truncate(message.text, 300)}`,
                        `判断：${classification.reason}`,
                        `建议：${suggestedActionLabel(classification.actionability)}`,
                    ].join("\n"),
                    ...(message.messageLink
                        ? { link: { label: "查看原消息", url: message.messageLink } }
                        : {}),
                },
            ],
            footer: "建任务后会进入私有分析；也可以仅知会或忽略。",
            actions: [
                { label: "建任务并分析", action: "attention_task", taskId: id, type: "primary" },
                { label: "仅知会", action: "attention_ack", taskId: id },
                { label: "忽略", action: "attention_ignore", taskId: id },
            ],
        };
        if (await this.options.sendOwnerNotification?.(view).catch(() => false))
            return true;
        if (await this.options.sendToApprover(text).catch(() => false))
            return true;
        return this.ownerDigest.queueNoticeRetry(view, text);
    }
    async routeRemainingParts(message, parts) {
        const uncertain = [];
        for (const part of parts) {
            if (!part.relevant || (part.ownership === "external" && (part.ownershipConfidence ?? 0) >= 0.6))
                continue;
            const reason = part.task?.title ? `${part.task.title}：${part.reason}` : part.reason;
            if ((part.ownerAttention || part.ownerAction) &&
                part.confidence >= (this.options.config.filter.minAttentionConfidence ?? 0.75)) {
                if (!await this.sendAttentionNotice(message, { ...part, reason }))
                    return false;
            }
            else if (part.ownerUncertain && part.confidence >= (this.options.config.filter.minUncertainConfidence ?? 0.65) &&
                part.confidence < (this.options.config.filter.minAttentionConfidence ?? 0.75)) {
                uncertain.push({ ...part, reason });
            }
        }
        const first = uncertain[0];
        if (first) {
            await this.ownerDigest.send([message], [{ ...first, messageId: message.messageId,
                    reason: uncertain.map((part) => part.reason).join("；") }]);
            await this.ownerDigest.flushPersist();
        }
        return true;
    }
    async actOnAttention(id, action) {
        await this.loadAttentionBatches();
        const batch = this.attentionBatches.get(id);
        if (!batch)
            return "关注项已过期或已处理";
        this.attentionBatches.delete(id);
        await this.flushAttentionBatches();
        if (action === "attention_ack")
            return "已仅知会，未建任务";
        if (action === "attention_ignore") {
            await this.options.recordFeedback?.(batch.message.chat.id, batch.message, "unrelated");
            return "已忽略，并记录为与 owner 无关";
        }
        if (action === "attention_task") {
            await this.options.recordFeedback?.(batch.message.chat.id, batch.message, "related");
            const task = await this.options.taskService.ensureTask(batch.message, batch.classification, "group_scan", { autoAnalyze: true });
            return task ? `已建任务并开始分析：${task.id}` : "建任务失败";
        }
        return "未知操作";
    }
    async handleGroupScan(message, signal) {
        if (message.sender.id === this.options.ownerOpenId())
            return;
        const enriched = await this.enrichFile(message, true);
        if (await this.skipIrrelevantFile(message, this.enrichedFileText(enriched)))
            return;
        if (this.isImageOnly(enriched)) {
            await this.rememberImageContext(enriched);
            await this.options.markProcessed(message);
            return;
        }
        const classification = await this.options.intentService.classifyOne(enriched, signal);
        if (!classification?.relevant)
            return;
        if (classification.ownership === "external" &&
            (classification.ownershipConfidence ?? 0) >= 0.6) {
            this.options.logger.info("ignored external ownership", {
                messageId: message.messageId,
                chatId: message.chat.id,
                reason: classification.ownershipReason ?? classification.reason,
            });
            await this.options.markProcessed(message);
            return;
        }
        const group = this.options.matters ? (await this.groupPolledThreads([message], signal))[0] : undefined;
        if (signal.aborted)
            throw signal.reason;
        if (group)
            await this.options.matters?.observe(message.chat.id, [group]);
        let handled = false;
        const parts = expandClassification(classification);
        const taskParts = parts.filter((part) => part.actionability === "task" &&
            part.ownerAction === true &&
            part.confidence >= this.options.config.filter.minTaskConfidence);
        if (taskParts.length > 0) {
            if (this.hasMedia(message)) {
                for (const [index, part] of taskParts.entries()) {
                    const task = await this.queueMediaApproval(enriched, part, {
                        isolated: taskParts.length > 1,
                        noMessageLink: index > 0,
                    });
                    if (task)
                        handled = true;
                }
            }
            else {
                for (const [index, part] of taskParts.entries()) {
                    const task = await this.options.taskService.ensureTask(enriched, part, "group_scan", { isolated: taskParts.length > 1, noMessageLink: index > 0,
                        ...(taskParts.length === 1 && group?.sameTaskId ? { sameTaskId: group.sameTaskId } : {}) });
                    if (task) {
                        handled = true;
                        await this.options.matters?.linkTask(message.chat.id, message.messageId, task);
                    }
                }
            }
            if (!await this.routeRemainingParts(enriched, parts.filter((part) => !taskParts.includes(part))))
                return;
        }
        else {
            if (this.options.groupAutoReply) {
                await this.options.groupAutoReply(enriched, classification, signal);
            }
            handled = await this.routeRemainingParts(enriched, parts);
        }
        if (handled)
            await this.options.markProcessed(message);
    }
    groupAutoReplyBudget() {
        return this.options.config.reply.groupAutoReply?.maxPerBatch ?? 1;
    }
    async groupPolledThreads(messages, signal) {
        if (!messages.length || !this.options.groupByThreads) {
            return messages.map((message) => ({ messages: [message] }));
        }
        let groups = [];
        try {
            groups = await this.options.groupByThreads(messages, signal);
        }
        catch (error) {
            this.options.logger.warn("polled thread grouping failed; keeping messages separate", {
                error: toErrorMessage(error),
            });
            return messages.map((message) => ({ messages: [message] }));
        }
        const byId = new Map(messages.map((message) => [message.messageId, message]));
        const used = new Set();
        const result = [];
        for (const { messageIds: ids, ...relation } of groups) {
            const thread = ids
                .map((id) => byId.get(id))
                .filter((message) => Boolean(message) && !used.has(message.messageId));
            if (thread.length === 0)
                continue;
            for (const message of thread)
                used.add(message.messageId);
            result.push({ messages: thread, ...relation });
        }
        for (const message of messages) {
            if (used.has(message.messageId))
                continue;
            result.push({ messages: [message] });
        }
        return result;
    }
    mergeThreadMessages(messages) {
        if (messages.length === 1)
            return messages[0];
        const sorted = [...messages].sort((a, b) => a.createdAt - b.createdAt);
        const first = sorted[0];
        const messageIds = [...new Set(sorted.flatMap((item) => (item.messageIds?.length ? item.messageIds : [item.messageId])))];
        const mentions = new Map();
        const attachments = new Map();
        for (const item of sorted) {
            for (const mention of item.mentions)
                mentions.set(mention.id, mention);
            for (const attachment of item.attachments ?? []) {
                attachments.set(`${attachment.kind}:${attachment.key ?? attachment.name ?? attachment.messageId ?? ""}`, attachment);
            }
        }
        const link = sorted.find((item) => item.messageLink)?.messageLink;
        return {
            ...first,
            messageIds,
            text: sorted
                .map((item) => `${item.sender.displayName ?? item.sender.id}: ${item.text}`)
                .join("\n"),
            mentions: [...mentions.values()],
            ...(attachments.size > 0 ? { attachments: [...attachments.values()] } : {}),
            ...(link ? { messageLink: link } : {}),
        };
    }
    async handlePolledBatchJob(messages, signal) {
        if (!this.options.filterEnabled) {
            await this.digestWithoutFilter(messages);
            return;
        }
        const enrichedAll = await this.enrichFiles(messages, true);
        const accepted = [];
        for (const message of enrichedAll) {
            if (await this.skipIrrelevantFile(message, this.enrichedFileText(message)))
                continue;
            if (this.isImageOnly(message)) {
                await this.rememberImageContext(message);
                await this.options.markProcessed(message);
                continue;
            }
            if (await this.options.attachRelatedFollowup?.(message)) {
                await this.options.markProcessed(message);
                continue;
            }
            accepted.push(message);
        }
        if (accepted.length === 0)
            return;
        const enriched = accepted;
        const first = enriched[0];
        const history = first
            ? this.options.chatContext
                .recent(`${first.platform}:${first.chat.id}`, 50)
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
        const extra = first
            ? this.options.historyFor?.(first.chat.id, enriched.map((message) => message.messageId)) ?? []
            : [];
        const historyById = new Map();
        for (const item of [...history, ...extra]) {
            historyById.set(item.messageId ?? `${item.time}:${item.text}`, item);
        }
        const mergedHistory = [...historyById.values()].sort((a, b) => a.time - b.time);
        const { items, stats } = await this.options.relevance().classify(enriched, signal, mergedHistory);
        if (stats.totalTokens > this.options.config.budget.maxTokensPerRun) {
            await this.options.sendToApprover(`本轮筛选 token 超预算：${stats.totalTokens}/${this.options.config.budget.maxTokensPerRun}，已停止后续批次。`);
        }
        if (stats.failures > 0) {
            const failed = stats.failedMessageIds;
            const log = this.options.logPath
                ? `日志：${this.options.logPath}`
                : "日志：journalctl -u atme-proxy";
            const failure = {
                kind: (stats.failureKind ?? "unknown"),
                message: stats.lastError ?? "筛选模型失败",
                ...(stats.model ? { model: stats.model } : {}),
                ...(stats.failureTimeoutMs ? { timeoutMs: stats.failureTimeoutMs } : {}),
            };
            const batchId = await this.rememberFailedBatch(enriched, enriched[0]?.chat.id ?? "unknown");
            const group = await this.groupLabel(enriched[0]?.chat.id ?? "unknown", enriched[0]?.chat.name);
            const text = [
                `筛选失败：${failed.length} 条消息未处理，已暂存待重试。`,
                `问题：${describeFilterFailure(failure)}`,
                `模型：${stats.model || "未知"}`,
                `技术原因：${truncate(failure.message, 500)}`,
                log,
                "可直接重试或跳过本轮。",
            ].join("\n");
            const filterChatId = enriched[0]?.chat.id ?? "unknown";
            await this.loadFilterFailureCooldown();
            const lastFailureNotice = this.filterFailureNotifiedAt.get(filterChatId) ?? 0;
            const shouldNotifyFailure = Date.now() - lastFailureNotice >= 10 * 60_000;
            if (shouldNotifyFailure) {
                this.filterFailureNotifiedAt.set(filterChatId, Date.now());
                this.flushFilterFailureCooldown();
            }
            if (this.options.sendOwnerNotification && shouldNotifyFailure) {
                const failedMessages = enriched.filter((message) => failed.includes(message.messageId));
                const failedLabels = await Promise.all(failedMessages.slice(0, 5).map((message) => this.resolveSenderLabel(message)));
                const sections = [
                    {
                        title: "筛选模型失败",
                        meta: failure.kind,
                        detail: [
                            `问题：${describeFilterFailure(failure)}`,
                            `模型：${stats.model || "未知"}`,
                            `技术原因：${truncate(failure.message, 500)}`,
                            log,
                        ].join("\n"),
                    },
                    ...failedMessages.slice(0, 5).map((message, index) => ({
                        title: failedLabels[index] ?? "成员",
                        meta: formatLocalTime(message.createdAt),
                        quote: truncate(message.text.replace(/\s+/g, " "), 180),
                        ...(message.messageLink
                            ? { link: { label: "查看原消息", url: message.messageLink } }
                            : {}),
                    })),
                ];
                const view = {
                    title: `筛选失败 · ${group}`,
                    headerMeta: { right: `${failed.length} 条` },
                    sections,
                    footer: "批次 1 小时内可操作；不会静默丢弃。发送 /模型 查看当前模型链、健康统计与切换建议。",
                    actions: [
                        { label: "重试本轮", action: "filter_retry", taskId: batchId, type: "primary" },
                        { label: "跳过本轮", action: "filter_skip", taskId: batchId },
                    ],
                };
                const sent = this.options.sendOwnerNotificationResult
                    ? await this.options.sendOwnerNotificationResult(view)
                    : {
                        ok: this.options.sendOwnerNotification
                            ? await this.options.sendOwnerNotification(view)
                            : false,
                    };
                if (sent.ok && sent.messageId) {
                    const batch = this.failedFilterBatches.get(batchId);
                    if (batch) {
                        batch.cardMessageId = sent.messageId;
                        await this.flushFailedBatches();
                    }
                }
                if (!sent.ok)
                    await this.options.sendToApprover(text);
            }
            else if (shouldNotifyFailure) {
                await this.options.sendToApprover(text);
            }
            else {
                this.options.logger.warn("filter failure notice suppressed by cooldown", {
                    chatId: filterChatId,
                    failed: failed.length,
                    error: failure.message,
                });
            }
        }
        const byId = new Map(items.map((item) => [item.messageId, item]));
        const failed = new Set(stats.failedMessageIds);
        const taskHandled = new Set();
        const processed = [];
        let autoReplied = 0;
        const groups = await this.groupPolledThreads(enriched.filter((m) => !failed.has(m.messageId)), signal);
        if (signal.aborted)
            throw signal.reason;
        if (first && groups.length) {
            const useful = groups.filter((group) => group.priorId || group.messages.some((m) => byId.get(m.messageId)?.relevant));
            if (useful.length)
                await this.options.matters?.observe(first.chat.id, useful);
        }
        for (const group of groups) {
            const active = group.messages.filter((message) => !failed.has(message.messageId));
            if (active.length === 0)
                continue;
            const groupItems = active
                .map((message) => byId.get(message.messageId))
                .filter((item) => Boolean(item?.relevant));
            for (const message of active) {
                if (byId.get(message.messageId)?.relevant)
                    this.appendContextForScan(message);
            }
            if (groupItems.length === 0) {
                for (const message of active)
                    await this.options.markProcessed(message);
                continue;
            }
            const external = groupItems.every((item) => item.ownership === "external" && (item.ownershipConfidence ?? 0) >= 0.6);
            if (external) {
                for (const message of active) {
                    const item = byId.get(message.messageId);
                    this.options.logger.info("ignored external ownership", {
                        messageId: message.messageId,
                        chatId: message.chat.id,
                        reason: item?.ownershipReason ?? item?.reason,
                    });
                    await this.options.markProcessed(message);
                }
                continue;
            }
            const merged = this.mergeThreadMessages(active);
            const parts = groupItems.filter((item) => !(item.ownership === "external" && (item.ownershipConfidence ?? 0) >= 0.6))
                .flatMap((item) => expandClassification(item));
            const remaining = new Map();
            const seenParts = new Set();
            const taskParts = parts.filter((part) => {
                if (part.actionability !== "task" ||
                    part.ownerAction !== true ||
                    part.confidence < this.options.config.filter.minTaskConfidence) {
                    const rest = remaining.get(part.messageId) ?? [];
                    rest.push(part);
                    remaining.set(part.messageId, rest);
                    return false;
                }
                const key = `${part.task?.topic ?? ""}|${part.task?.title ?? ""}`;
                if (seenParts.has(key))
                    return false;
                seenParts.add(key);
                return true;
            });
            if (taskParts.length > 0) {
                const hasMediaAny = active.some((message) => this.hasMedia(message));
                const taskOptions = (index) => ({
                    isolated: taskParts.length > 1 || active.length > 1,
                    noMessageLink: index > 0,
                });
                if (hasMediaAny) {
                    for (const [index, part] of taskParts.entries()) {
                        await this.queueMediaApproval(merged, part, taskOptions(index));
                    }
                }
                else {
                    for (const [index, part] of taskParts.entries()) {
                        const task = await this.options.taskService.ensureTask(merged, part, "group_scan", {
                            ...taskOptions(index),
                            ...(taskParts.length === 1 && group.sameTaskId ? { sameTaskId: group.sameTaskId } : {}),
                        });
                        if (task)
                            await this.options.matters?.linkTask(merged.chat.id, merged.messageId, task);
                    }
                }
                for (const message of active) {
                    const rest = remaining.get(message.messageId) ?? [];
                    if (!await this.routeRemainingParts(message, rest))
                        throw new Error("attention delivery failed");
                    taskHandled.add(message.messageId);
                }
            }
            else {
                for (const message of active) {
                    if (!byId.get(message.messageId)?.tasks?.length)
                        continue;
                    if (!await this.routeRemainingParts(message, remaining.get(message.messageId) ?? [])) {
                        throw new Error("attention delivery failed");
                    }
                    taskHandled.add(message.messageId);
                }
                if (this.options.groupAutoReply && autoReplied < this.groupAutoReplyBudget()) {
                    const replied = await this.options.groupAutoReply(merged, groupItems[0], signal);
                    if (replied)
                        autoReplied += 1;
                }
            }
            processed.push(...active);
        }
        const digestMessages = enriched.filter((message) => !failed.has(message.messageId) && !taskHandled.has(message.messageId));
        const digestIds = new Set(digestMessages.map((message) => message.messageId));
        const digestItems = items.filter((item) => digestIds.has(item.messageId));
        if (digestMessages.length > 0) {
            await this.ownerDigest.send(digestMessages, digestItems);
        }
        for (const message of processed)
            await this.options.markProcessed(message);
        this.options.logger.info("polled batch classified", {
            chatId: enriched[0]?.chat.id,
            messages: stats.messages,
            batches: stats.batches,
            tokens: stats.totalTokens,
            relevant: items.filter((item) => item.relevant).length,
        });
    }
    async runManualDigest(messages, signal) {
        const usable = messages.filter((message) => message.senderType === "user" && message.text.trim().length > 0);
        if (usable.length === 0)
            return 0;
        const enriched = await this.enrichFiles(usable);
        const first = enriched[0];
        const history = first
            ? this.options.chatContext
                .recent(`${first.platform}:${first.chat.id}`, 50)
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
        const extra = first
            ? this.options.historyFor?.(first.chat.id, enriched.map((message) => message.messageId)) ?? []
            : [];
        const historyById = new Map();
        for (const item of [...history, ...extra]) {
            historyById.set(item.messageId ?? `${item.time}:${item.text}`, item);
        }
        const mergedHistory = [...historyById.values()].sort((a, b) => a.time - b.time);
        const { items } = await this.options.relevance().classify(enriched, signal, mergedHistory);
        await this.ownerDigest.send(enriched, items, { force: true });
        return enriched.length;
    }
    async digestWithoutFilter(messages) {
        const usable = messages.filter((message) => message.senderType === "user" && message.text.trim().length > 0);
        if (usable.length === 0) {
            for (const message of messages)
                await this.options.markProcessed(message);
            return;
        }
        await this.ownerDigest.send(usable, [], { force: true });
        for (const message of messages)
            await this.options.markProcessed(message);
    }
    async resolveSenderLabel(message) {
        if (message.sender.displayName)
            return message.sender.displayName;
        try {
            const fetched = await this.options.platform.fetchMessage?.(message.messageId);
            if (fetched?.sender.displayName)
                return fetched.sender.displayName;
        }
        catch {
            // fall through to contact lookup / id
        }
        try {
            const name = await this.options.platform.fetchUserName?.(message.sender.id);
            if (name)
                return name;
        }
        catch {
            // keep id as last resort
        }
        return "成员";
    }
    isImageOnly(message) {
        const images = (message.attachments ?? []).filter((item) => item.kind === "image");
        if (images.length === 0)
            return false;
        const text = message.text
            .replace(/\[图片[^\]]*\]/gu, " ")
            .replace(/\[图片 OCR[^\]]*\][\s\S]*$/u, " ")
            .replace(/\s+/g, "")
            .trim();
        return text.length === 0;
    }
    async rememberImageContext(message) {
        this.options.chatContext.append(`${message.platform}:${message.chat.id}`, {
            messageId: message.messageId,
            senderId: message.sender.id,
            ...(message.sender.displayName ? { senderName: message.sender.displayName } : {}),
            text: message.text,
            at: message.createdAt,
            ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
            ...(message.threadId ? { threadId: message.threadId } : {}),
            mentionMe: false,
            mentionBot: false,
            ...(message.attachments ? { attachments: message.attachments } : {}),
            origin: "media_placeholder",
        }, {
            platform: message.platform,
            chatId: message.chat.id,
            ...(message.chat.name ? { chatName: message.chat.name } : {}),
        });
    }
    hasMedia(message) {
        return (message.attachments ?? []).some((attachment) => attachment.kind === "image" || attachment.kind === "file");
    }
    async queueMediaApproval(message, classification, options = {}) {
        const taskHint = classification.task ?? {
            title: truncate(message.text.replace(/\s+/g, " ").trim() || "待分析群媒体", 60),
        };
        const task = await this.options.taskService.ensureTask(message, { ...classification, task: taskHint }, "group_scan", {
            autoAnalyze: false,
            ...(options.isolated ? { isolated: true } : {}),
            ...(options.noMessageLink ? { noMessageLink: true } : {}),
        });
        if (task)
            await this.options.matters?.linkTask(message.chat.id, message.messageId, task);
        return task;
    }
    appendContextForScan(message) {
        if (!this.options.config.context.enabled)
            return;
        if (!this.options.config.context.storeRelevantScan)
            return;
        this.options.chatContext.append(`${message.platform}:${message.chat.id}`, {
            messageId: message.messageId,
            senderId: message.sender.id,
            ...(message.sender.displayName ? { senderName: message.sender.displayName } : {}),
            text: message.text,
            at: message.createdAt,
            ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
            ...(message.threadId ? { threadId: message.threadId } : {}),
            mentionMe: false,
            mentionBot: false,
            origin: "scan_relevant",
        }, {
            platform: message.platform,
            chatId: message.chat.id,
            ...(message.chat.name ? { chatName: message.chat.name } : {}),
        });
    }
}
function suggestedActionLabel(actionability) {
    switch (actionability) {
        case "task":
            return "转任务";
        case "question":
            return "可代答";
        case "fyi":
            return "仅知会";
        default:
            return "忽略";
    }
}
function clip(text, max, label) {
    if (text.length <= max)
        return text;
    return `${text.slice(0, max)}\n\n[已截断：${label} 原长 ${text.length} 字符，仅显示前 ${max} 字符]`;
}
//# sourceMappingURL=scan-service.js.map