import { toErrorMessage } from "./util.js";
export function shouldDeleteCardAfterAction(kind, deleteAfterAction) {
    return Boolean(kind && deleteAfterAction?.includes(kind));
}
export function cardKindForAction(action) {
    if (action === "candidate_analyze" || action === "candidate_skip")
        return "candidate";
    if (action === "filter_retry" || action === "filter_skip")
        return "filter";
    if (action.startsWith("attention_"))
        return "attention";
    if (action.startsWith("mention_"))
        return "mention";
    if (action === "task_reanalyze" ||
        action === "task_archive" ||
        action === "task_delete_confirm" ||
        action === "task_retry" ||
        action === "task_cancel") {
        return "reminder";
    }
    return undefined;
}
export function isRetryableCardUpdateError(error) {
    const text = error instanceof Error ? error.message : String(error);
    const hasStatusField = typeof error === "object" && error !== null && "status" in error;
    const hasResponseField = typeof error === "object" && error !== null && "response" in error;
    const fieldStatus = hasStatusField
        ? Number(error.status)
        : hasResponseField
            ? Number(error.response?.status)
            : Number.NaN;
    const messageStatus = Number(/(?:status(?: code)?\s*|HTTP\s*)(\d{3})\b/i.exec(text)?.[1] ??
        /\b(429|500|502|503|504)\b/.exec(text)?.[1] ??
        Number.NaN);
    const status = Number.isFinite(fieldStatus) ? fieldStatus : messageStatus;
    if (/\b(230020|99991400)\b|too\s*many\s*requests|rate\s*limit/i.test(text))
        return true;
    if (status === 429 || (status >= 500 && status < 600))
        return true;
    if (/ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network error/i.test(text)) {
        return true;
    }
    return false;
}
export function isUnrecoverableCardError(error) {
    const text = error instanceof Error ? error.message : String(error);
    return /\b200340\b|message not persisted|message.*recalled|not found|已撤回/i.test(text);
}
const sleep = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
});
const DEFAULT_CARD_MAX_AGE_MS = 14 * 24 * 3600_000;
const MIN_UPDATE_INTERVAL_MS = 5_000;
const lastUpdateAt = new Map();
export function resetCardUpdateThrottle() {
    lastUpdateAt.clear();
}
export async function updateCardOrSend(input) {
    const now = input.now ?? Date.now();
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_CARD_MAX_AGE_MS;
    const expired = Boolean(input.messageId) &&
        typeof input.createdAt === "number" &&
        input.createdAt > 0 &&
        now - input.createdAt > maxAgeMs;
    if (input.messageId && input.update && !expired) {
        const last = lastUpdateAt.get(input.messageId) ?? 0;
        if (!input.skipThrottle && now - last < MIN_UPDATE_INTERVAL_MS) {
            return { messageId: input.messageId, updated: false, skipped: true, fellBack: false, expired: false };
        }
        const attempts = Math.max(1, input.retryAttempts ?? 3);
        const retryDelayMs = Math.max(0, input.retryDelayMs ?? 300);
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
            try {
                await input.update(input.messageId, input.outbound);
                lastUpdateAt.set(input.messageId, now);
                while (lastUpdateAt.size > 500) {
                    const oldest = lastUpdateAt.keys().next().value;
                    if (!oldest)
                        break;
                    lastUpdateAt.delete(oldest);
                }
                return { messageId: input.messageId, updated: true, skipped: false, fellBack: false, expired: false };
            }
            catch (error) {
                const retryable = isRetryableCardUpdateError(error);
                if (retryable && attempt < attempts) {
                    input.logger.warn("card update failed transiently; retrying", {
                        ...(input.context ?? {}),
                        messageId: input.messageId,
                        attempt,
                        attempts,
                        error: toErrorMessage(error),
                    });
                    await sleep(retryDelayMs * attempt);
                    continue;
                }
                if (retryable) {
                    input.logger.warn("card update still failing after retries; keeping existing card", {
                        ...(input.context ?? {}),
                        messageId: input.messageId,
                        attempt,
                        attempts,
                        error: toErrorMessage(error),
                    });
                    return {
                        messageId: input.messageId,
                        updated: false,
                        skipped: false,
                        fellBack: false,
                        expired: false,
                        failed: true,
                    };
                }
                input.logger.warn("card update failed; sending a new card", {
                    ...(input.context ?? {}),
                    messageId: input.messageId,
                    error: toErrorMessage(error),
                    unrecoverable: isUnrecoverableCardError(error),
                });
                break;
            }
        }
    }
    else if (expired) {
        input.logger.warn("card expired for update; sending a new card", {
            ...(input.context ?? {}),
            messageId: input.messageId,
            createdAt: input.createdAt,
        });
    }
    const sent = await input.send(input.outbound);
    lastUpdateAt.set(sent.messageId, now);
    while (lastUpdateAt.size > 500) {
        const oldest = lastUpdateAt.keys().next().value;
        if (!oldest)
            break;
        lastUpdateAt.delete(oldest);
    }
    return {
        messageId: sent.messageId,
        updated: false,
        skipped: false,
        fellBack: Boolean(input.messageId),
        expired,
    };
}
//# sourceMappingURL=card-lifecycle.js.map