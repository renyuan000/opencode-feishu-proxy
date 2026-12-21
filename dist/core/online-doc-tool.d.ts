import type { PlatformAdapter } from "./ports.js";
import type { OnlineDocumentInfo, OnlineSheetReadResult, OnlineSheetVerification } from "./online-doc.js";
export type OnlineDocToolAction = "inspect" | "structure" | "read" | "write" | "append" | "append_row" | "formula";
export interface OnlineDocToolCall {
    tool: "feishu_sheet";
    action: OnlineDocToolAction;
    url: string;
    sheet?: string;
    range?: string;
    values?: unknown[][];
    records?: Array<Record<string, unknown>>;
    formula?: string;
}
export interface OnlineDocToolResult {
    ok: boolean;
    action?: OnlineDocToolAction;
    url?: string;
    sheetId?: string;
    sheetTitle?: string;
    range?: string;
    updatedRange?: string;
    updatedCells?: number;
    backupPath?: string;
    verification?: OnlineSheetVerification;
    sheets?: NonNullable<OnlineDocumentInfo["sheets"]>;
    values?: unknown[][];
    headers?: string[];
    headerRow?: number;
    samples?: unknown[][];
    lastDataRow?: number;
    error?: string;
}
export declare const ONLINE_DOC_TOOL_INSTRUCTIONS: string;
export declare function isWorkSummaryRequest(text: string): boolean;
export declare function normalizeFeishuDocUrl(value: string): string;
export declare function extractFeishuDocUrls(text: string): string[];
export declare function parseOnlineDocToolCall(raw: string): OnlineDocToolCall | undefined;
export declare function chooseSheet(sheets: NonNullable<OnlineDocumentInfo["sheets"]>, ref: string | undefined): NonNullable<OnlineDocumentInfo["sheets"]>[number] | undefined;
export declare function buildSheetDiffLines(range: string | undefined, values: unknown[][] | undefined, previous: unknown[][] | undefined): string[];
export declare function buildAppendPreviewLines(platform: PlatformAdapter, url: string, call: OnlineDocToolCall): Promise<string[]>;
export declare function isSheetWrite(call: OnlineDocToolCall): boolean;
export declare function executeOnlineDocToolCall(platform: PlatformAdapter, call: OnlineDocToolCall, input: {
    allowedUrls: string[];
    allowWrite: boolean;
    expected?: OnlineSheetReadResult;
    beforeWrite?: () => Promise<void>;
}): Promise<OnlineDocToolResult>;
export declare function formatOnlineDocToolResult(call: OnlineDocToolCall, result: OnlineDocToolResult): string;
export declare function describeOnlineDocWriteCall(call: OnlineDocToolCall, title?: string): string[];
