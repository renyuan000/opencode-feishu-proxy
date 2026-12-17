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
}
export interface CardUpdateResult {
    messageId: string;
    updated: boolean;
    fellBack: boolean;
    expired: boolean;
}
export declare function updateCardOrSend(input: CardUpdateInput): Promise<CardUpdateResult>;
