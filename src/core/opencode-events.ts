import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import { toErrorMessage } from "./util.js";

// Capture this start's signal. A subsequent start must not revive an old reader.
export async function consumeOpenCodeEvents(
  bridge: OpenCodeBridge,
  signal: AbortSignal,
  logger: Logger,
  handle: (event: unknown) => void | Promise<void>,
  reconnectDelayMs = 3000,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const events = await bridge.getClient().event.subscribe(undefined, { signal });
      for await (const event of events.stream) {
        if (signal.aborted) return;
        await handle(event);
      }
    } catch (error) {
      if (signal.aborted) return;
      logger.warn("OpenCode event stream failed; retrying", { error: toErrorMessage(error) });
    }
    if (signal.aborted) return;
    await delay(reconnectDelayMs, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
