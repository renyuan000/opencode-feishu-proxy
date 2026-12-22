import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { LlmClient, LlmCompletion, LlmMessage } from "./relevance.js";
import { parseLegacyLlmSessionKey } from "./session-store.js";
import type { SessionMeta, SessionRecord } from "./session-store.js";
import { toErrorMessage } from "./util.js";
import type { LlmErrorContext } from "./llm-error.js";
import type { ModelAttempt } from "./model-health.js";

export interface FilterSessionStore {
  get(key: string): SessionRecord | undefined;
  set(key: string, sessionId: string, directory: string, meta?: SessionMeta): void;
  delete(key: string): void;
  list?(kind?: string): Array<[string, SessionRecord]>;
  touch?(sessionId: string): boolean;
  flush?(): Promise<void>;
}

export interface OpenCodeLlmOptions {
  bridge: OpenCodeBridge;
  directory: string;
  titlePrefix: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
  timeoutMs?: number;
  tools?: Record<string, boolean>;
  systemMode?: "merge" | "override";
  persistentSession?: boolean;
  sessionRole?: "filter" | "core";
  discardOnTimeout?: boolean;
  onCriticalError?(error: unknown, context: LlmErrorContext): void;
  onAttempt?(input: ModelAttempt): void;
  canSpendTokens?(): boolean;
  sessionHistoryMessages?: number;
  sessionStore?: FilterSessionStore;
  logger?: Logger;
}

export class OpenCodeLlmClient implements LlmClient {
  private readonly logger: Logger;
  private resolvedModel?: { providerID: string; modelID: string };
  private readonly persistentSessions = new Map<string, string>();
  private static readonly sharedKeyLocks = new WeakMap<object, Map<string, Promise<void>>>();

  constructor(private readonly options: OpenCodeLlmOptions) {
    this.logger = options.logger ?? createLogger({ scope: "opencode-llm" });
  }

  async complete(
    messages: LlmMessage[],
    signal?: AbortSignal,
    options?: { sessionKey?: string; chatId?: string },
  ): Promise<LlmCompletion> {
    const requestedScope = options?.sessionKey === "default" ? "default" : options?.chatId ?? options?.sessionKey;
    const persistentKey =
      this.options.persistentSession && requestedScope && requestedScope !== "default"
        ? requestedScope
        : undefined;
    if (!persistentKey) {
      if (this.options.persistentSession) {
        this.logger.warn("persistent llm session requested without a chat scope; using one-off session", {
          directory: this.options.directory,
          requestedScope,
        });
      }
      return this.runComplete(messages, signal, options, undefined);
    }
    const role = this.sessionRole();
    const lockKey = `${role}:${persistentKey}`;
    return this.withKeyLock(lockKey, signal, () =>
      this.runComplete(messages, signal, options, persistentKey),
    );
  }

  private sessionRole(): "filter" | "core" {
    return this.options.sessionRole ?? (this.options.agent === "compaction" ? "core" : "filter");
  }

  private lockMap(): Map<string, Promise<void>> {
    const scope = this.options.sessionStore ?? this;
    let map = OpenCodeLlmClient.sharedKeyLocks.get(scope);
    if (!map) {
      map = new Map<string, Promise<void>>();
      OpenCodeLlmClient.sharedKeyLocks.set(scope, map);
    }
    return map;
  }

  private async withKeyLock<T>(
    key: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const locks = this.lockMap();
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    locks.set(key, tail);
    try {
      await this.waitForTurn(previous, signal);
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
      }
      return await run();
    } finally {
      release();
      // A cancelled waiter can finish before its predecessor. Keep the chain
      // reachable until both the predecessor and this gate have settled.
      void tail.then(() => {
        if (locks.get(key) === tail) locks.delete(key);
      });
    }
  }

  private async waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await previous;
      return;
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    }
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () =>
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([previous, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async flushSessionStore(): Promise<void> {
    try {
      await this.options.sessionStore?.flush?.();
    } catch (error) {
      this.logger.warn("failed to flush session registry", {
        error: toErrorMessage(error),
      });
    }
  }

  private async persistentSessionUsable(
    sessionId: string,
  ): Promise<"ok" | "missing" | "unknown"> {
    const probe = this.options.bridge.getSession;
    if (!probe) return "unknown";
    try {
      const info = await probe.call(this.options.bridge, sessionId, this.options.directory);
      if (!info || info.timeArchived) return "missing";
      return "ok";
    } catch (error) {
      this.logger.warn("persistent llm session probe failed; keeping session", {
        sessionId,
        error: toErrorMessage(error),
      });
      return "unknown";
    }
  }

  private async runComplete(
    messages: LlmMessage[],
    signal: AbortSignal | undefined,
    options: { sessionKey?: string; chatId?: string } | undefined,
    persistentKey: string | undefined,
  ): Promise<LlmCompletion> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    }
    if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
      throw new Error("今日 token 预算已用完（budget.maxTokensPerDay），已停止新的模型调用。");
    }
    const system = messages.find((message) => message.role === "system")?.content ?? "";
    const user = messages.find((message) => message.role === "user")?.content ?? "";
    const model = this.options.model ?? (await this.resolveModel());
    signal?.throwIfAborted();
    const modelLabel = model ? `${model.providerID}/${model.modelID}` : "opencode/default";
    const modelKey = model ? `${model.providerID}-${model.modelID}` : "default";
    const role = this.sessionRole();
    const kind = role;
    const registryKey = persistentKey ? `${role}:${persistentKey}` : undefined;
    const sessionChatId = options?.chatId ?? persistentKey;
    const title = `${this.options.titlePrefix}:${role}:${persistentKey ?? Date.now()}`;
    const timeoutMs = this.options.timeoutMs ?? 60_000;
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const error = new Error(`筛选模型请求超时（${timeoutMs}ms）`);
      Object.assign(error, { kind: "model_timeout", model: modelLabel, timeoutMs });
      controller.abort(error);
    }, timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let sessionId: string | undefined;
    let sent = false;
    let timedOut = false;
    let sessionBusy = false;
    let staleSessionId: string | undefined;
    try {
      if (persistentKey && registryKey && this.options.sessionStore) {
        const store = this.options.sessionStore;
        if (store.list) {
          let removedDefault = false;
          for (const [key, item] of store.list()) {
            if (item.kind !== "filter" && item.kind !== "core") continue;
            if (item.chatId !== "default" && !key.endsWith(":default")) continue;
            this.logger.warn("removing legacy global default llm session mapping", {
              key,
              sessionId: item.sessionId,
            });
            if (this.options.bridge.archiveSession && item.sessionId) {
              await this.options.bridge
                .archiveSession(item.sessionId, item.directory)
                .catch((error) => {
                  this.logger.warn("failed to archive legacy global default llm session", {
                    sessionId: item.sessionId,
                    error: toErrorMessage(error),
                  });
                });
            }
            store.delete(key);
            removedDefault = true;
          }
          if (removedDefault) await this.flushSessionStore();
        }
        let record = store.get(registryKey);
        if (!record && store.list) {
          const legacy = store
            .list()
            .map(([key, item]) => ({ key, item, info: parseLegacyLlmSessionKey(key) }))
            .filter(({ item, info }) => {
              if (!info || info.defaultScoped) return false;
              if (info.role !== role || info.chatId !== persistentKey) return false;
              if (item.kind !== "filter" && item.kind !== "core") return false;
              if (item.directory && item.directory !== this.options.directory) return false;
              return true;
            })
            .sort((a, b) => (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0))[0];
          if (legacy) {
            record = legacy.item;
            store.set(registryKey, legacy.item.sessionId, legacy.item.directory, {
              kind,
              ...(sessionChatId ? { chatId: sessionChatId } : {}),
              modelKey: legacy.item.modelKey,
              ...(legacy.item.createdAt ? { createdAt: legacy.item.createdAt } : {}),
            });
            store.delete(legacy.key);
            await this.flushSessionStore();
            if (this.options.bridge.renameSession) {
              await this.options.bridge
                .renameSession(legacy.item.sessionId, title, legacy.item.directory)
                .catch((error) => {
                  this.logger.warn("failed to rename legacy llm session title", {
                    sessionId: legacy.item.sessionId,
                    error: toErrorMessage(error),
                  });
                });
            }
            this.logger.info("migrated legacy llm session key", {
              from: legacy.key,
              to: registryKey,
              sessionId: legacy.item.sessionId,
            });
          }
        }
        if (record?.sessionId && record.directory && record.directory !== this.options.directory) {
          this.logger.info("persistent llm session directory changed; creating new session", {
            sessionId: record.sessionId,
            registryKey,
            reason: "directory_changed",
          });
          store.delete(registryKey);
          await this.flushSessionStore();
          record = undefined;
        }
        if (record?.sessionId) {
          const usable = await this.persistentSessionUsable(record.sessionId);
          if (usable === "missing") {
            this.logger.warn("persistent llm session confirmed missing or archived; creating new session", {
              sessionId: record.sessionId,
              registryKey,
              reason: "confirmed_missing",
            });
            store.delete(registryKey);
            await this.flushSessionStore();
            this.persistentSessions.delete(persistentKey!);
            record = undefined;
          }
        }
        if (record?.sessionId) {
          sessionId = record.sessionId;
          this.persistentSessions.set(persistentKey!, sessionId);
          let currentModelKey = record.modelKey ?? modelKey;
          if (model && record.modelKey && record.modelKey !== modelKey) {
            const switched = await this.switchFilterModel(sessionId, model);
            if (switched) currentModelKey = modelKey;
          }
          store.set(registryKey, record.sessionId, record.directory, {
            kind,
            ...(sessionChatId ? { chatId: sessionChatId } : {}),
            modelKey: currentModelKey,
            ...(record.createdAt ? { createdAt: record.createdAt } : {}),
          });
          store.touch?.(sessionId);
          await this.flushSessionStore();
          this.logger.info("reusing persistent llm session", {
            sessionId,
            role,
            registryKey,
          });
        } else {
          this.persistentSessions.delete(persistentKey!);
        }
      } else if (persistentKey) {
        sessionId = this.persistentSessions.get(persistentKey);
      }
      if (sessionId) {
        let state = await this.sessionState(sessionId);
        if (state === "busy" || state === "retry") {
          await this.abortFilterSession(sessionId);
          const idle = await this.waitForFilterSessionIdle(sessionId);
          if (!idle) {
            sessionBusy = true;
            const error = new Error(`filter session is ${state}`);
            Object.assign(error, { kind: "session_busy", sessionId });
            throw error;
          }
        }
        try {
          await this.clearFilterSession(sessionId);
        } catch (error) {
          const message = toErrorMessage(error);
          if (/busy|SessionBusyError|aborted|timed out|timeout/i.test(message)) {
            await this.abortFilterSession(sessionId);
            await this.waitForFilterSessionIdle(sessionId);
            try {
              await this.clearFilterSession(sessionId);
            } catch (retryError) {
              this.logger.warn(
                "failed to clear persistent filter session; replacing with a clean session",
                {
                  sessionId,
                  sessionKey: persistentKey,
                  error: toErrorMessage(retryError),
                },
              );
              staleSessionId = sessionId;
              this.persistentSessions.delete(persistentKey!);
              sessionId = undefined;
            }
          } else {
            this.logger.warn(
              "failed to clear persistent filter session; replacing with a clean session",
              {
                sessionId,
                sessionKey: persistentKey,
                error: message,
              },
            );
            staleSessionId = sessionId;
            this.persistentSessions.delete(persistentKey!);
            sessionId = undefined;
          }
        }
      }
      if (!sessionId) {
        sessionId = await this.options.bridge.createSession({
          directory: this.options.directory,
          title,
          ...(this.options.agent ? { agent: this.options.agent } : {}),
          ...(model ? { model } : {}),
          permission: [
            { permission: "edit", pattern: "*", action: "deny" },
            { permission: "bash", pattern: "*", action: "deny" },
            { permission: "webfetch", pattern: "*", action: "deny" },
            { permission: "websearch", pattern: "*", action: "deny" },
            { permission: "external_directory", pattern: "*", action: "deny" },
            { permission: "question", pattern: "*", action: "deny" },
          ],
          signal: controller.signal,
        });
        this.logger.info("created persistent llm session", {
          sessionId,
          role,
          registryKey,
          sessionKey: persistentKey,
          directory: this.options.directory,
          title,
        });
        if (persistentKey) {
          this.persistentSessions.set(persistentKey, sessionId);
          if (registryKey) {
            this.options.sessionStore?.set(registryKey, sessionId, this.options.directory, {
              kind,
              ...(sessionChatId ? { chatId: sessionChatId } : {}),
              modelKey,
            });
            await this.flushSessionStore();
          }
        }
        if (staleSessionId && staleSessionId !== sessionId && this.options.bridge.archiveSession) {
          await this.options.bridge
            .archiveSession(staleSessionId, this.options.directory)
            .catch((error) => {
              this.logger.warn("failed to archive replaced unreadable session", {
                sessionId: staleSessionId,
                error: toErrorMessage(error),
              });
            });
        }
      }
      controller.signal.throwIfAborted();
      if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
        throw new Error("Token budget exhausted before dispatch (budget.maxTokensPerDay)");
      }
      const input = {
        directory: this.options.directory,
        title,
        ...(this.options.agent ? { agent: this.options.agent } : {}),
        ...(model ? { model } : {}),
        text: this.options.systemMode === "override" ? user : system ? `${system}\n\n${user}` : user,
        ...(this.options.systemMode === "override" && system ? { system } : {}),
        ...(this.options.tools ? { tools: this.options.tools } : {}),
        signal: controller.signal,
      };
      sent = true;
      const result = this.options.bridge.promptWithUsage
        ? await this.options.bridge.promptWithUsage(sessionId, input)
        : {
            text: await this.options.bridge.prompt(sessionId, input),
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
      const durationMs = Date.now() - startedAt;
      this.logger.info("filter attempt complete", {
        model: modelLabel,
        sessionId,
        durationMs,
        timeoutMs,
        persistent: Boolean(persistentKey),
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        cacheRead: result.usage.cacheRead ?? 0,
        cacheWrite: result.usage.cacheWrite ?? 0,
      });
      try {
        this.options.onAttempt?.({
          model: modelLabel,
          ok: true,
          durationMs,
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens,
          cacheRead: result.usage.cacheRead ?? 0,
          cacheWrite: result.usage.cacheWrite ?? 0,
        });
      } catch {
        // metrics must never break the filter path
      }
      return {
        text: result.text,
        model: modelLabel,
        usage: result.usage,
      };
    } catch (error) {
      const wrapped = new Error(`filter ${modelLabel}: ${toErrorMessage(error)}`);
      const rawKind =
        (error as { kind?: unknown })?.kind ??
        (signal?.reason as { kind?: unknown } | undefined)?.kind;
      const timeoutMessage = /筛选模型请求超时|timed out|timeout|超时/i.test(
        toErrorMessage(error),
      );
      const kind: string =
        rawKind === "model_timeout" || timeoutMessage || controller.signal.aborted
          ? "model_timeout"
          : typeof rawKind === "string"
            ? rawKind
            : "model_error";
      timedOut = kind === "model_timeout";
      if (sent && sessionId) {
        await this.abortFilterSession(sessionId);
      }
      signal?.throwIfAborted();
      try {
        this.options.onCriticalError?.(error, {
          model: modelLabel,
          ...(sessionId ? { sessionId } : {}),
          kind,
        });
      } catch {
        // reporting must never break the filter path
      }
      const durationMs = Date.now() - startedAt;
      this.logger.warn(sessionBusy ? "filter attempt skipped: session busy" : "filter attempt failed", {
        model: modelLabel,
        sessionId,
        durationMs,
        timeoutMs,
        persistent: Boolean(persistentKey),
        kind,
        error: toErrorMessage(error),
      });
      try {
        this.options.onAttempt?.({
          model: modelLabel,
          ok: false,
          durationMs,
          kind,
        });
      } catch {
        // metrics must never break the filter path
      }
      Object.assign(wrapped, {
        kind,
        model: modelLabel,
        timeoutMs: (error as { timeoutMs?: unknown })?.timeoutMs,
      });
      throw wrapped;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (sessionId && !sessionBusy && !persistentKey) {
        if (timedOut) await this.abortFilterSession(sessionId);
        await this.deleteFilterSession(sessionId).catch((error) => {
          this.logger.warn("failed to delete filter session", {
            sessionId,
            error: toErrorMessage(error),
          });
        });
      }
    }
  }

  private async sessionState(sessionId: string): Promise<string | undefined> {
    try {
      const client = this.options.bridge.getClient() as unknown as {
        session?: { status?(input?: Record<string, unknown>): Promise<any> };
      };
      const result = await client.session?.status?.({});
      if (!result || result.error) return undefined;
      const data = result.data ?? result;
      const status = data?.[sessionId] ?? data?.sessions?.[sessionId];
      const type = typeof status === "string" ? status : status?.type ?? status?.status;
      return typeof type === "string" ? type : undefined;
    } catch {
      return undefined;
    }
  }

  private async switchFilterModel(
    sessionId: string,
    model: { providerID: string; modelID: string },
  ): Promise<boolean> {
    if (!this.options.bridge.switchModel) return false;
    try {
      await this.options.bridge.switchModel(sessionId, model);
      return true;
    } catch (error) {
      this.logger.warn("filter model switch failed; using existing session", {
        sessionId,
        model: `${model.providerID}/${model.modelID}`,
        error: toErrorMessage(error),
      });
      return false;
    }
  }

  private async abortFilterSession(sessionId: string): Promise<void> {
    if (!this.options.bridge.abort) return;
    try {
      await this.options.bridge.abort(sessionId, this.options.directory);
    } catch (error) {
      this.logger.warn("filter session abort failed", {
        sessionId,
        error: toErrorMessage(error),
      });
    }
  }

  private async waitForFilterSessionIdle(
    sessionId: string,
    timeoutMs = 10_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.sessionState(sessionId);
      if (!state || state === "idle" || state === "unknown") return true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        timer.unref?.();
      });
    }
    return false;
  }

  private async clearFilterSession(sessionId: string): Promise<void> {
    const keepRecent = this.options.persistentSession
      ? Math.max(0, this.options.sessionHistoryMessages ?? 0)
      : 0;
    if (!this.options.bridge.clearSessionMessages) {
      throw new Error("clearSessionMessages is not supported by bridge");
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.options.bridge.clearSessionMessages(
          sessionId,
          this.options.directory,
          keepRecent,
        );
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw lastError;
  }

  private async deleteFilterSession(sessionId: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.options.bridge.deleteSession(sessionId);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw lastError;
  }

  private async resolveModel(): Promise<{ providerID: string; modelID: string } | undefined> {
    if (this.resolvedModel) return this.resolvedModel;
    try {
      const client = this.options.bridge.getClient() as unknown as {
        session?: {
          list(input?: Record<string, unknown>): Promise<any>;
        };
      };
      const result = await client.session?.list();
      const sessions = Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
      const candidates = sessions
        .filter((session: any) => session.model?.providerID && session.model.id)
        .filter((session: any) => {
          const title = String(session.title ?? "");
          return !title.includes(":filter:") && !title.includes(":core:");
        })
        .sort((a: any, b: any) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
      const directSessions = candidates.filter(
        (session: any) => !String(session.title ?? "").startsWith("atme:"),
      );
      const model = (directSessions[0] ?? candidates[0])?.model;
      if (model?.providerID && model.id) {
        this.resolvedModel = { providerID: model.providerID, modelID: model.id };
        this.logger.info("filter model resolved", this.resolvedModel);
      } else {
        this.logger.warn("filter model unresolved; using OpenCode default");
      }
    } catch (error) {
      this.logger.debug("failed to resolve filter model", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return this.resolvedModel;
  }
}
