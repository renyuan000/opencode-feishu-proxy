import { toErrorMessage } from "./util.js";
const DEFAULT_STREAM_INTERVAL_MS = 5_000;
const DEFAULT_STREAM_MAX_CHARS = 3_500;
function clipStreamingText(text, maxChars) {
    const value = text.trim();
    if (value.length <= maxChars)
        return value;
    const marker = `\n…（前略 ${value.length - maxChars} 字）\n`;
    const keep = Math.max(0, maxChars - marker.length);
    return `${marker}${value.slice(value.length - keep)}`;
}
export class StreamingCard {
    options;
    intervalMs;
    maxChars;
    now;
    latest = "";
    rendered = "";
    lastUpdateAt = 0;
    timer;
    chain = Promise.resolve();
    cardId;
    finished = false;
    disabled = false;
    failed = false;
    constructor(options) {
        this.options = options;
        this.intervalMs = Math.max(200, options.intervalMs ?? DEFAULT_STREAM_INTERVAL_MS);
        this.maxChars = Math.max(500, options.maxChars ?? DEFAULT_STREAM_MAX_CHARS);
        this.now = options.now ?? (() => Date.now());
    }
    get messageId() {
        return this.cardId;
    }
    get active() {
        return Boolean(this.cardId);
    }
    schedule(delayMs) {
        if (this.timer || this.finished || this.disabled)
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
        const now = this.now();
        if (!this.cardId) {
            if (!this.timer)
                this.schedule(this.intervalMs);
            return;
        }
        const remain = this.intervalMs - (now - this.lastUpdateAt);
        this.schedule(remain > 0 ? remain : 0);
    }
    enqueueFlush() {
        this.chain = this.chain
            .catch(() => undefined)
            .then(() => this.flushLatest());
    }
    async flushLatest() {
        if (this.finished || this.disabled || this.failed)
            return;
        if (!this.latest || this.latest === this.rendered)
            return;
        if (!this.cardId) {
            try {
                const view = this.options.viewFor(clipStreamingText(this.latest, this.maxChars), "streaming");
                const sent = await this.options.transport.send(view);
                if (!sent.ok || !sent.messageId) {
                    this.failed = true;
                    this.options.logger.warn("streaming card initial send failed; falling back to text");
                    return;
                }
                this.cardId = sent.messageId;
                this.rendered = this.latest;
                this.lastUpdateAt = this.now();
            }
            catch (error) {
                this.failed = true;
                this.options.logger.warn("streaming card initial send threw; falling back to text", {
                    error: toErrorMessage(error),
                });
            }
            return;
        }
        try {
            await this.options.transport.update(this.cardId, this.options.viewFor(clipStreamingText(this.latest, this.maxChars), "streaming"));
            this.rendered = this.latest;
            this.lastUpdateAt = this.now();
        }
        catch (error) {
            this.options.logger.warn("streaming card update failed", {
                messageId: this.cardId,
                error: toErrorMessage(error),
            });
        }
    }
    get maxCharsValue() {
        return this.maxChars;
    }
    async finish(finalText) {
        return (await this.finalize(finalText)).result;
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
        const truncated = text.length > this.maxCharsValue;
        let delivered = "failed";
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
                await this.options.transport.update(this.cardId, this.options.viewFor(clipStreamingText(text, this.maxChars), "done"));
                delivered = "card";
                break;
            }
            catch (error) {
                this.options.logger.warn("streaming card final update failed", {
                    messageId: this.cardId,
                    attempt,
                    attempts: 2,
                    error: toErrorMessage(error),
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
//# sourceMappingURL=streaming-card.js.map