export interface FastReplyPolicy {
    enabled: boolean;
    maxChars: number;
    minConfidence: number;
}
export interface FastReplyInput {
    text: string;
    confidence?: number;
    actionability?: string;
    policy: FastReplyPolicy;
}
export declare function hasCommitmentWord(text: string): boolean;
export declare function isFastReplyEligible(input: FastReplyInput): boolean;
