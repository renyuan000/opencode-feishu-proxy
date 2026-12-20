import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import { toErrorMessage } from "./util.js";

// Capture this start's signal. A subsequent start must not revive an old reader.
type EventClient = {
  global?: {
    event?: (options?: { signal?: AbortSignal }) => Promise<{ stream: AsyncIterable<any> }>;
  };
  event?: {
    subscribe?: (
      input?: { directory?: string; workspace?: string },
      options?: { signal?: AbortSignal },
    ) => Promise<{ stream: AsyncIterable<any> }>;
  };
};

export function normalizeOpenCodeEvent(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const record = raw as Record<string, unknown>;
  const payload = record.payload;
  if (!payload || typeof payload !== "object") return raw;
  return {
    ...(payload as Record<string, unknown>),
    ...(typeof record.directory === "string" ? { directory: record.directory } : {}),
    ...(typeof record.project === "string" ? { project: record.project } : {}),
  };
}

export async function consumeOpenCodeEvents(
  bridge: OpenCodeBridge,
  signal: AbortSignal,
  logger: Logger,
  handle: (event: unknown) => void | Promise<void>,
  reconnectDelayMs = 3000,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const client = bridge.getClient() as unknown as EventClient;
      const events =
        typeof client.global?.event === "function"
          ? await client.global.event({ signal })
          : typeof client.event?.subscribe === "function"
            ? await client.event.subscribe(undefined, { signal })
            : undefined;
      if (!events) throw new Error("OpenCode event subscribe unavailable");
      for await (const raw of events.stream) {
        if (signal.aborted) return;
        await handle(normalizeOpenCodeEvent(raw));
      }
    } catch (error) {
      if (signal.aborted) return;
      logger.warn("OpenCode event stream failed; retrying", { error: toErrorMessage(error) });
    }
    if (signal.aborted) return;
    await delay(reconnectDelayMs, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
