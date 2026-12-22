import { z } from "zod";
import type { SessionContextMessage } from "./opencode.js";
export declare const ConsolidatedMemory: z.ZodObject<{
    summary: z.ZodString;
    facts: z.ZodArray<z.ZodString, "many">;
    decisions: z.ZodArray<z.ZodString, "many">;
    preferences: z.ZodArray<z.ZodString, "many">;
    deadlines: z.ZodArray<z.ZodString, "many">;
    open_questions: z.ZodArray<z.ZodString, "many">;
}, "strip", z.ZodTypeAny, {
    summary: string;
    facts: string[];
    decisions: string[];
    preferences: string[];
    deadlines: string[];
    open_questions: string[];
}, {
    summary: string;
    facts: string[];
    decisions: string[];
    preferences: string[];
    deadlines: string[];
    open_questions: string[];
}>;
export declare const ConsolidationProgress: z.ZodObject<{
    lastConsolidatedAt: z.ZodDefault<z.ZodNumber>;
    lastMessageAt: z.ZodDefault<z.ZodNumber>;
    sessions: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
        at: z.ZodNumber;
        ids: z.ZodArray<z.ZodString, "many">;
    }, "strip", z.ZodTypeAny, {
        at: number;
        ids: string[];
    }, {
        at: number;
        ids: string[];
    }>>>;
    pending: z.ZodOptional<z.ZodBoolean>;
}, "strip", z.ZodTypeAny, {
    lastConsolidatedAt: number;
    lastMessageAt: number;
    pending?: boolean | undefined;
    sessions?: Record<string, {
        at: number;
        ids: string[];
    }> | undefined;
}, {
    pending?: boolean | undefined;
    lastConsolidatedAt?: number | undefined;
    lastMessageAt?: number | undefined;
    sessions?: Record<string, {
        at: number;
        ids: string[];
    }> | undefined;
}>;
export type ConsolidationProgress = z.infer<typeof ConsolidationProgress>;
export declare function memorySources(messages: SessionContextMessage[]): string[];
export declare function pendingContext(messages: SessionContextMessage[], progress: ConsolidationProgress | undefined, sessionId: string): SessionContextMessage[];
export declare function advanceCursor(progress: ConsolidationProgress, sessionId: string, batch: SessionContextMessage[]): void;
