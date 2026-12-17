import type { OutboundMessage } from "./types.js";
import type { Logger } from "./logger.js";
import { toErrorMessage } from "./util.js";

export interface CardUpdateInput {
  update?: (messageId: string, message: OutboundMessage) => Promise<void>;
  send: (message: OutboundMessage) => Promise<{ messageId: string }>;
  messageId?: string;
  createdAt?: number;
  outbound: OutboundMessage;
  logger: Logger;
  context?: Record<string, unknown>;
  now?: number;
  maxAgeMs?: number;
}

export interface CardUpdateResult {
  messageId: string;
  updated: boolean;
  fellBack: boolean;
  expired: boolean;
}

const DEFAULT_CARD_MAX_AGE_MS = 14 * 24 * 3600_000;

export async function updateCardOrSend(input: CardUpdateInput): Promise<CardUpdateResult> {
  const now = input.now ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_CARD_MAX_AGE_MS;
  const expired =
    Boolean(input.messageId) &&
    typeof input.createdAt === "number" &&
    input.createdAt > 0 &&
    now - input.createdAt > maxAgeMs;

  if (input.messageId && input.update && !expired) {
    try {
      await input.update(input.messageId, input.outbound);
      return { messageId: input.messageId, updated: true, fellBack: false, expired: false };
    } catch (error) {
      input.logger.warn("card update failed; sending a new card", {
        ...(input.context ?? {}),
        messageId: input.messageId,
        error: toErrorMessage(error),
      });
    }
  } else if (expired) {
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
