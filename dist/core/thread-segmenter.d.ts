import type { IncomingMessage } from "./types.js";
import type { Matter } from "./matter-service.js";
import type { LlmClient } from "./relevance.js";
export type ThreadActionability = "task" | "question" | "fyi" | "noise";
export interface ContextThread {
    priorId?: string;
    sameTaskId?: string;
    id: string;
    title: string;
    messageIds: string[];
    ownerRelated: boolean;
    sameAsBase: boolean;
    actionability?: ThreadActionability;
    reason?: string;
}
export interface ThreadSegmentResult {
    threads: ContextThread[];
    usedFallback: boolean;
}
export interface ThreadSegmentInput {
    matters?: Matter[];
    signal?: AbortSignal;
    base?: IncomingMessage;
    messages: IncomingMessage[];
    context?: IncomingMessage[];
    ownerOpenId?: string;
    botOpenId?: string;
}
export declare function segmentContextThreads(llm: LlmClient, input: ThreadSegmentInput): Promise<ThreadSegmentResult>;
