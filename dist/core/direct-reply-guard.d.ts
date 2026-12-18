export type DirectReplyBlockReason = "privacy" | "rudeness";
export interface DirectReplyGuardResult {
    ok: boolean;
    reasons: DirectReplyBlockReason[];
}
export declare function checkDirectReplySafety(text: string): DirectReplyGuardResult;
