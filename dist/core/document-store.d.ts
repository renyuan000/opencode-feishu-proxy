import type { Logger } from "./logger.js";
export interface StoredDocument {
    messageId: string;
    name?: string;
    path: string;
    chars: number;
}
export declare class DocumentStore {
    private readonly dirFor;
    private readonly logger;
    constructor(dirFor: (chatId: string) => string, logger?: Logger);
    save(chatId: string, messageId: string, name: string | undefined, text: string): Promise<StoredDocument>;
    load(chatId: string, messageId: string): Promise<string | undefined>;
}
