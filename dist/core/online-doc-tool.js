import { parseJsonLoose } from "./relevance.js";
import { truncate } from "./util.js";
export const ONLINE_DOC_TOOL_INSTRUCTIONS = [
    "你可以操作 owner 私聊里提供的飞书在线表格。需要调用工具时，只输出一个 JSON 对象（不要 Markdown 代码块，不要其他文字），格式如下：",
    '{"tool":"feishu_sheet","action":"inspect|structure|read|write|append|append_row|formula","url":"https://...","sheet":"工作表名称或序号","range":"A1:F50","values":[["列1","列2"]],"records":[{"列名":"值"}],"formula":"=SUM(B2:B10)"}',
    "规则：",
    "- 表格链接只提供工作表列表和行列数，不包含单元格内容；需要数据时先 read 指定范围，范围尽量小，不要拉整张表。",
    "- sheet 可填工作表名称、ID 或从 1 开始的序号；写入时应指定工作表，多表或目标不明确时需主人确认。",
    "- range 使用 A1 表示法，如 A1、A1:F50；读取范围过大时会报错，请拆小。",
    "- 是否需要写入由你根据 owner 的语义判断：owner 明确想添加/记录/更新表格内容时调用写操作；只是提问、查看或统计时只调用 structure/read。不要因为没有出现特定关键词就拒绝合理的“添加一行/记一下”请求，也不要擅自写入 owner 没要求的内容。",
    "- owner 说“添加今天的工作日志”“记一条记录”“添加一行”这类要求时：先调用 structure 查看表头、最近几行样例和日期格式；再用 append_row 按表头列名提交 records（如 [{\"日期\":\"2026/12/19\",\"工作内容\":\"...\"}]），工具会自动按表头顺序生成并追加到表末尾。不需要 owner 指定 range。",
    "- 如果 owner 没提供具体内容，优先从今天与 owner 的私聊/任务记录中提取今天做过的事项；仍无法确定时先向 owner 确认内容，不要编造。日期和其他列要模仿 samples 中已有的格式。",
    "- 同一条私聊消息至多执行一次写入，请把多行合并为一次请求。写入后直接汇报结果。",
    "- write 用 values 覆盖 range 对应区域；append 用 values 追加原始二维数组；append_row 用 records 按表头追加；formula 在单个单元格写入公式（formula 以 = 开头）。",
    "- 只追加新行优先用 append/append_row，避免覆盖已有数据。write/formula 会修改已有行或列，系统会先给 owner 发确认卡片（含旧值→新值差异），owner 点击确认后才会真正写入；如果你调用后收到“owner 取消/未确认”，不要自动再次提交，直接告诉 owner 未写入；owner 明确要求重发确认卡时会由系统重新发送确认卡。",
    "- 更新已有工作日志时：先 read 当天对应的已有行，确认哪些列已经填好；只 write 真正需要变化的列/单元格（例如只改“完成情况”），不要用 write 覆盖整行；只有新增一天/新增一行才用 append/append_row 写整行。表里已有当天行时优先更新该行，找不到当天行再追加。",
    "- structure 未返回 lastDataRow 时表示未能确定最后数据行，不能用表格总行数或样例行推断。写入/追加前系统会校验表头列宽、合并单元格、values 与 range 维度、目标行非空并做整行备份；命中合并单元格、维度不一致或校验失败会拒绝/回滚。",
    "- 统计可以先 read 指定范围后在回答里计算，或按 owner 要求用 formula 写入公式。",
    "- 每次工具调用后系统会把执行结果作为下一条消息返回给你；请基于结果继续处理或直接回答。",
    "- 只能操作当前 owner 消息或最近私聊消息里出现的飞书文档链接。",
    "- 调用时 url 必须填写“可用文档链接”里的完整 URL，不要只填文档标题。",
].join("\n");
const DOC_URL_PATTERN = /https?:\/\/[^\s<>"'）)，。；]+/g;
const WORK_SUMMARY_PATTERN = /(工作日志|工作日报|日报|周报|工作总结|日志|总结|汇报)/;
export function isWorkSummaryRequest(text) {
    return WORK_SUMMARY_PATTERN.test(text);
}
export function normalizeFeishuDocUrl(value) {
    const trimmed = value.trim().replace(/[),.;，。；]+$/, "");
    const cut = trimmed.search(/[?#]/);
    return cut >= 0 ? trimmed.slice(0, cut) : trimmed;
}
export function extractFeishuDocUrls(text) {
    const urls = (text.match(DOC_URL_PATTERN) ?? [])
        .map((value) => normalizeFeishuDocUrl(value))
        .filter((url) => /\/(wiki|docx|docs|sheets)\//.test(url));
    return [...new Set(urls)];
}
function isStringArray2D(value) {
    return (Array.isArray(value) &&
        value.length > 0 &&
        value.every((row) => Array.isArray(row)));
}
function columnNumber(letters) {
    let value = 0;
    for (const char of letters.toUpperCase()) {
        value = value * 26 + (char.charCodeAt(0) - 64);
    }
    return value;
}
function isValidA1Range(range) {
    if (!range)
        return false;
    const value = range.includes("!") ? range.slice(range.indexOf("!") + 1) : range;
    return /^[A-Za-z]{1,3}\d+(?::[A-Za-z]{1,3}\d+)?$/.test(value);
}
function isSingleCell(range) {
    if (!range)
        return false;
    const value = range.includes("!") ? range.slice(range.indexOf("!") + 1) : range;
    return /^[A-Za-z]{1,3}\d+$/.test(value);
}
function rangeCellCount(range) {
    if (!range)
        return 0;
    const value = range.includes("!") ? range.slice(range.indexOf("!") + 1) : range;
    const match = value.match(/^([A-Za-z]{1,3})(\d+)(?::([A-Za-z]{1,3})(\d+))?$/);
    if (!match)
        return 0;
    const startCol = columnNumber(match[1]);
    const startRow = Number(match[2]);
    const endCol = match[3] ? columnNumber(match[3]) : startCol;
    const endRow = match[4] ? Number(match[4]) : startRow;
    if (endCol < startCol || endRow < startRow)
        return 0;
    return (endCol - startCol + 1) * (endRow - startRow + 1);
}
export function parseOnlineDocToolCall(raw) {
    let trimmed = raw.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
    if (fenced?.[1])
        trimmed = fenced[1].trim();
    if (!trimmed.startsWith("{")) {
        const start = trimmed.indexOf('{"tool"');
        if (start < 0)
            return undefined;
        trimmed = trimmed.slice(start).trim();
    }
    if (!trimmed.startsWith("{"))
        return undefined;
    let parsed;
    try {
        parsed = parseJsonLoose(trimmed);
    }
    catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== "object")
        return undefined;
    const record = parsed;
    if (record.tool !== "feishu_sheet")
        return undefined;
    const action = record.action;
    if (!["inspect", "structure", "read", "write", "append", "append_row", "formula"].includes(String(action))) {
        return undefined;
    }
    const url = typeof record.url === "string" ? normalizeFeishuDocUrl(record.url) : "";
    if (!url)
        return undefined;
    const call = {
        tool: "feishu_sheet",
        action: action,
        url,
    };
    if (typeof record.sheet === "string" && record.sheet.trim())
        call.sheet = record.sheet.trim();
    if (typeof record.range === "string" && record.range.trim())
        call.range = record.range.trim();
    if (isStringArray2D(record.values))
        call.values = record.values;
    if (Array.isArray(record.records)) {
        const records = record.records.filter((item) => Boolean(item) && typeof item === "object" && !Array.isArray(item));
        if (records.length > 0)
            call.records = records;
    }
    if (typeof record.formula === "string" && record.formula.trim()) {
        call.formula = record.formula.trim();
        if (call.action === "formula" && call.formula.startsWith("=")) {
            call.values = [[call.formula]];
        }
    }
    return call;
}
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
export function chooseSheet(sheets, ref) {
    const value = (ref ?? "").trim();
    if (value) {
        if (/^\d+$/.test(value))
            return sheets[Number(value) - 1];
        return (sheets.find((sheet) => sheet.id === value || sheet.title === value) ??
            sheets.find((sheet) => sheet.title.toLowerCase() === value.toLowerCase()));
    }
    const preferred = sheets.find((sheet) => /(日志|工作|记录|日报|周报|log)/i.test(sheet.title));
    return preferred ?? sheets[0];
}
function isRowNonEmpty(row) {
    return (Array.isArray(row) &&
        row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ""));
}
function cellText(cell) {
    if (cell === null || cell === undefined)
        return "";
    if (typeof cell === "object")
        return JSON.stringify(cell);
    return String(cell);
}
async function readSheetStructure(platform, url, sheetRef, withSamples = true) {
    if (!platform.inspectOnlineDocument || !platform.readOnlineSheet) {
        return { ok: false, action: "structure", url, error: "当前平台不支持读取在线表格结构" };
    }
    const info = await platform.inspectOnlineDocument(url);
    if (!info || info.kind !== "sheets" || !info.sheets || info.sheets.length === 0) {
        return { ok: false, action: "structure", url, error: "无法读取在线表格元数据，请检查权限或协作者授权" };
    }
    const sheet = chooseSheet(info.sheets, sheetRef);
    if (!sheet) {
        return { ok: false, action: "structure", url, error: "找不到指定的工作表" };
    }
    const columns = Math.max(1, Math.min(52, sheet.columnCount ?? 26));
    const lastColumn = columnLetter(columns);
    const rowCount = Math.max(1, sheet.rowCount ?? 20);
    const topRows = Math.min(10, rowCount);
    const top = await platform.readOnlineSheet(url, sheet.id, `A1:${lastColumn}${topRows}`);
    if (!top) {
        return { ok: false, action: "structure", url, error: "读取表头失败，请检查权限或工作表" };
    }
    let headerRowIndex = -1;
    let bestCount = 0;
    for (let index = 0; index < top.values.length; index += 1) {
        const row = top.values[index];
        if (!Array.isArray(row))
            continue;
        const count = row.filter((cell) => cellText(cell).trim() !== "").length;
        if (count > bestCount) {
            bestCount = count;
            headerRowIndex = index;
        }
    }
    if (headerRowIndex < 0 || bestCount === 0) {
        return {
            ok: true,
            action: "structure",
            url,
            sheetId: sheet.id,
            sheetTitle: sheet.title,
            headers: [],
            samples: [],
            sheets: info.sheets,
        };
    }
    const headerValues = (top.values[headerRowIndex] ?? []);
    const headers = headerValues.map((cell) => cellText(cell).trim());
    while (headers.length > 0 && headers[headers.length - 1] === "")
        headers.pop();
    const sampleRows = [];
    let lastDataRow;
    if (withSamples) {
        // Grid size includes unused rows. Scan contiguous windows backwards, keeping
        // each request within the read budget. Never infer a last row across a gap.
        const rowsPerRead = Math.min(500, Math.floor(5000 / columns));
        let end = rowCount;
        for (let attempt = 0; end > topRows && attempt < 12; attempt++) {
            const start = Math.max(topRows + 1, end - (attempt === 0 ? 30 : rowsPerRead) + 1);
            const block = await platform.readOnlineSheet(url, sheet.id, `A${start}:${lastColumn}${end}`);
            if (!block)
                break;
            for (let i = block.values.length - 1; i >= 0 && sampleRows.length < 6; i--) {
                const row = block.values[i];
                if (!row || !isRowNonEmpty(row))
                    continue;
                lastDataRow ??= start + i;
                sampleRows.unshift(row.slice(0, headers.length || columns));
            }
            if (lastDataRow !== undefined)
                break;
            end = start - 1;
        }
        if (end <= topRows) {
            lastDataRow = headerRowIndex + 1;
            for (let i = headerRowIndex + 1; i < top.values.length; i++) {
                const row = top.values[i];
                if (!row || !isRowNonEmpty(row))
                    continue;
                sampleRows.push(row.slice(0, headers.length || columns));
                lastDataRow = i + 1;
            }
        }
    }
    return {
        ok: true,
        action: "structure",
        url,
        sheetId: sheet.id,
        sheetTitle: sheet.title,
        headerRow: headerRowIndex + 1,
        headers,
        samples: sampleRows.slice(-6),
        ...(lastDataRow !== undefined ? { lastDataRow } : {}),
        sheets: info.sheets,
    };
}
function matchHeaderIndex(headers, key) {
    const needle = key.trim().toLowerCase();
    if (!needle)
        return -1;
    const names = headers.map((header) => header.trim().toLowerCase());
    const exact = names.indexOf(needle);
    if (exact >= 0)
        return names.lastIndexOf(needle) === exact ? exact : -1;
    const matches = names.flatMap((value, index) => value && (value.includes(needle) || needle.includes(value)) ? [index] : []);
    return matches.length === 1 ? matches[0] : -1;
}
function parseGridRange(range) {
    const value = range.includes("!") ? range.slice(range.indexOf("!") + 1) : range;
    const match = value.match(/^([A-Za-z]{1,3})(\d+)(?::([A-Za-z]{1,3})(\d+))?$/);
    if (!match)
        return undefined;
    const startColumn = columnNumber(match[1]);
    const startRow = Number(match[2]);
    const endColumn = match[3] ? columnNumber(match[3]) : startColumn;
    const endRow = match[4] ? Number(match[4]) : startRow;
    return { startRow, startColumn, endRow, endColumn };
}
export function buildSheetDiffLines(range, values, previous) {
    if (!range || !values || values.length === 0)
        return [];
    const grid = parseGridRange(range);
    if (!grid)
        return [];
    const lines = [];
    for (let rowIndex = 0; rowIndex < values.length; rowIndex += 1) {
        const row = values[rowIndex] ?? [];
        for (let colIndex = 0; colIndex < row.length; colIndex += 1) {
            const before = cellText(previous?.[rowIndex]?.[colIndex]);
            const after = cellText(row[colIndex]);
            if (before === after)
                continue;
            const col = columnLetter(grid.startColumn + colIndex);
            const ref = `${col}${grid.startRow + rowIndex}`;
            lines.push(`${ref}: ${before ? truncate(before.replace(/\n/g, " "), 120) : "（空）"} → ${after ? truncate(after.replace(/\n/g, " "), 160) : "（空）"}`);
            if (lines.length >= 12) {
                lines.push("…（更多变更已省略，完整内容见备份）");
                return lines;
            }
        }
    }
    return lines;
}
function recordsToRows(headers, records) {
    const rows = [];
    for (const record of records) {
        const row = new Array(headers.length).fill("");
        const unknown = [];
        const assigned = new Set();
        for (const [key, value] of Object.entries(record)) {
            const index = matchHeaderIndex(headers, key);
            if (index < 0 || assigned.has(index)) {
                unknown.push(key);
                continue;
            }
            assigned.add(index);
            row[index] = cellText(value);
        }
        if (unknown.length > 0) {
            return {
                error: `records 中有表头不存在、匹配不唯一或重复的列：${unknown.join("、")}；可用表头：${headers.join("、")}`,
            };
        }
        rows.push(row);
    }
    return { rows };
}
export async function buildAppendPreviewLines(platform, url, call) {
    if (call.action !== "append" && call.action !== "append_row")
        return [];
    const structure = await readSheetStructure(platform, url, call.sheet, true);
    if (!structure.ok)
        return [];
    const sheetLabel = structure.sheetTitle ?? structure.sheetId ?? "";
    let rows;
    let columns = 0;
    if (call.action === "append_row") {
        if (!call.records || call.records.length === 0)
            return [];
        const headers = structure.headers ?? [];
        if (headers.length === 0)
            return [];
        const mapped = recordsToRows(headers, call.records);
        if ("error" in mapped)
            return [`列映射错误：${mapped.error}`];
        rows = mapped.rows;
        columns = headers.length;
    }
    else if (call.values) {
        rows = call.values.map((row) => (Array.isArray(row) ? row.map((cell) => cellText(cell)) : []));
        columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
    }
    if (!rows || rows.length === 0 || columns === 0)
        return [];
    const lastDataRow = structure.lastDataRow;
    const lines = [];
    if (lastDataRow !== undefined) {
        const startRow = lastDataRow + 1;
        const endRow = startRow + rows.length - 1;
        lines.push(`将追加到：${sheetLabel ? `${sheetLabel}!` : ""}A${startRow}:${columnLetter(columns)}${endRow}`);
    }
    else {
        lines.push("将追加到：表尾（未确定最后数据行，写入前会重新校验）");
    }
    if (call.action === "append_row") {
        const headers = (structure.headers ?? []).slice(0, columns);
        for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
            const row = rows[rowIndex];
            const parts = [];
            for (let col = 0; col < columns; col += 1) {
                const header = headers[col] || columnLetter(col + 1);
                const value = row[col] ?? "";
                if (!value)
                    continue;
                parts.push(`${header}=${truncate(value.replace(/\n/g, " "), 120)}`);
            }
            if (parts.length > 0)
                lines.push(`第 ${rowIndex + 1} 行：${parts.join("；")}`);
        }
    }
    return lines;
}
export function isSheetWrite(call) {
    return ["write", "formula", "append", "append_row"].includes(call.action);
}
function verificationError(verification, backupPath) {
    if (verification === "not_written")
        return "写入前检查未通过，未写入表格。请检查目标、原值和权限后重新发起。";
    const base = verification === "unknown"
        ? "无法核实目标区域，写入结果未知；未自动回滚，请先核对表格。"
        : "核对时发现内容与预期不一致，可能被他人同时修改；未自动回滚，请先核对表格。";
    return backupPath ? `${base} 备份：${backupPath}` : base;
}
export async function executeOnlineDocToolCall(platform, call, input) {
    const url = normalizeFeishuDocUrl(call.url);
    const allowedUrls = input.allowedUrls.map((item) => normalizeFeishuDocUrl(item));
    if (!allowedUrls.includes(url)) {
        return { ok: false, action: call.action, url, error: "只能操作当前消息里的飞书文档链接" };
    }
    if (isSheetWrite(call) && !input.allowWrite) {
        return {
            ok: false,
            action: call.action,
            url,
            error: "当前上下文不允许写操作，已拒绝",
        };
    }
    try {
        if (call.action === "inspect") {
            if (!platform.inspectOnlineDocument) {
                return { ok: false, action: "inspect", url, error: "当前平台不支持在线表格检查" };
            }
            const info = await platform.inspectOnlineDocument(url);
            if (!info)
                return { ok: false, action: "inspect", url, error: "无法读取在线文档，请检查应用权限或协作者授权" };
            return {
                ok: true,
                action: "inspect",
                url,
                ...(info.title ? { sheetTitle: info.title } : {}),
                ...(info.sheets ? { sheets: info.sheets } : {}),
            };
        }
        if (call.action === "structure") {
            return await readSheetStructure(platform, url, call.sheet);
        }
        if (call.action === "append_row") {
            if (!platform.appendOnlineSheetRows) {
                return { ok: false, action: "append_row", url, error: "当前平台不支持追加在线表格行" };
            }
            if (!call.records || call.records.length === 0) {
                return { ok: false, action: "append_row", url, error: "append_row 需要 records 数组，例如 [{\"日期\":\"2026/12/19\",\"工作内容\":\"...\"}]" };
            }
            const structure = await readSheetStructure(platform, url, call.sheet, false);
            if (!structure.ok)
                return structure;
            const headers = structure.headers ?? [];
            if (headers.length === 0) {
                return { ok: false, action: "append_row", url, error: "未识别到表头，请先查看 structure 或改用 append 指定 values" };
            }
            const mapped = recordsToRows(headers, call.records);
            if ("error" in mapped) {
                return {
                    ok: false,
                    action: "append_row",
                    url,
                    error: mapped.error,
                    headers,
                };
            }
            const rows = mapped.rows;
            const cellCount = rows.reduce((sum, row) => sum + row.length, 0);
            if (cellCount > 2_000) {
                return { ok: false, action: "append_row", url, error: "追加数据过多（>2000 个单元格），请分批追加" };
            }
            await input.beforeWrite?.();
            const result = await platform.appendOnlineSheetRows(url, structure.sheetId, rows);
            if (!result)
                return { ok: false, action: "append_row", url, error: "追加在线表格失败，未修改或结果未知；请检查目标行是否为空、合并单元格、权限或协作者编辑权限，并先核对表格" };
            if (result.verification && result.verification !== "verified") {
                return {
                    ok: false,
                    action: "append_row",
                    url,
                    sheetId: result.sheetId,
                    ...(structure.sheetTitle ? { sheetTitle: structure.sheetTitle } : {}),
                    headers,
                    ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
                    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                    verification: result.verification,
                    error: verificationError(result.verification, result.backupPath),
                };
            }
            return {
                ok: true,
                action: "append_row",
                url,
                sheetId: result.sheetId,
                ...(structure.sheetTitle ? { sheetTitle: structure.sheetTitle } : {}),
                headers,
                ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
                ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                ...(result.verification ? { verification: result.verification } : {}),
            };
        }
        if (call.action === "read") {
            if (!platform.readOnlineSheet) {
                return { ok: false, action: "read", url, error: "当前平台不支持读取在线表格范围" };
            }
            if (!call.range)
                return { ok: false, action: "read", url, error: "read 需要 range，例如 A1:F50" };
            if (!isValidA1Range(call.range)) {
                return { ok: false, action: "read", url, error: "range 格式不合法，请使用 A1 或 A1:F50" };
            }
            const cells = rangeCellCount(call.range);
            if (cells > 5_000) {
                return {
                    ok: false,
                    action: "read",
                    url,
                    error: `读取范围过大（${cells} 个单元格），请缩小到 5000 个单元格以内，或改用公式计算`,
                };
            }
            const result = await platform.readOnlineSheet(url, call.sheet, call.range);
            if (!result)
                return { ok: false, action: "read", url, error: "读取在线表格失败，请检查工作表名称/范围或应用权限" };
            if (JSON.stringify(result.values).length > 80_000) {
                return {
                    ok: false,
                    action: "read",
                    url,
                    error: "读取结果超过 80KB，请缩小 range（如减少列或行数），或改用公式计算",
                };
            }
            return {
                ok: true,
                action: "read",
                url,
                sheetId: result.sheetId,
                ...(result.sheetTitle ? { sheetTitle: result.sheetTitle } : {}),
                range: result.range,
                values: result.values,
            };
        }
        if (call.action === "write" || call.action === "formula") {
            if (!platform.writeOnlineSheet) {
                return { ok: false, action: call.action, url, error: "当前平台不支持写入在线表格" };
            }
            if (call.action === "formula") {
                if (!call.range)
                    return { ok: false, action: "formula", url, error: "formula 需要 range 指定单个单元格，例如 B2" };
                if (!isSingleCell(call.range)) {
                    return { ok: false, action: "formula", url, error: "formula 的 range 必须是单个单元格，例如 B2" };
                }
                if (!call.formula || !call.formula.startsWith("=")) {
                    return { ok: false, action: "formula", url, error: "formula 必须以 = 开头" };
                }
                call.values = [[call.formula]];
            }
            if (!call.range)
                return { ok: false, action: call.action, url, error: `${call.action} 需要 range` };
            if (!isValidA1Range(call.range)) {
                return { ok: false, action: call.action, url, error: "range 格式不合法，请使用 A1 或 A1:B2" };
            }
            if (!call.values || !isStringArray2D(call.values)) {
                return { ok: false, action: call.action, url, error: "write 需要二维数组 values，例如 [[\"a\",\"b\"]]" };
            }
            const cellCount = call.values.reduce((sum, row) => sum + row.length, 0);
            if (cellCount > 2_000) {
                return { ok: false, action: call.action, url, error: "写入数据过多（>2000 个单元格），请分批写入" };
            }
            const rangeGrid = parseGridRange(call.range);
            if (rangeGrid) {
                const rows = call.values.length;
                const columns = call.values.reduce((max, row) => Math.max(max, Array.isArray(row) ? row.length : 0), 0);
                if (rows !== rangeGrid.endRow - rangeGrid.startRow + 1 ||
                    columns !== rangeGrid.endColumn - rangeGrid.startColumn + 1 ||
                    call.values.some((row) => !Array.isArray(row) || row.length !== columns)) {
                    return {
                        ok: false,
                        action: call.action,
                        url,
                        error: `values 维度（${rows} 行 × ${columns} 列）与 range ${call.range} 不一致，已拒绝写入`,
                    };
                }
            }
            await input.beforeWrite?.();
            const result = await platform.writeOnlineSheet(url, call.sheet, call.range, call.values, input.expected);
            if (!result) {
                return {
                    ok: false,
                    action: call.action,
                    url,
                    error: "写入在线表格失败，未修改或结果未知；请检查范围、合并单元格、权限或协作者编辑权限，并先核对表格",
                };
            }
            if (result.verification && result.verification !== "verified") {
                return {
                    ok: false,
                    action: call.action,
                    url,
                    sheetId: result.sheetId,
                    range: result.range,
                    ...(result.updatedCells !== undefined ? { updatedCells: result.updatedCells } : {}),
                    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                    verification: result.verification,
                    error: verificationError(result.verification, result.backupPath),
                };
            }
            return {
                ok: true,
                action: call.action,
                url,
                sheetId: result.sheetId,
                range: result.range,
                ...(result.updatedCells !== undefined ? { updatedCells: result.updatedCells } : {}),
                ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                ...(result.verification ? { verification: result.verification } : {}),
            };
        }
        if (call.action === "append") {
            if (!platform.appendOnlineSheetRows) {
                return { ok: false, action: "append", url, error: "当前平台不支持追加在线表格行" };
            }
            if (!call.values || !isStringArray2D(call.values)) {
                return { ok: false, action: "append", url, error: "append 需要二维数组 values，例如 [[\"a\",\"b\"]]" };
            }
            const cellCount = call.values.reduce((sum, row) => sum + row.length, 0);
            if (cellCount > 2_000) {
                return { ok: false, action: "append", url, error: "追加数据过多（>2000 个单元格），请分批追加" };
            }
            await input.beforeWrite?.();
            const result = await platform.appendOnlineSheetRows(url, call.sheet, call.values);
            if (!result)
                return { ok: false, action: "append", url, error: "追加在线表格失败，未修改或结果未知；请检查目标行是否为空、合并单元格、权限或协作者编辑权限，并先核对表格" };
            if (result.verification && result.verification !== "verified") {
                return {
                    ok: false,
                    action: "append",
                    url,
                    sheetId: result.sheetId,
                    ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
                    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                    verification: result.verification,
                    error: verificationError(result.verification, result.backupPath),
                };
            }
            return {
                ok: true,
                action: "append",
                url,
                sheetId: result.sheetId,
                ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
                ...(result.backupPath ? { backupPath: result.backupPath } : {}),
                ...(result.verification ? { verification: result.verification } : {}),
            };
        }
        return { ok: false, url, error: "不支持的操作" };
    }
    catch (error) {
        return {
            ok: false,
            action: call.action,
            url,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
export function formatOnlineDocToolResult(call, result) {
    const json = JSON.stringify({ request: call, result });
    return truncate(json, 60_000);
}
export function describeOnlineDocWriteCall(call, title) {
    const lines = [
        `操作：${call.action}`,
        `工作表：${title ? `${title}（${call.sheet}）` : call.sheet ?? "默认工作表"}`,
    ];
    if (call.range)
        lines.push(`范围：${call.range}`);
    if (call.formula)
        lines.push(`公式：${truncate(call.formula, 300)}`);
    if (call.values?.length) {
        lines.push(`写入值：${truncate(call.values
            .slice(0, 10)
            .map((row) => row.map((cell) => cellText(cell)).join(" | "))
            .join(" / "), 800)}`);
    }
    if (call.records?.length) {
        lines.push(`记录：${truncate(JSON.stringify(call.records.slice(0, 10)), 800)}`);
    }
    lines.push(`链接：${call.url}`);
    return lines;
}
//# sourceMappingURL=online-doc-tool.js.map