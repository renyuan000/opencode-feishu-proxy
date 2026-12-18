import type { AppConfig } from "./config.js";
import type { Classification, IncomingMessage } from "./types.js";
export interface GroupAutoReplyPolicy {
    enabled: boolean;
    maxPerBatch: number;
    minConfidence: number;
    maxChars: number;
    cooldownSeconds: number;
}
export declare const DEFAULT_GROUP_AUTO_REPLY: GroupAutoReplyPolicy;
export interface AutoReplyNotifyPolicy {
    batchMs: number;
    maxItems: number;
    showConfidence: boolean;
    progressMs?: number;
}
export declare const DEFAULT_AUTO_REPLY_NOTIFY: AutoReplyNotifyPolicy;
export declare function groupAutoReplyPolicy(config: AppConfig): GroupAutoReplyPolicy;
export declare function autoReplyNotifyPolicy(config: AppConfig): AutoReplyNotifyPolicy;
export declare function isDeepQuestion(text: string): boolean;
export declare function isCasualChatter(input: string | {
    text: string;
}): boolean;
export declare function isGroupQuestionAutoReplyEligible(input: {
    message: IncomingMessage;
    classification: Classification | undefined;
    config: AppConfig;
}): {
    ok: boolean;
    reason?: string;
};
export declare function formatAutoReplyBody(input: {
    text: string;
    kind: "owner" | "bot" | "auto";
    confidence?: number;
    showConfidence?: boolean;
}): string;
export declare function isUncertainAutoReply(text: string): boolean;
export declare function isSafeAutoReply(text: string): boolean;
