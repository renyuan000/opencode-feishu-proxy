import { toErrorMessage } from "./util.js";
export class FallbackLlmClient {
    options;
    failures = 0;
    blockedUntil = 0;
    blockAfter;
    cooldownMs;
    primaryTimeoutMs;
    fallbackTimeoutMs;
    label;
    constructor(options) {
        this.options = options;
        this.blockAfter = options.blockAfter ?? 2;
        this.cooldownMs = options.cooldownMs ?? 5 * 60_000;
        this.primaryTimeoutMs = options.primaryTimeoutMs ?? 20_000;
        this.fallbackTimeoutMs = options.fallbackTimeoutMs ?? 60_000;
        this.label = options.label ?? "filter";
    }
    async runWithTimeout(factory, timeoutMs, label, parentSignal) {
        parentSignal?.throwIfAborted();
        const controller = new AbortController();
        const onAbort = () => controller.abort(parentSignal?.reason);
        parentSignal?.addEventListener("abort", onAbort, { once: true });
        let timer;
        try {
            return await Promise.race([
                factory(controller.signal),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const error = new Error(`${label} timed out after ${timeoutMs}ms`);
                        Object.assign(error, { kind: "model_timeout", timeoutMs });
                        controller.abort(error);
                        reject(error);
                    }, timeoutMs);
                    timer.unref?.();
                }),
            ]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
            parentSignal?.removeEventListener("abort", onAbort);
        }
    }
    async complete(messages, signal, options) {
        const now = Date.now();
        if (this.failures < this.blockAfter || now >= this.blockedUntil) {
            try {
                const completion = await this.runWithTimeout((attemptSignal) => this.options.primary.complete(messages, attemptSignal, options), this.primaryTimeoutMs, `${this.label} primary`, signal);
                this.failures = 0;
                this.blockedUntil = 0;
                return completion;
            }
            catch (error) {
                signal?.throwIfAborted();
                this.failures += 1;
                if (this.failures >= this.blockAfter) {
                    this.blockedUntil = now + this.cooldownMs;
                }
                this.options.logger.warn(`${this.label} primary model failed; using fallback`, {
                    failures: this.failures,
                    cooldownSeconds: this.blockedUntil > now ? Math.ceil((this.blockedUntil - now) / 1000) : 0,
                    error: toErrorMessage(error),
                });
            }
        }
        return this.runWithTimeout((attemptSignal) => this.options.fallback.complete(messages, attemptSignal, options), this.fallbackTimeoutMs, `${this.label} fallback`, signal);
    }
}
//# sourceMappingURL=fallback-llm.js.map