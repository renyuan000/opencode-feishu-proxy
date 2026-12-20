import { setTimeout as delay } from "node:timers/promises";
import { toErrorMessage } from "./util.js";
export function normalizeOpenCodeEvent(raw) {
    if (!raw || typeof raw !== "object")
        return raw;
    const record = raw;
    const payload = record.payload;
    if (!payload || typeof payload !== "object")
        return raw;
    return {
        ...payload,
        ...(typeof record.directory === "string" ? { directory: record.directory } : {}),
        ...(typeof record.project === "string" ? { project: record.project } : {}),
    };
}
export async function consumeOpenCodeEvents(bridge, signal, logger, handle, reconnectDelayMs = 3000) {
    while (!signal.aborted) {
        try {
            const client = bridge.getClient();
            const events = typeof client.global?.event === "function"
                ? await client.global.event({ signal })
                : typeof client.event?.subscribe === "function"
                    ? await client.event.subscribe(undefined, { signal })
                    : undefined;
            if (!events)
                throw new Error("OpenCode event subscribe unavailable");
            for await (const raw of events.stream) {
                if (signal.aborted)
                    return;
                await handle(normalizeOpenCodeEvent(raw));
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