import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { GroupStateLayout } from "./group-state.js";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
import { TaskStateDb, type TaskNotification, type TaskRun, type TaskTombstoneRecord } from "./task-state-db.js";

interface TaskLinkFile {
  version: 1;
  byMessage: Record<string, string>;
  bySession: Record<string, { taskId: string; role: string }>;
}

function emptyFile(): TaskLinkFile {
  return { version: 1, byMessage: {}, bySession: {} };
}

export class TaskLinkStore {
  private file: TaskLinkFile = emptyFile();
  private dirty = false;
  private readonly logger: Logger;

  constructor(
    private readonly path: string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "task-links" });
  }

  async load(): Promise<void> {
    try {
      const data = await readJsonFile<TaskLinkFile>(this.path, emptyFile());
      this.file = {
        version: 1,
        byMessage: data.byMessage ?? {},
        bySession: data.bySession ?? {},
      };
    } catch (error) {
      this.logger.warn("failed to load task links", { path: this.path, error: toErrorMessage(error) });
      this.file = emptyFile();
    }
  }

  async linkMessage(messageId: string, taskId: string): Promise<void> {
    if (!messageId || !taskId) return;
    if (this.file.byMessage[messageId] === taskId) return;
    this.file.byMessage[messageId] = taskId;
    this.dirty = true;
    await this.flush();
  }

  async linkSession(sessionId: string, taskId: string, role: string): Promise<void> {
    if (!sessionId || !taskId) return;
    this.file.bySession[sessionId] = { taskId, role };
    this.dirty = true;
    await this.flush();
  }

  async unlinkSession(sessionId: string): Promise<void> {
    if (!this.file.bySession[sessionId]) return;
    delete this.file.bySession[sessionId];
    this.dirty = true;
    await this.flush();
  }

  async replaceSession(oldSessionId: string, newSessionId: string): Promise<void> {
    if (!oldSessionId || !newSessionId || oldSessionId === newSessionId) return;
    const link = this.file.bySession[oldSessionId];
    if (!link) return;
    if (!this.file.bySession[newSessionId]) this.file.bySession[newSessionId] = link;
    delete this.file.bySession[oldSessionId];
    this.dirty = true;
    await this.flush();
  }

  findByMessage(messageId: string): string | undefined {
    return this.file.byMessage[messageId];
  }

  findBySession(sessionId: string): { taskId: string; role: string } | undefined {
    return this.file.bySession[sessionId];
  }

  findByTask(taskId: string): Array<{ sessionId: string; role: string }> {
    return Object.entries(this.file.bySession)
      .filter(([, value]) => value.taskId === taskId)
      .map(([sessionId, value]) => ({ sessionId, role: value.role }));
  }

  snapshot(): TaskLinkFile {
    return { version: 1, byMessage: { ...this.file.byMessage }, bySession: { ...this.file.bySession } };
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    await mkdir(join(this.path, ".."), { recursive: true });
    await writeJsonAtomic(this.path, this.file);
    this.dirty = false;
  }
}

export class ScopedTaskLinks {
  private readonly stores = new Map<string, TaskStateDb>();
  private readonly logger: Logger;

  constructor(
    private readonly layout: GroupStateLayout,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "task-links" });
  }

  async load(): Promise<void> {
    for (const info of this.layout.all()) this.store(info.chatId);
  }

  database(chatId: string): TaskStateDb {
    return this.store(chatId);
  }

  private store(chatId: string): TaskStateDb {
    const existing = this.stores.get(chatId);
    if (existing) return existing;
    const store = new TaskStateDb(
      join(this.layout.dirFor(chatId), "cache", "state.db"),
      chatId,
      this.logger.child(chatId),
    );
    this.stores.set(chatId, store);
    return store;
  }

  async linkMessage(chatId: string, messageId: string, taskId: string): Promise<void> {
    this.store(chatId).linkMessage(messageId, taskId);
  }

  async linkSession(chatId: string, sessionId: string, taskId: string, role: string): Promise<void> {
    this.store(chatId).linkSession(sessionId, taskId, role);
  }

  unlinkSession(chatId: string, sessionId: string): void {
    this.store(chatId).unlinkSession(sessionId);
  }

  replaceSession(chatId: string, oldSessionId: string, newSessionId: string): void {
    this.store(chatId).replaceSession(oldSessionId, newSessionId);
  }

  findByMessage(chatId: string, messageId: string): string | undefined {
    return this.store(chatId).findByMessage(messageId);
  }

  findByMessageAny(messageId: string): string | undefined {
    for (const store of this.stores.values()) {
      const taskId = store.findByMessage(messageId);
      if (taskId) return taskId;
    }
    return undefined;
  }

  findBySession(chatId: string, sessionId: string): { taskId: string; role: string } | undefined {
    return this.store(chatId).findBySession(sessionId);
  }

  cancelRuns(taskId: string): void {
    for (const store of this.stores.values()) store.cancelRuns(taskId);
  }

  startRun(input: { taskId: string; chatId: string; role: string; stage: string; sessionId?: string; status?: string }): TaskRun {
    return this.store(input.chatId).startRun(input);
  }

  attachRunSession(chatId: string, runId: string, sessionId: string): void {
    this.store(chatId).attachRunSession(runId, sessionId);
  }

  finishRun(chatId: string, runId: string, status: string): void {
    this.store(chatId).finishRun(runId, status);
  }

  touchRun(chatId: string, runId: string): void {
    this.store(chatId).touchRun(runId);
  }

  staleRuns(stallMs: number): Array<TaskRun & { chatId: string }> {
    return [...this.stores.entries()].flatMap(([chatId, store]) =>
      store.staleRuns(stallMs).map((run) => ({ ...run, chatId })),
    );
  }

  markRunStalled(chatId: string, runId: string): void {
    this.store(chatId).markRunStalled(runId);
  }

  currentRun(taskId: string): TaskRun | undefined {
    return [...this.stores.values()].map((store) => store.currentRun(taskId)).filter((run): run is TaskRun => Boolean(run))[0];
  }

  recordNotification(input: Omit<TaskNotification, "id" | "createdAt">): TaskNotification {
    return this.store(input.chatId).recordNotification(input);
  }

  upsertNotification(input: Omit<TaskNotification, "id" | "createdAt"> & Partial<Pick<TaskNotification, "id" | "createdAt">>): TaskNotification {
    return this.store(input.chatId).upsertNotification(input);
  }

  notificationForTask(
    taskId: string,
    kind: TaskNotification["kind"],
  ): TaskNotification | undefined {
    for (const store of this.stores.values()) {
      const found = store.notificationForTask(taskId, kind);
      if (found) return found;
    }
    return undefined;
  }

  clearNotificationCard(taskId: string, kind: TaskNotification["kind"]): void {
    for (const store of this.stores.values()) store.clearNotificationCard(taskId, kind);
  }

  notificationsForTask(taskId: string, limit = 20): TaskNotification[] {
    return [...this.stores.values()].flatMap((store) => store.notificationsForTask(taskId, limit));
  }

  recentNotifications(limit = 5): TaskNotification[] {
    return [...this.stores.values()]
      .flatMap((store) => store.recentNotifications(limit))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  findByTask(taskId: string): Array<{ chatId: string; sessionId: string; role: string }> {
    return [...this.stores.entries()].flatMap(([chatId, store]) =>
      store.findByTask(taskId).map((item) => ({ chatId, ...item })),
    );
  }

  async flush(): Promise<void> {}

  purgeTaskIds(
    taskIds: string[],
    reason = "owner_delete",
    extraCardMessageIds: string[] = [],
  ): Array<{ chatId: string; taskId: string }> {
    return [...this.stores.entries()].flatMap(([chatId, store]) =>
      store.purgeTaskIds(taskIds, reason, extraCardMessageIds).map((taskId) => ({ chatId, taskId })),
    );
  }

  findTombstoneByMessageAny(messageId: string): TaskTombstoneRecord | undefined {
    for (const store of this.stores.values()) {
      const tombstone = store.findTombstoneByMessage(messageId);
      if (tombstone) return tombstone;
    }
    return undefined;
  }

  findTombstoneByTask(taskId: string): TaskTombstoneRecord | undefined {
    for (const store of this.stores.values()) {
      const tombstone = store.findTombstoneByTask(taskId);
      if (tombstone) return tombstone;
    }
    return undefined;
  }

  purgeTasks(input: {
    candidateDays: number;
    needsInfoDays: number;
    awaitingApprovalDays: number;
    terminalDays: number;
    archivedDays: number;
  }): Array<{ chatId: string; taskId: string }> {
    return [...this.stores.entries()].flatMap(([chatId, store]) =>
      store.purgeTasks(input).map((taskId) => ({ chatId, taskId })),
    );
  }

  listTombstones(limit = 500): TaskTombstoneRecord[] {
    return [...this.stores.values()]
      .flatMap((store) => store.listTombstones(limit))
      .sort((a, b) => b.purgedAt - a.purgedAt)
      .slice(0, limit);
  }

  cleanupTombstones(days: number): number {
    return [...this.stores.values()].reduce((sum, store) => sum + store.cleanupTombstones(days), 0);
  }

  cleanup(linkDays: number, eventDays: number): { links: number; events: number } {
    let links = 0;
    let events = 0;
    for (const store of this.stores.values()) {
      const result = store.cleanup({ linkDays, eventDays });
      links += result.links;
      events += result.events;
    }
    return { links, events };
  }

  close(): void {
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }
}
