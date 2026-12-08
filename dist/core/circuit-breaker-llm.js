import { toErrorMessage } from "./util.js";
export class CircuitBreakerLlmClient {
    options;
    failures = 0;
    blockedUntil = 0;
    threshold;
    cooldownMs;
    label;
    constructor(options) {
        this.options = options;
        this.threshold = options.threshold ?? 2;
        this.cooldownMs = options.cooldownMs ?? 10 * 60_000;
        this.label = options.label ?? "llm";
    }
    async complete(messages, signal, options) {
        const now = Date.now();
        if (now < this.blockedUntil) {
            const error = new Error(`${this.label} temporarily unavailable after repeated timeouts`);
            Object.assign(error, { kind: "model_timeout", health: "blocked" });
            throw error;
        }
        try {
            const result = await this.options.inner.complete(messages, signal, options);
            this.failures = 0;
            this.blockedUntil = 0;
            return result;
        }
        catch (error) {
            const kind = error?.kind;
            if (kind === "model_timeout" || kind === "job_timeout") {
                this.failures += 1;
                if (this.failures >= this.threshold) {
                    this.blockedUntil = now + this.cooldownMs;
                    this.options.logger.warn(`${this.label} circuit opened`, {
                        failures: this.failures,
                        cooldownSeconds: Math.ceil(this.cooldownMs / 1000),
                        error: toErrorMessage(error),
                    });
                }
            }
            throw error;
        }
    }
}
//# sourceMappingURL=circuit-breaker-llm.js.map