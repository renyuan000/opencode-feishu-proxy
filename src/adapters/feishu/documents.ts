import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "../../core/logger.js";
import type {
  OnlineDocumentInfo,
  OnlineSheetAppendResult,
  OnlineSheetInfo,
  OnlineSheetReadResult,
  OnlineSheetWriteResult,
} from "../../core/online-doc.js";
import { toErrorMessage } from "../../core/util.js";
import type { LarkClientLike } from "./adapter.js";

export interface FeishuDocumentReaderOptions {
  client: LarkClientLike;
  logger: Logger;
  backupDir?: string;
}

function columnLetter(index: number): string {
  let value = Math.max(1, index);
  let result = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result || "A";
}

export class FeishuDocumentReader {
  private readonly writeLocks = new Map<string, Promise<void>>();

  constructor(private readonly options: FeishuDocumentReaderOptions) {}

  private async withWriteLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.writeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.writeLocks.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.writeLocks.get(key) === tail) this.writeLocks.delete(key);
    }
  }

  async fetchDocumentText(
    url: string,
  ): Promise<{ title?: string; text: string; url: string } | undefined> {
    const match = url.match(/(?:\/wiki\/|\/docx\/|\/docs\/|\/sheets\/)([A-Za-z0-9_-]+)/);
    if (!match?.[1]) return undefined;
    const kind = url.includes("/wiki/")
      ? "wiki"
      : url.includes("/docx/")
        ? "docx"
        : url.includes("/sheets/")
          ? "sheets"
          : "docs";
    const token = match[1];
    try {
      if (kind === "wiki") {
        const node = await this.options.client.request({
          method: "GET",
          url: "/open-apis/wiki/v2/spaces/get_node",
          params: { token },
        });
        if (node?.code !== 0 || !node?.data?.node) {
          this.options.logger.warn("Feishu wiki node read failed", { url, code: node?.code, msg: node?.msg });
          return undefined;
        }
        const objType = node.data.node.obj_type;
        const objToken = node.data.node.obj_token;
        if (!objToken) return undefined;
        if (objType === "docx") {
          const result = await this.readDocx(objToken);
          return result ? { title: node.data.node.title, ...result, url } : undefined;
        }
        if (objType === "doc") {
          const result = await this.readLegacyDoc(objToken);
          return result ? { title: node.data.node.title, ...result, url } : undefined;
        }
        if (objType === "sheet") {
          const result = await this.readSpreadsheet(objToken, url);
          return result ? { title: node.data.node.title, ...result, url } : undefined;
        }
        this.options.logger.info("unsupported Feishu wiki object", { url, objType });
        return undefined;
      }
      if (kind === "sheets") {
        return await this.readSpreadsheet(token, url);
      }
      if (kind === "docx") {
        const result = await this.readDocx(token);
        return result ? { ...result, url } : undefined;
      }
      const result = await this.readLegacyDoc(token);
      return result ? { ...result, url } : undefined;
    } catch (error) {
      this.options.logger.warn("Feishu document read failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  private parseUrl(url: string): { kind: "wiki" | "docx" | "docs" | "sheets"; token: string } | undefined {
    const match = url.match(/(?:\/wiki\/|\/docx\/|\/docs\/|\/sheets\/)([A-Za-z0-9_-]+)/);
    if (!match?.[1]) return undefined;
    const kind = url.includes("/wiki/")
      ? "wiki"
      : url.includes("/docx/")
        ? "docx"
        : url.includes("/sheets/")
          ? "sheets"
          : "docs";
    return { kind, token: match[1] };
  }

  private async resolveTarget(
    url: string,
  ): Promise<{ kind: "sheets" | "docx" | "docs"; token: string; title?: string } | undefined> {
    const parsed = this.parseUrl(url);
    if (!parsed) return undefined;
    if (parsed.kind !== "wiki") {
      return { kind: parsed.kind, token: parsed.token };
    }
    const node = await this.options.client.request({
      method: "GET",
      url: "/open-apis/wiki/v2/spaces/get_node",
      params: { token: parsed.token },
    });
    if (node?.code !== 0 || !node?.data?.node?.obj_token) {
      this.options.logger.warn("Feishu wiki node read failed", {
        url,
        code: node?.code,
        msg: node?.msg,
      });
      return undefined;
    }
    const objType = node.data.node.obj_type;
    const kind = objType === "sheet" ? "sheets" : objType === "docx" ? "docx" : objType === "doc" ? "docs" : undefined;
    if (!kind) {
      this.options.logger.info("unsupported Feishu wiki object", { url, objType });
      return undefined;
    }
    return {
      kind,
      token: node.data.node.obj_token,
      ...(typeof node.data.node.title === "string" ? { title: node.data.node.title } : {}),
    };
  }

  private async spreadsheetMeta(token: string, url?: string): Promise<{
    title?: string;
    sheets: OnlineSheetInfo[];
  } | undefined> {
    const meta = await this.options.client.request({
      method: "GET",
      url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/metainfo`,
    });
    if (meta?.code !== 0) {
      this.options.logger.warn("Feishu spreadsheet metainfo failed", {
        ...(url ? { url } : {}),
        code: meta?.code,
        msg: meta?.msg,
      });
      return undefined;
    }
    const rawSheets = meta?.data?.sheets ?? meta?.data?.spreadsheet?.sheets ?? [];
    if (!Array.isArray(rawSheets)) return undefined;
    const sheets: OnlineSheetInfo[] = [];
    for (const sheet of rawSheets) {
      const id = sheet?.sheet_id ?? sheet?.sheetId ?? sheet?.id;
      if (typeof id !== "string" || !id) continue;
      const rowCount = Number(
        sheet.row_count ??
          sheet.rowCount ??
          sheet.grid_properties?.row_count ??
          sheet.gridProperties?.rowCount ??
          0,
      );
      const columnCount = Number(
        sheet.column_count ??
          sheet.columnCount ??
          sheet.grid_properties?.column_count ??
          sheet.gridProperties?.columnCount ??
          0,
      );
      const frozenRowCount = Number(
        sheet.frozen_row_count ??
          sheet.frozenRowCount ??
          sheet.grid_properties?.frozen_row_count ??
          sheet.gridProperties?.frozenRowCount ??
          0,
      );
      const rawMerges = Array.isArray(sheet.merges) ? sheet.merges : [];
      const merges = rawMerges
        .map((merge: any) => ({
          startRow: Number(merge.startRowIndex ?? merge.startRow ?? 0),
          startColumn: Number(merge.startColumnIndex ?? merge.startColumn ?? 0),
          rowCount: Number(merge.rowCount ?? 1),
          columnCount: Number(merge.columnCount ?? 1),
        }))
        .filter(
          (merge: any) =>
            Number.isFinite(merge.startRow) &&
            Number.isFinite(merge.startColumn) &&
            merge.rowCount > 0 &&
            merge.columnCount > 0,
        );
      sheets.push({
        id,
        title: typeof sheet.title === "string" && sheet.title ? sheet.title : id,
        ...(rowCount > 0 ? { rowCount } : {}),
        ...(columnCount > 0 ? { columnCount } : {}),
        ...(frozenRowCount > 0 ? { frozenRowCount } : {}),
        ...(merges.length > 0 ? { merges } : {}),
      });
    }
    return {
      ...(typeof meta?.data?.properties?.title === "string"
        ? { title: meta.data.properties.title }
        : meta?.data?.spreadsheet?.title
          ? { title: String(meta.data.spreadsheet.title) }
          : {}),
      sheets,
    };
  }

  private resolveSheet(
    sheets: OnlineSheetInfo[],
    ref: string | undefined,
  ): OnlineSheetInfo | undefined {
    const value = (ref ?? "").trim();
    if (!value) return sheets[0];
    if (/^\d+$/.test(value)) return sheets[Number(value) - 1];
    return (
      sheets.find((sheet) => sheet.id === value || sheet.title === value) ??
      sheets.find((sheet) => sheet.title.toLowerCase() === value.toLowerCase())
    );
  }

  private normalizeRange(sheetId: string, range: string | undefined): string {
    const value = (range ?? "").trim();
    if (!value) return `${sheetId}!A1`;
    if (value.includes("!")) {
      const [prefix, cells, extra] = value.split("!");
      if (prefix !== sheetId || !cells || extra !== undefined) {
        throw new Error("Range does not match the selected sheet");
      }
      return value;
    }
    return `${sheetId}!${value}`;
  }

  async inspectDocument(url: string): Promise<OnlineDocumentInfo | undefined> {
    try {
      const target = await this.resolveTarget(url);
      if (!target) return undefined;
      if (target.kind === "sheets") {
        const meta = await this.spreadsheetMeta(target.token, url);
        if (!meta) return undefined;
        return {
          url,
          kind: "sheets",
          token: target.token,
          ...(target.title ?? meta.title ? { title: target.title ?? meta.title } : {}),
          sheets: meta.sheets,
        };
      }
      return {
        url,
        kind: target.kind,
        token: target.token,
        ...(target.title ? { title: target.title } : {}),
      };
    } catch (error) {
      this.options.logger.warn("Feishu document inspect failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  async readSheetRange(
    url: string,
    sheetRef: string | undefined,
    range: string | undefined,
    forWrite = false,
  ): Promise<OnlineSheetReadResult | undefined> {
    try {
      const target = await this.resolveTarget(url);
      if (!target || target.kind !== "sheets") return undefined;
      const meta = await this.spreadsheetMeta(target.token, url);
      if (!meta) return undefined;
      const sheet = this.resolveSheet(meta.sheets, sheetRef);
      if (!sheet) return undefined;
      const fullRange = this.normalizeRange(sheet.id, range);
      const values = forWrite
        ? await this.readValuesForWrite(target.token, fullRange)
        : await this.readRangeValues(target.token, fullRange);
      if (!values) return undefined;
      return {
        url,
        ...(forWrite ? { documentToken: target.token } : {}),
        sheetId: sheet.id,
        sheetTitle: sheet.title,
        range: fullRange,
        values,
      };
    } catch (error) {
      this.options.logger.warn("Feishu sheet range read failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  private async readRangeValues(
    token: string,
    fullRange: string,
    options: { raw?: boolean; render?: "ToString" | "UnformattedValue" | "Formula" } = {},
  ): Promise<unknown[][] | undefined> {
    const render =
      options.render ?? (options.raw ? "UnformattedValue" : "ToString");
    const response = await this.options.client.request({
      method: "GET",
      url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeURIComponent(fullRange)}`,
      params: { valueRenderOption: render, dateTimeRenderOption: "FormattedString" },
    });
    if (response?.code !== 0) return undefined;
    const values = response?.data?.valueRange?.values ?? response?.data?.values ?? [];
    return Array.isArray(values) ? (values as unknown[][]) : [];
  }

  private async readValuesForWrite(
    token: string,
    fullRange: string,
  ): Promise<unknown[][] | undefined> {
    const raw = await this.readRangeValues(token, fullRange, { raw: true });
    if (!raw) return undefined;
    const formula = await this.readRangeValues(token, fullRange, { render: "Formula" });
    if (!formula) return undefined;
    return raw.map((row, rowIndex) =>
      (Array.isArray(row) ? row : []).map((cell, cellIndex) => {
        const value = formula[rowIndex]?.[cellIndex];
        return typeof value === "string" && value.trim().startsWith("=") ? value : cell;
      }),
    );
  }

  private parseGrid(range: string): {
    sheetId: string;
    startRow: number;
    startColumn: number;
    endRow: number;
    endColumn: number;
  } | undefined {
    const match = range.match(/^(.*)!\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/);
    if (!match) return undefined;
    const columns = (value: string): number => {
      let number = 0;
      for (const char of value.toUpperCase()) {
        number = number * 26 + (char.charCodeAt(0) - 64);
      }
      return number;
    };
    const startColumn = columns(match[2]!);
    const startRow = Number(match[3]);
    const endColumn = match[4] ? columns(match[4]) : startColumn;
    const endRow = match[5] ? Number(match[5]) : startRow;
    if (
      !Number.isFinite(startRow) ||
      !Number.isFinite(endRow) ||
      startColumn < 1 ||
      endColumn < startColumn ||
      startRow < 1 ||
      endRow < startRow
    ) {
      return undefined;
    }
    return { sheetId: match[1]!, startRow, startColumn, endRow, endColumn };
  }

  private mergeRange(merge: NonNullable<OnlineSheetInfo["merges"]>[number]): {
    startRow: number;
    startColumn: number;
    endRow: number;
    endColumn: number;
  } {
    return {
      startRow: merge.startRow + 1,
      startColumn: merge.startColumn + 1,
      endRow: merge.startRow + merge.rowCount,
      endColumn: merge.startColumn + merge.columnCount,
    };
  }

  private intersection(
    a: { startRow: number; startColumn: number; endRow: number; endColumn: number },
    b: { startRow: number; startColumn: number; endRow: number; endColumn: number },
  ): boolean {
    return (
      a.startRow <= b.endRow &&
      a.endRow >= b.startRow &&
      a.startColumn <= b.endColumn &&
      a.endColumn >= b.startColumn
    );
  }

  private contains(
    outer: { startRow: number; startColumn: number; endRow: number; endColumn: number },
    inner: { startRow: number; startColumn: number; endRow: number; endColumn: number },
  ): boolean {
    return (
      inner.startRow >= outer.startRow &&
      inner.endRow <= outer.endRow &&
      inner.startColumn >= outer.startColumn &&
      inner.endColumn <= outer.endColumn
    );
  }

  private mergeConflicts(
    sheet: OnlineSheetInfo,
    target: { startRow: number; startColumn: number; endRow: number; endColumn: number },
  ): { partial: number[]; covered: number[] } {
    const partial: number[] = [];
    const covered: number[] = [];
    for (const merge of sheet.merges ?? []) {
      const grid = this.mergeRange(merge);
      if (!this.intersection(target, grid)) continue;
      if (this.contains(target, grid)) covered.push(merge.startRow + 1);
      else partial.push(merge.startRow + 1);
    }
    return { partial, covered };
  }

  private async saveBackup(input: {
    url: string;
    sheetId: string;
    sheetTitle?: string;
    range: string;
    values: unknown[][];
    nextValues: unknown[][];
    rowSnapshot: { range: string; values: unknown[][] };
    merges: NonNullable<OnlineSheetInfo["merges"]>;
    action: "write" | "append";
  }): Promise<string | undefined> {
    if (!this.options.backupDir) return undefined;
    try {
      await mkdir(this.options.backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const path = join(
        this.options.backupDir,
        `${stamp}_${input.sheetId}_${Math.random().toString(36).slice(2, 8)}.json`,
      );
      await writeFile(
        path,
        JSON.stringify(
          {
            version: 1,
            createdAt: Date.now(),
            ...input,
          },
          null,
          2,
        ),
        { encoding: "utf8", mode: 0o600 },
      );
      return path;
    } catch (error) {
      this.options.logger.warn("failed to save sheet write backup", {
        url: input.url,
        range: input.range,
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }

  private async detectTableColumns(
    token: string,
    sheet: OnlineSheetInfo,
  ): Promise<number> {
    const cap = Math.max(1, Math.min(52, sheet.columnCount ?? 26));
    const lastColumn = columnLetter(cap);
    const values = await this.readRangeValues(token, `${sheet.id}!A1:${lastColumn}10`);
    if (!values) return cap;
    let columns = 1;
    for (const row of values) {
      if (!Array.isArray(row)) continue;
      for (let index = row.length - 1; index >= 0; index -= 1) {
        const cell = row[index];
        if (cell !== null && cell !== undefined && String(cell).trim() !== "") {
          columns = Math.max(columns, index + 1);
          break;
        }
      }
    }
    return Math.max(1, Math.min(cap, columns));
  }

  private async findLastDataRow(
    token: string,
    sheet: OnlineSheetInfo,
    columns: number,
  ): Promise<number | undefined> {
    const rowCount = Math.max(1, sheet.rowCount ?? 1000);
    const lastColumn = columnLetter(columns);
    const rowsPerRead = Math.max(1, Math.min(500, Math.floor(5000 / Math.max(1, columns))));
    let end = rowCount;
    let lastDataRow = 0;
    for (let attempt = 0; end >= 1 && attempt < 40; attempt += 1) {
      const start = Math.max(1, end - rowsPerRead + 1);
      const values = await this.readRangeValues(
        token,
        `${sheet.id}!A${start}:${lastColumn}${end}`,
      );
      if (!values) return undefined;
      for (let index = values.length - 1; index >= 0; index -= 1) {
        const row = values[index];
        if (
          Array.isArray(row) &&
          row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== "")
        ) {
          lastDataRow = start + index;
          break;
        }
      }
      if (lastDataRow > 0) break;
      end = start - 1;
    }
    if (lastDataRow === 0 && end >= 1) return undefined;
    for (const merge of sheet.merges ?? []) {
      const grid = this.mergeRange(merge);
      if (grid.startRow <= lastDataRow && grid.endRow > lastDataRow) {
        lastDataRow = grid.endRow;
      }
    }
    return lastDataRow;
  }

  private normalizeCell(value: unknown): string {
    if (value === null || value === undefined) return "";
    return String(value).trim();
  }

  private rowsMatch(actual: unknown[][], expected: unknown[][]): boolean {
    if (actual.length < expected.length) return false;
    for (let row = 0; row < expected.length; row += 1) {
      const a: unknown[] = Array.isArray(actual[row]) ? (actual[row] ?? []) : [];
      const e: unknown[] = Array.isArray(expected[row]) ? (expected[row] ?? []) : [];
      const width = Math.max(a.length, e.length);
      for (let col = 0; col < width; col += 1) {
        if (this.normalizeCell(a[col]) !== this.normalizeCell(e[col])) return false;
      }
    }
    return true;
  }

  private async writeValues(
    token: string,
    range: string,
    values: unknown[][],
  ): Promise<{ ok: boolean; updatedCells?: number; code?: number; msg?: string }> {
    const response = await this.options.client.request({
      method: "PUT",
      url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values`,
      data: { valueRange: { range, values } },
    });
    if (response?.code !== 0) {
      return {
        ok: false,
        ...(typeof response?.code === "number" ? { code: response.code } : {}),
        ...(typeof response?.msg === "string" ? { msg: response.msg } : {}),
      };
    }
    return {
      ok: true,
      ...(typeof response?.data?.updatedCells === "number"
        ? { updatedCells: response.data.updatedCells }
        : {}),
    };
  }

  private async rowSnapshot(
    token: string,
    sheet: OnlineSheetInfo,
    startRow: number,
    endRow: number,
  ): Promise<{ range: string; values: unknown[][] } | undefined> {
    const columns = Math.max(1, Math.min(52, sheet.columnCount ?? 26));
    const range = `${sheet.id}!A${startRow}:${columnLetter(columns)}${endRow}`;
    const values = await this.readValuesForWrite(token, range);
    if (!values) return undefined;
    return { range, values };
  }

  private validateDimensions(
    fullRange: string,
    values: unknown[][],
  ): boolean {
    const grid = this.parseGrid(fullRange);
    if (!grid) return false;
    const rows = values.length;
    const columns = values.reduce(
      (max, row) => Math.max(max, Array.isArray(row) ? row.length : 0),
      0,
    );
    if (rows === 0 || columns === 0) return false;
    if (rows !== grid.endRow - grid.startRow + 1) return false;
    if (columns !== grid.endColumn - grid.startColumn + 1) return false;
    return values.every((row) => Array.isArray(row) && row.length === columns);
  }

  async writeSheetRange(
    url: string,
    sheetRef: string | undefined,
    range: string | undefined,
    values: unknown[][],
    expected?: OnlineSheetReadResult,
  ): Promise<OnlineSheetWriteResult | undefined> {
    const key = this.parseUrl(url)?.token ?? url;
    return this.withWriteLock(key, () =>
      this.writeSheetRangeUnlocked(url, sheetRef, range, values, expected),
    );
  }

  private async writeSheetRangeUnlocked(
    url: string,
    sheetRef: string | undefined,
    range: string | undefined,
    values: unknown[][],
    expected?: OnlineSheetReadResult,
  ): Promise<OnlineSheetWriteResult | undefined> {
    try {
      const target = await this.resolveTarget(url);
      if (!target || target.kind !== "sheets") return undefined;
      const meta = await this.spreadsheetMeta(target.token, url);
      if (!meta) return undefined;
      const sheet = this.resolveSheet(meta.sheets, sheetRef);
      if (!sheet) return undefined;
      const fullRange = this.normalizeRange(sheet.id, range);
      const grid = this.parseGrid(fullRange);
      if (!grid) return undefined;
      if (
        grid.endRow > Math.max(1, sheet.rowCount ?? grid.endRow) ||
        grid.endColumn > Math.max(1, sheet.columnCount ?? grid.endColumn)
      ) {
        this.options.logger.warn("Feishu sheet write range is outside sheet bounds", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      if (!this.validateDimensions(fullRange, values)) {
        this.options.logger.warn("Feishu sheet write values do not match range dimensions", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      const conflicts = this.mergeConflicts(sheet, grid);
      if (conflicts.partial.length > 0 || conflicts.covered.length > 0) {
        this.options.logger.warn("Feishu sheet write intersects merged cells; refusing", {
          url,
          range: fullRange,
          partialMerges: conflicts.partial,
          coveredMerges: conflicts.covered,
        });
        return undefined;
      }
      const previous = await this.readValuesForWrite(target.token, fullRange);
      if (!previous) {
        this.options.logger.warn("Feishu sheet write aborted: failed to read previous values", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      if (expected && (
        expected.documentToken !== target.token || expected.sheetId !== sheet.id ||
        expected.range !== fullRange || JSON.stringify(expected.values) !== JSON.stringify(previous)
      )) {
        return { url, sheetId: sheet.id, range: fullRange, verification: "conflict" };
      }
      const snapshot = await this.rowSnapshot(target.token, sheet, grid.startRow, grid.endRow);
      if (!snapshot) {
        this.options.logger.warn("Feishu sheet write aborted: failed to read row backup", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      const backupPath = await this.saveBackup({
        url,
        sheetId: sheet.id,
        sheetTitle: sheet.title,
        range: fullRange,
        values: previous,
        nextValues: values,
        rowSnapshot: snapshot,
        merges: [],
        action: "write",
      });
      if (this.options.backupDir && !backupPath) {
        this.options.logger.warn("Feishu sheet write aborted: failed to save backup", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      if (expected) {
        // The backup may take time; recheck under the write lock just before PUT.
        const current = await this.readValuesForWrite(target.token, fullRange);
        if (!current || JSON.stringify(current) !== JSON.stringify(expected.values)) {
          return { url, sheetId: sheet.id, range: fullRange, verification: current ? "conflict" : "unknown", backupPath };
        }
      }
      const written = await this.writeValues(target.token, fullRange, values);
      if (!written.ok) {
        this.options.logger.warn("Feishu sheet range write failed", {
          url,
          range: fullRange,
          code: written.code,
          msg: written.msg,
        });
        return undefined;
      }
      const actual = await this.readValuesForWrite(target.token, fullRange);
      const verification = !actual
        ? "unknown"
        : this.rowsMatch(actual, values)
          ? "verified"
          : "conflict";
      if (verification !== "verified") {
        this.options.logger.warn("Feishu sheet write verification did not pass; not rolling back", {
          url,
          range: fullRange,
          backupPath,
          verification,
        });
      }
      return {
        url,
        sheetId: sheet.id,
        range: fullRange,
        verification,
        ...(written.updatedCells !== undefined ? { updatedCells: written.updatedCells } : {}),
        ...(backupPath ? { backupPath } : {}),
      };
    } catch (error) {
      this.options.logger.warn("Feishu sheet range write failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  async appendSheetRows(
    url: string,
    sheetRef: string | undefined,
    values: unknown[][],
  ): Promise<OnlineSheetAppendResult | undefined> {
    const key = this.parseUrl(url)?.token ?? url;
    return this.withWriteLock(key, () =>
      this.appendSheetRowsUnlocked(url, sheetRef, values),
    );
  }

  private async appendSheetRowsUnlocked(
    url: string,
    sheetRef: string | undefined,
    values: unknown[][],
  ): Promise<OnlineSheetAppendResult | undefined> {
    try {
      const target = await this.resolveTarget(url);
      if (!target || target.kind !== "sheets") return undefined;
      const meta = await this.spreadsheetMeta(target.token, url);
      if (!meta) return undefined;
      const sheet = this.resolveSheet(meta.sheets, sheetRef);
      if (!sheet) return undefined;
      const width = values.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 1);
      const columns = await this.detectTableColumns(target.token, sheet);
      const lastColumn = columnLetter(width);
      const lastDataRow = await this.findLastDataRow(target.token, sheet, columns);
      if (lastDataRow === undefined) {
        this.options.logger.warn("Feishu sheet append aborted: last data row is unknown", {
          url,
        });
        return undefined;
      }
      const startRow = lastDataRow + 1;
      const endRow = startRow + values.length - 1;
      if (endRow > Math.max(1, sheet.rowCount ?? endRow)) {
        this.options.logger.warn("Feishu sheet append exceeds sheet row count", {
          url,
          startRow,
          endRow,
          rowCount: sheet.rowCount,
        });
        return undefined;
      }
      const fullRange = `${sheet.id}!A${startRow}:${lastColumn}${endRow}`;
      const grid = { startRow, startColumn: 1, endRow, endColumn: width };
      const conflicts = this.mergeConflicts(sheet, grid);
      if (conflicts.partial.length > 0 || conflicts.covered.length > 0) {
        this.options.logger.warn("Feishu sheet append intersects merged cells; refusing", {
          url,
          range: fullRange,
          merges: [...conflicts.partial, ...conflicts.covered],
        });
        return undefined;
      }
      const previous = await this.readValuesForWrite(target.token, fullRange);
      if (!previous) {
        this.options.logger.warn("Feishu sheet append aborted: failed to read target values", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      const nonEmpty = previous.some(
        (row) =>
          Array.isArray(row) &&
          row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ""),
      );
      if (nonEmpty) {
        this.options.logger.warn("Feishu sheet append target row is not empty; refusing", {
          url,
          range: fullRange,
          lastDataRow,
        });
        return undefined;
      }
      const snapshot = await this.rowSnapshot(target.token, sheet, startRow, endRow);
      if (!snapshot) {
        this.options.logger.warn("Feishu sheet append aborted: failed to read row backup", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      const backupPath = await this.saveBackup({
        url,
        sheetId: sheet.id,
        sheetTitle: sheet.title,
        range: fullRange,
        values: previous,
        nextValues: values,
        rowSnapshot: snapshot,
        merges: [],
        action: "append",
      });
      if (this.options.backupDir && !backupPath) {
        this.options.logger.warn("Feishu sheet append aborted: failed to save backup", {
          url,
          range: fullRange,
        });
        return undefined;
      }
      const written = await this.writeValues(target.token, fullRange, values);
      if (!written.ok) {
        this.options.logger.warn("Feishu sheet append failed", {
          url,
          range: fullRange,
          code: written.code,
          msg: written.msg,
        });
        return undefined;
      }
      const actual = await this.readValuesForWrite(target.token, fullRange);
      const verification = !actual
        ? "unknown"
        : this.rowsMatch(actual, values)
          ? "verified"
          : "conflict";
      if (verification !== "verified") {
        this.options.logger.warn("Feishu sheet append verification did not pass; not rolling back", {
          url,
          range: fullRange,
          backupPath,
          verification,
        });
      }
      return {
        url,
        sheetId: sheet.id,
        updatedRange: fullRange,
        verification,
        ...(backupPath ? { backupPath } : {}),
      };
    } catch (error) {
      this.options.logger.warn("Feishu sheet append failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  private async readSpreadsheet(
    token: string,
    url: string,
  ): Promise<{ title?: string; text: string; url: string } | undefined> {
    try {
      const meta = await this.options.client.request({
        method: "GET",
        url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/metainfo`,
      });
      if (meta?.code !== 0) {
        this.options.logger.warn("Feishu spreadsheet metainfo failed", { url, code: meta?.code, msg: meta?.msg });
        return undefined;
      }
      const sheets = meta?.data?.sheets ?? meta?.data?.spreadsheet?.sheets ?? [];
      if (!Array.isArray(sheets) || sheets.length === 0) return undefined;
      const lines: string[] = [];
      for (const sheet of sheets.slice(0, 10)) {
        const sheetId = sheet.sheet_id ?? sheet.sheetId ?? sheet.id;
        if (!sheetId) continue;
        const rowCount = Number(
          sheet.row_count ??
            sheet.rowCount ??
            sheet.grid_properties?.row_count ??
            sheet.gridProperties?.rowCount ??
            0,
        );
        const columnCount = Number(
          sheet.column_count ??
            sheet.columnCount ??
            sheet.grid_properties?.column_count ??
            sheet.gridProperties?.columnCount ??
            0,
        );
        const rows = Math.max(1, Math.min(2_000, rowCount > 0 ? rowCount : 300));
        const columns = Math.max(1, Math.min(52, columnCount > 0 ? columnCount : 26));
        const lastColumn = columnLetter(columns);
        const range = `${sheetId}!A1:${lastColumn}${rows}`;
        const response = await this.options.client.request({
          method: "GET",
          url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeURIComponent(range)}`,
          params: { valueRenderOption: "ToString", dateTimeRenderOption: "FormattedString" },
        });
        if (response?.code !== 0) continue;
        const values = response?.data?.valueRange?.values ?? response?.data?.values ?? [];
        if (!Array.isArray(values) || values.length === 0) continue;
        lines.push(`### Sheet: ${sheet.title ?? sheetId}`);
        for (const row of values) {
          if (!Array.isArray(row)) continue;
          const cells = row.map((cell) => (cell === null || cell === undefined ? "" : String(cell)));
          if (cells.some((cell) => cell !== "")) lines.push(cells.join("\t"));
        }
      }
      if (lines.length === 0) return undefined;
      return {
        ...(typeof sheets[0]?.title === "string" ? { title: sheets[0].title } : {}),
        text: lines.join("\n"),
        url,
      };
    } catch (error) {
      this.options.logger.warn("Feishu spreadsheet read failed", { url, error: toErrorMessage(error) });
      return undefined;
    }
  }

  private async readDocx(token: string): Promise<{ text: string } | undefined> {
    const response = await this.options.client.request({
      method: "GET",
      url: `/open-apis/docx/v1/documents/${encodeURIComponent(token)}/raw_content`,
    });
    if (response?.code !== 0) {
      this.options.logger.warn("Feishu docx raw_content failed", { token, code: response?.code, msg: response?.msg });
      return undefined;
    }
    const text = response?.data?.content ?? response?.data?.raw_content ?? response?.data?.document?.content;
    return typeof text === "string" && text.trim() ? { text: text.trim() } : undefined;
  }

  private async readLegacyDoc(token: string): Promise<{ text: string } | undefined> {
    const response = await this.options.client.request({
      method: "GET",
      url: `/open-apis/doc/v2/${encodeURIComponent(token)}/raw_content`,
    });
    if (response?.code !== 0) {
      this.options.logger.warn("Feishu legacy doc raw_content failed", { token, code: response?.code, msg: response?.msg });
      return undefined;
    }
    const text = response?.data?.content ?? response?.data?.raw_content;
    return typeof text === "string" && text.trim() ? { text: text.trim() } : undefined;
  }

}
