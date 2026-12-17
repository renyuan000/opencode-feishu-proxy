import { toErrorMessage } from "./util.js";
const DEFAULT_CARD_MAX_AGE_MS = 14 * 24 * 3600_000;
export async function updateCardOrSend(input) {
    const now = input.now ?? Date.now();
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_CARD_MAX_AGE_MS;
    const expired = Boolean(input.messageId) &&
        typeof input.createdAt === "number" &&
        input.createdAt > 0 &&
        now - input.createdAt > maxAgeMs;
    if (input.messageId && input.update && !expired) {
        try {
            await input.update(input.messageId, input.outbound);
            return { messageId: input.messageId, updated: true, fellBack: false, expired: false };
        }
        catch (error) {
            input.logger.warn("card update failed; sending a new card", {
                ...(input.context ?? {}),
                messageId: input.messageId,
                error: toErrorMessage(error),
            });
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
    return {
        messageId: sent.messageId,
        updated: false,
        fellBack: Boolean(input.messageId),
        expired,
    };
}
//# sourceMappingURL=card-lifecycle.js.map