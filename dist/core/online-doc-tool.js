import { parseJsonLoose } from "./relevance.js";
import { truncate } from "./util.js";
export const ONLINE_DOC_TOOL_INSTRUCTIONS = [
    "你可以操作 owner 私聊里提供的飞书在线表格。需要调用工具时，只输出一个 JSON 对象（不要 Markdown 代码块，不要其他文字），格式如下：",
    '{"tool":"feishu_sheet","action":"inspect|read|write|append|formula","url":"https://...","sheet":"工作表名称或序号","range":"A1:F50","values":[["列1","列2"]],"formula":"=SUM(B2:B10)"}',
    "规则：",
    "- 表格链接只提供工作表列表和行列数，不包含单元格内容；需要数据时必须先 read 指定范围，范围尽量小，不要拉整张表。",
    "- sheet 可填工作表名称或从 1 开始的序号；省略时默认第一个工作表。",
    "- range 使用 A1 表示法，如 A1、A1:F50；读取范围过大时会报错，请拆小。",
    "- write 用 values 覆盖 range 对应区域；append 用 values 在表末尾追加行；formula 在单个单元格写入公式（formula 以 = 开头）。",
    "- 只有在 owner 当前消息里明确要求修改、更新、写入、追加、填表或写公式时才允许调用 write/append/formula；只问问题或统计时用 read。",
    "- 统计可以先 read 指定范围后在回答里计算，或按 owner 要求用 formula 写入公式。",
    "- 每次工具调用后系统会把执行结果作为下一条消息返回给你；请基于结果继续处理或直接回答。",
    "- 只能操作当前 owner 消息或最近私聊消息里出现的飞书文档链接。",
].join("\n");
const DOC_URL_PATTERN = /https?:\/\/[^\s<>"'）)，。；]+/g;
const WRITE_INTENT_PATTERN = /(修改|更新|编辑|写入|写回|追加|新增|添加|插入|加一行|加一条|加个|填表|填充|改成|改为|改一下|删除|删掉|清空|写公式|设置公式|套用公式|用公式|设公式)/;
export function extractFeishuDocUrls(text) {
    const urls = (text.match(DOC_URL_PATTERN) ?? [])
        .map((value) => value.replace(/[),.;，。；]+$/, ""))
        .filter((url) => /\/(wiki|docx|docs|sheets)\//.test(url));
    return [...new Set(urls)];
}
export function isExplicitDocWriteRequest(text) {
    if (extractFeishuDocUrls(text).length === 0)
        return false;
    return WRITE_INTENT_PATTERN.test(text);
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
    if (!["inspect", "read", "write", "append", "formula"].includes(String(action))) {
        return undefined;
    }
    const url = typeof record.url === "string" ? record.url.trim() : "";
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
    if (typeof record.formula === "string" && record.formula.trim()) {
        call.formula = record.formula.trim();
    }
    return call;
}
export async function executeOnlineDocToolCall(platform, call, input) {
    const url = call.url;
    if (!input.allowedUrls.includes(url)) {
        return { ok: false, action: call.action, url, error: "只能操作当前消息里的飞书文档链接" };
    }
    const writeAction = call.action === "write" || call.action === "append" || call.action === "formula";
    if (writeAction && !input.allowWrite) {
        return {
            ok: false,
            action: call.action,
            url,
            error: "owner 未在消息中明确要求修改/写入/追加/写公式，已拒绝写操作",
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
            const result = await platform.writeOnlineSheet(url, call.sheet, call.range, call.values);
            if (!result)
                return { ok: false, action: call.action, url, error: "写入在线表格失败，请检查范围、权限或协作者编辑权限" };
            return {
                ok: true,
                action: call.action,
                url,
                sheetId: result.sheetId,
                range: result.range,
                ...(result.updatedCells !== undefined ? { updatedCells: result.updatedCells } : {}),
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
            const result = await platform.appendOnlineSheetRows(url, call.sheet, call.values);
            if (!result)
                return { ok: false, action: "append", url, error: "追加在线表格失败，请检查工作表或应用权限" };
            return {
                ok: true,
                action: "append",
                url,
                sheetId: result.sheetId,
                ...(result.updatedRange ? { updatedRange: result.updatedRange } : {}),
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
//# sourceMappingURL=online-doc-tool.js.map