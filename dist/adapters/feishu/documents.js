import { toErrorMessage } from "../../core/util.js";
function columnLetter(index) {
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
    options;
    constructor(options) {
        this.options = options;
    }
    async fetchDocumentText(url) {
        const match = url.match(/(?:\/wiki\/|\/docx\/|\/docs\/|\/sheets\/)([A-Za-z0-9_-]+)/);
        if (!match?.[1])
            return undefined;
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
                if (!objToken)
                    return undefined;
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
        }
        catch (error) {
            this.options.logger.warn("Feishu document read failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    parseUrl(url) {
        const match = url.match(/(?:\/wiki\/|\/docx\/|\/docs\/|\/sheets\/)([A-Za-z0-9_-]+)/);
        if (!match?.[1])
            return undefined;
        const kind = url.includes("/wiki/")
            ? "wiki"
            : url.includes("/docx/")
                ? "docx"
                : url.includes("/sheets/")
                    ? "sheets"
                    : "docs";
        return { kind, token: match[1] };
    }
    async resolveTarget(url) {
        const parsed = this.parseUrl(url);
        if (!parsed)
            return undefined;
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
    async spreadsheetMeta(token, url) {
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
        if (!Array.isArray(rawSheets))
            return undefined;
        const sheets = [];
        for (const sheet of rawSheets) {
            const id = sheet?.sheet_id ?? sheet?.sheetId ?? sheet?.id;
            if (typeof id !== "string" || !id)
                continue;
            const rowCount = Number(sheet.row_count ??
                sheet.rowCount ??
                sheet.grid_properties?.row_count ??
                sheet.gridProperties?.rowCount ??
                0);
            const columnCount = Number(sheet.column_count ??
                sheet.columnCount ??
                sheet.grid_properties?.column_count ??
                sheet.gridProperties?.columnCount ??
                0);
            sheets.push({
                id,
                title: typeof sheet.title === "string" && sheet.title ? sheet.title : id,
                ...(rowCount > 0 ? { rowCount } : {}),
                ...(columnCount > 0 ? { columnCount } : {}),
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
    resolveSheet(sheets, ref) {
        const value = (ref ?? "").trim();
        if (!value)
            return sheets[0];
        if (/^\d+$/.test(value))
            return sheets[Number(value) - 1];
        return (sheets.find((sheet) => sheet.id === value || sheet.title === value) ??
            sheets.find((sheet) => sheet.title.toLowerCase() === value.toLowerCase()));
    }
    normalizeRange(sheetId, range) {
        const value = (range ?? "").trim();
        if (!value)
            return `${sheetId}!A1`;
        if (value.includes("!")) {
            const [prefix, cells, extra] = value.split("!");
            if (prefix !== sheetId || !cells || extra !== undefined) {
                throw new Error("Range does not match the selected sheet");
            }
            return value;
        }
        return `${sheetId}!${value}`;
    }
    async inspectDocument(url) {
        try {
            const target = await this.resolveTarget(url);
            if (!target)
                return undefined;
            if (target.kind === "sheets") {
                const meta = await this.spreadsheetMeta(target.token, url);
                if (!meta)
                    return undefined;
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
        }
        catch (error) {
            this.options.logger.warn("Feishu document inspect failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    async readSheetRange(url, sheetRef, range) {
        try {
            const target = await this.resolveTarget(url);
            if (!target || target.kind !== "sheets")
                return undefined;
            const meta = await this.spreadsheetMeta(target.token, url);
            if (!meta)
                return undefined;
            const sheet = this.resolveSheet(meta.sheets, sheetRef);
            if (!sheet)
                return undefined;
            const fullRange = this.normalizeRange(sheet.id, range);
            const response = await this.options.client.request({
                method: "GET",
                url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(target.token)}/values/${encodeURIComponent(fullRange)}`,
                params: { valueRenderOption: "ToString", dateTimeRenderOption: "FormattedString" },
            });
            if (response?.code !== 0) {
                this.options.logger.warn("Feishu sheet range read failed", {
                    url,
                    range: fullRange,
                    code: response?.code,
                    msg: response?.msg,
                });
                return undefined;
            }
            const values = response?.data?.valueRange?.values ?? response?.data?.values ?? [];
            return {
                url,
                sheetId: sheet.id,
                sheetTitle: sheet.title,
                range: fullRange,
                values: Array.isArray(values) ? values : [],
            };
        }
        catch (error) {
            this.options.logger.warn("Feishu sheet range read failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    async writeSheetRange(url, sheetRef, range, values) {
        try {
            const target = await this.resolveTarget(url);
            if (!target || target.kind !== "sheets")
                return undefined;
            const meta = await this.spreadsheetMeta(target.token, url);
            if (!meta)
                return undefined;
            const sheet = this.resolveSheet(meta.sheets, sheetRef);
            if (!sheet)
                return undefined;
            const fullRange = this.normalizeRange(sheet.id, range);
            const response = await this.options.client.request({
                method: "PUT",
                url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(target.token)}/values`,
                data: { valueRange: { range: fullRange, values } },
            });
            if (response?.code !== 0) {
                this.options.logger.warn("Feishu sheet range write failed", {
                    url,
                    range: fullRange,
                    code: response?.code,
                    msg: response?.msg,
                });
                return undefined;
            }
            const updatedCells = response?.data?.updatedCells;
            return {
                url,
                sheetId: sheet.id,
                range: fullRange,
                ...(typeof updatedCells === "number" ? { updatedCells } : {}),
            };
        }
        catch (error) {
            this.options.logger.warn("Feishu sheet range write failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    async appendSheetRows(url, sheetRef, values) {
        try {
            const target = await this.resolveTarget(url);
            if (!target || target.kind !== "sheets")
                return undefined;
            const meta = await this.spreadsheetMeta(target.token, url);
            if (!meta)
                return undefined;
            const sheet = this.resolveSheet(meta.sheets, sheetRef);
            if (!sheet)
                return undefined;
            const width = values.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 1);
            const range = `${sheet.id}!A1:${columnLetter(width)}1`;
            const response = await this.options.client.request({
                method: "POST",
                url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(target.token)}/values_append`,
                data: { valueRange: { range, values } },
            });
            if (response?.code !== 0) {
                this.options.logger.warn("Feishu sheet append failed", {
                    url,
                    range,
                    code: response?.code,
                    msg: response?.msg,
                });
                return undefined;
            }
            const updatedRange = response?.data?.tableRange ??
                response?.data?.updatedRange ??
                response?.data?.valueRange?.range;
            return {
                url,
                sheetId: sheet.id,
                ...(typeof updatedRange === "string" ? { updatedRange } : {}),
            };
        }
        catch (error) {
            this.options.logger.warn("Feishu sheet append failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    async readSpreadsheet(token, url) {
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
            if (!Array.isArray(sheets) || sheets.length === 0)
                return undefined;
            const lines = [];
            for (const sheet of sheets.slice(0, 10)) {
                const sheetId = sheet.sheet_id ?? sheet.sheetId ?? sheet.id;
                if (!sheetId)
                    continue;
                const rowCount = Number(sheet.row_count ??
                    sheet.rowCount ??
                    sheet.grid_properties?.row_count ??
                    sheet.gridProperties?.rowCount ??
                    0);
                const columnCount = Number(sheet.column_count ??
                    sheet.columnCount ??
                    sheet.grid_properties?.column_count ??
                    sheet.gridProperties?.columnCount ??
                    0);
                const rows = Math.max(1, Math.min(2_000, rowCount > 0 ? rowCount : 300));
                const columns = Math.max(1, Math.min(52, columnCount > 0 ? columnCount : 26));
                const lastColumn = columnLetter(columns);
                const range = `${sheetId}!A1:${lastColumn}${rows}`;
                const response = await this.options.client.request({
                    method: "GET",
                    url: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeURIComponent(range)}`,
                    params: { valueRenderOption: "ToString", dateTimeRenderOption: "FormattedString" },
                });
                if (response?.code !== 0)
                    continue;
                const values = response?.data?.valueRange?.values ?? response?.data?.values ?? [];
                if (!Array.isArray(values) || values.length === 0)
                    continue;
                lines.push(`### Sheet: ${sheet.title ?? sheetId}`);
                for (const row of values) {
                    if (!Array.isArray(row))
                        continue;
                    const cells = row.map((cell) => (cell === null || cell === undefined ? "" : String(cell)));
                    if (cells.some((cell) => cell !== ""))
                        lines.push(cells.join("\t"));
                }
            }
            if (lines.length === 0)
                return undefined;
            return {
                ...(typeof sheets[0]?.title === "string" ? { title: sheets[0].title } : {}),
                text: lines.join("\n"),
                url,
            };
        }
        catch (error) {
            this.options.logger.warn("Feishu spreadsheet read failed", { url, error: toErrorMessage(error) });
            return undefined;
        }
    }
    async readDocx(token) {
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
    async readLegacyDoc(token) {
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
//# sourceMappingURL=documents.js.map