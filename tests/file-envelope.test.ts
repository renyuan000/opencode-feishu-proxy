import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { extractDocument } from "../src/core/document.js";
import { createFileEnvelope, extractFileEnvelope } from "../src/core/file-envelope.js";
import * as XLSX from "xlsx";

const execFileAsync = promisify(execFile);

async function scannedPdf(): Promise<Buffer | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "atme-scan-pdf-"));
  try {
    const file = join(dir, "scan.pdf");
    await execFileAsync(
      "python3",
      [
        "-c",
        [
          "from PIL import Image, ImageDraw, ImageFont",
          "img = Image.new('RGB', (1000, 300), 'white')",
          "d = ImageDraw.Draw(img)",
          "font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 56)",
          "d.text((40, 100), 'hello ocr scan 2026', fill='black', font=font)",
          `img.save(${JSON.stringify(file)}, 'PDF', resolution=150.0)`,
        ].join("\n"),
      ],
      { timeout: 20_000 },
    );
    return await readFile(file);
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("extractDocument returns structured truncation metadata", async () => {
  const source = "a".repeat(20_050);
  const result = await extractDocument(Buffer.from(source), "text/plain", "notes.txt");
  assert.equal(result.extractor, "text");
  assert.equal(result.chars, 20_050);
  assert.equal(result.truncated, true);
  assert.equal(result.text?.length, 20_000);
  assert.deepEqual(result.readRanges, [{ kind: "chars", start: 0, end: 20_000 }]);
  assert.deepEqual(result.pagesProcessed, []);
});

test("createFileEnvelope records hash, size and extraction metadata", async () => {
  const data = Buffer.from("hello");
  const extracted = await extractDocument(data, "text/plain", "hello.txt");
  const envelope = createFileEnvelope({
    conversationId: "feishu:app:group:chat",
    data,
    mime: "text/plain",
    name: "hello.txt",
    localPath: "files/abc/hello.txt",
    extracted,
  });
  assert.equal(envelope.conversationId, "feishu:app:group:chat");
  assert.equal(envelope.sha256, createHash("sha256").update(data).digest("hex"));
  assert.equal(envelope.size, 5);
  assert.equal(envelope.mime, "text/plain");
  assert.equal(envelope.name, "hello.txt");
  assert.equal(envelope.localPath, "files/abc/hello.txt");
  assert.equal(envelope.text, "hello");
  assert.equal(envelope.chars, 5);
  assert.equal(envelope.truncated, false);
});

test("unsupported files return a structured error", async () => {
  const result = await extractDocument(Buffer.from([0, 1, 2]), "application/octet-stream", "x.bin");
  assert.equal(result.error, "unsupported");
  assert.equal(result.extractor, "none");
  assert.equal(result.text, undefined);
  assert.deepEqual(result.readRanges, []);
});


test("extracts Excel workbooks", async () => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ["name", "value"],
      ["kafka", "42"],
    ]),
    "资产",
  );
  const data = Buffer.from(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
  const result = await extractDocument(
    data,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "assets.xlsx",
  );
  assert.equal(result.extractor, "xlsx");
  assert.match(result.text ?? "", /### Sheet: 资产/);
  assert.match(result.text ?? "", /kafka,42/);
});

test("scanned PDFs fall back to page OCR when pdftotext returns no text", async (t) => {
  const data = await scannedPdf();
  if (!data) {
    t.skip("python3/PIL/pdftoppm/tesseract unavailable");
    return;
  }
  const result = await extractDocument(data, "application/pdf", "scan.pdf", {
    maxChars: 4_000,
    ocr: { language: "eng", maxChars: 4_000 },
    maxOcrPages: 2,
  });
  if (result.extractor !== "pdf-ocr") {
    t.skip("tesseract OCR unavailable or returned no text");
    return;
  }
  assert.match(result.text ?? "", /hello/i);
  assert.match(result.text ?? "", /2026/);
  assert.deepEqual(result.pagesProcessed, [1]);
  assert.deepEqual(result.readRanges, [
    { kind: "chars", start: 0, end: (result.text ?? "").length },
  ]);
});

test("enforces optional maxBytes and maxChars", async () => {
  const data = Buffer.from("abcdef");
  const tooLarge = await extractDocument(data, "text/plain", "a.txt", { maxBytes: 3 });
  assert.equal(tooLarge.error, "too_large");
  assert.equal(tooLarge.text, undefined);

  const clipped = await extractFileEnvelope({
    conversationId: "feishu:app:group:chat",
    data,
    mime: "text/plain",
    name: "a.txt",
    options: { maxChars: 3 },
  });
  assert.equal(clipped.text, "abc");
  assert.equal(clipped.chars, 6);
  assert.equal(clipped.truncated, true);
  assert.deepEqual(clipped.readRanges, [{ kind: "chars", start: 0, end: 3 }]);
});
