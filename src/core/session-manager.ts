import type { AppConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { AssistantMessageResult, OpenCodeBridge, PromptAttachment, PromptUsage, SessionContextMessage, SessionInfo, SessionPromptInput } from "./opencode.js";
import { legacySessionOwner } from "./session-store.js";
import type { SessionRecord, SessionStore } from "./session-store.js";
import { Semaphore } from "./rate-limit.js";
import { toErrorMessage } from "./util.js";

export interface SessionPermission {
  permission: string;
  pattern: string;
  action: "allow" | "deny" | "ask";
}

const COMPACT_CONTEXT_RATIO = 0.75;

export type WorkerRole = "reply" | "analysis" | "review" | "shallow";
export type ChildRole = WorkerRole | "execution";

export interface WorkerInput {
  platform: string;
  chatId: string;
  directory: string;
  title: string;
  role: WorkerRole;
  agent?: string;
  permission?: SessionPermission[];
  model?: { providerID: string; modelID: string };
  web?: boolean;
  webFetch?: boolean;
  conversationId?: string;
  taskId?: string;
  contextKey?: string;
  sourceMessageIds?: string[];
  onSession?: (sessionId: string) => void | Promise<void>;
  onTextDelta?: (text: string) => void;
}

export interface WorkerPromptContext {
  hydrate: boolean;
  sessionId: string;
}

export type WorkerPrompt = string | ((context: WorkerPromptContext) => string | Promise<string>);

export interface ChildInput {
  platform: string;
  chatId: string;
  directory: string;
  title: string;
  role: ChildRole;
  agent?: string;
  permission?: SessionPermission[];
  taskId?: string;
  model?: { providerID: string; modelID: string };
  signal?: AbortSignal;
  conversationId?: string;
}

export interface SessionManagerOptions {
  bridge: OpenCodeBridge;
  sessions: SessionStore;
  recalled?(messageId: string): boolean;
  taskChatId?(taskId: string): Promise<string | undefined>;
  config: AppConfig;
  logger: Logger;
  readOnlyPermission: SessionPermission[];
  linkTaskSession?(input: {
    chatId: string;
    taskId: string;
    role: string;
    sessionId: string;
  }): Promise<void>;
  replaceTaskSession?(input: {
    chatId: string;
    oldSessionId: string;
    newSessionId: string;
  }): void | Promise<void>;
  unlinkTaskSession?(input: {
    chatId: string;
    sessionId: string;
  }): void | Promise<void>;
  beforeCompact?(sessionId: string, directory: string): Promise<void>;
  onSessionMemory?(input: {
    sessionId: string;
    directory: string;
    role: string;
    chatId?: string;
    taskId?: string;
    model?: { providerID: string; modelID: string };
    signal?: AbortSignal;
    messages: SessionContextMessage[];
  }): Promise<void> | void;
  subscribeSessionText?(sessionId: string, listener: (text: string) => void): () => void;
  canSpendTokens?(): boolean;
  onTokenUsage?(input: {
    role: string;
    chatId?: string;
    taskId?: string;
    usage: PromptUsage;
  }): void;
}

export class SessionManager {
  private readonly coordinatorLocks = new Map<string, Promise<string>>();
  private readonly groupLocks = new Map<string, Promise<string>>();
  private readonly workerLocks = new Map<string, Promise<void>>();
  private readonly taskChildCounts = new Map<string, number>();
  private readonly promptCounts = new Map<string, number>();
  private readonly pendingCompactionReasons = new Map<string, string>();
  private providerContextLimits?: Map<string, number>;
  private readonly sessionModels = new Map<
    string,
    { model?: { providerID: string; modelID: string }; at: number }
  >();
  private readonly childSlots: Semaphore;
  private readonly visionSlots: Semaphore;
  private lastLegacyFilterSweepAt = 0;

  constructor(private readonly options: SessionManagerOptions) {
    this.childSlots = new Semaphore(options.config.subagents.maxChildrenGlobal);
    this.visionSlots = new Semaphore(Math.min(2, options.config.subagents.maxChildrenGlobal));
  }

  requestCompaction(chatId: string, reason: string): void {
    if (!chatId) return;
    this.pendingCompactionReasons.set(chatId, reason);
  }

  async prompt(
    sessionId: string,
    input: SessionPromptInput,
    meta: { role: string; chatId?: string; taskId?: string; worker?: WorkerInput; sourceMessageIds?: string[] } = { role: "session" },
  ): Promise<string> {
    if (this.options.canSpendTokens && !this.options.canSpendTokens()) {
      throw new Error("今日 token 预算已用完（budget.maxTokensPerDay），已停止新的模型调用。");
    }
    const result = await this.promptOnce(sessionId, input, meta);
    const workerKey = meta.worker && this.workerKey(meta.worker);
    const persistent = this.options.sessions.list().find(([key, record]) =>
      record.sessionId === sessionId && (!workerKey || key === workerKey) &&
      (!meta.chatId || !record.chatId || record.chatId === meta.chatId) &&
      ["coordinator", "group", "worker"].includes(record.kind),
    );
    if (persistent) {
      const [key, record] = persistent;
      const sources = meta.sourceMessageIds ?? meta.worker?.sourceMessageIds;
      const contextKey = meta.worker?.contextKey;
      let messageSources = record.messageSources;
      if (sources?.length && result.messageIds?.length && this.options.config.memory?.extract &&
          this.options.config.memory.enabled) {
        // Keep IDs only. An empty source list is a durable recall tombstone.
        const ids = sources.some(id => this.options.recalled?.(id)) ? [] : [...new Set(sources)];
        messageSources = Object.fromEntries([
          ...Object.entries(messageSources ?? {}),
          ...result.messageIds.map(id => [id, ids] as const),
        ].slice(-2048));
      }
      // Save the hydrated generation before compaction can invalidate it.
      if (contextKey || messageSources !== record.messageSources) {
        this.options.sessions.set(key, sessionId, record.directory, {
          ...record, contextKey: contextKey ?? record.contextKey, messageSources,
        });
        await this.options.sessions.flush();
      }
      await this.maybeCompactSession(sessionId, input.directory, {
        role: meta.role,
        ...(meta.chatId ? { chatId: meta.chatId } : {}),
        ...(meta.taskId ? { taskId: meta.taskId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      });
    }
    return result.text;
  }

  private async promptOnce(
    sessionId: string,
    input: SessionPromptInput,
    meta: { role: string; chatId?: string; taskId?: string },
  ): Promise<{ text: string; usage?: PromptUsage; messageIds?: string[] }> {
    if (this.options.bridge.promptWithUsage) {
      const result = await this.options.bridge.promptWithUsage(sessionId, input);
      this.options.onTokenUsage?.({
        role: meta.role,
        ...(meta.chatId ? { chatId: meta.chatId } : {}),
        ...(meta.taskId ? { taskId: meta.taskId } : {}),
        usage: result.usage,
      });
      return result;
    }
    return { text: await this.options.bridge.prompt(sessionId, input) };
  }

  async invalidateMemorySource(chatId: string, messageId: string): Promise<void> {
    let changed = false;
    for (const [key, record] of this.options.sessions.list()) {
      if (record.chatId !== chatId || !record.messageSources) continue;
      const links = Object.entries(record.messageSources);
      if (!links.some(([, ids]) => ids.includes(messageId))) continue;
      const messageSources = Object.fromEntries(links.map(([id, ids]) =>
        [id, ids.includes(messageId) ? [] : ids],
      ));
      this.options.sessions.set(key, record.sessionId, record.directory, { ...record, messageSources });
      changed = true;
    }
    if (changed) await this.options.sessions.flush();
  }

  private async probeSession(
    sessionId: string,
    directory: string,
  ): Promise<SessionInfo | "unknown" | "unsupported" | undefined> {
    const probe = this.options.bridge.getSession;
    if (!probe) return "unsupported";
    try {
      return await probe.call(this.options.bridge, sessionId, directory);
    } catch (error) {
      this.options.logger.warn("session probe failed; keeping existing session", {
        sessionId,
        error: toErrorMessage(error),
      });
      return "unknown";
    }
  }

  private sessionKey(
    prefix: string,
    platform: string,
    chatId: string,
    conversationId?: string,
  ): string {
    const conversation = conversationId ?? `${platform}:${chatId}`;
    return `${prefix}:${conversation}`;
  }

  private permissionKey(permission: SessionPermission[]): string {
    const sorted = [...permission].sort((a, b) =>
      `${a.permission}\u0000${a.pattern}\u0000${a.action}`.localeCompare(
        `${b.permission}\u0000${b.pattern}\u0000${b.action}`,
      ),
    );
    return JSON.stringify(sorted);
  }

  private modelKey(model: { providerID: string; modelID: string }): string {
    return JSON.stringify(model);
  }

  private async syncPermission(
    sessionId: string,
    permission: SessionPermission[],
    directory: string,
    scope: string,
  ): Promise<"ok" | "unsupported" | "failed"> {
    if (!this.options.bridge.updatePermission) return "unsupported";
    try {
      await this.options.bridge.updatePermission(sessionId, permission, directory);
      return "ok";
    } catch (error) {
      this.options.logger.warn("session permission sync failed", {
        sessionId,
        scope,
        error: toErrorMessage(error),
      });
      return "failed";
    }
  }

  private async syncAgent(
    sessionId: string,
    agent: string,
    scope: string,
  ): Promise<"ok" | "unsupported" | "failed"> {
    if (!this.options.bridge.switchAgent) return "unsupported";
    try {
      await this.options.bridge.switchAgent(sessionId, agent);
      return "ok";
    } catch (error) {
      this.options.logger.warn("session agent switch failed", {
        sessionId,
        scope,
        agent,
        error: toErrorMessage(error),
      });
      return "failed";
    }
  }

  private async syncModel(
    sessionId: string,
    model: { providerID: string; modelID: string },
    scope: string,
  ): Promise<"ok" | "unsupported" | "failed"> {
    if (!this.options.bridge.switchModel) return "unsupported";
    try {
      await this.options.bridge.switchModel(sessionId, model);
      return "ok";
    } catch (error) {
      this.options.logger.warn("session model switch failed; reusing old model", {
        sessionId,
        scope,
        model,
        error: toErrorMessage(error),
      });
      return "failed";
    }
  }

  private async withLock<T>(
    locks: Map<string, Promise<T>>,
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const inflight = locks.get(key);
    if (inflight) return inflight;
    const promise = run();
    locks.set(key, promise);
    try {
      return await promise;
    } finally {
      if (locks.get(key) === promise) locks.delete(key);
    }
  }

  private async retireSession(
    record: SessionRecord,
    newSessionId: string,
    reason: string,
  ): Promise<void> {
    if (record.chatId && record.sessionId !== newSessionId) {
      try {
        if (this.options.replaceTaskSession) {
          await this.options.replaceTaskSession({
            chatId: record.chatId,
            oldSessionId: record.sessionId,
            newSessionId,
          });
        } else {
          await this.options.unlinkTaskSession?.({
            chatId: record.chatId,
            sessionId: record.sessionId,
          });
        }
      } catch (error) {
        this.options.logger.warn("failed to move replaced session task links", {
          sessionId: record.sessionId,
          newSessionId,
          reason,
          error: toErrorMessage(error),
        });
      }
    }
    if (record.kind !== "worker" && record.kind !== "child") {
      this.options.logger.info("replaced session kept for active prompt safety", {
        sessionId: record.sessionId,
        newSessionId,
        kind: record.kind,
        reason,
      });
      return;
    }
    try {
      if (!this.options.bridge.archiveSession) {
        this.options.logger.warn("replaced session could not be archived", {
          sessionId: record.sessionId,
          reason,
        });
        return;
      }
      await this.options.bridge.archiveSession(record.sessionId, record.directory);
    } catch (error) {
      this.options.logger.warn("failed to archive replaced session", {
        sessionId: record.sessionId,
        reason,
        error: toErrorMessage(error),
      });
    }
  }

  async coordinatorSession(
    platform: string,
    chatId: string,
    directory: string,
    title: string,
    conversationId?: string,
  ): Promise<string> {
    const key = this.sessionKey("coordinator", platform, chatId, conversationId);
    return this.withLock(this.coordinatorLocks, key, async () => {
      const existing = this.options.sessions.get(key);
      let replaced: SessionRecord | undefined;
      if (existing) {
        const alive = await this.probeSession(existing.sessionId, existing.directory);
        if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
          const desiredPermissionKey = this.permissionKey(this.options.readOnlyPermission);
          let permissionOk = true;
          if (existing.permissionKey !== desiredPermissionKey) {
            const result = await this.syncPermission(
              existing.sessionId,
              this.options.readOnlyPermission,
              existing.directory,
              "coordinator",
            );
            if (result === "failed") {
              permissionOk = false;
            } else if (result === "ok") {
              this.options.sessions.set(key, existing.sessionId, existing.directory, {
                kind: "coordinator",
                chatId,
                ...(conversationId ? { conversationId } : {}),
                permissionKey: desiredPermissionKey,
              });
              await this.options.sessions.flush();
            }
          }
          if (permissionOk) {
            this.options.sessions.touch(existing.sessionId);
            await this.options.sessions.flush();
            return existing.sessionId;
          }
          replaced = existing;
          this.options.logger.warn("coordinator permission sync failed; recreating session", {
            sessionId: existing.sessionId,
          });
        } else {
          this.options.logger.warn(
            alive
              ? "coordinator session archived; recreating session"
              : "coordinator session confirmed missing; recreating session",
            {
              sessionId: existing.sessionId,
              reason: alive ? "archived" : "confirmed_missing",
            },
          );
          replaced = existing;
        }
      }
      const sessionId = await this.options.bridge.createSession({
        directory,
        title,
        permission: this.options.readOnlyPermission,
        ...(this.options.config.opencode.agent
          ? { agent: this.options.config.opencode.agent }
          : {}),
      });
      this.options.sessions.set(key, sessionId, directory, {
        kind: "coordinator",
        chatId,
        ...(conversationId ? { conversationId } : {}),
        permissionKey: this.permissionKey(this.options.readOnlyPermission),
        createdAt: Date.now(),
      });
      await this.options.sessions.flush();
      if (replaced) {
        await this.retireSession(replaced, sessionId, "coordinator_permission_sync_failed");
      }
      this.options.logger.info("coordinator session ready", { sessionId, chatId, directory });
      return sessionId;
    });
  }

  async createGroupSession(
    platform: string,
    chatId: string,
    directory: string,
    conversationId?: string,
    title?: string,
  ): Promise<string> {
    const key = this.sessionKey("group", platform, chatId, conversationId);
    return this.withLock(this.groupLocks, key, async () => {
      const existing = this.options.sessions.get(key);
      let replaced: SessionRecord | undefined;
      if (existing) {
        const alive = await this.probeSession(existing.sessionId, existing.directory);
        if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
          const desiredPermissionKey = this.permissionKey(this.options.readOnlyPermission);
          let permissionOk = true;
          if (existing.permissionKey !== desiredPermissionKey) {
            const result = await this.syncPermission(
              existing.sessionId,
              this.options.readOnlyPermission,
              existing.directory,
              "group",
            );
            if (result === "failed") {
              permissionOk = false;
            } else if (result === "ok") {
              this.options.sessions.set(key, existing.sessionId, existing.directory, {
                kind: "group",
                chatId,
                ...(conversationId ? { conversationId } : {}),
                permissionKey: desiredPermissionKey,
              });
              await this.options.sessions.flush();
            }
          }
          if (permissionOk) {
            this.options.sessions.touch(existing.sessionId);
            await this.options.sessions.flush();
            return existing.sessionId;
          }
          replaced = existing;
          this.options.logger.warn("group permission sync failed; recreating session", {
            sessionId: existing.sessionId,
          });
        } else {
          this.options.logger.warn(
            alive
              ? "group session archived; recreating session"
              : "group session confirmed missing; recreating session",
            {
              sessionId: existing.sessionId,
              reason: alive ? "archived" : "confirmed_missing",
            },
          );
          replaced = existing;
        }
      }
      const sessionId = await this.options.bridge.createSession({
        directory,
        title: title ?? `${this.options.config.opencode.sessionTitlePrefix}:group:${chatId}`,
        permission: this.options.readOnlyPermission,
        ...(this.options.config.opencode.agent
          ? { agent: this.options.config.opencode.agent }
          : {}),
      });
      this.options.sessions.set(key, sessionId, directory, {
        kind: "group",
        chatId,
        ...(conversationId ? { conversationId } : {}),
        permissionKey: this.permissionKey(this.options.readOnlyPermission),
        createdAt: Date.now(),
      });
      await this.options.sessions.flush();
      if (replaced) {
        await this.retireSession(replaced, sessionId, "group_permission_sync_failed");
      }
      return sessionId;
    });
  }

  private workerKey(input: WorkerInput): string {
    return `${this.sessionKey(`worker:${input.role}`, input.platform, input.chatId, input.conversationId)}${input.webFetch ? ":web:fetch" : input.web ? ":web" : ""}`;
  }

  async createWorkerSession(input: WorkerInput): Promise<string> {
    const key = this.workerKey(input);
    const roleAgent =
      input.agent ??
      (input.role === "analysis"
        ? this.options.config.subagents.analyst
        : input.role === "review"
          ? this.options.config.subagents.reviewer
          : undefined);
    const desiredPermissionKey = input.permission
      ? this.permissionKey(input.permission)
      : undefined;
    const desiredModelKey = input.model ? this.modelKey(input.model) : undefined;
    const existing = this.options.sessions.get(key);
    let replaced: SessionRecord | undefined;

    if (existing && existing.directory === input.directory) {
      const alive = await this.probeSession(existing.sessionId, existing.directory);
      if (alive === "unsupported" || alive === "unknown" || (alive && !alive.timeArchived)) {
        let agentOk = true;
        if (roleAgent && existing.agentKey !== roleAgent) {
          const result = await this.syncAgent(existing.sessionId, roleAgent, `worker:${input.role}`);
          if (result === "failed") {
            agentOk = false;
          } else if (result === "ok") {
            this.options.sessions.set(key, existing.sessionId, existing.directory, {
              kind: "worker",
              chatId: input.chatId,
              ...(input.conversationId ? { conversationId: input.conversationId } : {}),
              ...(input.taskId ? { taskId: input.taskId } : {}),
              agentKey: roleAgent,
            });
            await this.options.sessions.flush();
          }
        }

        let permissionOk = true;
        if (
          input.permission &&
          desiredPermissionKey &&
          existing.permissionKey !== desiredPermissionKey
        ) {
          const result = await this.syncPermission(
            existing.sessionId,
            input.permission,
            input.directory,
            `worker:${input.role}`,
          );
          if (result === "failed") {
            permissionOk = false;
          } else if (result === "ok") {
            this.options.sessions.set(key, existing.sessionId, existing.directory, {
              kind: "worker",
              chatId: input.chatId,
              ...(input.conversationId ? { conversationId: input.conversationId } : {}),
              ...(input.taskId ? { taskId: input.taskId } : {}),
              permissionKey: desiredPermissionKey,
            });
            await this.options.sessions.flush();
          }
        }

        let modelOk = true;
        if (
          agentOk &&
          permissionOk &&
          input.model &&
          desiredModelKey &&
          existing.modelKey !== desiredModelKey
        ) {
          const result = await this.syncModel(
            existing.sessionId,
            input.model,
            `worker:${input.role}`,
          );
          if (result === "ok") {
            this.options.sessions.set(key, existing.sessionId, existing.directory, {
              kind: "worker",
              chatId: input.chatId,
              ...(input.conversationId ? { conversationId: input.conversationId } : {}),
              ...(input.taskId ? { taskId: input.taskId } : {}),
              modelKey: desiredModelKey,
            });
            await this.options.sessions.flush();
          } else if (result === "failed") {
            modelOk = true;
            this.options.logger.warn(
              "worker model switch failed; keeping existing session and old model",
              {
                sessionId: existing.sessionId,
                role: input.role,
              },
            );
          }
        }

        if (agentOk && permissionOk && modelOk) {
          if (input.taskId) {
            await this.options.linkTaskSession?.({
              chatId: input.chatId,
              taskId: input.taskId,
              role: input.role,
              sessionId: existing.sessionId,
            });
          }
          this.options.sessions.touch(existing.sessionId);
          await this.options.sessions.flush();
          await input.onSession?.(existing.sessionId);
          return existing.sessionId;
        }

        replaced = existing;
        if (!permissionOk) {
          this.options.logger.warn("worker permission sync failed; recreating session", {
            sessionId: existing.sessionId,
            role: input.role,
          });
        }
        if (!agentOk) {
          this.options.logger.warn("worker agent sync failed; recreating session", {
            sessionId: existing.sessionId,
            role: input.role,
          });
        }
        if (!modelOk) {
          this.options.logger.warn("worker model sync failed; recreating session", {
            sessionId: existing.sessionId,
            role: input.role,
          });
        }
      } else {
        this.options.logger.warn(
          alive
            ? "worker session archived; recreating session"
            : "worker session confirmed missing; recreating session",
          {
            sessionId: existing.sessionId,
            role: input.role,
            reason: alive ? "archived" : "confirmed_missing",
          },
        );
        replaced = existing;
      }
    } else if (existing) {
      replaced = existing;
    }

    const coordinator = await this.coordinatorSession(
      input.platform,
      input.chatId,
      input.directory,
      `${this.options.config.opencode.sessionTitlePrefix}:chat:${input.chatId}`,
      input.conversationId,
    );
    const sessionId = await this.options.bridge.createSession({
      directory: input.directory,
      title: input.web ? `${input.title}:web` : input.title,
      parentID: coordinator,
      ...(roleAgent ? { agent: roleAgent } : {}),
      ...(input.permission ? { permission: input.permission } : {}),
      ...(input.model ? { model: input.model } : {}),
    });
    this.options.sessions.set(key, sessionId, input.directory, {
      kind: "worker",
      chatId: input.chatId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(desiredPermissionKey ? { permissionKey: desiredPermissionKey } : {}),
      ...(roleAgent ? { agentKey: roleAgent } : {}),
      ...(desiredModelKey ? { modelKey: desiredModelKey } : {}),
      createdAt: Date.now(),
    });
    await this.options.sessions.flush();
    if (input.taskId) {
      await this.options.linkTaskSession?.({
        chatId: input.chatId,
        taskId: input.taskId,
        role: input.role,
        sessionId,
      });
    }
    await input.onSession?.(sessionId);
    if (replaced) await this.retireSession(replaced, sessionId, "worker_session_replaced");
    return sessionId;
  }

  async readSessionContext(
    sessionId: string,
    directory?: string,
  ): Promise<SessionContextMessage[]> {
    if (!this.options.bridge.readSessionContext) return [];
    const messages = await this.options.bridge.readSessionContext(sessionId, directory);
    const sources = this.options.sessions.list().find(([, record]) => record.sessionId === sessionId)?.[1].messageSources;
    if (!sources) return messages;
    // Only attributed turns may enter durable memory once tracking is active.
    return messages.flatMap(message => {
      const ids = sources[message.id];
      if (!ids?.length || ids.some(id => this.options.recalled?.(id))) return [];
      return [{ ...message, sourceMessageIds: ids }];
    });
  }

  private async maybeCompactSession(
    sessionId: string,
    directory: string,
    input: {
      role: string;
      chatId?: string;
      taskId?: string;
      model?: { providerID: string; modelID: string };
      signal?: AbortSignal;
      usage?: PromptUsage;
    },
  ): Promise<void> {
    const count = (this.promptCounts.get(sessionId) ?? 0) + 1;
    this.promptCounts.set(sessionId, count);
    const directionReason =
      input.chatId && input.role !== "analysis" && input.role !== "review" && input.role !== "session_memory"
        ? this.pendingCompactionReasons.get(input.chatId)
        : undefined;
    const threshold = this.options.config.opencode.compactEveryPrompts;
    let compactReason: string | undefined;
    if (directionReason) {
      compactReason = directionReason;
    } else if (threshold !== undefined) {
      if (count >= threshold) compactReason = `prompts=${count}`;
    } else {
      const contextTokens = input.usage?.contextTokens;
      if (contextTokens !== undefined && contextTokens > 0) {
        const contextLimit = await this.resolveContextLimit(sessionId, directory, input.model);
        if (contextLimit && contextTokens >= Math.floor(contextLimit * COMPACT_CONTEXT_RATIO)) {
          compactReason = `context=${contextTokens}/${contextLimit}`;
        }
      }
    }
    if (!compactReason) return;
    if (!this.options.bridge.summarizeSession) {
      this.options.logger.warn("session compaction unavailable", {
        sessionId,
        role: input.role,
      });
      return;
    }
    let consolidated = false;
    try {
      if (this.options.onSessionMemory) {
        // Read the session's persisted active context only; never write memory
        // back into the OpenCode session context.
        const messages = await this.readSessionContext(sessionId, directory);
        await this.options.onSessionMemory({
          sessionId,
          directory,
          role: input.role,
          ...(input.chatId ? { chatId: input.chatId } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          messages,
        });
        consolidated = true;
      }
    } catch (error) {
      this.options.logger.warn("pre-compaction memory consolidation failed; skipping compaction", {
        sessionId,
        role: input.role,
        error: toErrorMessage(error),
      });
      return;
    }
    try {
      await this.options.beforeCompact?.(sessionId, directory);
      if (input.signal?.aborted || this.options.canSpendTokens?.() === false) return;
      const model = await this.resolveSessionModel(sessionId, directory, input.model);
      await this.options.bridge.summarizeSession(sessionId, model, directory);
      if (this.options.sessions.markContextDirty(sessionId)) await this.options.sessions.flush();
      this.promptCounts.set(sessionId, 0);
      if (directionReason && input.chatId && this.pendingCompactionReasons.get(input.chatId) === directionReason) {
        this.pendingCompactionReasons.delete(input.chatId);
      }
      this.options.logger.info("session compacted", {
        sessionId,
        role: input.role,
        reason: compactReason,
        memoryConsolidated: consolidated,
      });
    } catch (error) {
      this.options.logger.warn("session compaction failed", {
        sessionId,
        role: input.role,
        error: toErrorMessage(error),
      });
    }
  }

  private async loadProviderContextLimits(): Promise<Map<string, number> | undefined> {
    if (this.providerContextLimits) return this.providerContextLimits;
    const client = this.options.bridge.getClient?.() as unknown as {
      provider?: { list?(input?: Record<string, unknown>): Promise<any> };
    };
    if (typeof client?.provider?.list !== "function") return undefined;
    try {
      const result = await client.provider.list({});
      if (result?.error || !result?.data) return undefined;
      const limits = new Map<string, number>();
      for (const provider of result.data.all ?? []) {
        const providerId = typeof provider?.id === "string" ? provider.id : undefined;
        if (!providerId) continue;
        for (const [key, model] of Object.entries(provider.models ?? {})) {
          const raw = model as { id?: unknown; limit?: { context?: unknown } };
          const modelId = typeof raw?.id === "string" ? raw.id : key;
          const context = Number(raw?.limit?.context);
          if (Number.isFinite(context) && context > 0) {
            limits.set(`${providerId}/${modelId}`, context);
          }
        }
      }
      this.providerContextLimits = limits;
      return limits;
    } catch (error) {
      this.options.logger.debug("failed to resolve provider context limits", {
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }

  private async resolveSessionModel(
    sessionId: string,
    directory: string,
    explicit?: { providerID: string; modelID: string },
  ): Promise<{ providerID: string; modelID: string } | undefined> {
    if (explicit) return explicit;
    const cached = this.sessionModels.get(sessionId);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.model;
    const probe = await this.probeSession(sessionId, directory);
    const model =
      probe && typeof probe === "object" && "model" in probe
        ? probe.model
        : undefined;
    this.sessionModels.set(sessionId, { model, at: Date.now() });
    return model;
  }

  private async resolveContextLimit(
    sessionId: string,
    directory: string,
    explicitModel?: { providerID: string; modelID: string },
  ): Promise<number | undefined> {
    const model = await this.resolveSessionModel(sessionId, directory, explicitModel);
    if (!model) return undefined;
    const limits = await this.loadProviderContextLimits();
    return limits?.get(`${model.providerID}/${model.modelID}`);
  }

  private async abortOnPromptFailure(
    sessionId: string,
    directory: string,
  ): Promise<void> {
    if (!this.options.bridge.abort) return;
    try {
      await this.abortSession(sessionId, directory);
    } catch (error) {
      this.options.logger.warn("session abort after prompt failure failed", {
        sessionId,
        error: toErrorMessage(error),
      });
    }
  }

  private async waitForSessionIdle(
    sessionId: string,
    directory: string,
    timeoutMs = 10_000,
  ): Promise<boolean> {
    if (!this.options.bridge.sessionStatus) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = await this.sessionStatus(sessionId, directory).catch(
        () => "unknown" as const,
      );
      if (status === "idle" || status === "unknown") return true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250);
        timer.unref?.();
      });
    }
    return false;
  }

  async runWorker(
    input: WorkerInput,
    promptText: WorkerPrompt,
    signal?: AbortSignal,
    attachments?: PromptAttachment[],
  ): Promise<string> {
    if (!this.options.config.subagents.enabled) {
      const { sessionId, release } = await this.createChildSession({
        ...input,
        ...(signal ? { signal } : {}),
      });
      try {
        const text = typeof promptText === "function"
          ? await promptText({ hydrate: true, sessionId })
          : promptText;
        const unsubscribeText =
          input.onTextDelta && this.options.subscribeSessionText
            ? this.options.subscribeSessionText(sessionId, input.onTextDelta)
            : undefined;
        try {
          return await this.prompt(
            sessionId,
            {
              directory: input.directory,
              title: input.title,
              text,
              ...(attachments ? { attachments } : {}),
              ...(signal ? { signal } : {}),
            },
            { role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) },
          );
        } catch (error) {
          if (signal?.aborted) await this.abortOnPromptFailure(sessionId, input.directory);
          throw error;
        } finally {
          unsubscribeText?.();
        }
      } finally {
        release();
        await this.finishSession(
          sessionId,
          input.title,
          input.directory,
          "worker_fallback",
        );
      }
    }
    const key = this.workerKey(input);
    const run = async (): Promise<string> => {
      let sessionId = await this.createWorkerSession(input);
      if (this.options.bridge.sessionStatus) {
        const status = await this.sessionStatus(sessionId, input.directory).catch(
          () => "unknown" as const,
        );
        if (status === "busy" || status === "retry") {
          this.options.logger.warn("worker session busy before prompt; aborting and reusing", {
            sessionId,
            role: input.role,
            chatId: input.chatId,
            status,
          });
          await this.abortOnPromptFailure(sessionId, input.directory);
          const idle = await this.waitForSessionIdle(sessionId, input.directory);
          if (!idle) {
            throw new Error(`worker session is still busy (${status})`);
          }
        }
      }
      const hydrate =
        Boolean(input.contextKey) && this.options.sessions.get(key)?.contextKey !== input.contextKey;
      const text = typeof promptText === "function"
        ? await promptText({ hydrate, sessionId })
        : promptText;
      this.options.logger.info("worker prompt started", {
        sessionId,
        role: input.role,
        chatId: input.chatId,
        promptChars: text.length,
      });
      let result: string;
      const unsubscribeText =
        input.onTextDelta && this.options.subscribeSessionText
          ? this.options.subscribeSessionText(sessionId, input.onTextDelta)
          : undefined;
      try {
        result = await this.prompt(
          sessionId,
          {
            directory: input.directory,
            title: input.title,
            text,
            ...(input.model ? { model: input.model } : {}),
            ...(attachments ? { attachments } : {}),
            ...(signal ? { signal } : {}),
          },
          { worker: input, role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) },
        );
      } catch (error) {
        const message = toErrorMessage(error);
        const aborted =
          Boolean(signal?.aborted) ||
          /abort(?:ed)?|timed out|timeout|busy|permission/i.test(message);
        this.options.logger.warn("worker prompt failed", {
          sessionId,
          role: input.role,
          chatId: input.chatId,
          aborted,
          error: message,
        });
        if (aborted) {
          await this.abortOnPromptFailure(sessionId, input.directory);
        }
        throw error;
      } finally {
        unsubscribeText?.();
      }
      return result;
    };
    const previous = this.workerLocks.get(key) ?? Promise.resolve();
    const current = previous.then(run, run);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.workerLocks.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.workerLocks.get(key) === tail) this.workerLocks.delete(key);
    }
  }

  async recoverStuckSession(
    sessionId: string,
    reason: string,
  ): Promise<{ key: string; record: SessionRecord; archived: boolean } | undefined> {
    const entry = this.options.sessions
      .list()
      .find(([, record]) => record.sessionId === sessionId);
    if (!entry) return undefined;
    const [key, record] = entry;
    try {
      await this.abortSession(sessionId, record.directory);
    } catch (error) {
      this.options.logger.warn("stuck session abort failed", {
        sessionId,
        reason,
        error: toErrorMessage(error),
      });
    }
    const idle = await this.waitForSessionIdle(sessionId, record.directory);
    this.options.logger.warn("stuck session aborted; reusing existing session", {
      key,
      sessionId,
      reason,
      kind: record.kind,
      chatId: record.chatId,
      idle,
    });
    return { key, record, archived: false };
  }

  async abortSession(sessionId: string, directory?: string): Promise<void> {
    if (this.options.bridge.abort) {
      await this.options.bridge.abort(sessionId, directory);
    }
  }

  async readLastAssistantMessage(
    sessionId: string,
    directory?: string,
  ): Promise<AssistantMessageResult | undefined> {
    if (!this.options.bridge.readLastAssistantMessage) return undefined;
    return this.options.bridge.readLastAssistantMessage(sessionId, directory);
  }

  async clearSessionMessages(sessionId: string, directory?: string, keepRecent = 0): Promise<void> {
    if (this.options.bridge.clearSessionMessages) {
      await this.options.bridge.clearSessionMessages(sessionId, directory, keepRecent);
    }
  }

  async sessionStatus(
    sessionId: string,
    directory?: string,
  ): Promise<"idle" | "busy" | "retry" | "unknown"> {
    if (!this.options.bridge.sessionStatus) return "unknown";
    return this.options.bridge.sessionStatus(sessionId, directory);
  }

  async runEphemeral(
    input: WorkerInput,
    promptText: string,
    signal?: AbortSignal,
    attachments?: PromptAttachment[],
  ): Promise<string> {
    const releaseSlot = await this.visionSlots.acquire(signal);
    let sessionId: string | undefined;
    try {
      sessionId = await this.options.bridge.createSession({
        directory: input.directory,
        title: input.title,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.permission ? { permission: input.permission } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      try {
        return await this.prompt(
          sessionId,
          {
            directory: input.directory,
            title: input.title,
            text: promptText,
            ...(attachments ? { attachments } : {}),
            ...(signal ? { signal } : {}),
          },
          { role: input.role, chatId: input.chatId, ...(input.taskId ? { taskId: input.taskId } : {}) },
        );
      } catch (error) {
        if (signal?.aborted) await this.abortOnPromptFailure(sessionId, input.directory);
        throw error;
      }
    } finally {
      releaseSlot();
      if (sessionId) {
        try {
          if (this.options.config.opencode.keepSessions && this.options.bridge.archiveSession) {
            await this.options.bridge.archiveSession(sessionId, input.directory);
          } else {
            await this.options.bridge.deleteSession(sessionId);
          }
        } catch (error) {
          this.options.logger.warn("ephemeral session cleanup failed", {
            sessionId,
            error: toErrorMessage(error),
          });
        }
      }
    }
  }

  async createChildSession(
    input: ChildInput,
  ): Promise<{ sessionId: string; release: () => void }> {
    if (!this.options.config.subagents.enabled) {
      const sessionId = await this.options.bridge.createSession({
        directory: input.directory,
        title: input.title,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.permission ? { permission: input.permission } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      const key = `child:${sessionId}`;
      this.options.sessions.set(key, sessionId, input.directory, {
        kind: "child",
        chatId: input.chatId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        createdAt: Date.now(),
      });
      await this.options.sessions.flush();
      if (input.taskId) {
        await this.options.linkTaskSession?.({
          chatId: input.chatId,
          taskId: input.taskId,
          role: input.role,
          sessionId,
        });
      }
      return { sessionId, release: () => {} };
    }
    if (input.taskId) {
      const current = this.taskChildCounts.get(input.taskId) ?? 0;
      if (current >= this.options.config.subagents.maxChildrenPerTask) {
        throw new Error(
          `task ${input.taskId} already has ${current} active children (max ${this.options.config.subagents.maxChildrenPerTask})`,
        );
      }
    }
    const releaseSlot = await this.childSlots.acquire(input.signal);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      releaseSlot();
      if (input.taskId) {
        const next = (this.taskChildCounts.get(input.taskId) ?? 1) - 1;
        if (next <= 0) this.taskChildCounts.delete(input.taskId);
        else this.taskChildCounts.set(input.taskId, next);
      }
    };
    if (input.taskId) {
      this.taskChildCounts.set(
        input.taskId,
        (this.taskChildCounts.get(input.taskId) ?? 0) + 1,
      );
    }
    try {
      const coordinator = await this.coordinatorSession(
        input.platform,
        input.chatId,
        input.directory,
        `${this.options.config.opencode.sessionTitlePrefix}:chat:${input.chatId}`,
        input.conversationId,
      );
      const roleAgent =
        input.agent ??
        (input.role === "analysis"
          ? this.options.config.subagents.analyst
          : input.role === "execution"
            ? this.options.config.subagents.executor
            : input.role === "review"
              ? this.options.config.subagents.reviewer
              : undefined);
      const sessionId = await this.options.bridge.createSession({
        directory: input.directory,
        title: input.title,
        parentID: coordinator,
        ...(roleAgent ? { agent: roleAgent } : {}),
        ...(input.permission ? { permission: input.permission } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      this.options.sessions.set(`child:${sessionId}`, sessionId, input.directory, {
        kind: "child",
        chatId: input.chatId,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        createdAt: Date.now(),
        ...(input.taskId ? { taskId: input.taskId } : {}),
      });
      await this.options.sessions.flush();
      if (input.taskId) {
        await this.options.linkTaskSession?.({
          chatId: input.chatId,
          taskId: input.taskId,
          role: input.role,
          sessionId,
        });
      }
      return { sessionId, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async archiveTaskChildren(taskId: string): Promise<void> {
    if (!this.options.config.subagents.enabled) return;
    for (const [key, record] of this.options.sessions.findByTask(taskId)) {
      if (record.archivedAt) continue;
      try {
        await this.options.bridge.archiveSession?.(record.sessionId, record.directory);
        this.options.sessions.set(key, record.sessionId, record.directory, {
          ...(record.taskId ? { taskId: record.taskId } : {}),
          ...(record.chatId ? { chatId: record.chatId } : {}),
          ...(record.conversationId ? { conversationId: record.conversationId } : {}),
          kind: "child",
          createdAt: record.createdAt,
          archivedAt: Date.now(),
        });
      } catch (error) {
        this.options.logger.warn("failed to archive task child session", {
          sessionId: record.sessionId,
          taskId,
          error: toErrorMessage(error),
        });
      }
    }
    await this.options.sessions.flush();
  }

  async migrateLegacySessions(): Promise<number> {
    return this.reconcileSessions(true);
  }

  async reconcileSessions(legacyOnly = false): Promise<number> {
    const { sessions, config, bridge } = this.options;
    const directory = config.project?.worktree ?? config.repos?.[0]?.path ?? (config.project ? process.cwd() : undefined);
    const groups = new Map<string, Array<{ key: string; record: SessionRecord }>>();
    const defaults: Array<[string, SessionRecord]> = [];
    const uncertain = new Set<string>();
    let changed = 0;
    for (const [key, record] of sessions.list()) {
      const llm = record.kind === "filter" || record.kind === "core";
      if (legacyOnly && !llm) continue;
      if (llm && directory && record.directory && record.directory !== directory) continue;
      const legacy = llm ? await legacySessionOwner(key, record, this.options.taskChatId) : undefined;
      const clean = llm ? /^(filter|core):([^:]+)$/.exec(key) : undefined;
      // Leave ambiguous records in place for manual review.
      if (llm && !legacy && !clean) continue;
      if (clean && (clean[1] !== record.kind || record.chatId && record.chatId !== clean[2])) continue;
      if (legacy?.defaultScoped || clean?.[2] === "default") {
        defaults.push([key, record]);
        continue;
      }
      const target = legacy?.targetKey ?? key;
      const probe = await this.probeSession(record.sessionId, record.directory);
      if (probe === "unknown" || probe === "unsupported") {
        uncertain.add(target);
        continue;
      }
      if (!probe) {
        sessions.delete(key, record.sessionId);
        changed++;
        continue;
      }
      if (!llm) continue;
      if (directory && probe.directory && probe.directory !== directory) continue;
      if (probe.timeArchived) {
        sessions.delete(key, record.sessionId);
        changed++;
        continue;
      }
      const entries = groups.get(target) ?? [];
      entries.push({ key, record });
      groups.set(target, entries);
    }

    const retire = async (key: string, record: SessionRecord) => {
      if (!bridge.archiveSession) return;
      // Never archive a session still referenced by another mapping.
      if (sessions.list().some(([other, item]) => other !== key && item.sessionId === record.sessionId)) return;
      try {
        await bridge.archiveSession(record.sessionId, record.directory);
        sessions.delete(key, record.sessionId);
        changed++;
      } catch (error) {
        this.options.logger.warn("session retirement deferred", {
          key, sessionId: record.sessionId, error: toErrorMessage(error),
        });
      }
    };
    for (const [target, entries] of groups) {
      if (uncertain.has(target) || !entries.some(entry => entry.key !== target)) continue;
      // A verified canonical mapping wins over legacy aliases. Otherwise use
      // the newest live candidate, not simply the most recently touched ID.
      entries.sort((a, b) => b.record.updatedAt - a.record.updatedAt);
      const winner = entries.find(entry => entry.key === target) ?? entries[0]!;
      const { sessionId, directory: worktree } = winner.record;
      if (winner.key !== target) {
        if (sessions.get(target)) continue;
        sessions.set(target, sessionId, worktree, {
          ...winner.record,
          preserveHistory: true,
          kind: target.startsWith("core:") ? "core" : "filter",
          chatId: target.slice(target.indexOf(":") + 1),
        });
        changed++;
      }
      // The canonical ID must be durable before removing any recovery path.
      await sessions.flush();
      for (const { key, record } of entries) {
        if (key === target) continue;
        if (record.sessionId === sessionId) {
          sessions.delete(key, sessionId);
          changed++;
        } else if (record.directory === worktree) {
          await retire(key, record);
        }
      }
    }
    for (const [key, record] of defaults) await retire(key, record);
    if (changed) await sessions.flush();
    return changed;
  }

  private async sweepLegacyFilterSessions(now: number): Promise<number> {
    if (now - this.lastLegacyFilterSweepAt < 6 * 3600_000) return 0;
    this.lastLegacyFilterSweepAt = now;
    const client = this.options.bridge.getClient?.() as unknown as
      | {
          experimental?: {
            session?: {
              list?: (input?: Record<string, unknown>) => Promise<{
                data?: unknown;
                error?: unknown;
              }>;
            };
          };
        }
      | undefined;
    const sessionClient = client?.experimental?.session;
    if (typeof sessionClient?.list !== "function") return 0;
    const prefix = this.options.config.opencode?.sessionTitlePrefix ?? "atme";
    const searches = [`${prefix}:filter:`, `${prefix}:core:`];
    const listed = new Map<string, {
      id?: unknown;
      title?: unknown;
      directory?: unknown;
      time?: { created?: number; updated?: number; archived?: number };
    }>();
    for (const search of searches) {
      let result: { data?: unknown; error?: unknown } | undefined;
      try {
        result = await sessionClient.list({ search, limit: 200 });
      } catch (error) {
        this.options.logger.warn("legacy llm session list failed", {
          search,
          error: toErrorMessage(error),
        });
        continue;
      }
      if (result?.error || !Array.isArray(result?.data)) continue;
      for (const raw of result.data as Array<{
        id?: unknown;
        title?: unknown;
        directory?: unknown;
        time?: { created?: number; updated?: number; archived?: number };
      }>) {
        if (typeof raw?.id !== "string" || typeof raw?.title !== "string") continue;
        const title = raw.title;
        const ephemeral = searches.some((item) => title.startsWith(item)) &&
          /:\d{10,}$/.test(title);
        if (!ephemeral) continue;
        listed.set(raw.id, raw);
      }
    }
    if (listed.size === 0) return 0;
    const stored = new Set(
      this.options.sessions.list().map(([, record]) => record.sessionId),
    );
    const active = new Set(
      (this.options.bridge.activePrompts?.() ?? []).map((item) => item.sessionId),
    );
    const statuses: Record<string, "idle" | "busy" | "retry" | "unknown"> =
      this.options.bridge.sessionStatuses
        ? await this.options.bridge.sessionStatuses().catch(() => ({}))
        : {};
    const deleteMs = (this.options.config.subagents?.deleteAfterDays ?? 30) * 86_400_000;
    let archived = 0;
    let deleted = 0;
    for (const raw of listed.values()) {
      if (typeof raw?.id !== "string" || typeof raw?.title !== "string") continue;
      if (raw.time?.archived) continue;
      if (stored.has(raw.id) || active.has(raw.id)) continue;
      const status = statuses[raw.id];
      if (status === "busy" || status === "retry") continue;
      const updatedAt = raw.time?.updated ?? raw.time?.created ?? 0;
      if (!updatedAt || now - updatedAt < 3600_000) continue;
      const directory = typeof raw.directory === "string" ? raw.directory : undefined;
      try {
        if (now - updatedAt >= deleteMs) {
          await this.options.bridge.deleteSession(raw.id);
          deleted++;
        } else if (this.options.bridge.archiveSession) {
          await this.options.bridge.archiveSession(raw.id, directory);
          archived++;
        }
      } catch (error) {
        this.options.logger.warn("legacy filter session cleanup failed", {
          sessionId: raw.id,
          error: toErrorMessage(error),
        });
      }
    }
    if (archived > 0 || deleted > 0) {
      this.options.logger.info("legacy llm sessions cleaned", { archived, deleted });
    }
    return archived + deleted;
  }

  async sweepSessions(): Promise<void> {
    const now = Date.now();
    await this.sweepLegacyFilterSessions(now);
    const archiveMs = this.options.config.subagents.archiveAfterDays * 86_400_000;
    const deleteMs = this.options.config.subagents.deleteAfterDays * 86_400_000;
    // Per-chat persistent sessions (coordinator/group/worker/filter/core) are
    // fixed conversation resources and are never retired by idle sweep. Only
    // task-scoped child sessions and legacy one-off timestamp filter sessions
    // are cleaned here.
    for (const [key, record] of this.options.sessions.list("child")) {
      const age = now - record.createdAt;
      const archivedAge = record.archivedAt ? now - record.archivedAt : 0;
      if (age < archiveMs && archivedAge < deleteMs) continue;
      try {
        if (age >= deleteMs) {
          await this.options.bridge.deleteSession(record.sessionId);
          this.options.sessions.delete(key, record.sessionId);
        } else if (!record.archivedAt) {
          await this.options.bridge.archiveSession?.(record.sessionId, record.directory);
          this.options.sessions.set(key, record.sessionId, record.directory, {
            ...(record.taskId ? { taskId: record.taskId } : {}),
            ...(record.chatId ? { chatId: record.chatId } : {}),
            ...(record.conversationId ? { conversationId: record.conversationId } : {}),
            kind: "child",
            createdAt: record.createdAt,
            archivedAt: now,
          });
        }
      } catch (error) {
        this.options.logger.warn("session cleanup failed", {
          sessionId: record.sessionId,
          error: toErrorMessage(error),
        });
      }
    }
    await this.options.sessions.flush();
  }

  async finishSession(
    sessionId: string,
    title: string,
    directory: string,
    purpose: string,
  ): Promise<void> {
    if (this.options.config.opencode.keepSessions) {
      if (this.options.config.opencode.sessionListVisible) {
        this.options.logger.info("session kept for review", {
          sessionId,
          title,
          directory,
          purpose,
        });
      }
      return;
    }
    try {
      await this.options.bridge.deleteSession(sessionId);
    } catch (error) {
      this.options.logger.warn("session cleanup deferred", { sessionId, purpose, error: toErrorMessage(error) });
      return;
    }
    let removed = false;
    for (const [key, record] of this.options.sessions.list()) {
      if (record.sessionId !== sessionId) continue;
      this.options.sessions.delete(key, sessionId);
      removed = true;
    }
    if (removed) await this.options.sessions.flush().catch(error => {
      this.options.logger.warn("session cleanup flush deferred", { sessionId, purpose, error: toErrorMessage(error) });
    });
  }
}
