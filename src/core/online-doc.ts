export type OnlineDocumentKind = "sheets" | "docx" | "docs";

export interface OnlineSheetMerge {
  startRow: number;
  startColumn: number;
  rowCount: number;
  columnCount: number;
}

export interface OnlineSheetInfo {
  id: string;
  title: string;
  rowCount?: number;
  columnCount?: number;
  frozenRowCount?: number;
  merges?: OnlineSheetMerge[];
}

export interface OnlineDocumentInfo {
  url: string;
  kind: OnlineDocumentKind;
  token: string;
  title?: string;
  sheets?: OnlineSheetInfo[];
}

export interface OnlineSheetReadResult {
  documentToken?: string;
  url: string;
  sheetId: string;
  sheetTitle?: string;
  range: string;
  values: unknown[][];
}

// not_written is the only failure that guarantees no remote mutation was sent.
export type OnlineSheetVerification = "not_written" | "verified" | "unknown" | "conflict";

export interface OnlineSheetWriteResult {
  url: string;
  sheetId: string;
  range: string;
  updatedCells?: number;
  backupPath?: string;
  verification?: OnlineSheetVerification;
}

export interface OnlineSheetAppendResult {
  url: string;
  sheetId: string;
  updatedRange?: string;
  backupPath?: string;
  verification?: OnlineSheetVerification;
}
