import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import { toErrorMessage } from "./util.js";

export interface OpenCodeStreamHubOptions {
  bridge: OpenCodeBridge;
  logger: Logger;
  reconnectDelayMs?: number;
}

type StreamListener = (text: string) => void;

interface SessionStreamState {
  parts: Map<string, string>;
  listeners: Set<StreamListener>;
}

export class OpenCodeStreamHub {
  private readonly sessions = new Map<string, SessionStreamState>();
  private abort?: AbortController;
  private started = false;
  private unavailable = false;

  constructor(private readonly options: OpenCodeStreamHubOptions) {}

  start(): void {
    if (this.started) return;
    const client = this.options.bridge.getClient() as unknown as {
      event?: { subscribe(input?: { directory?: string }): Promise<{ stream: AsyncIterable<any> }> };
    };
    if (!client?.event?.subscribe) {
      this.unavailable = true;
      this.options.logger.warn("opencode event subscribe unavailable; streaming cards disabled");
      return;
    }
    this.started = true;
    this.abort = new AbortController();
    void this.reconnect();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.started = false;
    for (const state of this.sessions.values()) state.parts.clear();
  }

  subscribe(sessionId: string, listener: StreamListener): () => void {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { parts: new Map(), listeners: new Set() };
      this.sessions.set(sessionId, state);
    }
    if (state.listeners.size === 0) state.parts.clear();
    state.listeners.add(listener);
    return () => {
      const current = this.sessions.get(sessionId);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) this.sessions.delete(sessionId);
    };
  }

  activeSessionCount(): number {
    return this.sessions.size;
  }

  private async reconnect(): Promise<void> {
    while (!this.abort?.signal.aborted) {
      try {
        await this.consume();
      } catch (error) {
        if (this.abort?.signal.aborted) break;
        this.options.logger.warn("opencode stream event subscription failed; retrying", {
          error: toErrorMessage(error),
        });
      }
      if (this.abort?.signal.aborted) break;
      const delay = this.options.reconnectDelayMs ?? 3000;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        timer.unref?.();
      });
    }
  }

  private async consume(): Promise<void> {
    const client = this.options.bridge.getClient() as unknown as {
      event?: { subscribe(input?: { directory?: string }): Promise<{ stream: AsyncIterable<any> }> };
    };
    const events = await client.event!.subscribe();
    for await (const event of events.stream) {
      if (this.abort?.signal.aborted) break;
      this.handleEvent(event);
    }
  }

  handleEvent(event: any): void {
    if (!event || typeof event !== "object") return;
    const type = typeof event.type === "string" ? event.type : "";
    const data = (event.data ?? event.properties ?? event) as Record<string, unknown>;
    const sessionId = String(data.sessionID ?? data.sessionId ?? "");
    if (!sessionId) return;
    const state = this.sessions.get(sessionId);
    if (!state || state.listeners.size === 0) return;
    if (type === "message.part.delta") {
      const field = String(data.field ?? "text");
      if (field !== "text") return;
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (!delta) return;
      const partId = `part:${String(data.partID ?? data.partId ?? "text")}`;
      state.parts.set(partId, `${state.parts.get(partId) ?? ""}${delta}`);
      this.emit(sessionId, state);
      return;
    }
    if (type === "session.next.text.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (!delta) return;
      const partId = `text:${String(data.textID ?? data.partID ?? data.textId ?? "text")}`;
      state.parts.set(partId, `${state.parts.get(partId) ?? ""}${delta}`);
      this.emit(sessionId, state);
      return;
    }
    if (type === "message.part.updated") {
      const part = data.part as
        | { id?: unknown; type?: unknown; text?: unknown; synthetic?: unknown; ignored?: unknown }
        | undefined;
      if (!part || part.type !== "text" || part.synthetic || part.ignored) return;
      if (typeof part.text !== "string") return;
      const partId = `part:${String(part.id ?? data.partID ?? "text")}`;
      state.parts.set(partId, part.text);
      this.emit(sessionId, state);
      return;
    }
    if (type === "session.next.text.started") {
      const partId = `text:${String(data.textID ?? data.partID ?? data.textId ?? "text")}`;
      if (!state.parts.has(partId)) state.parts.set(partId, "");
    }
  }

  private combinedText(state: SessionStreamState): string {
    const values = [...state.parts.values()]
      .map((value) => value.trim())
      .filter(Boolean);
    const deduped = values.filter((value, index) => {
      if (values.indexOf(value) !== index) return false;
      return !values.some(
        (other) => other !== value && other.length > value.length && other.includes(value),
      );
    });
    return deduped.join("\n").trim();
  }

  private emit(sessionId: string, state: SessionStreamState): void {
    const text = this.combinedText(state);
    if (!text) return;
    for (const listener of [...state.listeners]) {
      try {
        listener(text);
      } catch (error) {
        this.options.logger.warn("opencode stream listener failed", {
          sessionId,
          error: toErrorMessage(error),
        });
      }
    }
  }
}
