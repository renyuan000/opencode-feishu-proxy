import { setTimeout as delay } from "node:timers/promises";
import { toErrorMessage } from "./util.js";
// Capture this start's signal. A subsequent start must not revive an old reader.
export async function consumeOpenCodeEvents(bridge, signal, logger, handle, reconnectDelayMs = 3000) {
    while (!signal.aborted) {
        try {
            const events = await bridge.getClient().event.subscribe(undefined, { signal });
            for await (const event of events.stream) {
                if (signal.aborted)
                    return;
                await handle(event);
            }
        }
        catch (error) {
            if (signal.aborted)
                return;
            logger.warn("OpenCode event stream failed; retrying", { error: toErrorMessage(error) });
        }
        if (signal.aborted)
            return;
        await delay(reconnectDelayMs, undefined, { signal, ref: false }).catch(() => undefined);
    }
}
//# sourceMappingURL=opencode-events.js.map