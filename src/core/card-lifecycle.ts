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
  skipThrottle?: boolean;
}

export interface CardUpdateResult {
  messageId: string;
  updated: boolean;
  skipped: boolean;
  fellBack: boolean;
  expired: boolean;
}

export type CardDeleteKind = "candidate" | "attention" | "filter" | "mention" | "reminder";

export function shouldDeleteCardAfterAction(
  kind: CardDeleteKind | undefined,
  deleteAfterAction: readonly string[] | undefined,
): boolean {
  return Boolean(kind && deleteAfterAction?.includes(kind));
}

export function cardKindForAction(action: string): CardDeleteKind | undefined {
  if (action === "candidate_analyze" || action === "candidate_skip") return "candidate";
  if (action === "filter_retry" || action === "filter_skip") return "filter";
  if (action.startsWith("attention_")) return "attention";
  if (action.startsWith("mention_")) return "mention";
  if (
    action === "task_reanalyze" ||
    action === "task_archive" ||
    action === "task_delete_confirm" ||
    action === "task_retry" ||
    action === "task_cancel"
  ) {
    return "reminder";
  }
  return undefined;
}

const DEFAULT_CARD_MAX_AGE_MS = 14 * 24 * 3600_000;
const MIN_UPDATE_INTERVAL_MS = 5_000;
const lastUpdateAt = new Map<string, number>();

export function resetCardUpdateThrottle(): void {
  lastUpdateAt.clear();
}

export async function updateCardOrSend(input: CardUpdateInput): Promise<CardUpdateResult> {
  const now = input.now ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_CARD_MAX_AGE_MS;
  const expired =
    Boolean(input.messageId) &&
    typeof input.createdAt === "number" &&
    input.createdAt > 0 &&
    now - input.createdAt > maxAgeMs;

  if (input.messageId && input.update && !expired) {
    const last = lastUpdateAt.get(input.messageId) ?? 0;
    if (!input.skipThrottle && now - last < MIN_UPDATE_INTERVAL_MS) {
      return { messageId: input.messageId, updated: false, skipped: true, fellBack: false, expired: false };
    }
    try {
      await input.update(input.messageId, input.outbound);
      lastUpdateAt.set(input.messageId, now);
      while (lastUpdateAt.size > 500) {
        const oldest = lastUpdateAt.keys().next().value as string | undefined;
        if (!oldest) break;
        lastUpdateAt.delete(oldest);
      }
      return { messageId: input.messageId, updated: true, skipped: false, fellBack: false, expired: false };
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
  lastUpdateAt.set(sent.messageId, now);
  while (lastUpdateAt.size > 500) {
    const oldest = lastUpdateAt.keys().next().value as string | undefined;
    if (!oldest) break;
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
