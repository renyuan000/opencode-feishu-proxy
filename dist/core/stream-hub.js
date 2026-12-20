import { consumeOpenCodeEvents } from "./opencode-events.js";
import { toErrorMessage } from "./util.js";
export class OpenCodeStreamHub {
    options;
    sessions = new Map();
    abort;
    started = false;
    unavailable = false;
    constructor(options) {
        this.options = options;
    }
    start() {
        if (this.started)
            return;
        const client = this.options.bridge.getClient();
        if (!client?.global?.event && !client?.event?.subscribe) {
            this.unavailable = true;
            this.options.logger.warn("opencode event subscribe unavailable; streaming cards disabled");
            return;
        }
        this.started = true;
        this.abort = new AbortController();
        void consumeOpenCodeEvents(this.options.bridge, this.abort.signal, this.options.logger, (event) => this.handleEvent(event), this.options.reconnectDelayMs);
    }
    stop() {
        this.abort?.abort();
        this.abort = undefined;
        this.started = false;
        this.sessions.clear();
    }
    subscribe(sessionId, listener) {
        let state = this.sessions.get(sessionId);
        if (!state) {
            state = { parts: new Map(), listeners: new Set() };
            this.sessions.set(sessionId, state);
        }
        if (state.listeners.size === 0)
            state.parts.clear();
        state.listeners.add(listener);
        return () => {
            const current = this.sessions.get(sessionId);
            if (!current)
                return;
            current.listeners.delete(listener);
            if (current.listeners.size === 0)
                this.sessions.delete(sessionId);
        };
    }
    activeSessionCount() {
        return this.sessions.size;
    }
    handleEvent(event) {
        if (!event || typeof event !== "object")
            return;
        const type = typeof event.type === "string" ? event.type : "";
        const data = (event.data ?? event.properties ?? event);
        const sessionId = String(data.sessionID ?? data.sessionId ?? "");
        if (!sessionId)
            return;
        const state = this.sessions.get(sessionId);
        if (!state || state.listeners.size === 0)
            return;
        if (type === "message.part.delta") {
            const field = String(data.field ?? "text");
            if (field !== "text")
                return;
            const delta = typeof data.delta === "string" ? data.delta : "";
            if (!delta)
                return;
            const partId = `part:${String(data.partID ?? data.partId ?? "text")}`;
            const messageId = typeof data.messageID === "string"
                ? data.messageID
                : typeof data.messageId === "string"
                    ? data.messageId
                    : undefined;
            const existing = state.parts.get(partId);
            state.parts.set(partId, {
                text: `${existing?.text ?? ""}${delta}`,
                ...(messageId ?? existing?.messageId
                    ? { messageId: messageId ?? existing?.messageId }
                    : {}),
            });
            this.emit(sessionId, state);
            return;
        }
        if (type === "session.next.text.delta") {
            const delta = typeof data.delta === "string" ? data.delta : "";
            if (!delta)
                return;
            const partId = `text:${String(data.textID ?? data.partID ?? data.textId ?? "text")}`;
            const messageId = typeof data.assistantMessageID === "string"
                ? data.assistantMessageID
                : typeof data.messageID === "string"
                    ? data.messageID
                    : undefined;
            const existing = state.parts.get(partId);
            state.parts.set(partId, {
                text: `${existing?.text ?? ""}${delta}`,
                ...(messageId ?? existing?.messageId
                    ? { messageId: messageId ?? existing?.messageId }
                    : {}),
            });
            this.emit(sessionId, state);
            return;
        }
        if (type === "message.part.updated") {
            const part = data.part;
            if (!part || part.type !== "text" || part.synthetic || part.ignored)
                return;
            if (typeof part.text !== "string")
                return;
            const partId = `part:${String(part.id ?? data.partID ?? "text")}`;
            const messageId = typeof part.messageID === "string"
                ? part.messageID
                : typeof data.messageID === "string"
                    ? data.messageID
                    : undefined;
            state.parts.set(partId, {
                text: part.text,
                ...(messageId ? { messageId } : {}),
            });
            this.emit(sessionId, state);
            return;
        }
        if (type === "session.next.text.started") {
            const partId = `text:${String(data.textID ?? data.partID ?? data.textId ?? "text")}`;
            if (!state.parts.has(partId)) {
                const messageId = typeof data.assistantMessageID === "string"
                    ? data.assistantMessageID
                    : typeof data.messageID === "string"
                        ? data.messageID
                        : undefined;
                state.parts.set(partId, { text: "", ...(messageId ? { messageId } : {}) });
            }
        }
    }
    combinedText(state) {
        const entries = [...state.parts.entries()]
            .map(([key, part]) => ({
            key,
            text: part.text.trim(),
            messageId: part.messageId,
            source: key.startsWith("text:") ? "text" : "part",
        }))
            .filter((entry) => Boolean(entry.text));
        const kept = entries.filter((entry) => {
            if (!entry.messageId)
                return true;
            return !entries.some((other) => {
                if (other.key === entry.key)
                    return false;
                if (other.source === entry.source)
                    return false;
                if (other.messageId && other.messageId !== entry.messageId)
                    return false;
                if (other.text === entry.text) {
                    return entry.source === "text" || other.source === "part";
                }
                if (!other.text.includes(entry.text))
                    return false;
                if (other.text.length > entry.text.length)
                    return true;
                return false;
            });
        });
        return kept.map((entry) => entry.text).join("\n").trim();
    }
    emit(sessionId, state) {
        const text = this.combinedText(state);
        if (!text)
            return;
        for (const listener of [...state.listeners]) {
            try {
                listener(text);
            }
            catch (error) {
                this.options.logger.warn("opencode stream listener failed", {
                    sessionId,
                    error: toErrorMessage(error),
                });
            }
        }
    }
}
//# sourceMappingURL=stream-hub.js.map