import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";
function providerError(data) {
    const error = data
        ?.info?.error;
    if (!error)
        return undefined;
    const message = (typeof error.data?.message === "string" && error.data.message) ||
        (typeof error.message === "string" && error.message) ||
        (typeof error.data?.responseBody === "string" && error.data.responseBody) ||
        "OpenCode provider error";
    return new Error(`OpenCode provider error: ${message}`);
}
function lastAssistantMessageResult(messages) {
    const list = Array.isArray(messages)
        ? messages
        : Array.isArray(messages?.data)
            ? messages.data
            : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = (list[i] ?? {});
        const info = item.info;
        if (!info || info.role !== "assistant")
            continue;
        const text = (item.parts ?? [])
            .filter((part) => part?.type === "text")
            .map((part) => part?.text ?? "")
            .join("\n")
            .trim();
        if (info.error) {
            return { state: "aborted", error: formatError(info.error) };
        }
        if (typeof info.time?.completed === "number") {
            return text ? { state: "completed", text } : { state: "completed" };
        }
        return { state: "running" };
    }
    return { state: "none" };
}
async function readLastAssistantMessage(client, sessionId, directory) {
    const result = await client.session.messages({
        sessionID: sessionId,
        ...(directory ? { directory } : {}),
        limit: 10,
    });
    if (result.error)
        throw new Error(`list messages failed: ${formatError(result.error)}`);
    return lastAssistantMessageResult(result.data);
}
async function sessionStatus(client, sessionId, directory) {
    const result = await client.session.status(directory ? { directory } : undefined);
    if (result.error || !result.data)
        return "unknown";
    const entry = result.data[sessionId];
    if (!entry || typeof entry.type !== "string")
        return "idle";
    if (entry.type === "busy" || entry.type === "retry" || entry.type === "idle") {
        return entry.type;
    }
    return "unknown";
}
class PromptTracker {
    entries = new Map();
    start(sessionId) {
        const existing = this.entries.get(sessionId);
        if (existing) {
            existing.count += 1;
            return;
        }
        this.entries.set(sessionId, { startedAt: Date.now(), count: 1 });
    }
    end(sessionId) {
        const existing = this.entries.get(sessionId);
        if (!existing)
            return;
        if (existing.count <= 1)
            this.entries.delete(sessionId);
        else
            existing.count -= 1;
    }
    snapshot() {
        return [...this.entries.entries()].map(([sessionId, entry]) => ({
            sessionId,
            startedAt: entry.startedAt,
        }));
    }
}
async function fetchSessionStatuses(client) {
    try {
        const result = await client.session.status(undefined);
        if (result.error || !result.data)
            return {};
        const out = {};
        for (const [id, value] of Object.entries(result.data)) {
            const type = value?.type;
            out[id] =
                type === "busy" || type === "retry" || type === "idle" ? type : "unknown";
        }
        return out;
    }
    catch {
        return {};
    }
}
export class HttpOpenCodeBridge {
    options;
    logger;
    client;
    promptTracker = new PromptTracker();
    constructor(options) {
        this.options = options;
        this.logger = options.logger ?? createLogger({ scope: "opencode" });
        const auth = options.password
            ? `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`
            : undefined;
        this.client = createOpencodeClient({
            baseUrl: options.baseUrl,
            ...(auth
                ? {
                    fetch: ((input, init) => {
                        const headers = new Headers(init?.headers);
                        headers.set("authorization", auth);
                        return fetch(input, { ...init, headers });
                    }),
                }
                : {}),
        });
    }
    getClient() {
        return this.client;
    }
    getInfo() {
        return { baseUrl: this.options.baseUrl, mode: "http" };
    }
    async healthCheck() {
        try {
            const result = await this.client.provider.list({});
            if (result.error || !result.data) {
                return { ok: false, detail: formatError(result.error) };
            }
            const connected = result.data.connected ?? [];
            return {
                ok: true,
                detail: connected.length > 0
                    ? `providers: ${connected.join(", ")}`
                    : "providers: none connected",
            };
        }
        catch (error) {
            return { ok: false, detail: toErrorMessage(error) };
        }
    }
    async createSession(input) {
        const result = await this.client.session.create({
            title: input.title,
            directory: input.directory,
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.model
                ? { model: { id: input.model.modelID, providerID: input.model.providerID } }
                : {}),
            ...(input.permission ? { permission: input.permission } : {}),
        }, input.signal ? { signal: input.signal } : undefined);
        if (result.error || !result.data) {
            throw new Error(`createSession failed: ${formatError(result.error)}`);
        }
        return result.data.id;
    }
    async prompt(sessionId, input) {
        this.promptTracker.start(sessionId);
        try {
            const result = await this.client.session.prompt({
                sessionID: sessionId,
                directory: input.directory,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.model
                    ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
                    : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.system ? { system: input.system } : {}),
                parts: [
                    { type: "text", text: input.text },
                    ...(input.attachments ?? []).map((attachment) => ({
                        type: "file",
                        mime: attachment.mime,
                        url: attachment.url,
                        ...(attachment.filename ? { filename: attachment.filename } : {}),
                    })),
                ],
            }, input.signal ? { signal: input.signal } : undefined);
            if (result.error || !result.data) {
                throw new Error(`prompt failed: ${formatError(result.error)}`);
            }
            const provider = providerError(result.data);
            if (provider)
                throw provider;
            const parts = result.data.parts ?? [];
            const text = parts
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim();
            if (!text)
                throw new Error("OpenCode returned no text");
            return text;
        }
        finally {
            this.promptTracker.end(sessionId);
        }
    }
    async promptWithUsage(sessionId, input) {
        this.promptTracker.start(sessionId);
        try {
            const result = await this.client.session.prompt({
                sessionID: sessionId,
                directory: input.directory,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.model
                    ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
                    : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.system ? { system: input.system } : {}),
                parts: [
                    { type: "text", text: input.text },
                    ...(input.attachments ?? []).map((attachment) => ({
                        type: "file",
                        mime: attachment.mime,
                        url: attachment.url,
                        ...(attachment.filename ? { filename: attachment.filename } : {}),
                    })),
                ],
            }, input.signal ? { signal: input.signal } : undefined);
            if (result.error || !result.data) {
                throw new Error(`prompt failed: ${formatError(result.error)}`);
            }
            const provider = providerError(result.data);
            if (provider)
                throw provider;
            const text = (result.data.parts ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim();
            if (!text)
                throw new Error("OpenCode returned no text");
            const usage = {
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                cacheRead: 0,
                cacheWrite: 0,
            };
            for (const part of result.data.parts ?? []) {
                if (part.type !== "step-finish")
                    continue;
                usage.promptTokens += part.tokens.input;
                usage.completionTokens += part.tokens.output;
                usage.totalTokens += part.tokens.total ?? part.tokens.input + part.tokens.output + part.tokens.reasoning;
                usage.cacheRead = (usage.cacheRead ?? 0) + (part.tokens.cache?.read ?? 0);
                usage.cacheWrite = (usage.cacheWrite ?? 0) + (part.tokens.cache?.write ?? 0);
                usage.contextTokens = Math.max(usage.contextTokens ?? 0, part.tokens.input);
            }
            return { text, usage };
        }
        finally {
            this.promptTracker.end(sessionId);
        }
    }
    async summarizeSession(sessionId, model, directory) {
        const result = await this.client.session.summarize({
            path: { id: sessionId },
            ...(directory ? { query: { directory } } : {}),
            ...(model ? { body: model } : {}),
        });
        if (result.error)
            throw new Error(`summarizeSession failed: ${formatError(result.error)}`);
    }
    async readSessionContext(sessionId, _directory) {
        const v2 = this.client.v2?.session;
        if (typeof v2?.context !== "function")
            return [];
        const result = await v2.context({ sessionID: sessionId });
        if (result?.error)
            throw new Error(`readSessionContext failed: ${formatError(result.error)}`);
        return decodeSessionContextMessages(result?.data ?? result);
    }
    async updatePermission(sessionId, permission, directory) {
        const result = await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            permission,
        });
        if (result.error)
            throw new Error(`updatePermission failed: ${formatError(result.error)}`);
    }
    async switchAgent(sessionId, agent) {
        const result = await this.client.v2.session.switchAgent({ sessionID: sessionId, agent });
        if (result.error)
            throw new Error(`switchAgent failed: ${formatError(result.error)}`);
    }
    async switchModel(sessionId, model) {
        const result = await this.client.v2.session.switchModel({
            sessionID: sessionId,
            model: { id: model.modelID, providerID: model.providerID },
        });
        if (result.error)
            throw new Error(`switchModel failed: ${formatError(result.error)}`);
    }
    async getSession(sessionId, directory) {
        const result = await this.client.session.get({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error) {
            if (isNotFoundError(result.error))
                return undefined;
            throw new Error(`getSession failed: ${formatError(result.error)}`);
        }
        if (!result.data)
            throw new Error("getSession returned no data");
        return toSessionInfo(result.data);
    }
    async archiveSession(sessionId, directory) {
        await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            time: { archived: Date.now() },
        });
    }
    async renameSession(sessionId, title, directory) {
        const result = await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            title,
        });
        if (result?.error) {
            throw new Error(`renameSession failed: ${formatError(result.error)}`);
        }
    }
    async listChildren(sessionId, directory) {
        const result = await this.client.session.children({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error || !result.data)
            return [];
        return result.data.map(toSessionInfo);
    }
    async deleteSession(sessionId) {
        try {
            const result = await this.client.session.delete({ sessionID: sessionId });
            if (result?.error) {
                throw new Error(`deleteSession failed: ${formatError(result.error)}`);
            }
        }
        catch (error) {
            this.logger.warn("failed to delete OpenCode session", {
                sessionId,
                error: toErrorMessage(error),
            });
            throw error;
        }
    }
    async sessionStatuses() {
        return fetchSessionStatuses(this.client);
    }
    activePrompts() {
        return this.promptTracker.snapshot();
    }
    async abort(sessionId, directory) {
        const result = await this.client.session.abort({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error)
            throw new Error(`abort session failed: ${formatError(result.error)}`);
    }
    async readLastAssistantMessage(sessionId, directory) {
        return readLastAssistantMessage(this.client, sessionId, directory);
    }
    async sessionStatus(sessionId, directory) {
        return sessionStatus(this.client, sessionId, directory);
    }
    async clearSessionMessages(sessionId, directory, keepRecent = 0) {
        const sessionClient = this.client.session;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
            const listed = await sessionClient.messages({
                sessionID: sessionId,
                ...(directory ? { directory } : {}),
            });
            if (listed?.error)
                throw new Error(`list session messages failed: ${formatError(listed.error)}`);
            const messages = Array.isArray(listed?.data) ? listed.data : [];
            if (messages.length <= keepRecent)
                return;
            const excess = messages.slice(0, messages.length - keepRecent);
            for (const message of excess) {
                const messageID = message?.info?.id;
                if (!messageID)
                    continue;
                const deleted = await sessionClient.deleteMessage({ sessionID: sessionId, messageID });
                if (deleted?.error)
                    throw new Error(`delete session message failed: ${formatError(deleted.error)}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("session messages were not cleared");
    }
}
export class InjectedOpenCodeBridge {
    client;
    logger;
    promptTracker = new PromptTracker();
    constructor(client, logger) {
        this.client = client;
        this.logger = logger ?? createLogger({ scope: "opencode" });
    }
    getInfo() {
        return { baseUrl: "injected", mode: "injected" };
    }
    async healthCheck() {
        return { ok: true, detail: "injected bridge" };
    }
    getClient() {
        return this.client;
    }
    async createSession(input) {
        const result = await this.client.session.create({
            title: input.title,
            directory: input.directory,
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.parentID ? { parentID: input.parentID } : {}),
            ...(input.model
                ? { model: { id: input.model.modelID, providerID: input.model.providerID } }
                : {}),
            ...(input.permission ? { permission: input.permission } : {}),
        }, input.signal ? { signal: input.signal } : undefined);
        if (result.error || !result.data) {
            throw new Error(`createSession failed: ${formatError(result.error)}`);
        }
        return result.data.id;
    }
    async prompt(sessionId, input) {
        this.promptTracker.start(sessionId);
        try {
            const result = await this.client.session.prompt({
                sessionID: sessionId,
                directory: input.directory,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.model
                    ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
                    : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.system ? { system: input.system } : {}),
                parts: [
                    { type: "text", text: input.text },
                    ...(input.attachments ?? []).map((attachment) => ({
                        type: "file",
                        mime: attachment.mime,
                        url: attachment.url,
                        ...(attachment.filename ? { filename: attachment.filename } : {}),
                    })),
                ],
            }, input.signal ? { signal: input.signal } : undefined);
            if (result.error || !result.data) {
                throw new Error(`prompt failed: ${formatError(result.error)}`);
            }
            const provider = providerError(result.data);
            if (provider)
                throw provider;
            const text = (result.data.parts ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim();
            if (!text)
                throw new Error("OpenCode returned no text");
            return text;
        }
        finally {
            this.promptTracker.end(sessionId);
        }
    }
    async promptWithUsage(sessionId, input) {
        this.promptTracker.start(sessionId);
        try {
            const result = await this.client.session.prompt({
                sessionID: sessionId,
                directory: input.directory,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(input.model
                    ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
                    : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.system ? { system: input.system } : {}),
                parts: [
                    { type: "text", text: input.text },
                    ...(input.attachments ?? []).map((attachment) => ({
                        type: "file",
                        mime: attachment.mime,
                        url: attachment.url,
                        ...(attachment.filename ? { filename: attachment.filename } : {}),
                    })),
                ],
            }, input.signal ? { signal: input.signal } : undefined);
            if (result.error || !result.data) {
                throw new Error(`prompt failed: ${formatError(result.error)}`);
            }
            const provider = providerError(result.data);
            if (provider)
                throw provider;
            const text = (result.data.parts ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim();
            if (!text)
                throw new Error("OpenCode returned no text");
            const usage = {
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                cacheRead: 0,
                cacheWrite: 0,
            };
            for (const part of result.data.parts ?? []) {
                if (part.type !== "step-finish")
                    continue;
                usage.promptTokens += part.tokens.input;
                usage.completionTokens += part.tokens.output;
                usage.totalTokens += part.tokens.total ?? part.tokens.input + part.tokens.output + part.tokens.reasoning;
                usage.cacheRead = (usage.cacheRead ?? 0) + (part.tokens.cache?.read ?? 0);
                usage.cacheWrite = (usage.cacheWrite ?? 0) + (part.tokens.cache?.write ?? 0);
                usage.contextTokens = Math.max(usage.contextTokens ?? 0, part.tokens.input);
            }
            return { text, usage };
        }
        finally {
            this.promptTracker.end(sessionId);
        }
    }
    async readSessionContext(sessionId, _directory) {
        const v2 = this.client.v2?.session;
        if (typeof v2?.context !== "function")
            return [];
        const result = await v2.context({ sessionID: sessionId });
        if (result?.error)
            throw new Error(`readSessionContext failed: ${formatError(result.error)}`);
        return decodeSessionContextMessages(result?.data ?? result);
    }
    async updatePermission(sessionId, permission, directory) {
        const result = await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            permission,
        });
        if (result.error)
            throw new Error(`updatePermission failed: ${formatError(result.error)}`);
    }
    async switchAgent(sessionId, agent) {
        const result = await this.client.v2.session.switchAgent({ sessionID: sessionId, agent });
        if (result.error)
            throw new Error(`switchAgent failed: ${formatError(result.error)}`);
    }
    async switchModel(sessionId, model) {
        const result = await this.client.v2.session.switchModel({
            sessionID: sessionId,
            model: { id: model.modelID, providerID: model.providerID },
        });
        if (result.error)
            throw new Error(`switchModel failed: ${formatError(result.error)}`);
    }
    async getSession(sessionId, directory) {
        const result = await this.client.session.get({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error) {
            if (isNotFoundError(result.error))
                return undefined;
            throw new Error(`getSession failed: ${formatError(result.error)}`);
        }
        if (!result.data)
            throw new Error("getSession returned no data");
        return toSessionInfo(result.data);
    }
    async archiveSession(sessionId, directory) {
        await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            time: { archived: Date.now() },
        });
    }
    async renameSession(sessionId, title, directory) {
        const result = await this.client.session.update({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
            title,
        });
        if (result?.error) {
            throw new Error(`renameSession failed: ${formatError(result.error)}`);
        }
    }
    async listChildren(sessionId, directory) {
        const result = await this.client.session.children({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error || !result.data)
            return [];
        return result.data.map(toSessionInfo);
    }
    async deleteSession(sessionId) {
        try {
            const result = await this.client.session.delete({ sessionID: sessionId });
            if (result?.error) {
                throw new Error(`deleteSession failed: ${formatError(result.error)}`);
            }
        }
        catch (error) {
            this.logger.warn("failed to delete OpenCode session", {
                sessionId,
                error: toErrorMessage(error),
            });
            throw error;
        }
    }
    async sessionStatuses() {
        return fetchSessionStatuses(this.client);
    }
    activePrompts() {
        return this.promptTracker.snapshot();
    }
    async abort(sessionId, directory) {
        const result = await this.client.session.abort({
            sessionID: sessionId,
            ...(directory ? { directory } : {}),
        });
        if (result.error)
            throw new Error(`abort session failed: ${formatError(result.error)}`);
    }
    async readLastAssistantMessage(sessionId, directory) {
        return readLastAssistantMessage(this.client, sessionId, directory);
    }
    async sessionStatus(sessionId, directory) {
        return sessionStatus(this.client, sessionId, directory);
    }
    async clearSessionMessages(sessionId, directory, keepRecent = 0) {
        const sessionClient = this.client.session;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
            const listed = await sessionClient.messages({
                sessionID: sessionId,
                ...(directory ? { directory } : {}),
            });
            if (listed?.error)
                throw new Error(`list session messages failed: ${formatError(listed.error)}`);
            const messages = Array.isArray(listed?.data) ? listed.data : [];
            if (messages.length <= keepRecent)
                return;
            const excess = messages.slice(0, messages.length - keepRecent);
            for (const message of excess) {
                const messageID = message?.info?.id;
                if (!messageID)
                    continue;
                const deleted = await sessionClient.deleteMessage({ sessionID: sessionId, messageID });
                if (deleted?.error)
                    throw new Error(`delete session message failed: ${formatError(deleted.error)}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("session messages were not cleared");
    }
}
export function repoById(repos, id) {
    return repos.find((repo) => repo.id === id);
}
function toSessionInfo(session) {
    const model = typeof session.model?.id === "string" && typeof session.model?.providerID === "string"
        ? { providerID: session.model.providerID, modelID: session.model.id }
        : undefined;
    return {
        id: session.id,
        title: session.title,
        directory: session.directory,
        ...(session.parentID ? { parentID: session.parentID } : {}),
        ...(session.time?.archived ? { timeArchived: session.time.archived } : {}),
        ...(model ? { model } : {}),
    };
}
function decodeSessionContextMessages(raw) {
    const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.data)
            ? (raw.data)
            : Array.isArray(raw?.data?.data)
                ? (raw.data.data)
                : [];
    const messages = [];
    for (const item of list) {
        if (!item || typeof item !== "object")
            continue;
        const record = item;
        const id = typeof record.id === "string" ? record.id : "";
        const time = record.time;
        const at = typeof time?.created === "number" ? time.created : 0;
        const type = record.type;
        if (type === "user") {
            const text = typeof record.text === "string" ? record.text.trim() : "";
            if (!text)
                continue;
            messages.push({ id, role: "user", text, at });
            continue;
        }
        if (type === "assistant") {
            const content = Array.isArray(record.content) ? record.content : [];
            const text = content
                .filter((part) => Boolean(part) && part.type === "text" &&
                typeof part.text === "string")
                .map((part) => part.text)
                .join("\n")
                .trim();
            if (!text)
                continue;
            messages.push({ id, role: "assistant", text, at });
            continue;
        }
        if (type === "compaction") {
            const text = typeof record.summary === "string" ? record.summary.trim() : "";
            if (text)
                messages.push({ id, role: "other", text: `[compaction] ${text}`, at });
        }
    }
    return messages;
}
function isNotFoundError(error) {
    const value = error;
    return (value?.name === "NotFoundError" ||
        value?.status === 404 ||
        value?.statusCode === 404 ||
        value?.data?.status === 404 ||
        value?.data?.statusCode === 404);
}
function formatError(error) {
    if (!error)
        return "unknown error";
    if (error instanceof Error)
        return error.message;
    if (typeof error === "string")
        return error;
    try {
        return JSON.stringify(error);
    }
    catch {
        return String(error);
    }
}
//# sourceMappingURL=opencode.js.map