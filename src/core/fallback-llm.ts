import type { Logger } from "./logger.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
import { toErrorMessage } from "./util.js";

export interface FallbackLlmOptions {
  primary: LlmClient;
  fallback: LlmClient;
  logger: Logger;
  blockAfter?: number;
  cooldownMs?: number;
  primaryTimeoutMs?: number;
  fallbackTimeoutMs?: number;
  label?: string;
}

export class FallbackLlmClient implements LlmClient {
  private failures = 0;
  private blockedUntil = 0;
  private readonly blockAfter: number;
  private readonly cooldownMs: number;
  private readonly primaryTimeoutMs: number;
  private readonly fallbackTimeoutMs: number;
  private readonly label: string;

  constructor(private readonly options: FallbackLlmOptions) {
    this.blockAfter = options.blockAfter ?? 2;
    this.cooldownMs = options.cooldownMs ?? 5 * 60_000;
    this.primaryTimeoutMs = options.primaryTimeoutMs ?? 20_000;
    this.fallbackTimeoutMs = options.fallbackTimeoutMs ?? 60_000;
    this.label = options.label ?? "filter";
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`${label} timed out after ${timeoutMs}ms`);
            Object.assign(error, { kind: "model_timeout", timeoutMs });
            reject(error);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async complete(
    messages: LlmMessage[],
    signal?: AbortSignal,
    options?: { sessionKey?: string },
  ): Promise<LlmCompletion> {
    const now = Date.now();
    if (this.failures < this.blockAfter || now >= this.blockedUntil) {
      try {
        const completion = await this.withTimeout(
          this.options.primary.complete(messages, signal, options),
          this.primaryTimeoutMs,
          `${this.label} primary`,
        );
        this.failures = 0;
        this.blockedUntil = 0;
        return completion;
      } catch (error) {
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
    return this.withTimeout(
      this.options.fallback.complete(messages, signal, options),
      this.fallbackTimeoutMs,
      `${this.label} fallback`,
    );
  }
}
