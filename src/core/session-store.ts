import { createLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";

export type SessionKind = "coordinator" | "group" | "worker" | "child" | "filter" | "core";

export interface SessionMeta {
  kind?: SessionKind;
  taskId?: string;
  chatId?: string;
  conversationId?: string;
  contextKey?: string;
  permissionKey?: string;
  agentKey?: string;
  modelKey?: string;
  contextTokens?: number;
  preserveHistory?: boolean;
  protectedMessageIds?: string[];
  messageSources?: Record<string, string[]>;
  createdAt?: number;
  archivedAt?: number;
}

export interface SessionRecord extends SessionMeta {
  sessionId: string;
  directory: string;
  updatedAt: number;
  createdAt: number;
  kind: SessionKind;
}

interface SessionFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

function normalizeSessionKey(key: string): string {
  if (/^(?:filter|core):/.test(key)) return key;
  return key
    .replace(/:p[0-9a-f]+(?=(?::|$))/gi, "")
    .replace(/:e\d+(?=(?::web(?::fetch)?|:active)?$)/gi, "");
}

export interface LegacyLlmSessionKey {
  role: "filter" | "core";
  chatId: string;
  defaultScoped: boolean;
  targetKey: string;
}

export function parseLegacyLlmSessionKey(
  key: string,
  taskChatId?: string,
): LegacyLlmSessionKey | undefined {
  const match = /^filter:(explore|compaction):v3:(.+)$/.exec(key);
  if (!match) return undefined;
  const role = match[1] === "compaction" ? "core" : "filter";
  const parts = match[2]!.split(":");
  const scope = parts.at(-2);
  let chatId = parts.at(-1);
  // Old map/reduce keys end in a batch number or 'reduce', not a chat ID.
  if (parts.includes("doc-summary")) {
    if (parts.at(-3) !== "doc-summary" || !/^(?:[0-9]+|reduce)$/.test(chatId ?? "")) return;
    chatId = scope;
  } else if (scope === "doc-select") {
    chatId = taskChatId;
  } else if (parts.length > 2 && scope !== "member-profile" && scope !== "file-gate") {
    return;
  }
  if (!chatId) return;
  const defaultScoped = chatId === "default";
  return { role, chatId, defaultScoped, targetKey: defaultScoped ? "" : `${role}:${chatId}` };
}

export async function legacySessionOwner(
  key: string,
  record: SessionRecord,
  lookup?: (taskId: string) => Promise<string | undefined>,
): Promise<LegacyLlmSessionKey | undefined> {
  if (record.kind !== "filter" && record.kind !== "core") return;
  const task = /:doc-select:([^:]+)$/.exec(key);
  const info = parseLegacyLlmSessionKey(key, task ? await lookup?.(task[1]!) : undefined);
  if (!info) return;
  const owner = record.chatId;
  if (!owner || owner === info.chatId) return info;
  // Some previous versions stored the whole scoped suffix as the chat ID.
  if (key.endsWith(`:${owner}`) && /^(?:doc-select|doc-summary|member-profile|file-gate):/.test(owner)) {
    return info;
  }
  return;
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private dirty = false;
  private flushing?: Promise<void>;
  private readonly logger: Logger;

  constructor(
    private readonly file: string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "sessions" });
  }

  async load(): Promise<void> {
    try {
      const data = await readJsonFile<SessionFile>(this.file, { version: 1, sessions: {} });
      for (const [key, value] of Object.entries(data.sessions ?? {})) {
        if (value && typeof value.sessionId === "string") {
          const record: SessionRecord = {
            sessionId: value.sessionId,
            directory: typeof value.directory === "string" ? value.directory : "",
            updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
            createdAt:
              typeof value.createdAt === "number"
                ? value.createdAt
                : typeof value.updatedAt === "number"
                  ? value.updatedAt
                  : 0,
            kind:
              value.kind === "coordinator" ||
              value.kind === "group" ||
              value.kind === "worker" ||
              value.kind === "child" ||
              value.kind === "filter" ||
              value.kind === "core"
                ? value.kind
                : "coordinator",
            ...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
            ...(typeof value.chatId === "string" ? { chatId: value.chatId } : {}),
            ...(typeof value.conversationId === "string"
              ? { conversationId: value.conversationId }
              : {}),
            ...(typeof value.contextKey === "string" ? { contextKey: value.contextKey } : {}),
            ...(typeof value.permissionKey === "string"
              ? { permissionKey: value.permissionKey }
              : {}),
            ...(typeof value.agentKey === "string" ? { agentKey: value.agentKey } : {}),
            ...(value.messageSources && typeof value.messageSources === "object"
              ? { messageSources: Object.fromEntries(Object.entries(value.messageSources).filter(
                  ([, ids]) => Array.isArray(ids) && ids.every(id => typeof id === "string"),
                )) }
              : {}),
            ...(Array.isArray(value.protectedMessageIds) && value.protectedMessageIds.every(id => typeof id === "string")
              ? { protectedMessageIds: value.protectedMessageIds } : {}),
            ...(value.preserveHistory === true ? { preserveHistory: true } : {}),
            ...(typeof value.modelKey === "string" ? { modelKey: value.modelKey } : {}),
            ...(typeof value.contextTokens === "number" &&
            Number.isFinite(value.contextTokens) &&
            value.contextTokens >= 0
              ? { contextTokens: value.contextTokens }
              : {}),
            ...(typeof value.archivedAt === "number" ? { archivedAt: value.archivedAt } : {}),
          };
          const normalizedKey = normalizeSessionKey(key);
          const existing = this.sessions.get(normalizedKey);
          if (!existing || record.updatedAt > existing.updatedAt) {
            this.sessions.set(normalizedKey, record);
          }
          if (normalizedKey !== key) this.dirty = true;
        }
      }
    } catch (error) {
      this.logger.error("failed to load session registry", {
        file: this.file,
        error: toErrorMessage(error),
      });
      throw error;
    }
  }

  get(key: string): SessionRecord | undefined {
    return this.sessions.get(key);
  }

  set(
    key: string,
    sessionId: string,
    directory: string,
    meta?: SessionMeta,
  ): void {
    const now = Date.now();
    const existing = this.sessions.get(key);
    const previous = existing?.sessionId === sessionId ? existing : undefined;
    this.sessions.set(key, {
      sessionId,
      directory,
      updatedAt: now,
      createdAt: meta?.createdAt ?? previous?.createdAt ?? now,
      kind: meta?.kind ?? previous?.kind ?? "coordinator",
      ...(meta?.taskId ?? previous?.taskId ? { taskId: meta?.taskId ?? previous?.taskId } : {}),
      ...(meta?.chatId ?? previous?.chatId ? { chatId: meta?.chatId ?? previous?.chatId } : {}),
      ...(meta?.conversationId ?? previous?.conversationId
        ? { conversationId: meta?.conversationId ?? previous?.conversationId }
        : {}),
      ...(meta?.contextKey ?? previous?.contextKey
        ? { contextKey: meta?.contextKey ?? previous?.contextKey }
        : {}),
      ...(meta?.permissionKey ?? previous?.permissionKey
        ? { permissionKey: meta?.permissionKey ?? previous?.permissionKey }
        : {}),
      ...(meta?.agentKey ?? previous?.agentKey
        ? { agentKey: meta?.agentKey ?? previous?.agentKey }
        : {}),
      ...(meta?.messageSources ?? previous?.messageSources
        ? { messageSources: meta?.messageSources ?? previous?.messageSources }
        : {}),
      ...(meta?.protectedMessageIds ?? previous?.protectedMessageIds
        ? { protectedMessageIds: meta?.protectedMessageIds ?? previous?.protectedMessageIds } : {}),
      ...(meta?.preserveHistory ?? previous?.preserveHistory ? { preserveHistory: true } : {}),
      ...(meta?.modelKey ?? previous?.modelKey
        ? { modelKey: meta?.modelKey ?? previous?.modelKey }
        : {}),
      ...(meta?.contextTokens !== undefined
        ? { contextTokens: meta.contextTokens }
        : previous?.contextTokens !== undefined
          ? { contextTokens: previous.contextTokens }
          : {}),
      ...(meta?.archivedAt ?? previous?.archivedAt
        ? { archivedAt: meta?.archivedAt ?? previous?.archivedAt }
        : {}),
    });
    this.dirty = true;
  }

  list(kind?: SessionKind): Array<[string, SessionRecord]> {
    const entries = [...this.sessions.entries()];
    return kind ? entries.filter(([, record]) => record.kind === kind) : entries;
  }

  delete(key: string, expectedId?: string): void {
    if (expectedId !== undefined && this.sessions.get(key)?.sessionId !== expectedId) return;
    if (this.sessions.delete(key)) this.dirty = true;
  }

  touch(sessionId: string): boolean {
    let touched = false;
    for (const [key, record] of this.sessions.entries()) {
      if (record.sessionId !== sessionId) continue;
      this.sessions.set(key, { ...record, updatedAt: Date.now() });
      this.dirty = true;
      touched = true;
    }
    return touched;
  }

  markContextDirty(sessionId: string): boolean {
    for (const [key, record] of this.sessions.entries()) {
      if (record.sessionId !== sessionId || !record.contextKey) continue;
      const { contextKey: _contextKey, ...rest } = record;
      this.sessions.set(key, { ...rest, updatedAt: Date.now() });
      this.dirty = true;
      return true;
    }
    return false;
  }

  findByTask(taskId: string, kind: SessionKind = "child"): Array<[string, SessionRecord]> {
    return [...this.sessions.entries()].filter(
      ([, record]) => record.kind === kind && record.taskId === taskId,
    );
  }

  async flush(): Promise<void> {
    while (this.flushing || this.dirty) {
      if (!this.flushing) {
        const snapshot = new Map(this.sessions);
        this.dirty = false;
        this.flushing = writeJsonAtomic(this.file, {
          version: 1,
          sessions: Object.fromEntries(snapshot),
        } satisfies SessionFile)
          .catch((error) => {
            this.dirty = true;
            throw error;
          })
          .finally(() => {
            this.flushing = undefined;
          });
      }
      await this.flushing;
    }
  }
}
