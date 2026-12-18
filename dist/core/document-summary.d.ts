import type { DocumentBundle, DocumentChunk } from "./document-store.js";
import type { Logger } from "./logger.js";
import type { LlmClient } from "./relevance.js";
export interface DocumentSummaryStore {
    loadSummary(chatId: string, messageId: string, chars: number): Promise<string | undefined>;
    saveSummary(chatId: string, messageId: string, chars: number, summary: string): Promise<void>;
}
export interface SummarizeDocumentInput {
    chatId: string;
    bundle: DocumentBundle;
    llm: LlmClient;
    store?: DocumentSummaryStore;
    logger?: Logger;
    maxChars?: number;
    batchChars?: number;
    maxBatches?: number;
}
export declare function groupDocumentChunks(chunks: DocumentChunk[], batchChars?: number, maxBatches?: number): string[];
export declare function summarizeDocument(input: SummarizeDocumentInput): Promise<string | undefined>;
