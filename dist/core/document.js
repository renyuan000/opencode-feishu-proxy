import { execFile } from "node:child_process";
import * as XLSX from "xlsx";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { recognizeImage } from "./ocr.js";
const execFileAsync = promisify(execFile);
export const DEFAULT_MAX_EXTRACT_CHARS = 20_000;
const PDF_OCR_MIN_TEXT_CHARS = 80;
const DEFAULT_MAX_OCR_PAGES = 5;
function visibleChars(text) {
    return (text ?? "").replace(/\s+/g, "").length;
}
function pageNumber(name) {
    return Number(name.match(/(\d+)\.png$/i)?.[1] ?? Number.MAX_SAFE_INTEGER);
}
async function ocrPdfPages(file, dir, options, maxChars, timeoutMs) {
    const maxPages = Math.max(1, Math.min(20, options.maxOcrPages ?? DEFAULT_MAX_OCR_PAGES));
    const prefix = join(dir, "page");
    try {
        await execFileAsync("pdftoppm", ["-png", "-r", "150", "-f", "1", "-l", String(maxPages), file, prefix], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    }
    catch {
        return undefined;
    }
    const rendered = (await readdir(dir))
        .filter((name) => /^page-\d+\.png$/i.test(name))
        .sort((a, b) => pageNumber(a) - pageNumber(b));
    if (rendered.length === 0)
        return undefined;
    const ocrOptions = {
        ...(options.ocr ?? {}),
        timeoutMs: Math.min(options.ocr?.timeoutMs ?? timeoutMs, timeoutMs),
    };
    const parts = [];
    const pages = [];
    let used = 0;
    for (const name of rendered) {
        if (used >= maxChars)
            break;
        try {
            const data = await readFile(join(dir, name));
            const result = await recognizeImage(data, "image/png", ocrOptions);
            const text = result?.text.trim();
            if (!text)
                continue;
            const page = pageNumber(name);
            const header = `[第 ${page} 页]\n`;
            const remain = Math.max(0, maxChars - used - header.length);
            if (remain <= 0)
                break;
            const value = text.length <= remain ? text : text.slice(0, Math.max(0, remain - 20));
            parts.push(`${header}${value}`);
            pages.push(page);
            used += header.length + value.length;
        }
        catch {
            // skip unreadable page and continue with the remaining pages
        }
    }
    if (parts.length === 0)
        return undefined;
    return { text: parts.join("\n\n"), pages };
}
function extension(name, mime) {
    const fromName = name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    if (fromName)
        return fromName;
    if (mime.includes("pdf"))
        return "pdf";
    if (mime.includes("wordprocessingml"))
        return "docx";
    if (mime.includes("text/"))
        return "txt";
    return "bin";
}
async function run(command, args, timeoutMs = 20_000) {
    try {
        const { stdout } = await execFileAsync(command, args, {
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
        });
        return String(stdout ?? "").trim() || undefined;
    }
    catch {
        return undefined;
    }
}
function finish(text, extractor, maxChars) {
    const raw = text?.trim() ?? "";
    const limited = raw.slice(0, maxChars);
    const readRanges = limited
        ? [{ kind: "chars", start: 0, end: limited.length }]
        : [];
    return {
        ...(limited ? { text: limited } : {}),
        chars: raw.length,
        truncated: raw.length > maxChars,
        pagesProcessed: [],
        readRanges,
        extractor,
        ...(!limited ? { error: "empty" } : {}),
    };
}
function failure(extractor, error) {
    return {
        chars: 0,
        truncated: false,
        pagesProcessed: [],
        readRanges: [],
        extractor,
        error,
    };
}
export async function extractDocument(data, mime, name, options = {}) {
    if (options.maxBytes !== undefined && data.length > options.maxBytes) {
        return failure("none", "too_large");
    }
    const maxChars = options.maxChars ?? DEFAULT_MAX_EXTRACT_CHARS;
    const timeoutMs = options.timeoutMs ?? 20_000;
    const done = (text, extractor) => finish(text, extractor, maxChars);
    const ext = extension(name, mime);
    if (["txt", "md", "sql", "csv", "tsv", "json", "log", "yaml", "yml"].includes(ext)) {
        return done(data.toString("utf8").trim(), "text");
    }
    if (ext === "html" || ext === "htm") {
        const raw = data.toString("utf8");
        const visible = raw
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\s{2,}/g, " ")
            .trim();
        const scripts = [...raw.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
            .map((match) => match[1] ?? "")
            .join("\n");
        const labels = [...scripts.matchAll(/[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9_（）()：:·/\-、，。！？ ]{0,120}/g)]
            .map((match) => match[0].trim())
            .filter((value) => value.length >= 2);
        const useful = [...new Set(labels)].join("\n");
        const text = `${visible}${useful ? `\n${useful}` : ""}`
            .replace(/\s{2,}/g, " ")
            .trim();
        return done(text, "html");
    }
    if (["xlsx", "xls"].includes(ext)) {
        try {
            const workbook = XLSX.read(data, { type: "buffer", cellDates: true });
            const lines = [];
            for (const name of workbook.SheetNames.slice(0, 20)) {
                const sheet = workbook.Sheets[name];
                if (!sheet)
                    continue;
                const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
                if (!csv.trim())
                    continue;
                lines.push(`### Sheet: ${name}`, csv);
            }
            return done(lines.join("\n").trim(), "xlsx");
        }
        catch {
            return failure("xlsx", "extract_failed");
        }
    }
    if (!["docx", "pdf", "doc"].includes(ext))
        return failure("none", "unsupported");
    const dir = await mkdtemp(join(tmpdir(), "atme-doc-"));
    const file = join(dir, `document.${ext}`);
    try {
        await writeFile(file, data);
        if (ext === "pdf") {
            const text = await run("pdftotext", [file, "-"], timeoutMs);
            if (visibleChars(text) >= PDF_OCR_MIN_TEXT_CHARS) {
                return done(text, "pdftotext");
            }
            const ocr = await ocrPdfPages(file, dir, options, maxChars, timeoutMs);
            if (ocr && visibleChars(ocr.text) > visibleChars(text)) {
                const result = done(ocr.text, "pdf-ocr");
                return { ...result, pagesProcessed: ocr.pages };
            }
            return done(text, "pdftotext");
        }
        if (ext === "doc") {
            return done(await run("antiword", [file], timeoutMs), "antiword");
        }
        if (ext === "docx") {
            const text = await run("pandoc", [file, "-t", "plain"], timeoutMs);
            if (text)
                return done(text, "pandoc");
            const xml = await run("unzip", ["-p", file, "word/document.xml"], timeoutMs);
            if (!xml)
                return failure("docx", "extract_failed");
            return done(xml
                .replace(/<w:p[^>]*>/g, "\n")
                .replace(/<[^>]+>/g, "")
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/\n{3,}/g, "\n\n")
                .trim(), "docx-xml");
        }
        return failure("none", "unsupported");
    }
    finally {
        await rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}
export async function extractDocumentText(data, mime, name, options) {
    return (await extractDocument(data, mime, name, options)).text;
}
//# sourceMappingURL=document.js.map