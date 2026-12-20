import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAppendPreviewLines,
  executeOnlineDocToolCall,
  extractFeishuDocUrls,
  parseOnlineDocToolCall,
} from "../src/core/online-doc-tool.js";
import type { PlatformAdapter } from "../src/core/ports.js";

const URL = "https://x.feishu.cn/sheets/Abc123";

test("parses online doc tool call and rejects non-tool text", () => {
  const call = parseOnlineDocToolCall(
    JSON.stringify({ tool: "feishu_sheet", action: "read", url: URL, sheet: "日志", range: "A1:B2" }),
  );
  assert.equal(call?.action, "read");
  assert.equal(call?.range, "A1:B2");
  assert.equal(parseOnlineDocToolCall("正常中文答复"), undefined);
  assert.equal(parseOnlineDocToolCall('{"tool":"other"}'), undefined);
});

test("write tool requires allowWrite and known document url", async () => {
  const writes: number[] = [];
  const platform = {
    async writeOnlineSheet() {
      writes.push(1);
      return { url: URL, sheetId: "s1", range: "s1!B2" };
    },
  } as unknown as PlatformAdapter;
  const call = parseOnlineDocToolCall(
    JSON.stringify({ tool: "feishu_sheet", action: "write", url: URL, sheet: "日志", range: "B2", values: [["x"]] }),
  )!;
  const denied = await executeOnlineDocToolCall(platform, call, {
    allowedUrls: [URL],
    allowWrite: false,
  });
  assert.equal(denied.ok, false);
  assert.equal(writes.length, 0);
  const allowed = await executeOnlineDocToolCall(platform, call, {
    allowedUrls: [URL],
    allowWrite: true,
  });
  assert.equal(allowed.ok, true);
  assert.equal(writes.length, 1);
  const wrongUrl = await executeOnlineDocToolCall(
    platform,
    { ...call, url: "https://x.feishu.cn/sheets/Other" },
    { allowedUrls: [URL], allowWrite: true },
  );
  assert.equal(wrongUrl.ok, false);
  assert.equal(writes.length, 1);
});

test("formula writes require leading equals and read limits overly large ranges", async () => {
  const writes: unknown[][][] = [];
  const platform = {
    async writeOnlineSheet(
      _url: string,
      _sheet: string | undefined,
      _range: string | undefined,
      values: unknown[][],
    ) {
      writes.push(values);
      return { url: URL, sheetId: "s1", range: "s1!B2" };
    },
  } as unknown as PlatformAdapter;
  const badFormula = parseOnlineDocToolCall(
    JSON.stringify({ tool: "feishu_sheet", action: "formula", url: URL, sheet: "日志", range: "B2", formula: "SUM(A1:A2)" }),
  )!;
  const bad = await executeOnlineDocToolCall(platform, badFormula, { allowedUrls: [URL], allowWrite: true });
  assert.equal(bad.ok, false);
  const goodFormula = parseOnlineDocToolCall(
    JSON.stringify({ tool: "feishu_sheet", action: "formula", url: URL, sheet: "日志", range: "B2", formula: "=SUM(A1:A2)" }),
  )!;
  const good = await executeOnlineDocToolCall(platform, goodFormula, { allowedUrls: [URL], allowWrite: true });
  assert.equal(good.ok, true);
  assert.deepEqual(writes[0], [["=SUM(A1:A2)"]]);

  const tooBig = parseOnlineDocToolCall(
    JSON.stringify({ tool: "feishu_sheet", action: "read", url: URL, sheet: "日志", range: "A1:Z900" }),
  )!;
  const rejected = await executeOnlineDocToolCall(
    { readOnlineSheet: async () => assert.fail("should not read") } as unknown as PlatformAdapter,
    tooBig,
    { allowedUrls: [URL], allowWrite: false },
  );
  assert.equal(rejected.ok, false);
  assert.match(rejected.error ?? "", /5000/);
});

test("extracts only Feishu doc urls and strips query/hash", () => {
  assert.deepEqual(
    extractFeishuDocUrls(`看 ${URL} 和 https://example.com/x 以及 https://x.feishu.cn/wiki/W1?from=auth#hash`),
    [URL, "https://x.feishu.cn/wiki/W1"],
  );
});

test("structure auto-selects log sheet and returns headers, samples and last data row", async () => {
  const reads: Array<{ sheet?: string; range?: string }> = [];
  const platform = {
    async inspectOnlineDocument(url: string) {
      return {
        url,
        kind: "sheets" as const,
        token: "T",
        title: "工作日志",
        sheets: [
          { id: "s1", title: "说明", rowCount: 10, columnCount: 2 },
          { id: "s2", title: "工作日志", rowCount: 120, columnCount: 4 },
        ],
      };
    },
    async readOnlineSheet(_url: string, sheet: string | undefined, range: string | undefined) {
      reads.push({ sheet, range });
      if (range?.startsWith("A1:")) {
        return {
          url: _url,
          sheetId: "s2",
          sheetTitle: "工作日志",
          range: "s2!A1:D10",
          values: [
            ["日期", "工作内容", "工时", "备注"],
            ["2026/12/18", "完成 A", "8", ""],
          ],
        };
      }
      return {
        url: _url,
        sheetId: "s2",
        sheetTitle: "工作日志",
        range: "s2!A91:D120",
        values: [
          ["2026/12/17", "完成 B", "8", ""],
          ["2026/12/18", "完成 A", "8", ""],
          [],
        ],
      };
    },
  } as unknown as PlatformAdapter;
  const result = await executeOnlineDocToolCall(
    platform,
    { tool: "feishu_sheet", action: "structure", url: URL },
    { allowedUrls: [URL], allowWrite: false },
  );
  assert.equal(result.ok, true);
  assert.equal(result.sheetId, "s2");
  assert.equal(result.sheetTitle, "工作日志");
  assert.equal(result.headerRow, 1);
  assert.deepEqual(result.headers, ["日期", "工作内容", "工时", "备注"]);
  assert.equal(result.lastDataRow, 92);
  assert.deepEqual(result.samples?.at(-1), ["2026/12/18", "完成 A", "8", ""]);
  assert.ok(reads.every((item) => item.sheet === "s2"));
});

test("append_row maps records by header names and appends in header order", async () => {
  const appends: Array<{ sheet?: string; values?: unknown[][] }> = [];
  const platform = {
    async inspectOnlineDocument(url: string) {
      return {
        url,
        kind: "sheets" as const,
        token: "T",
        title: "工作日志",
        sheets: [{ id: "s2", title: "工作日志", rowCount: 50, columnCount: 4 }],
      };
    },
    async readOnlineSheet(_url: string, _sheet: string | undefined, range: string | undefined) {
      return {
        url: _url,
        sheetId: "s2",
        sheetTitle: "工作日志",
        range,
        values:
          range?.startsWith("A1:")
            ? [["日期", "工作内容", "工时", "备注"], ["2026/12/18", "完成 A", "8", ""]]
            : [["2026/12/18", "完成 A", "8", ""]],
      };
    },
    async appendOnlineSheetRows(_url: string, sheet: string | undefined, values: unknown[][]) {
      appends.push({ sheet, values });
      return { url: _url, sheetId: "s2", updatedRange: "s2!A51:D51" };
    },
  } as unknown as PlatformAdapter;
  const result = await executeOnlineDocToolCall(
    platform,
    {
      tool: "feishu_sheet",
      action: "append_row",
      url: URL,
      records: [{ 工作内容: "完成 C", 日期: "2026/12/19", 工时: 6 }],
    },
    { allowedUrls: [URL], allowWrite: true },
  );
  assert.equal(result.ok, true);
  assert.equal(result.action, "append_row");
  assert.equal(result.updatedRange, "s2!A51:D51");
  assert.deepEqual(appends, [
    { sheet: "s2", values: [["2026/12/19", "完成 C", "6", ""]] },
  ]);
});

test("append_row rejects unknown record columns and requires write permission", async () => {
  const platform = {
    async inspectOnlineDocument(url: string) {
      return {
        url,
        kind: "sheets" as const,
        token: "T",
        title: "工作日志",
        sheets: [{ id: "s2", title: "工作日志", rowCount: 50, columnCount: 4 }],
      };
    },
    async readOnlineSheet(_url: string, _sheet: string | undefined, range: string | undefined) {
      return {
        url: _url,
        sheetId: "s2",
        sheetTitle: "工作日志",
        range,
        values: [["日期", "工作内容"]],
      };
    },
    async appendOnlineSheetRows() {
      assert.fail("should not append");
    },
  } as unknown as PlatformAdapter;
  const denied = await executeOnlineDocToolCall(
    platform,
    {
      tool: "feishu_sheet",
      action: "append_row",
      url: URL,
      records: [{ 日期: "2026/12/19" }],
    },
    { allowedUrls: [URL], allowWrite: false },
  );
  assert.equal(denied.ok, false);
  assert.match(denied.error ?? "", /不允许写操作/);
  const unknown = await executeOnlineDocToolCall(
    platform,
    {
      tool: "feishu_sheet",
      action: "append_row",
      url: URL,
      records: [{ 日期: "2026/12/19", 不存在列: "x" }],
    },
    { allowedUrls: [URL], allowWrite: true },
  );
  assert.equal(unknown.ok, false);
  assert.match(unknown.error ?? "", /表头不存在/);
  assert.match(unknown.error ?? "", /日期、工作内容/);
});

test("structure searches past empty grid rows and never guesses across an unread gap", async () => {
  const rows = [["日期", "事项"], ...Array.from({ length: 99 }, (_, i) => [String(i + 2), "work"])];
  let fail = false;
  const platform = {
    inspectOnlineDocument: async () => ({ kind: "sheets", sheets: [{ id: "s1", title: "log", rowCount: 1000, columnCount: 2 }] }),
    readOnlineSheet: async (_url: string, _id: string, range: string) => {
      const [, start, end] = /^A(\d+):B(\d+)$/.exec(range)!;
      if (fail && Number(start) > 10) return undefined;
      return { values: rows.slice(Number(start) - 1, Number(end)) };
    },
  } as unknown as PlatformAdapter;
  const read = () => executeOnlineDocToolCall(platform, { tool: "feishu_sheet", action: "structure", url: URL }, { allowedUrls: [URL], allowWrite: false });
  const result = await read();
  assert.equal(result.lastDataRow, 100);
  assert.deepEqual(result.samples?.at(-1), ["100", "work"]);
  fail = true;
  assert.equal((await read()).lastDataRow, undefined);
});

test("append_row refuses ambiguous columns instead of writing the first match", async () => {
  let writes = 0;
  const platform = {
    inspectOnlineDocument: async () => ({ kind: "sheets", sheets: [{ id: "s1", title: "log" }] }),
    readOnlineSheet: async () => ({ values: [["开始日期", "结束日期", "内容"]] }),
    appendOnlineSheetRows: async () => { writes++; return { sheetId: "s1" }; },
  } as unknown as PlatformAdapter;
  const result = await executeOnlineDocToolCall(platform, {
    tool: "feishu_sheet", action: "append_row", url: URL, records: [{ 日期: "2026-12-19" }],
  }, { allowedUrls: [URL], allowWrite: true });
  assert.equal(result.ok, false);
  assert.equal(writes, 0);
});


test("buildAppendPreviewLines shows target row and header mapping for append_row", async () => {
  const platform = {
    async inspectOnlineDocument(url: string) {
      return {
        url,
        kind: "sheets" as const,
        token: "T",
        title: "工作日志",
        sheets: [{ id: "s2", title: "工作日志", rowCount: 50, columnCount: 4 }],
      };
    },
    async readOnlineSheet(_url: string, _sheet: string | undefined, range: string | undefined) {
      return {
        url: _url,
        sheetId: "s2",
        sheetTitle: "工作日志",
        range,
        values: range?.startsWith("A1:")
          ? [["日期", "工作内容", "工时", "备注"], ["2026/12/18", "完成 A", "8", ""]]
          : Array.from(
              { length: Math.max(1, (range?.match(/A(\d+):[A-Z]+(\d+)/) ? Number(range.match(/A(\d+):[A-Z]+(\d+)/)![2]) - Number(range.match(/A(\d+):[A-Z]+(\d+)/)![1]) + 1 : 1)) },
              () => ["", "", "", ""],
            ),
      };
    },
  } as unknown as PlatformAdapter;
  const lines = await buildAppendPreviewLines(platform, URL, {
    tool: "feishu_sheet",
    action: "append_row",
    url: URL,
    records: [{ 工作内容: "完成 B", 日期: "2026/12/20" }],
  });
  assert.match(lines.join("\n"), /工作日志!A3:D3/);
  assert.match(lines.join("\n"), /工作内容=完成 B/);
  assert.match(lines.join("\n"), /日期=2026\/12\/20/);
});
