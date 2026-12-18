import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";

export const DOCUMENT_STORE_MAX_CHARS = 1_000_000;
const CHUNK_TARGET_CHARS = 1_800;
const CHUNK_OVERLAP_CHARS = 180;

export interface DocumentQuality {
  score: number;
  chars: number;
  headings: number;
  replacementChars: number;
  controlChars: number;
  flags: string[];
}

export interface DocumentOutlineItem {
  id: string;
  title: string;
  level: number;
  chunkIndex: number;
}

export interface DocumentChunk {
  id: string;
  index: number;
  start: number;
  end: number;
  headingPath: string[];
  text: string;
}

export interface DocumentMeta {
  version: 1;
  messageId: string;
  chars: number;
  quality: DocumentQuality;
  outline: DocumentOutlineItem[];
}

export interface StoredDocument {
  messageId: string;
  name?: string;
  path: string;
  chars: number;
  chunkCount: number;
  quality: DocumentQuality;
  outline: DocumentOutlineItem[];
}

export interface DocumentBundle extends StoredDocument {
  text: string;
  chunks: DocumentChunk[];
}

export interface DocumentInspection {
  text: string;
  chunkCount: number;
  quality: DocumentQuality;
  outline: DocumentOutlineItem[];
  chunks: DocumentChunk[];
}

export interface DocumentSelection {
  documents: Array<{
    messageId: string;
    chunkIds: string[];
    reason?: string;
  }>;
}

export interface DocumentSelectCandidate {
  messageId: string;
  name?: string;
  chars: number;
  quality: DocumentQuality;
  outline: DocumentOutlineItem[];
  chunks: Array<{
    id: string;
    headingPath: string[];
    preview: string;
  }>;
}

const UNSAFE = /[/\\:*?"<>|\s]+/g;

function safeName(value: string): string {
  return (value.replace(UNSAFE, "_").trim() || "document").slice(0, 80);
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function headingOf(line: string): { level: number; title: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120) return undefined;
  const markdown = /^(#{1,6})\s+(.+)$/.exec(trimmed);
  if (markdown) return { level: markdown[1]!.length, title: markdown[2]!.trim() };
  const chapter = /^第[一二三四五六七八九十百千万\d]+[章节篇部]\s*.*$/.exec(trimmed);
  if (chapter) return { level: 2, title: trimmed };
  const chinese = /^[一二三四五六七八九十]+、\s*\S/.exec(trimmed);
  if (chinese) return { level: 3, title: trimmed };
  const numbered = /^(\d+(?:\.\d+){0,4})[、.]\s+\S/.exec(trimmed);
  if (numbered && trimmed.length <= 60 && !/[。；;]$/.test(trimmed)) {
    return { level: Math.min(6, numbered[1]!.split(".").length + 1), title: trimmed };
  }
  if (/^#{0,3}\s*Sheet[：:]\s*\S+/i.test(trimmed)) return { level: 3, title: trimmed };
  return undefined;
}

function scoreQuality(text: string, outline: DocumentOutlineItem[]): DocumentQuality {
  const chars = text.length;
  const replacementChars = (text.match(/\uFFFD/g) ?? []).length;
  const controlChars = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) ?? []).length;
  const flags: string[] = [];
  let score = 1;
  if (!text.trim()) {
    flags.push("empty");
    score = 0;
  }
  if (chars > 0 && chars < 200) {
    flags.push("short");
    score -= 0.2;
  }
  if (replacementChars > 0) {
    flags.push("replacement_chars");
    score -= Math.min(0.4, (replacementChars / Math.max(1, chars)) * 20);
  }
  if (controlChars > 0) {
    flags.push("control_chars");
    score -= Math.min(0.3, (controlChars / Math.max(1, chars)) * 20);
  }
  if (chars > 500 && outline.length === 0) {
    flags.push("no_headings");
    score -= 0.1;
  }
  return {
    score: Math.max(0, Math.min(1, Number(score.toFixed(3)))),
    chars,
    headings: outline.length,
    replacementChars,
    controlChars,
    flags,
  };
}

function splitDocument(
  messageId: string,
  input: string,
): { text: string; chunks: DocumentChunk[]; outline: DocumentOutlineItem[]; quality: DocumentQuality } {
  const text = normalizeText(input);
  const lines = text.split("\n");
  const chunks: DocumentChunk[] = [];
  const outline: DocumentOutlineItem[] = [];
  let headingPath: string[] = [];
  let current: string[] = [];
  let currentChars = 0;
  let currentStart = 0;
  let offset = 0;

  const flush = (): void => {
    const value = current.join("\n").trim();
    if (!value) return;
    const index = chunks.length;
    chunks.push({
      id: `c${index + 1}`,
      index,
      start: currentStart,
      end: currentStart + value.length,
      headingPath: [...headingPath],
      text: value,
    });
    current = [];
    currentChars = 0;
  };

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    const heading = headingOf(line);
    if (heading) {
      flush();
      headingPath = headingPath.slice(0, Math.max(0, heading.level - 1));
      headingPath[heading.level - 1] = heading.title;
      headingPath = headingPath.filter((item): item is string => Boolean(item));
      outline.push({
        id: `h${outline.length + 1}`,
        title: heading.title,
        level: heading.level,
        chunkIndex: chunks.length,
      });
    }
    const projected = current.length === 0 ? line.length : currentChars + line.length + 1;
    if (projected > CHUNK_TARGET_CHARS && current.length > 0) {
      const previous = current.join("\n").trim();
      flush();
      currentStart = lineStart;
      const overlap = previous.slice(-CHUNK_OVERLAP_CHARS).trim();
      if (overlap) {
        current.push(overlap);
        currentChars = overlap.length;
      }
    }
    if (current.length === 0) currentStart = lineStart;
    current.push(line);
    currentChars += line.length + (current.length > 1 ? 1 : 0);
  }
  flush();
  if (chunks.length === 0) {
    chunks.push({
      id: "c1",
      index: 0,
      start: 0,
      end: text.length,
      headingPath: [],
      text,
    });
  }
  return {
    text,
    chunks,
    outline,
    quality: scoreQuality(text, outline),
  };
}

export function selectDocumentExcerpt(
  title: string | undefined,
  text: string,
  query: string,
  maxChars: number,
): string {
  if (text.length <= maxChars) return text;
  const parsed = splitDocument("online", text);
  const terms = [...new Set(
    (query.toLowerCase().match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? []),
  )];
  const scored = parsed.chunks.map((chunk) => {
    const haystack = `${chunk.headingPath.join(" ")} ${chunk.text}`.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (!haystack.includes(term)) continue;
      score += chunk.headingPath.some((item) => item.toLowerCase().includes(term)) ? 3 : 1;
    }
    return { chunk, score };
  });
  const hasHits = scored.some((item) => item.score > 0);
  const ordered = [...scored].sort((a, b) => {
    if (hasHits) {
      if (b.score !== a.score) return b.score - a.score;
      return a.chunk.index - b.chunk.index;
    }
    return a.chunk.index - b.chunk.index;
  });
  const selected: DocumentChunk[] = [];
  const outlineBudget = parsed.outline.length > 0 ? Math.min(1200, Math.floor(maxChars * 0.15)) : 0;
  let used = outlineBudget;
  for (const item of ordered) {
    if (selected.length > 0 && used + item.chunk.text.length > maxChars) continue;
    selected.push(item.chunk);
    used += item.chunk.text.length;
    if (used >= maxChars) break;
  }
  if (selected.length === 0) {
    selected.push(parsed.chunks[0]!);
  }
  selected.sort((a, b) => a.index - b.index);
  const outline =
    parsed.outline.length > 0
      ? parsed.outline
          .slice(0, 40)
          .map((item) => `${"  ".repeat(Math.max(0, item.level - 1))}- ${item.title} (chunk ${item.chunkIndex + 1})`)
          .join("\n")
      : "";
  const body: string[] = [];
  let bodyUsed = 0;
  for (const chunk of selected) {
    const heading = chunk.headingPath.length > 0 ? ` ${chunk.headingPath.join(" > ")}` : "";
    const header = `[${chunk.id}${heading}]\n`;
    const remain = Math.max(0, maxChars - bodyUsed - header.length);
    if (remain <= 0) break;
    const value =
      chunk.text.length <= remain
        ? chunk.text
        : `${chunk.text.slice(0, Math.max(0, remain - 20))}\n[本章节已截断]`;
    body.push(`${header}${value}`);
    bodyUsed += header.length + value.length;
  }
  const outlineText = outline ? `${outline}\n\n` : "";
  const suffix = `\n\n[已截断：${title ?? "在线文档"} 原长 ${text.length} 字符，按问题相关性选中 ${selected.length}/${parsed.chunks.length} 段]`;
  return `${outlineText}${body.join("\n\n")}${suffix}`;
}

function metaPathFor(textPath: string): string {
  return textPath.replace(/\.txt$/i, ".meta.json");
}

function chunksPathFor(textPath: string): string {
  return textPath.replace(/\.txt$/i, ".chunks.json");
}

function summaryPathFor(textPath: string): string {
  return textPath.replace(/\.txt$/i, ".summary.json");
}

export class DocumentStore {
  private readonly logger: Logger;

  constructor(
    private readonly dirFor: (chatId: string) => string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "documents" });
  }

  inspect(messageId: string, text: string): DocumentInspection {
    const parsed = splitDocument(messageId, text);
    return {
      text: parsed.text,
      chunkCount: parsed.chunks.length,
      quality: parsed.quality,
      outline: parsed.outline,
      chunks: parsed.chunks,
    };
  }

  async save(
    chatId: string,
    messageId: string,
    name: string | undefined,
    text: string,
  ): Promise<StoredDocument> {
    const dir = this.dirFor(chatId);
    await mkdir(dir, { recursive: true });
    const suffix = `${safeName(messageId)}-${safeName(name ?? "document")}.txt`;
    const path = join(dir, suffix);
    const parsed = splitDocument(messageId, text);
    const meta: DocumentMeta = {
      version: 1,
      messageId,
      chars: parsed.text.length,
      quality: parsed.quality,
      outline: parsed.outline,
    };
    await writeFile(path, parsed.text, "utf8");
    await writeFile(metaPathFor(path), JSON.stringify(meta), "utf8");
    await writeFile(chunksPathFor(path), JSON.stringify(parsed.chunks), "utf8");
    await unlink(summaryPathFor(path)).catch(() => undefined);
    return {
      messageId,
      ...(name ? { name } : {}),
      path,
      chars: parsed.text.length,
      chunkCount: parsed.chunks.length,
      quality: parsed.quality,
      outline: parsed.outline,
    };
  }

  async load(chatId: string, messageId: string): Promise<string | undefined> {
    const path = await this.findTextPath(chatId, messageId);
    if (!path) return undefined;
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      this.logger.debug("failed to load document", {
        chatId,
        messageId,
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }

  async loadBundle(chatId: string, messageId: string, name?: string): Promise<DocumentBundle | undefined> {
    const path = await this.findTextPath(chatId, messageId);
    if (!path) return undefined;
    try {
      const text = await readFile(path, "utf8");
      let quality: DocumentQuality | undefined;
      let outline: DocumentOutlineItem[] | undefined;
      let chunks: DocumentChunk[] | undefined;
      try {
        const meta = JSON.parse(await readFile(metaPathFor(path), "utf8")) as DocumentMeta;
        if (meta?.version === 1 && meta.quality && Array.isArray(meta.outline)) {
          quality = meta.quality;
          outline = meta.outline;
        }
      } catch {
        // Older documents may only have the .txt file; derive metadata on load.
      }
      try {
        const stored = JSON.parse(await readFile(chunksPathFor(path), "utf8")) as DocumentChunk[];
        if (Array.isArray(stored) && stored.length > 0) chunks = stored;
      } catch {
        // Fall back to freshly derived chunks.
      }
      if (!quality || !outline || !chunks) {
        const derived = splitDocument(messageId, text);
        quality = quality ?? derived.quality;
        outline = outline ?? derived.outline;
        chunks = chunks ?? derived.chunks;
      }
      return {
        messageId,
        ...(name ? { name } : {}),
        path,
        chars: text.length,
        chunkCount: chunks.length,
        quality,
        outline,
        text,
        chunks,
      };
    } catch (error) {
      this.logger.debug("failed to load document bundle", {
        chatId,
        messageId,
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }

  async loadSummary(
    chatId: string,
    messageId: string,
    chars: number,
  ): Promise<string | undefined> {
    const path = await this.findTextPath(chatId, messageId);
    if (!path) return undefined;
    try {
      const value = JSON.parse(await readFile(summaryPathFor(path), "utf8")) as {
        chars?: unknown;
        summary?: unknown;
      };
      if (value?.chars !== chars || typeof value?.summary !== "string") return undefined;
      return value.summary.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async saveSummary(
    chatId: string,
    messageId: string,
    chars: number,
    summary: string,
  ): Promise<void> {
    const path = await this.findTextPath(chatId, messageId);
    if (!path) return;
    const value = summary.trim();
    if (!value) return;
    await writeFile(
      summaryPathFor(path),
      JSON.stringify({ version: 1, chars, summary: value, updatedAt: Date.now() }),
      "utf8",
    );
  }

  private async findTextPath(chatId: string, messageId: string): Promise<string | undefined> {
    const dir = this.dirFor(chatId);
    const prefix = `${safeName(messageId)}-`;
    try {
      const entries = await readdir(dir);
      const match = entries.find((entry) => entry.startsWith(prefix) && entry.endsWith(".txt"));
      return match ? join(dir, match) : undefined;
    } catch (error) {
      this.logger.debug("failed to find document", {
        chatId,
        messageId,
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }

  outlineText(bundle: DocumentBundle, maxItems = 40): string {
    if (bundle.outline.length === 0) return "";
    return bundle.outline
      .slice(0, maxItems)
      .map((item) => `${"  ".repeat(Math.max(0, item.level - 1))}- ${item.title} (chunk ${item.chunkIndex + 1})`)
      .join("\n");
  }

  renderChunks(bundle: DocumentBundle, chunkIds: string[] | undefined, maxChars: number): string {
    const selected = chunkIds?.length
      ? bundle.chunks.filter((chunk) => chunkIds.includes(chunk.id))
      : bundle.chunks;
    const parts: string[] = [];
    let used = 0;
    for (const chunk of selected) {
      if (used >= maxChars) break;
      const remain = maxChars - used;
      const text =
        chunk.text.length <= remain
          ? chunk.text
          : `${chunk.text.slice(0, Math.max(0, remain - 20))}\n[本章节已截断]`;
      parts.push(`[${chunk.id}${chunk.headingPath.length > 0 ? ` ${chunk.headingPath.join(" > ")}` : ""}]\n${text}`);
      used += text.length;
    }
    return parts.join("\n\n");
  }

}
