import type { PlatformAdapter } from "./ports.js";
import type { OnlineDocumentInfo } from "./online-doc.js";
export type OnlineDocToolAction = "inspect" | "read" | "write" | "append" | "formula";
export interface OnlineDocToolCall {
    tool: "feishu_sheet";
    action: OnlineDocToolAction;
    url: string;
    sheet?: string;
    range?: string;
    values?: unknown[][];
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
    sheets?: NonNullable<OnlineDocumentInfo["sheets"]>;
    values?: unknown[][];
    error?: string;
}
export declare const ONLINE_DOC_TOOL_INSTRUCTIONS: string;
export declare function extractFeishuDocUrls(text: string): string[];
export declare function isExplicitDocWriteRequest(text: string): boolean;
export declare function parseOnlineDocToolCall(raw: string): OnlineDocToolCall | undefined;
export declare function executeOnlineDocToolCall(platform: PlatformAdapter, call: OnlineDocToolCall, input: {
    allowedUrls: string[];
    allowWrite: boolean;
}): Promise<OnlineDocToolResult>;
export declare function formatOnlineDocToolResult(call: OnlineDocToolCall, result: OnlineDocToolResult): string;
