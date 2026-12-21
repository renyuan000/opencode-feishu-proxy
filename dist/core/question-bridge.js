import { consumeOpenCodeEvents } from "./opencode-events.js";
import { toErrorMessage } from "./util.js";
const MAX_STATES = 100;
function normalizeQuestions(raw) {
    if (!Array.isArray(raw))
        return [];
    const questions = [];
    for (const item of raw) {
        if (!item || typeof item !== "object")
            continue;
        const record = item;
        const question = typeof record.question === "string" ? record.question.trim() : "";
        if (!question)
            continue;
        const options = [];
        if (Array.isArray(record.options)) {
            for (const option of record.options) {
                if (!option || typeof option !== "object")
                    continue;
                const opt = option;
                const label = typeof opt.label === "string" ? opt.label.trim() : "";
                if (!label)
                    continue;
                const description = typeof opt.description === "string" && opt.description.trim()
                    ? opt.description.trim()
                    : undefined;
                options.push({ label, ...(description ? { description } : {}) });
            }
        }
        questions.push({
            question,
            ...(typeof record.header === "string" && record.header.trim()
                ? { header: record.header.trim() }
                : {}),
            options,
            ...(record.multiple === true ? { multiple: true } : {}),
            ...(record.custom === true ? { custom: true } : {}),
        });
    }
    return questions;
}
function parseOptionTokens(text, question) {
    const raw = text.trim();
    if (!raw)
        return undefined;
    const tokens = raw
        .split(/[,，、;；\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    if (tokens.length === 0)
        return undefined;
    const labels = [];
    for (const token of tokens) {
        const index = Number(token);
        if (Number.isInteger(index) && index >= 1 && index <= question.options.length) {
            labels.push(question.options[index - 1].label);
            continue;
        }
        const matched = question.options.find((option) => option.label.toLowerCase() === token.toLowerCase());
        if (matched) {
            labels.push(matched.label);
            continue;
        }
        return undefined;
    }
    if (!question.multiple && labels.length > 1)
        return undefined;
    return [...new Set(labels)];
}
export function parseQuestionText(text, questions) {
    if (questions.length === 0)
        return undefined;
    if (questions.length === 1) {
        const question = questions[0];
        const parsed = parseOptionTokens(text, question);
        if (parsed)
            return [parsed];
        const single = text.trim();
        if (question.custom && single)
            return [[single]];
        const matched = question.options.find((option) => option.label.toLowerCase() === single.toLowerCase());
        if (matched)
            return [[matched.label]];
        return undefined;
    }
    const lines = text
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === questions.length) {
        const answers = [];
        for (let index = 0; index < questions.length; index += 1) {
            const question = questions[index];
            const line = lines[index];
            const parsed = parseOptionTokens(line, question);
            if (parsed) {
                answers.push(parsed);
                continue;
            }
            if (question.custom && line) {
                answers.push([line]);
                continue;
            }
            return undefined;
        }
        return answers;
    }
    if (questions.every((question) => !question.multiple)) {
        const tokens = text
            .split(/[,，、;；\s]+/)
            .map((item) => item.trim())
            .filter(Boolean);
        if (tokens.length === questions.length) {
            const answers = [];
            for (let index = 0; index < questions.length; index += 1) {
                const parsed = parseOptionTokens(tokens[index], questions[index]);
                if (!parsed)
                    return undefined;
                answers.push(parsed);
            }
            return answers;
        }
    }
    return undefined;
}
export class QuestionBridge {
    options;
    states = new Map();
    timers = new Map();
    submitting = new Set();
    abort;
    started = false;
    constructor(options) {
        this.options = options;
    }
    async start() {
        if (this.started)
            return;
        const client = this.options.bridge.getClient();
        if (!client.global?.event && !client.event?.subscribe) {
            this.options.logger.warn("opencode event subscribe unavailable; question bridge disabled");
            return;
        }
        this.started = true;
        this.abort = new AbortController();
        void this.reconcilePending();
        void consumeOpenCodeEvents(this.options.bridge, this.abort.signal, this.options.logger, (event) => this.handleEvent(event));
    }
    stop() {
        this.abort?.abort();
        this.abort = undefined;
        this.started = false;
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
        this.states.clear();
        this.submitting.clear();
    }
    scheduleTimeout(state) {
        const ttl = this.options.questionTimeoutMs ?? 15 * 60_000;
        if (!Number.isFinite(ttl) || ttl <= 0)
            return;
        this.clearTimer(state.requestId);
        const timer = setTimeout(() => {
            this.timers.delete(state.requestId);
            void this.expireQuestion(state.requestId);
        }, ttl);
        timer.unref?.();
        this.timers.set(state.requestId, timer);
    }
    clearTimer(requestId) {
        const timer = this.timers.get(requestId);
        if (!timer)
            return;
        clearTimeout(timer);
        this.timers.delete(requestId);
    }
    async expireQuestion(requestId) {
        const state = this.states.get(requestId);
        if (!state || state.resolved)
            return;
        try {
            await this.apiReject(state);
        }
        catch (error) {
            this.options.logger.warn("question auto-reject failed; keeping pending for retry", {
                requestId,
                error: toErrorMessage(error),
            });
            const retry = setTimeout(() => {
                this.timers.delete(requestId);
                void this.expireQuestion(requestId);
            }, 60_000);
            retry.unref?.();
            this.timers.set(requestId, retry);
            return;
        }
        state.resolved = "rejected";
        state.answers = [];
        await this.refresh(state);
        this.options.logger.warn("question timed out; auto-rejected", {
            requestId,
            sessionId: state.sessionId,
            questions: state.questions.length,
        });
        await this.options.notifyOwner?.([
            "OpenCode 问题请求超时，已自动拒绝以解除会话阻塞。",
            `ID：${requestId}`,
            `session：${state.sessionId ?? "unknown"}`,
            `问题数：${state.questions.length}`,
        ].join("\n"));
    }
    pendingCount() {
        return [...this.states.values()].filter((state) => !state.resolved).length;
    }
    pendingSessionIds() {
        return new Set([...this.states.values()]
            .filter((state) => !state.resolved && state.sessionId)
            .map((state) => state.sessionId));
    }
    view(requestId) {
        const state = this.states.get(requestId);
        if (!state)
            return undefined;
        return {
            requestId: state.requestId,
            ...(state.sessionId ? { sessionId: state.sessionId } : {}),
            questions: state.questions,
            ...(state.resolved ? { resolution: state.resolved } : {}),
            ...(state.answers ? { answers: state.answers } : {}),
        };
    }
    async selectOption(requestId, choice) {
        const state = this.states.get(requestId);
        if (!state)
            return { ok: false, message: "问题不存在或已处理" };
        if (state.resolved)
            return { ok: true, message: "该问题已处理" };
        const [qiRaw, oiRaw] = choice.split(":");
        const qi = Number(qiRaw);
        const oi = Number(oiRaw);
        const question = state.questions[qi];
        const option = question?.options[oi];
        if (!question || !option)
            return { ok: false, message: "无效选项" };
        const current = state.selections[qi] ?? [];
        if (question.multiple) {
            state.selections[qi] = current.includes(option.label)
                ? current.filter((item) => item !== option.label)
                : [...current, option.label];
        }
        else {
            state.selections[qi] = [option.label];
        }
        if (state.questions.length === 1 &&
            !question.multiple &&
            (state.selections[0]?.length ?? 0) > 0) {
            return this.submitAnswers(state, state.selections);
        }
        await this.refresh(state);
        return { ok: true, message: question.multiple ? "已更新选择，选好后点「提交」" : "已选择" };
    }
    async submit(requestId) {
        const state = this.states.get(requestId);
        if (!state)
            return { ok: false, message: "问题不存在或已处理" };
        if (state.resolved)
            return { ok: true, message: "该问题已处理" };
        const missing = state.questions.findIndex((_, index) => (state.selections[index]?.length ?? 0) === 0);
        if (missing >= 0)
            return { ok: false, message: `还有问题未选择（第 ${missing + 1} 题）` };
        return this.submitAnswers(state, state.selections);
    }
    async reject(requestId) {
        const state = this.states.get(requestId);
        if (!state)
            return { ok: false, message: "问题不存在或已处理" };
        if (state.resolved)
            return { ok: true, message: "该问题已处理" };
        try {
            await this.apiReject(state);
        }
        catch (error) {
            return { ok: false, message: toErrorMessage(error) };
        }
        state.resolved = "rejected";
        state.answers = [];
        this.clearTimer(state.requestId);
        await this.refresh(state);
        return { ok: true, message: "已拒绝问题" };
    }
    async answerText(text) {
        const states = [...this.states.values()]
            .filter((state) => !state.resolved)
            .sort((a, b) => a.createdAt - b.createdAt);
        if (states.length === 0)
            return { handled: false };
        if (states.length > 1) {
            return { handled: false };
        }
        const state = states[0];
        const answers = parseQuestionText(text, state.questions);
        if (!answers)
            return { handled: false };
        const strong = parseQuestionText(text, state.questions.map((q) => ({ ...q, custom: false })));
        if (!strong) {
            const value = text.trim();
            const hasCustom = state.questions.some((q) => q.custom);
            if (!hasCustom)
                return { handled: false };
            if (!value || value.length > 60)
                return { handled: false };
            if (/https?:\/\//i.test(value))
                return { handled: false };
            if (/^(?:请|帮我|麻烦|总结|查一下|看看|分析|搜索|打开|找一下|改一下|怎么|什么|为什么)/.test(value)) {
                return { handled: false };
            }
        }
        const result = await this.submitAnswers(state, answers);
        return { handled: true, message: result.message };
    }
    async submitAnswers(state, answers) {
        if (this.submitting.has(state.requestId)) {
            return { ok: true, message: "正在提交，请稍候" };
        }
        this.submitting.add(state.requestId);
        try {
            try {
                await this.apiReply(state, answers);
            }
            catch (error) {
                return { ok: false, message: toErrorMessage(error) };
            }
            state.resolved = "answered";
            state.answers = answers;
            state.selections = answers.map((items) => [...items]);
            this.clearTimer(state.requestId);
            await this.refresh(state);
            return { ok: true, message: "已提交答案" };
        }
        finally {
            this.submitting.delete(state.requestId);
        }
    }
    async apiReply(state, answers) {
        const client = this.options.bridge.getClient();
        if (!client.question?.reply)
            throw new Error("当前 OpenCode 不支持问题回复");
        const result = await client.question.reply({
            requestID: state.requestId,
            answers,
            ...(state.directory ? { directory: state.directory } : {}),
        });
        if (result?.error) {
            throw new Error(`问题回复失败：${JSON.stringify(result.error).slice(0, 300)}`);
        }
    }
    async apiReject(state) {
        const client = this.options.bridge.getClient();
        if (!client.question?.reject)
            throw new Error("当前 OpenCode 不支持拒绝问题");
        const result = await client.question.reject({
            requestID: state.requestId,
            ...(state.directory ? { directory: state.directory } : {}),
        });
        if (result?.error) {
            throw new Error(`拒绝问题失败：${JSON.stringify(result.error).slice(0, 300)}`);
        }
    }
    async reconcilePending() {
        const signal = this.abort?.signal;
        const client = this.options.bridge.getClient();
        if (!client.question?.list)
            return;
        const directories = [
            ...new Set((this.options.knownDirectories?.() ?? [])
                .map((value) => value.trim())
                .filter(Boolean)),
        ];
        const scopes = directories.length > 0 ? directories : [undefined];
        const items = [];
        const queried = new Set();
        try {
            for (const directory of scopes) {
                const result = await client.question
                    .list(directory ? { directory } : undefined)
                    .catch(() => undefined);
                if (signal?.aborted)
                    return;
                if (!result || result.error)
                    continue;
                if (directory)
                    queried.add(directory);
                const found = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
                for (const item of found)
                    items.push({ ...item, ...(directory ? { directory } : {}) });
            }
        }
        catch (error) {
            this.options.logger.debug("question pending sync failed", {
                error: toErrorMessage(error),
            });
            return;
        }
        const reconcileStartedAt = Date.now();
        const active = new Set();
        for (const item of items) {
            if (signal?.aborted)
                return;
            const id = String(item?.id ?? item?.requestID ?? "");
            if (id)
                active.add(id);
            await this.handleAsked({
                id: item?.id ?? item?.requestID,
                sessionID: item?.sessionID,
                ...(item?.directory ? { directory: item.directory } : {}),
                questions: item?.questions,
            });
        }
        for (const state of this.states.values()) {
            if (signal?.aborted)
                return;
            if (state.resolved || active.has(state.requestId))
                continue;
            if (state.directory && directories.length > 0 && !queried.has(state.directory))
                continue;
            if (reconcileStartedAt - state.createdAt < 15_000)
                continue;
            state.resolved = "answered";
            state.answers = [];
            this.clearTimer(state.requestId);
            await this.refresh(state);
            this.options.logger.info("question resolved externally", {
                requestId: state.requestId,
            });
        }
    }
    async handleEvent(event) {
        const type = typeof event?.type === "string" ? event.type : "";
        if (!type.startsWith("question."))
            return;
        const data = event?.data ?? event?.properties ?? event ?? {};
        if (type === "question.asked" || type === "question.v2.asked") {
            await this.handleAsked({
                id: data.id ?? data.requestID,
                sessionID: data.sessionID ?? data.sessionId,
                ...(typeof event?.directory === "string" && event.directory
                    ? { directory: event.directory }
                    : {}),
                questions: data.questions,
            });
            return;
        }
        const requestId = String(data.requestID ?? data.requestId ?? data.id ?? "");
        if (!requestId)
            return;
        if (type === "question.replied" || type === "question.v2.replied") {
            await this.handleReplied(requestId, Array.isArray(data.answers) ? data.answers : []);
            return;
        }
        if (type === "question.rejected" || type === "question.v2.rejected") {
            await this.handleRejected(requestId);
        }
    }
    async handleAsked(data) {
        const requestId = typeof data.id === "string" ? data.id.trim() : "";
        if (!requestId || this.states.has(requestId))
            return;
        const sessionId = typeof data.sessionID === "string" ? data.sessionID : "";
        const directory = (typeof data.directory === "string" && data.directory) ||
            (sessionId ? this.options.directoryFor?.(sessionId) : undefined);
        if (sessionId &&
            this.options.isKnownSession &&
            !this.options.isKnownSession(sessionId)) {
            this.options.logger.debug("ignoring question from unknown session", {
                requestId,
                sessionId,
            });
            return;
        }
        const questions = normalizeQuestions(data.questions);
        if (questions.length === 0)
            return;
        const state = {
            requestId,
            ...(typeof data.sessionID === "string" && data.sessionID
                ? { sessionId: data.sessionID }
                : {}),
            ...(directory ? { directory } : {}),
            questions,
            selections: questions.map(() => []),
            createdAt: Date.now(),
        };
        this.states.set(requestId, state);
        this.scheduleTimeout(state);
        while (this.states.size > MAX_STATES) {
            const oldest = [...this.states.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
            if (!oldest)
                break;
            if (!oldest.resolved)
                break;
            this.states.delete(oldest.requestId);
        }
        this.options.logger.info("question asked", {
            requestId,
            sessionId: state.sessionId,
            questions: questions.length,
        });
        await this.sendStateCard(state, this.buildView(state));
    }
    async sendStateCard(state, view) {
        const promise = (async () => {
            const sent = await this.options.send(view).catch((error) => {
                this.options.logger.warn("failed to send question card", {
                    requestId: state.requestId,
                    error: toErrorMessage(error),
                });
                return { ok: false };
            });
            if (sent.ok && sent.messageId)
                state.messageId = sent.messageId;
        })();
        state.sendPromise = promise;
        await promise;
        if (state.sendPromise === promise)
            state.sendPromise = undefined;
    }
    async handleReplied(requestId, rawAnswers) {
        const state = this.states.get(requestId);
        if (!state || state.resolved === "answered")
            return;
        const answers = Array.isArray(rawAnswers)
            ? rawAnswers.map((item) => Array.isArray(item) ? item.map(String) : item === undefined ? [] : [String(item)])
            : [];
        state.resolved = "answered";
        state.answers = answers;
        state.selections = state.questions.map((_, index) => answers[index] ?? []);
        this.clearTimer(requestId);
        await this.refresh(state);
    }
    async handleRejected(requestId) {
        const state = this.states.get(requestId);
        if (!state || state.resolved === "rejected")
            return;
        state.resolved = "rejected";
        state.answers = [];
        this.clearTimer(requestId);
        await this.refresh(state);
    }
    async refresh(state) {
        if (state.sendPromise)
            await state.sendPromise;
        const view = this.buildView(state);
        if (state.messageId && this.options.updateCard) {
            try {
                await this.options.updateCard(state.messageId, view);
                return;
            }
            catch (error) {
                this.options.logger.warn("failed to update question card", {
                    requestId: state.requestId,
                    messageId: state.messageId,
                    error: toErrorMessage(error),
                });
            }
        }
        await this.sendStateCard(state, view);
    }
    buildView(state) {
        const resolved = state.resolved;
        const sections = state.questions.map((question, qi) => {
            const lines = [question.question];
            if (question.options.length > 0) {
                lines.push("");
                question.options.forEach((option, oi) => {
                    lines.push(`${oi + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`);
                });
            }
            if (question.multiple)
                lines.push("（可多选，选好后点「提交」）");
            if (question.custom)
                lines.push("（也可直接私聊回复自定义答案）");
            const selected = state.selections[qi] ?? [];
            if (!resolved && selected.length > 0)
                lines.push(`当前选择：${selected.join("、")}`);
            if (resolved)
                lines.push(`答案：${(state.answers?.[qi] ?? []).join("、") || "（无）"}`);
            const actions = [];
            if (!resolved) {
                question.options.forEach((option, oi) => {
                    const active = selected.includes(option.label);
                    actions.push({
                        label: `${active ? "✓ " : ""}${oi + 1}. ${option.label}`,
                        action: "question_option",
                        taskId: state.requestId,
                        choice: `${qi}:${oi}`,
                        type: active ? "primary" : "default",
                    });
                });
            }
            return {
                title: question.header ?? `问题 ${qi + 1}`,
                meta: question.multiple ? "多选" : question.options.length > 0 ? "单选" : "自定义",
                detail: lines.join("\n"),
                ...(actions.length > 0 ? { actions } : {}),
            };
        });
        const needsSubmit = state.questions.length > 1 || state.questions.some((question) => question.multiple);
        const actions = resolved
            ? [{ label: "关闭", action: "card_dismiss", taskId: state.requestId, type: "default" }]
            : [
                ...(needsSubmit
                    ? [{ label: "提交", action: "question_submit", taskId: state.requestId, type: "primary" }]
                    : []),
                { label: "拒绝", action: "question_reject", taskId: state.requestId, type: "danger" },
            ];
        return {
            title: resolved
                ? resolved === "answered"
                    ? "问题已回答"
                    : "问题已拒绝"
                : "OpenCode 需要你确认",
            headerMeta: {
                right: state.sessionId ? `session ${state.sessionId.slice(0, 12)}` : "question",
            },
            sections,
            footer: resolved
                ? "已把处理结果同步给 OpenCode。"
                : "点击选项作答；也可直接私聊回复数字（如 1 或 1,3）或选项文字。",
            actions,
        };
    }
}
//# sourceMappingURL=question-bridge.js.map