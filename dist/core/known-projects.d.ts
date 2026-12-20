import type { Logger } from "./logger.js";
export interface KnownProjectRecord {
    path: string;
    name?: string;
    source: "config" | "workspace" | "owner" | "detected";
    addedAt: number;
}
export declare function isSensitivePath(path: string): boolean;
export declare function extractAbsolutePaths(text: string): string[];
export declare class KnownProjectsStore {
    private readonly file;
    private readonly projects;
    private dirty;
    private readonly logger;
    constructor(file: string, logger?: Logger);
    load(): Promise<void>;
    has(path: string): boolean;
    add(input: {
        path: string;
        name?: string;
        source: KnownProjectRecord["source"];
    }): KnownProjectRecord | undefined;
    list(): KnownProjectRecord[];
    paths(): string[];
    flush(): Promise<void>;
}
