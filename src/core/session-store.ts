import { createLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import { readJsonFile, writeJsonAtomic, toErrorMessage } from "./util.js";

export type SessionKind = "coordinator" | "group" | "worker" | "child" | "filter";

export interface SessionMeta {
  kind?: SessionKind;
  taskId?: string;
  chatId?: string;
  conversationId?: string;
  contextKey?: string;
  permissionKey?: string;
  agentKey?: string;
  modelKey?: string;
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
  return key
    .replace(/:p[0-9a-f]+(?=(?::|$))/gi, "")
    .replace(/:e\d+(?=(?::web(?::fetch)?|:active)?$)/gi, "");
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private dirty = false;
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
              value.kind === "filter"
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
            ...(typeof value.modelKey === "string" ? { modelKey: value.modelKey } : {}),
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
      this.logger.error("failed to load sessions; starting empty", {
        error: toErrorMessage(error),
      });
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
      ...(meta?.modelKey ?? previous?.modelKey
        ? { modelKey: meta?.modelKey ?? previous?.modelKey }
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

  delete(key: string): void {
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
    if (!this.dirty) return;
    await writeJsonAtomic(this.file, {
      version: 1,
      sessions: Object.fromEntries(this.sessions),
    } satisfies SessionFile);
    this.dirty = false;
  }
}
