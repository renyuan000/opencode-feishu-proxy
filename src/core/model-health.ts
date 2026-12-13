import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";

export interface ModelAttempt {
  model: string;
  ok: boolean;
  durationMs: number;
  kind?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelHealthRecord {
  model: string;
  attempts: number;
  successes: number;
  failures: number;
  timeouts: number;
  parseErrors: number;
  totalDurationMs: number;
  lastDurationMs: number;
  maxDurationMs: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastKind?: string;
  consecutiveFailures: number;
  recentLatencies: number[];
}

interface ModelHealthFile {
  version: 1;
  updatedAt: number;
  models: Record<string, ModelHealthRecord>;
}

const MAX_RECENT_LATENCIES = 50;

export class ModelHealthStore {
  private readonly logger: Logger;
  private models = new Map<string, ModelHealthRecord>();
  private dirty = false;

  constructor(
    private readonly file: string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "model-health" });
  }

  async load(): Promise<void> {
    try {
      const data = await readJsonFile<ModelHealthFile>(this.file, {
        version: 1,
        updatedAt: 0,
        models: {},
      });
      for (const [key, value] of Object.entries(data.models ?? {})) {
        if (!value || typeof value.model !== "string") continue;
        this.models.set(key, {
          ...value,
          recentLatencies: Array.isArray(value.recentLatencies)
            ? value.recentLatencies.slice(-MAX_RECENT_LATENCIES)
            : [],
        });
      }
    } catch (error) {
      this.logger.warn("failed to load model health", { error: toErrorMessage(error) });
    }
  }

  record(input: ModelAttempt): void {
    const key = input.model;
    const now = Date.now();
    const current =
      this.models.get(key) ??
      {
        model: input.model,
        attempts: 0,
        successes: 0,
        failures: 0,
        timeouts: 0,
        parseErrors: 0,
        totalDurationMs: 0,
        lastDurationMs: 0,
        maxDurationMs: 0,
        consecutiveFailures: 0,
        recentLatencies: [],
      };
    const durationMs = Math.max(0, Math.round(input.durationMs));
    current.attempts += 1;
    current.totalDurationMs += durationMs;
    current.lastDurationMs = durationMs;
    current.maxDurationMs = Math.max(current.maxDurationMs, durationMs);
    current.recentLatencies.push(durationMs);
    if (current.recentLatencies.length > MAX_RECENT_LATENCIES) {
      current.recentLatencies.splice(0, current.recentLatencies.length - MAX_RECENT_LATENCIES);
    }
    if (input.ok) {
      current.successes += 1;
      current.consecutiveFailures = 0;
      current.lastSuccessAt = now;
    } else {
      current.failures += 1;
      current.consecutiveFailures += 1;
      current.lastFailureAt = now;
      current.lastKind = input.kind;
      if (input.kind === "model_timeout" || input.kind === "job_timeout") {
        current.timeouts += 1;
      }
      if (input.kind === "output_parse") current.parseErrors += 1;
    }
    this.models.set(key, current);
    this.dirty = true;
  }

  snapshot(): ModelHealthRecord[] {
    return [...this.models.values()]
      .map((record) => ({ ...record, recentLatencies: [...record.recentLatencies] }))
      .sort((a, b) => b.attempts - a.attempts);
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    try {
      await writeJsonAtomic(this.file, {
        version: 1,
        updatedAt: Date.now(),
        models: Object.fromEntries(this.models),
      } satisfies ModelHealthFile);
      this.dirty = false;
    } catch (error) {
      this.logger.warn("failed to persist model health", { error: toErrorMessage(error) });
    }
  }
}
