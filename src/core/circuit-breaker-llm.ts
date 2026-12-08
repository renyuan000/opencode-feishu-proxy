import type { Logger } from "./logger.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
import { toErrorMessage } from "./util.js";

export interface CircuitBreakerLlmOptions {
  inner: LlmClient;
  logger: Logger;
  threshold?: number;
  cooldownMs?: number;
  label?: string;
}

export class CircuitBreakerLlmClient implements LlmClient {
  private failures = 0;
  private blockedUntil = 0;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly label: string;

  constructor(private readonly options: CircuitBreakerLlmOptions) {
    this.threshold = options.threshold ?? 2;
    this.cooldownMs = options.cooldownMs ?? 10 * 60_000;
    this.label = options.label ?? "llm";
  }

  async complete(
    messages: LlmMessage[],
    signal?: AbortSignal,
    options?: { sessionKey?: string },
  ): Promise<LlmCompletion> {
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
    } catch (error) {
      const kind = (error as { kind?: unknown })?.kind;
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
