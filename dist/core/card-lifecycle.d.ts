import type { OutboundMessage } from "./types.js";
import type { Logger } from "./logger.js";
export interface CardUpdateInput {
    update?: (messageId: string, message: OutboundMessage) => Promise<void>;
    send: (message: OutboundMessage) => Promise<{
        messageId: string;
    }>;
    messageId?: string;
    createdAt?: number;
    outbound: OutboundMessage;
    logger: Logger;
    context?: Record<string, unknown>;
    now?: number;
    maxAgeMs?: number;
    skipThrottle?: boolean;
    retryAttempts?: number;
    retryDelayMs?: number;
}
export interface CardUpdateResult {
    messageId: string;
    updated: boolean;
    skipped: boolean;
    fellBack: boolean;
    expired: boolean;
    failed?: boolean;
}
export type CardDeleteKind = "candidate" | "attention" | "filter" | "mention" | "reminder";
export declare function shouldDeleteCardAfterAction(kind: CardDeleteKind | undefined, deleteAfterAction: readonly string[] | undefined): boolean;
export declare function cardKindForAction(action: string): CardDeleteKind | undefined;
export declare function isRetryableCardUpdateError(error: unknown): boolean;
export declare function isUnrecoverableCardError(error: unknown): boolean;
export declare function resetCardUpdateThrottle(): void;
export declare function updateCardOrSend(input: CardUpdateInput): Promise<CardUpdateResult>;
