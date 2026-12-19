import type { ApprovalKind, ApprovalRecord } from "./types.js";
export interface ApprovalSqlite {
    listApprovals(taskId: string): ApprovalRecord[];
    appendApproval(record: ApprovalRecord): void;
    replaceLatestApproval(record: ApprovalRecord): void;
}
export declare class ApprovalStore {
    private readonly dir;
    private readonly sqlite?;
    constructor(dir: string, sqlite?: ApprovalSqlite | undefined);
    private path;
    private readFileRecords;
    private writeFileRecords;
    list(taskId: string): Promise<ApprovalRecord[]>;
    latest(taskId: string, kind: ApprovalKind): Promise<ApprovalRecord | undefined>;
    append(record: ApprovalRecord): Promise<void>;
    replaceLatest(record: ApprovalRecord): Promise<void>;
}
