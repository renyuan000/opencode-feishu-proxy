import type { OpencodeClient } from "@opencode-ai/sdk/v2/client";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import type { RepoConfig } from "./config.js";
import { toErrorMessage } from "./util.js";

export interface SessionCreateInput {
  directory: string;
  title: string;
  agent?: string;
  parentID?: string;
  model?: { providerID: string; modelID: string };
  permission?: Array<{ permission: string; pattern: string; action: "allow" | "deny" | "ask" }>;
  signal?: AbortSignal;
}

export interface SessionContextMessage {
  id: string;
  role: "user" | "assistant" | "other";
  text: string;
  at: number;
}

export interface SessionInfo {
  id: string;
  title: string;
  directory: string;
  parentID?: string;
  timeArchived?: number;
  model?: { providerID: string; modelID: string };
}

export interface AssistantMessageResult {
  state: "none" | "running" | "completed" | "aborted";
  text?: string;
  error?: string;
}

export interface SessionPromptInput extends SessionCreateInput {
  text: string;
  attachments?: PromptAttachment[];
  tools?: Record<string, boolean>;
  system?: string;
  signal?: AbortSignal;
}

export interface PromptAttachment {
  mime: string;
  url: string;
  filename?: string;
}

export interface PromptUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheRead?: number;
  cacheWrite?: number;
  contextTokens?: number;
}

export interface PromptResult {
  text: string;
  usage: PromptUsage;
}

export interface OpenCodeBridge {
  createSession(input: SessionCreateInput): Promise<string>;
  prompt(sessionId: string, input: SessionPromptInput): Promise<string>;
  switchModel?(sessionId: string, model: { providerID: string; modelID: string }): Promise<void>;
  switchAgent?(sessionId: string, agent: string): Promise<void>;
  updatePermission?(sessionId: string, permission: Array<{ permission: string; pattern: string; action: "allow" | "deny" | "ask" }>, directory?: string): Promise<void>;
  promptWithUsage?(sessionId: string, input: SessionPromptInput): Promise<PromptResult>;
  deleteSession(sessionId: string): Promise<void>;
  clearSessionMessages?(sessionId: string, directory?: string, keepRecent?: number): Promise<void>;
  getClient(): OpencodeClient;
  getInfo?(): { baseUrl: string; mode: "http" | "injected" };
  healthCheck?(): Promise<{ ok: boolean; detail?: string }>;
  getSession?(sessionId: string, directory?: string): Promise<SessionInfo | undefined>;
  archiveSession?(sessionId: string, directory?: string): Promise<void>;
  renameSession?(sessionId: string, title: string, directory?: string): Promise<void>;
  summarizeSession?(sessionId: string, model?: { providerID: string; modelID: string }, directory?: string): Promise<void>;
  readSessionContext?(sessionId: string, directory?: string): Promise<SessionContextMessage[]>;
  listChildren?(sessionId: string, directory?: string): Promise<SessionInfo[]>;
  abort?(sessionId: string, directory?: string): Promise<void>;
  readLastAssistantMessage?(sessionId: string, directory?: string): Promise<AssistantMessageResult>;
  sessionStatus?(sessionId: string, directory?: string): Promise<"idle" | "busy" | "retry" | "unknown">;
  sessionStatuses?(): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">>;
  activePrompts?(): Array<{ sessionId: string; startedAt: number }>;
}

function providerError(data: unknown): Error | undefined {
  const error = (data as { info?: { error?: { data?: { message?: unknown; responseBody?: unknown }; message?: unknown } } })
    ?.info?.error;
  if (!error) return undefined;
  const message =
    (typeof error.data?.message === "string" && error.data.message) ||
    (typeof error.message === "string" && error.message) ||
    (typeof error.data?.responseBody === "string" && error.data.responseBody) ||
    "OpenCode provider error";
  return new Error(`OpenCode provider error: ${message}`);
}

interface SessionMessageItem {
  info?: {
    role?: string;
    time?: { completed?: number };
    error?: unknown;
  };
  parts?: Array<{ type?: string; text?: string }>;
}

function lastAssistantMessageResult(messages: unknown): AssistantMessageResult {
  const list = Array.isArray(messages)
    ? messages
    : Array.isArray((messages as { data?: unknown } | undefined)?.data)
      ? ((messages as { data: unknown[] }).data as unknown[])
      : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = (list[i] ?? {}) as SessionMessageItem;
    const info = item.info;
    if (!info || info.role !== "assistant") continue;
    const text = (item.parts ?? [])
      .filter((part) => part?.type === "text")
      .map((part) => part?.text ?? "")
      .join("\n")
      .trim();
    if (info.error) {
      return { state: "aborted", error: formatError(info.error) };
    }
    if (typeof info.time?.completed === "number") {
      return text ? { state: "completed", text } : { state: "completed" };
    }
    return { state: "running" };
  }
  return { state: "none" };
}

async function readLastAssistantMessage(
  client: OpencodeClient,
  sessionId: string,
  directory?: string,
): Promise<AssistantMessageResult> {
  const result = await client.session.messages({
    sessionID: sessionId,
    ...(directory ? { directory } : {}),
    limit: 10,
  });
  if (result.error) throw new Error(`list messages failed: ${formatError(result.error)}`);
  return lastAssistantMessageResult(result.data);
}

async function sessionStatus(
  client: OpencodeClient,
  sessionId: string,
  directory?: string,
): Promise<"idle" | "busy" | "retry" | "unknown"> {
  const result = await client.session.status(directory ? { directory } : undefined);
  if (result.error || !result.data) return "unknown";
  const entry = (result.data as Record<string, { type?: unknown }>)[sessionId];
  if (!entry || typeof entry.type !== "string") return "idle";
  if (entry.type === "busy" || entry.type === "retry" || entry.type === "idle") {
    return entry.type;
  }
  return "unknown";
}

class PromptTracker {
  private readonly entries = new Map<string, { startedAt: number; count: number }>();

  start(sessionId: string): void {
    const existing = this.entries.get(sessionId);
    if (existing) {
      existing.count += 1;
      return;
    }
    this.entries.set(sessionId, { startedAt: Date.now(), count: 1 });
  }

  end(sessionId: string): void {
    const existing = this.entries.get(sessionId);
    if (!existing) return;
    if (existing.count <= 1) this.entries.delete(sessionId);
    else existing.count -= 1;
  }

  snapshot(): Array<{ sessionId: string; startedAt: number }> {
    return [...this.entries.entries()].map(([sessionId, entry]) => ({
      sessionId,
      startedAt: entry.startedAt,
    }));
  }
}

async function fetchSessionStatuses(
  client: OpencodeClient,
): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">> {
  try {
    const result = await client.session.status(undefined);
    if (result.error || !result.data) return {};
    const out: Record<string, "idle" | "busy" | "retry" | "unknown"> = {};
    for (const [id, value] of Object.entries(
      result.data as Record<string, { type?: unknown }>,
    )) {
      const type = value?.type;
      out[id] =
        type === "busy" || type === "retry" || type === "idle" ? type : "unknown";
    }
    return out;
  } catch {
    return {};
  }
}

export class HttpOpenCodeBridge implements OpenCodeBridge {
  private readonly logger: Logger;
  private readonly client: OpencodeClient;
  private readonly promptTracker = new PromptTracker();

  constructor(
    private readonly options: {
      baseUrl: string;
      password?: string;
      logger?: Logger;
    },
  ) {
    this.logger = options.logger ?? createLogger({ scope: "opencode" });
    const auth =
      options.password
        ? `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`
        : undefined;
    this.client = createOpencodeClient({
      baseUrl: options.baseUrl,
      ...(auth
        ? {
            fetch: ((input: string | URL | Request, init?: RequestInit) => {
              const headers = new Headers(init?.headers);
              headers.set("authorization", auth);
              return fetch(input, { ...init, headers });
            }) as typeof fetch,
          }
        : {}),
    }) as unknown as OpencodeClient;
  }

  getClient(): OpencodeClient {
    return this.client;
  }

  getInfo(): { baseUrl: string; mode: "http" | "injected" } {
    return { baseUrl: this.options.baseUrl, mode: "http" };
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const result = await this.client.provider.list({});
      if (result.error || !result.data) {
        return { ok: false, detail: formatError(result.error) };
      }
      const connected = result.data.connected ?? [];
      return {
        ok: true,
        detail:
          connected.length > 0
            ? `providers: ${connected.join(", ")}`
            : "providers: none connected",
      };
    } catch (error) {
      return { ok: false, detail: toErrorMessage(error) };
    }
  }

  async createSession(input: SessionCreateInput): Promise<string> {
    const result = await this.client.session.create({
      title: input.title,
      directory: input.directory,
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.model
        ? { model: { id: input.model.modelID, providerID: input.model.providerID } }
        : {}),
      ...(input.permission ? { permission: input.permission } : {}),
    }, input.signal ? { signal: input.signal } : undefined);
    if (result.error || !result.data) {
      throw new Error(`createSession failed: ${formatError(result.error)}`);
    }
    return result.data.id;
  }

  async prompt(sessionId: string, input: SessionPromptInput): Promise<string> {
    this.promptTracker.start(sessionId);
    try {
      const result = await this.client.session.prompt({
        sessionID: sessionId,
        directory: input.directory,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model
          ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
          : {}),
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.system ? { system: input.system } : {}),
        parts: [
          { type: "text", text: input.text },
          ...(input.attachments ?? []).map((attachment) => ({
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.url,
            ...(attachment.filename ? { filename: attachment.filename } : {}),
          })),
        ],
      }, input.signal ? { signal: input.signal } : undefined);
      if (result.error || !result.data) {
        throw new Error(`prompt failed: ${formatError(result.error)}`);
      }
      const provider = providerError(result.data);
      if (provider) throw provider;
      const parts = result.data.parts ?? [];
      const text = parts
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) throw new Error("OpenCode returned no text");
      return text;
    } finally {
      this.promptTracker.end(sessionId);
    }
  }


  async promptWithUsage(sessionId: string, input: SessionPromptInput): Promise<PromptResult> {
    this.promptTracker.start(sessionId);
    try {
      const result = await this.client.session.prompt({
        sessionID: sessionId,
        directory: input.directory,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model
          ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
          : {}),
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.system ? { system: input.system } : {}),
        parts: [
          { type: "text", text: input.text },
          ...(input.attachments ?? []).map((attachment) => ({
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.url,
            ...(attachment.filename ? { filename: attachment.filename } : {}),
          })),
        ],
      }, input.signal ? { signal: input.signal } : undefined);
      if (result.error || !result.data) {
        throw new Error(`prompt failed: ${formatError(result.error)}`);
      }
      const provider = providerError(result.data);
      if (provider) throw provider;
      const text = (result.data.parts ?? [])
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) throw new Error("OpenCode returned no text");
      const usage: PromptUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      for (const part of result.data.parts ?? []) {
        if (part.type !== "step-finish") continue;
        usage.promptTokens += part.tokens.input;
        usage.completionTokens += part.tokens.output;
        usage.totalTokens += part.tokens.total ?? part.tokens.input + part.tokens.output + part.tokens.reasoning;
        usage.cacheRead = (usage.cacheRead ?? 0) + (part.tokens.cache?.read ?? 0);
        usage.cacheWrite = (usage.cacheWrite ?? 0) + (part.tokens.cache?.write ?? 0);
        usage.contextTokens = Math.max(usage.contextTokens ?? 0, part.tokens.input);
      }
      return { text, usage };
    } finally {
      this.promptTracker.end(sessionId);
    }
  }


  async summarizeSession(
    sessionId: string,
    model?: { providerID: string; modelID: string },
    directory?: string,
  ): Promise<void> {
    const result = await (this.client.session as unknown as {
      summarize(input: Record<string, unknown>): Promise<{ error?: unknown }>;
    }).summarize({
      path: { id: sessionId },
      ...(directory ? { query: { directory } } : {}),
      ...(model ? { body: model } : {}),
    });
    if (result.error) throw new Error(`summarizeSession failed: ${formatError(result.error)}`);
  }

  async readSessionContext(sessionId: string, _directory?: string): Promise<SessionContextMessage[]> {
    const v2 = (this.client as unknown as {
      v2?: { session?: { context?(input: { sessionID: string }): Promise<any> } };
    }).v2?.session;
    if (typeof v2?.context !== "function") return [];
    const result = await v2.context({ sessionID: sessionId });
    if (result?.error) throw new Error(`readSessionContext failed: ${formatError(result.error)}`);
    return decodeSessionContextMessages(result?.data ?? result);
  }


  async updatePermission(
    sessionId: string,
    permission: Array<{ permission: string; pattern: string; action: "allow" | "deny" | "ask" }>,
    directory?: string,
  ): Promise<void> {
    const result = await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      permission,
    });
    if (result.error) throw new Error(`updatePermission failed: ${formatError(result.error)}`);
  }

  async switchAgent(sessionId: string, agent: string): Promise<void> {
    const result = await this.client.v2.session.switchAgent({ sessionID: sessionId, agent });
    if (result.error) throw new Error(`switchAgent failed: ${formatError(result.error)}`);
  }

  async switchModel(sessionId: string, model: { providerID: string; modelID: string }): Promise<void> {
    const result = await this.client.v2.session.switchModel({
      sessionID: sessionId,
      model: { id: model.modelID, providerID: model.providerID },
    });
    if (result.error) throw new Error(`switchModel failed: ${formatError(result.error)}`);
  }

  async getSession(sessionId: string, directory?: string): Promise<SessionInfo | undefined> {
    const result = await this.client.session.get({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error) {
      if (isNotFoundError(result.error)) return undefined;
      throw new Error(`getSession failed: ${formatError(result.error)}`);
    }
    if (!result.data) throw new Error("getSession returned no data");
    return toSessionInfo(result.data);
  }

  async archiveSession(sessionId: string, directory?: string): Promise<void> {
    await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      time: { archived: Date.now() },
    });
  }

  async renameSession(sessionId: string, title: string, directory?: string): Promise<void> {
    const result = await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      title,
    });
    if ((result as { error?: unknown } | undefined)?.error) {
      throw new Error(`renameSession failed: ${formatError((result as { error?: unknown }).error)}`);
    }
  }

  async listChildren(sessionId: string, directory?: string): Promise<SessionInfo[]> {
    const result = await this.client.session.children({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error || !result.data) return [];
    return result.data.map(toSessionInfo);
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      const result = await this.client.session.delete({ sessionID: sessionId });
      if ((result as { error?: unknown } | undefined)?.error) {
        throw new Error(`deleteSession failed: ${formatError((result as { error?: unknown }).error)}`);
      }
    } catch (error) {
      this.logger.warn("failed to delete OpenCode session", {
        sessionId,
        error: toErrorMessage(error),
      });
      throw error;
    }
  }

  async sessionStatuses(): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">> {
    return fetchSessionStatuses(this.client);
  }

  activePrompts(): Array<{ sessionId: string; startedAt: number }> {
    return this.promptTracker.snapshot();
  }

  async abort(sessionId: string, directory?: string): Promise<void> {
    const result = await this.client.session.abort({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error) throw new Error(`abort session failed: ${formatError(result.error)}`);
  }

  async readLastAssistantMessage(
    sessionId: string,
    directory?: string,
  ): Promise<AssistantMessageResult> {
    return readLastAssistantMessage(this.client, sessionId, directory);
  }

  async sessionStatus(
    sessionId: string,
    directory?: string,
  ): Promise<"idle" | "busy" | "retry" | "unknown"> {
    return sessionStatus(this.client, sessionId, directory);
  }

  async clearSessionMessages(
    sessionId: string,
    directory?: string,
    keepRecent = 0,
  ): Promise<void> {
    const sessionClient = this.client.session as unknown as {
      messages(input: Record<string, unknown>): Promise<any>;
      deleteMessage(input: Record<string, unknown>): Promise<any>;
    };
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const listed = await sessionClient.messages({
        sessionID: sessionId,
        ...(directory ? { directory } : {}),
      });
      if (listed?.error) throw new Error(`list session messages failed: ${formatError(listed.error)}`);
      const messages = Array.isArray(listed?.data) ? listed.data : [];
      if (messages.length <= keepRecent) return;
      const excess = messages.slice(0, messages.length - keepRecent);
      for (const message of excess) {
        const messageID = message?.info?.id;
        if (!messageID) continue;
        const deleted = await sessionClient.deleteMessage({ sessionID: sessionId, messageID });
        if (deleted?.error) throw new Error(`delete session message failed: ${formatError(deleted.error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("session messages were not cleared");
  }
}

export class InjectedOpenCodeBridge implements OpenCodeBridge {
  private readonly logger: Logger;
  private readonly promptTracker = new PromptTracker();

  constructor(private readonly client: OpencodeClient, logger?: Logger) {
    this.logger = logger ?? createLogger({ scope: "opencode" });
  }

  getInfo(): { baseUrl: string; mode: "http" | "injected" } {
    return { baseUrl: "injected", mode: "injected" };
  }

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true, detail: "injected bridge" };
  }

  getClient(): OpencodeClient {
    return this.client;
  }

  async createSession(input: SessionCreateInput): Promise<string> {
    const result = await this.client.session.create({
      title: input.title,
      directory: input.directory,
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.parentID ? { parentID: input.parentID } : {}),
      ...(input.model
        ? { model: { id: input.model.modelID, providerID: input.model.providerID } }
        : {}),
      ...(input.permission ? { permission: input.permission } : {}),
    }, input.signal ? { signal: input.signal } : undefined);
    if (result.error || !result.data) {
      throw new Error(`createSession failed: ${formatError(result.error)}`);
    }
    return result.data.id;
  }

  async prompt(sessionId: string, input: SessionPromptInput): Promise<string> {
    this.promptTracker.start(sessionId);
    try {
      const result = await this.client.session.prompt({
        sessionID: sessionId,
        directory: input.directory,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model
          ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
          : {}),
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.system ? { system: input.system } : {}),
        parts: [
          { type: "text", text: input.text },
          ...(input.attachments ?? []).map((attachment) => ({
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.url,
            ...(attachment.filename ? { filename: attachment.filename } : {}),
          })),
        ],
      }, input.signal ? { signal: input.signal } : undefined);
      if (result.error || !result.data) {
        throw new Error(`prompt failed: ${formatError(result.error)}`);
      }
      const provider = providerError(result.data);
      if (provider) throw provider;
      const text = (result.data.parts ?? [])
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) throw new Error("OpenCode returned no text");
      return text;
    } finally {
      this.promptTracker.end(sessionId);
    }
  }


  async promptWithUsage(sessionId: string, input: SessionPromptInput): Promise<PromptResult> {
    this.promptTracker.start(sessionId);
    try {
      const result = await this.client.session.prompt({
        sessionID: sessionId,
        directory: input.directory,
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model
          ? { model: { providerID: input.model.providerID, modelID: input.model.modelID } }
          : {}),
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.system ? { system: input.system } : {}),
        parts: [
          { type: "text", text: input.text },
          ...(input.attachments ?? []).map((attachment) => ({
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.url,
            ...(attachment.filename ? { filename: attachment.filename } : {}),
          })),
        ],
      }, input.signal ? { signal: input.signal } : undefined);
      if (result.error || !result.data) {
        throw new Error(`prompt failed: ${formatError(result.error)}`);
      }
      const provider = providerError(result.data);
      if (provider) throw provider;
      const text = (result.data.parts ?? [])
        .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) throw new Error("OpenCode returned no text");
      const usage: PromptUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      for (const part of result.data.parts ?? []) {
        if (part.type !== "step-finish") continue;
        usage.promptTokens += part.tokens.input;
        usage.completionTokens += part.tokens.output;
        usage.totalTokens += part.tokens.total ?? part.tokens.input + part.tokens.output + part.tokens.reasoning;
        usage.cacheRead = (usage.cacheRead ?? 0) + (part.tokens.cache?.read ?? 0);
        usage.cacheWrite = (usage.cacheWrite ?? 0) + (part.tokens.cache?.write ?? 0);
        usage.contextTokens = Math.max(usage.contextTokens ?? 0, part.tokens.input);
      }
      return { text, usage };
    } finally {
      this.promptTracker.end(sessionId);
    }
  }


  async readSessionContext(sessionId: string, _directory?: string): Promise<SessionContextMessage[]> {
    const v2 = (this.client as unknown as {
      v2?: { session?: { context?(input: { sessionID: string }): Promise<any> } };
    }).v2?.session;
    if (typeof v2?.context !== "function") return [];
    const result = await v2.context({ sessionID: sessionId });
    if (result?.error) throw new Error(`readSessionContext failed: ${formatError(result.error)}`);
    return decodeSessionContextMessages(result?.data ?? result);
  }

  async updatePermission(
    sessionId: string,
    permission: Array<{ permission: string; pattern: string; action: "allow" | "deny" | "ask" }>,
    directory?: string,
  ): Promise<void> {
    const result = await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      permission,
    });
    if (result.error) throw new Error(`updatePermission failed: ${formatError(result.error)}`);
  }

  async switchAgent(sessionId: string, agent: string): Promise<void> {
    const result = await this.client.v2.session.switchAgent({ sessionID: sessionId, agent });
    if (result.error) throw new Error(`switchAgent failed: ${formatError(result.error)}`);
  }

  async switchModel(sessionId: string, model: { providerID: string; modelID: string }): Promise<void> {
    const result = await this.client.v2.session.switchModel({
      sessionID: sessionId,
      model: { id: model.modelID, providerID: model.providerID },
    });
    if (result.error) throw new Error(`switchModel failed: ${formatError(result.error)}`);
  }

  async getSession(sessionId: string, directory?: string): Promise<SessionInfo | undefined> {
    const result = await this.client.session.get({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error) {
      if (isNotFoundError(result.error)) return undefined;
      throw new Error(`getSession failed: ${formatError(result.error)}`);
    }
    if (!result.data) throw new Error("getSession returned no data");
    return toSessionInfo(result.data);
  }

  async archiveSession(sessionId: string, directory?: string): Promise<void> {
    await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      time: { archived: Date.now() },
    });
  }

  async renameSession(sessionId: string, title: string, directory?: string): Promise<void> {
    const result = await this.client.session.update({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
      title,
    });
    if ((result as { error?: unknown } | undefined)?.error) {
      throw new Error(`renameSession failed: ${formatError((result as { error?: unknown }).error)}`);
    }
  }

  async listChildren(sessionId: string, directory?: string): Promise<SessionInfo[]> {
    const result = await this.client.session.children({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error || !result.data) return [];
    return result.data.map(toSessionInfo);
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      const result = await this.client.session.delete({ sessionID: sessionId });
      if ((result as { error?: unknown } | undefined)?.error) {
        throw new Error(`deleteSession failed: ${formatError((result as { error?: unknown }).error)}`);
      }
    } catch (error) {
      this.logger.warn("failed to delete OpenCode session", {
        sessionId,
        error: toErrorMessage(error),
      });
      throw error;
    }
  }

  async sessionStatuses(): Promise<Record<string, "idle" | "busy" | "retry" | "unknown">> {
    return fetchSessionStatuses(this.client);
  }

  activePrompts(): Array<{ sessionId: string; startedAt: number }> {
    return this.promptTracker.snapshot();
  }

  async abort(sessionId: string, directory?: string): Promise<void> {
    const result = await this.client.session.abort({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (result.error) throw new Error(`abort session failed: ${formatError(result.error)}`);
  }

  async readLastAssistantMessage(
    sessionId: string,
    directory?: string,
  ): Promise<AssistantMessageResult> {
    return readLastAssistantMessage(this.client, sessionId, directory);
  }

  async sessionStatus(
    sessionId: string,
    directory?: string,
  ): Promise<"idle" | "busy" | "retry" | "unknown"> {
    return sessionStatus(this.client, sessionId, directory);
  }

  async clearSessionMessages(
    sessionId: string,
    directory?: string,
    keepRecent = 0,
  ): Promise<void> {
    const sessionClient = this.client.session as unknown as {
      messages(input: Record<string, unknown>): Promise<any>;
      deleteMessage(input: Record<string, unknown>): Promise<any>;
    };
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const listed = await sessionClient.messages({
        sessionID: sessionId,
        ...(directory ? { directory } : {}),
      });
      if (listed?.error) throw new Error(`list session messages failed: ${formatError(listed.error)}`);
      const messages = Array.isArray(listed?.data) ? listed.data : [];
      if (messages.length <= keepRecent) return;
      const excess = messages.slice(0, messages.length - keepRecent);
      for (const message of excess) {
        const messageID = message?.info?.id;
        if (!messageID) continue;
        const deleted = await sessionClient.deleteMessage({ sessionID: sessionId, messageID });
        if (deleted?.error) throw new Error(`delete session message failed: ${formatError(deleted.error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("session messages were not cleared");
  }
}

export interface ExecutorOptions {
  bridge: OpenCodeBridge;
  repo: RepoConfig;
  worktreeRoot: string;
  timeoutMs: number;
  logger?: Logger;
}

export interface ExecutionResult {
  success: boolean;
  diffStat: string;
  testSummary: string;
  branch: string;
  worktree: string;
  error?: string;
}

export function repoById(repos: RepoConfig[], id: string): RepoConfig | undefined {
  return repos.find((repo) => repo.id === id);
}


function toSessionInfo(session: {
  id: string;
  title: string;
  directory: string;
  parentID?: string;
  time?: { archived?: number };
  model?: { id?: unknown; providerID?: unknown };
}): SessionInfo {
  const model =
    typeof session.model?.id === "string" && typeof session.model?.providerID === "string"
      ? { providerID: session.model.providerID, modelID: session.model.id }
      : undefined;
  return {
    id: session.id,
    title: session.title,
    directory: session.directory,
    ...(session.parentID ? { parentID: session.parentID } : {}),
    ...(session.time?.archived ? { timeArchived: session.time.archived } : {}),
    ...(model ? { model } : {}),
  };
}

function decodeSessionContextMessages(raw: unknown): SessionContextMessage[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { data?: unknown } | undefined)?.data)
      ? ((raw as { data: unknown[] }).data)
      : Array.isArray((raw as { data?: { data?: unknown } } | undefined)?.data?.data)
        ? ((raw as { data: { data: unknown[] } }).data.data)
        : [];
  const messages: SessionContextMessage[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const time = record.time as { created?: unknown } | undefined;
    const at = typeof time?.created === "number" ? time.created : 0;
    const type = record.type;
    if (type === "user") {
      const text = typeof record.text === "string" ? record.text.trim() : "";
      if (!text) continue;
      messages.push({ id, role: "user", text, at });
      continue;
    }
    if (type === "assistant") {
      const content = Array.isArray(record.content) ? record.content : [];
      const text = content
        .filter((part): part is { type: "text"; text: string } =>
          Boolean(part) && (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
        )
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!text) continue;
      messages.push({ id, role: "assistant", text, at });
      continue;
    }
    if (type === "compaction") {
      const text = typeof record.summary === "string" ? record.summary.trim() : "";
      if (text) messages.push({ id, role: "other", text: `[compaction] ${text}`, at });
    }
  }
  return messages;
}

function isNotFoundError(error: unknown): boolean {
  const value = error as {
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    data?: { status?: unknown; statusCode?: unknown };
  };
  return (
    value?.name === "NotFoundError" ||
    value?.status === 404 ||
    value?.statusCode === 404 ||
    value?.data?.status === 404 ||
    value?.data?.statusCode === 404
  );
}

function formatError(error: unknown): string {
  if (!error) return "unknown error";
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
