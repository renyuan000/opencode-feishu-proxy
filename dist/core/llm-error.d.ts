export type LlmCriticalKind = "billing" | "auth" | "gateway" | "rate_limit";
export interface LlmErrorContext {
    model?: string;
    sessionId?: string;
    kind?: string;
}
export interface LlmCriticalError {
    kind: LlmCriticalKind;
    title: string;
    detail: string;
    action: string;
}
export declare function classifyLlmCriticalError(error: unknown, context?: LlmErrorContext): LlmCriticalError | undefined;
