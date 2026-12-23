import { type LlmClient } from "./relevance.js";
import type { Classification, IncomingMessage, TaskRecord } from "./types.js";
type Evidence = {
    id: string;
    text: string;
    at: number;
};
export type Matter = {
    id: string;
    title: string;
    updatedAt: number;
    evidence: Evidence[];
    tasks: {
        id: string;
        title: string;
    }[];
};
export declare class MatterService {
    private readonly fileFor;
    private readonly llm;
    private readonly writes;
    constructor(fileFor: (chatId: string) => string, llm: LlmClient);
    private read;
    private update;
    candidates(chatId: string): Promise<Matter[]>;
    observe(chatId: string, groups: {
        messages: IncomingMessage[];
        priorId?: string;
        title?: string;
    }[]): Promise<void>;
    linkTask(chatId: string, messageId: string, task: TaskRecord): Promise<void>;
    invalidate(chatId: string, messageId: string): Promise<void>;
    private ask;
    selectDm(message: IncomingMessage, tasks: TaskRecord[], preferred?: string, group?: string): Promise<TaskRecord | "ambiguous" | undefined>;
    reviewDue(messages: IncomingMessage[], items: Classification[]): Promise<Classification[]>;
}
export {};
