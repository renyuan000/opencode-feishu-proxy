import type { Logger } from "./logger.js";
export declare const DOCUMENT_STORE_MAX_CHARS = 1000000;
export interface DocumentQuality {
    score: number;
    chars: number;
    headings: number;
    replacementChars: number;
    controlChars: number;
    flags: string[];
}
export interface DocumentOutlineItem {
    id: string;
    title: string;
    level: number;
    chunkIndex: number;
}
export interface DocumentChunk {
    id: string;
    index: number;
    start: number;
    end: number;
    headingPath: string[];
    text: string;
}
export interface DocumentMeta {
    version: 1;
    messageId: string;
    chars: number;
    quality: DocumentQuality;
    outline: DocumentOutlineItem[];
}
export interface StoredDocument {
    messageId: string;
    name?: string;
    path: string;
    chars: number;
    chunkCount: number;
    quality: DocumentQuality;
    outline: DocumentOutlineItem[];
}
export interface DocumentBundle extends StoredDocument {
    text: string;
    chunks: DocumentChunk[];
}
export interface DocumentInspection {
    text: string;
    chunkCount: number;
    quality: DocumentQuality;
    outline: DocumentOutlineItem[];
    chunks: DocumentChunk[];
}
export interface DocumentSelection {
    documents: Array<{
        messageId: string;
        chunkIds: string[];
        reason?: string;
    }>;
}
export interface DocumentSelectCandidate {
    messageId: string;
    name?: string;
    chars: number;
    quality: DocumentQuality;
    outline: DocumentOutlineItem[];
    chunks: Array<{
        id: string;
        headingPath: string[];
        preview: string;
    }>;
}
export declare function selectDocumentExcerpt(title: string | undefined, text: string, query: string, maxChars: number): string;
export declare class DocumentStore {
    private readonly dirFor;
    private readonly logger;
    constructor(dirFor: (chatId: string) => string, logger?: Logger);
    inspect(messageId: string, text: string): DocumentInspection;
    save(chatId: string, messageId: string, name: string | undefined, text: string): Promise<StoredDocument>;
    load(chatId: string, messageId: string): Promise<string | undefined>;
    loadBundle(chatId: string, messageId: string, name?: string): Promise<DocumentBundle | undefined>;
    loadSummary(chatId: string, messageId: string, chars: number): Promise<string | undefined>;
    saveSummary(chatId: string, messageId: string, chars: number, summary: string): Promise<void>;
    private findTextPath;
    outlineText(bundle: DocumentBundle, maxItems?: number): string;
    renderChunks(bundle: DocumentBundle, chunkIds: string[] | undefined, maxChars: number): string;
}
