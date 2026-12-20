import { toErrorMessage } from "./util.js";
const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_PREVIEW_CHARS = 400;
const DEFAULT_MAX_CHARS = 3_500;
const CAVEMAN_PREVIEW_CHARS = 120;
function clipPreview(text, maxChars) {
    const value = text.trim();
    if (value.length <= maxChars)
        return value;
    const marker = `\n…（前略 ${value.length - maxChars} 字）\n`;
    const keep = Math.max(0, maxChars - marker.length);
    return `${marker}${value.slice(value.length - keep)}`;
}
function cavemanPreview(text, maxChars) {
    const cleaned = text
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`_~-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned)
        return "";
    const cap = Math.max(40, Math.min(maxChars, CAVEMAN_PREVIEW_CHARS));
    return cleaned.length <= cap ? cleaned : `…${cleaned.slice(cleaned.length - cap)}`;
}
export class FlowCard {
    options;
    intervalMs;
    previewChars;
    maxChars;
    caveman;
    now;
    latest = "";
    permissions = [];
    renderedKey = "";
    lastUpdateAt = 0;
    timer;
    chain = Promise.resolve();
    cardId;
    finished = false;
    disabled = false;
    failed = false;
    expanded = false;
    lastError;
    finalizedText;
    constructor(options) {
        this.options = options;
        this.intervalMs = Math.max(200, options.intervalMs ?? DEFAULT_INTERVAL_MS);
        this.previewChars = Math.max(80, options.previewChars ?? DEFAULT_PREVIEW_CHARS);
        this.maxChars = Math.max(this.previewChars, options.maxChars ?? DEFAULT_MAX_CHARS);
        this.caveman = options.caveman ?? false;
        this.now = options.now ?? (() => Date.now());
    }
    get messageId() {
        return this.cardId;
    }
    get active() {
        return Boolean(this.cardId);
    }
    get isExpanded() {
        return this.expanded;
    }
    get lastUpdateError() {
        return this.lastError;
    }
    schedule(delayMs) {
        if (this.timer || this.finished || this.disabled || this.failed)
            return;
        const timer = setTimeout(() => {
            this.timer = undefined;
            this.enqueueFlush();
        }, Math.max(0, delayMs));
        timer.unref?.();
        this.timer = timer;
    }
    push(text) {
        if (this.finished || this.disabled)
            return;
        const value = text.trim();
        if (!value || value === this.latest)
            return;
        this.latest = value;
        this.schedule(this.nextDelay());
    }
    permissionsKey(items) {
        return items
            .map((item) => `${item.requestId}\u0000${item.permission}\u0000${item.patterns.join("|")}`)
            .join("\u0001");
    }
    setPermissions(permissions) {
        const key = this.permissionsKey(permissions);
        if (key === this.permissionsKey(this.permissions))
            return;
        this.permissions = permissions;
        this.schedule(0);
    }
    nextDelay() {
        if (!this.cardId)
            return this.intervalMs;
        const remain = this.intervalMs - (this.now() - this.lastUpdateAt);
        return remain > 0 ? remain : 0;
    }
    viewText(text) {
        if (this.expanded)
            return clipPreview(text, this.maxChars);
        if (this.caveman && !this.finished) {
            return cavemanPreview(text, this.previewChars);
        }
        return clipPreview(text, this.previewChars);
    }
    state() {
        if (this.finished)
            return "done";
        return this.permissions.length > 0 ? "waiting" : "streaming";
    }
    view(text, finalText) {
        return this.options.viewFor({
            text: this.viewText(text),
            ...(finalText !== undefined ? { finalText } : {}),
            state: this.state(),
            expanded: this.expanded,
            permissions: this.permissions.map((item) => ({ ...item, patterns: [...item.patterns] })),
        });
    }
    keyFor(text, finalText) {
        return `${this.state()}\u0002${this.expanded ? "1" : "0"}\u0002${this.viewText(text)}\u0002${finalText ?? ""}\u0002${this.permissionsKey(this.permissions)}`;
    }
    enqueueFlush() {
        this.chain = this.chain
            .catch(() => undefined)
            .then(() => this.flushLatest());
    }
    async flushLatest() {
        if (this.finished || this.disabled || this.failed)
            return;
        if (!this.latest && this.permissions.length === 0 && !this.cardId)
            return;
        const key = this.keyFor(this.latest);
        if (key === this.renderedKey && this.cardId)
            return;
        if (!this.cardId) {
            try {
                const view = this.view(this.latest);
                const sent = await this.options.transport.send(view);
                if (!sent.ok || !sent.messageId) {
                    this.failed = true;
                    this.lastError = "initial send failed";
                    this.options.logger.warn("flow card initial send failed; falling back to text");
                    return;
                }
                this.cardId = sent.messageId;
                this.renderedKey = key;
                this.lastUpdateAt = this.now();
            }
            catch (error) {
                this.failed = true;
                this.lastError = toErrorMessage(error);
                this.options.logger.warn("flow card initial send threw; falling back to text", {
                    error: this.lastError,
                });
            }
            return;
        }
        try {
            await this.options.transport.update(this.cardId, this.view(this.latest));
            this.renderedKey = key;
            this.lastUpdateAt = this.now();
        }
        catch (error) {
            this.lastError = toErrorMessage(error);
            this.options.logger.warn("flow card update failed", {
                messageId: this.cardId,
                error: this.lastError,
            });
        }
    }
    async flushNow() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        this.enqueueFlush();
        await this.chain.catch(() => undefined);
    }
    async toggleExpanded() {
        this.expanded = !this.expanded;
        if (this.finished) {
            if (this.cardId && this.finalizedText !== undefined) {
                await this.options.transport
                    .update(this.cardId, this.options.viewFor({
                    text: this.latest
                        ? this.expanded
                            ? clipPreview(this.latest, this.maxChars)
                            : clipPreview(this.latest, this.previewChars)
                        : "",
                    finalText: clipPreview(this.finalizedText, this.maxChars),
                    state: "done",
                    expanded: this.expanded,
                    permissions: [],
                }))
                    .catch((error) => {
                    this.lastError = toErrorMessage(error);
                });
            }
            return this.expanded;
        }
        await this.flushNow();
        return this.expanded;
    }
    async finalize(finalText) {
        if (this.finished) {
            return { result: this.cardId ? "card" : "none", truncated: false };
        }
        this.finished = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        await this.chain.catch(() => undefined);
        if (!this.cardId || this.disabled || this.failed) {
            return { result: "none", truncated: false };
        }
        const text = finalText.trim() || this.latest;
        this.finalizedText = text;
        const truncated = text.length > this.maxChars;
        const processText = this.latest
            ? this.expanded
                ? clipPreview(this.latest, this.maxChars)
                : clipPreview(this.latest, this.previewChars)
            : "";
        let delivered = "failed";
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
                await this.options.transport.update(this.cardId, this.options.viewFor({
                    text: processText,
                    finalText: clipPreview(text, this.maxChars),
                    state: "done",
                    expanded: this.expanded,
                    permissions: [],
                }));
                this.renderedKey = this.keyFor(this.latest, clipPreview(text, this.maxChars));
                delivered = "card";
                break;
            }
            catch (error) {
                this.lastError = toErrorMessage(error);
                this.options.logger.warn("flow card final update failed", {
                    messageId: this.cardId,
                    attempt,
                    attempts: 2,
                    error: this.lastError,
                });
                if (attempt < 2) {
                    await new Promise((resolve) => {
                        const timer = setTimeout(resolve, 300);
                        timer.unref?.();
                    });
                }
            }
        }
        if (delivered === "card")
            return { result: "card", truncated };
        if (this.options.transport.recall) {
            await this.options.transport.recall(this.cardId).catch(() => undefined);
        }
        return { result: "failed", truncated };
    }
    async cancel() {
        if (this.finished)
            return;
        this.finished = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        await this.chain.catch(() => undefined);
        if (this.cardId && this.options.transport.recall) {
            await this.options.transport.recall(this.cardId).catch(() => undefined);
        }
    }
}
//# sourceMappingURL=flow-card.js.map