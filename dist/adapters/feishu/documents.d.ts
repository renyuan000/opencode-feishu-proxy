import type { Logger } from "../../core/logger.js";
import type { OnlineDocumentInfo, OnlineSheetAppendResult, OnlineSheetReadResult, OnlineSheetWriteResult } from "../../core/online-doc.js";
import type { LarkClientLike } from "./adapter.js";
export interface FeishuDocumentReaderOptions {
    client: LarkClientLike;
    logger: Logger;
    backupDir?: string;
}
export declare class FeishuDocumentReader {
    private readonly options;
    constructor(options: FeishuDocumentReaderOptions);
    fetchDocumentText(url: string): Promise<{
        title?: string;
        text: string;
        url: string;
    } | undefined>;
    private parseUrl;
    private resolveTarget;
    private spreadsheetMeta;
    private resolveSheet;
    private normalizeRange;
    inspectDocument(url: string): Promise<OnlineDocumentInfo | undefined>;
    readSheetRange(url: string, sheetRef: string | undefined, range: string | undefined): Promise<OnlineSheetReadResult | undefined>;
    private readRangeValues;
    private parseGrid;
    private mergeRange;
    private intersection;
    private contains;
    private mergeConflicts;
    private saveBackup;
    private detectTableColumns;
    private findLastDataRow;
    private normalizeCell;
    private rowsMatch;
    private writeValues;
    private rowSnapshot;
    private validateDimensions;
    writeSheetRange(url: string, sheetRef: string | undefined, range: string | undefined, values: unknown[][]): Promise<OnlineSheetWriteResult | undefined>;
    appendSheetRows(url: string, sheetRef: string | undefined, values: unknown[][]): Promise<OnlineSheetAppendResult | undefined>;
    private readSpreadsheet;
    private readDocx;
    private readLegacyDoc;
}
