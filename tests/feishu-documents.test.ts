import assert from "node:assert/strict";
import test from "node:test";
import { FeishuDocumentReader } from "../src/adapters/feishu/documents.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

test("spreadsheet reader uses sheet row/column metadata instead of fixed A1:Z300", async () => {
  const requests: Array<{ url: string; params?: Record<string, unknown> }> = [];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        requests.push({ url, ...(input.params ? { params: input.params as Record<string, unknown> } : {}) });
        if (url.includes("/metainfo")) {
          return {
            code: 0,
            data: {
              sheets: [
                { sheet_id: "sheet_a", title: "工作日志", row_count: 1200, column_count: 30 },
                { sheet_id: "sheet_b", title: "第二页", row_count: 5, column_count: 2 },
              ],
            },
          };
        }
        if (url.includes("/values/")) {
          return {
            code: 0,
            data: {
              valueRange: { values: [["日期", "事项"], ["2026/12/19", "新增记录"]] },
            },
          };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const doc = await reader.fetchDocumentText("https://x.feishu.cn/sheets/Abc123");
  assert.ok(doc);
  assert.match(doc?.text ?? "", /新增记录/);
  const valueCalls = requests.filter((item) => item.url.includes("/values/"));
  assert.equal(valueCalls.length, 2);
  assert.match(decodeURIComponent(valueCalls[0]!.url), /sheet_a!A1:AD1200$/);
  assert.match(decodeURIComponent(valueCalls[1]!.url), /sheet_b!A1:B5$/);
});

test("spreadsheet reader caps huge sheets and supports wiki sheet tokens", async () => {
  const requests: string[] = [];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        requests.push(url);
        if (url.includes("/wiki/v2/spaces/get_node")) {
          return { code: 0, data: { node: { obj_type: "sheet", obj_token: "sht_wiki", title: "知识表" } } };
        }
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", row_count: 9000, column_count: 100 }] } };
        }
        if (url.includes("/values/")) {
          return { code: 0, data: { valueRange: { values: [["ok"]] } } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const doc = await reader.fetchDocumentText("https://x.feishu.cn/wiki/WikiToken1");
  assert.equal(doc?.title, "知识表");
  const values = requests.find((url) => url.includes("/values/")) ?? "";
  assert.match(decodeURIComponent(values), /s1!A1:AZ2000$/);
});

test("document read failure returns undefined with warning", async () => {
  const warnings: string[] = [];
  const reader = new FeishuDocumentReader({
    logger: {
      info() {},
      warn(_msg: string, data?: unknown) {
        warnings.push(JSON.stringify(data ?? ""));
      },
      error() {},
      debug() {},
      child() {
        return this;
      },
    } as never,
    client: {
      async request() {
        return { code: 1770002, msg: "no permission" };
      },
    },
  });
  const doc = await reader.fetchDocumentText("https://x.feishu.cn/docx/DocToken1");
  assert.equal(doc, undefined);
  assert.match(warnings.join("\n"), /no permission/);
});

test("inspectDocument returns sheet metadata without reading cell values", async () => {
  const urls: string[] = [];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        urls.push(String(input.url ?? ""));
        if (String(input.url).includes("/metainfo")) {
          return {
            code: 0,
            data: {
              properties: { title: "工作日志" },
              sheets: [
                { sheet_id: "s1", title: "日志", row_count: 800, column_count: 12 },
                { sheet_id: "s2", title: "统计", row_count: 50, column_count: 6 },
              ],
            },
          };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const info = await reader.inspectDocument("https://x.feishu.cn/sheets/Token1");
  assert.equal(info?.title, "工作日志");
  assert.deepEqual(info?.sheets, [
    { id: "s1", title: "日志", rowCount: 800, columnCount: 12 },
    { id: "s2", title: "统计", rowCount: 50, columnCount: 6 },
  ]);
  assert.equal(urls.filter((url) => url.includes("/values/")).length, 0);
});

test("readSheetRange reads by sheet title and normalizes range", async () => {
  const requests: Array<{ url: string; method: string; data?: unknown }> = [];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        requests.push({ url, method: String(input.method), data: input.data });
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s_log", title: "日志", row_count: 100, column_count: 5 }] } };
        }
        if (url.includes("/values/")) {
          return { code: 0, data: { valueRange: { values: [["日期", "事项"], ["12/19", "测试"]] } } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const result = await reader.readSheetRange("https://x.feishu.cn/sheets/Token2", "日志", "A1:B2");
  assert.equal(result?.sheetId, "s_log");
  assert.equal(result?.range, "s_log!A1:B2");
  assert.deepEqual(result?.values, [["日期", "事项"], ["12/19", "测试"]]);
  assert.match(decodeURIComponent(requests.find((r) => r.url.includes("/values/"))?.url ?? ""), /s_log!A1:B2$/);
});

test("writeSheetRange and appendSheetRows write explicit verified ranges with backups", async () => {
  const requests: Array<{ url: string; method: string; data?: any }> = [];
  const sheet: unknown[][] = Array.from({ length: 100 }, (_, index) => {
    if (index === 0) return ["日期", "事项", "", "", ""];
    if (index === 1) return ["2026/12/18", "旧记录", "", "", ""];
    return [null, null, null, null, null];
  });
  const reader = new FeishuDocumentReader({
    logger,
    backupDir: "/tmp/opencode/feishu-doc-backup-test",
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        requests.push({ url, method: String(input.method), data: input.data });
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s_log", title: "日志", row_count: 100, column_count: 5 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          const range = full.match(/!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
          if (!range) return { code: 0, data: { valueRange: { values: [] } } };
          const startCol = range[1]!.charCodeAt(0) - 64;
          const startRow = Number(range[2]);
          const endCol = (range[3] ?? range[1]!).charCodeAt(0) - 64;
          const endRow = Number(range[4] ?? range[2]);
          const out: unknown[][] = [];
          for (let r = startRow; r <= endRow; r += 1) {
            const row = sheet[r - 1] ?? [];
            out.push(Array.from({ length: endCol - startCol + 1 }, (_, i) => row[startCol - 1 + i] ?? ""));
          }
          return { code: 0, data: { valueRange: { values: out } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          const parsed = data.valueRange.range.match(/!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
          if (parsed) {
            const startCol = parsed[1]!.charCodeAt(0) - 64;
            const startRow = Number(parsed[2]);
            data.valueRange.values.forEach((values, index) => {
              const target = (sheet[startRow - 1 + index] ??= []);
              values.forEach((cell, c) => { target[startCol - 1 + c] = cell; });
            });
          }
          return { code: 0, data: { updatedCells: data.valueRange.values.flat().length } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const written = await reader.writeSheetRange(
    "https://x.feishu.cn/sheets/Token3",
    "1",
    "B2:C3",
    [[1, 2], [3, "=SUM(A1:A2)"]],
  );
  assert.equal(written?.sheetId, "s_log");
  assert.equal(written?.range, "s_log!B2:C3");
  assert.equal(written?.updatedCells, 4);
  assert.ok(written?.backupPath);
  const put = requests.find((item) => item.method === "PUT");
  assert.match(String(put?.url), /\/open-apis\/sheets\/v2\/spreadsheets\/Token3\/values$/);
  assert.deepEqual(put?.data, {
    valueRange: {
      range: "s_log!B2:C3",
      values: [[1, 2], [3, "=SUM(A1:A2)"]],
    },
  });

  const appended = await reader.appendSheetRows(
    "https://x.feishu.cn/sheets/Token3",
    "日志",
    [["12/19", "新增"]],
  );
  assert.equal(appended?.updatedRange, "s_log!A4:B4");
  assert.ok(appended?.backupPath);
  const appendPut = requests
    .filter((item) => item.method === "PUT")
    .find((item) => (item.data as any)?.valueRange?.range === "s_log!A4:B4");
  assert.ok(appendPut);
  assert.deepEqual(appendPut?.data, {
    valueRange: {
      range: "s_log!A4:B4",
      values: [["12/19", "新增"]],
    },
  });
  assert.equal(requests.some((item) => item.url.includes("/values_append")), false);
});

test("appendSheetRows refuses a non-empty target row", async () => {
  const sheet: unknown[][] = [
    ["日期", "事项", "", "", ""],
    ["2026/12/18", "旧记录", "", "", ""],
    ["2026/12/19", "已有记录", "", "", ""],
  ];
  const writes: Array<{ range: string; values: unknown[][] }> = [];
  const reader = new FeishuDocumentReader({
    logger,
    backupDir: "/tmp/opencode/feishu-doc-backup-test",
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s_log", title: "日志", row_count: 50, column_count: 5 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          const rows = full.match(/!(?:[A-Z]+)(\d+):(?:[A-Z]+)(\d+)$/);
          if (!rows) return { code: 0, data: { valueRange: { values: [] } } };
          const start = Number(rows[1]);
          const end = Number(rows[2]);
          const values: unknown[][] = [];
          for (let row = start; row <= end; row += 1) {
            const found = sheet[row - 1];
            values.push(found ? [...found] : []);
          }
          return { code: 0, data: { valueRange: { values } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          writes.push(data.valueRange);
          const row = data.valueRange.range.match(/!A(\d+):/);
          if (row) {
            const start = Number(row[1]) - 1;
            data.valueRange.values.forEach((values, index) => {
              sheet[start + index] = [...values];
            });
          }
          return { code: 0, data: { updatedCells: data.valueRange.values.flat().length } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const url = "https://x.feishu.cn/sheets/Token4";
  const appended = await reader.appendSheetRows(url, "日志", [["2026/12/20", "新增"]]);
  assert.equal(appended?.updatedRange, "s_log!A4:B4");
  assert.equal(writes.length, 1);
  const client = (reader as any).options.client;
  const originalRequest = client.request.bind(client);
  client.request = async (input: Record<string, unknown>) => {
    const urlValue = String(input.url ?? "");
    if (
      input.method === "GET" &&
      urlValue.includes("/values/") &&
      decodeURIComponent(urlValue).includes("!A5:B5")
    ) {
      return { code: 0, data: { valueRange: { values: [["并发写入", "冲突"]] } } };
    }
    return originalRequest(input);
  };
  const refused = await reader.appendSheetRows(url, "日志", [["2026/12/20", "新增2"]]);
  assert.equal(refused, undefined);
  assert.equal(writes.length, 1);
});

test("a qualified range cannot select a different sheet than the resolved target", async () => {
  const values: Record<string, unknown[][]> = {};
  const reader = new FeishuDocumentReader({
    logger,
    client: { async request(input: Record<string, unknown>) {
      const url = String(input.url ?? "");
      if (url.includes("/metainfo")) {
        return { code: 0, data: { sheets: [{ sheet_id: "a", title: "Team" }, { sheet_id: "b", title: "Personal" }] } };
      }
      if (input.method === "GET" && url.includes("/values/")) {
        const full = decodeURIComponent(url.split("/values/")[1] ?? "");
        return { code: 0, data: { valueRange: { values: values[full] ?? [] } } };
      }
      if (input.method === "PUT") {
        const data = input.data as { valueRange: { range: string; values: unknown[][] } };
        writes.push(data);
        values[data.valueRange.range] = data.valueRange.values;
        return { code: 0, data: { updatedCells: 1 } };
      }
      return { code: 0, data: {} };
    } },
  });
  const writes: unknown[] = [];
  const url = "https://x.feishu.cn/sheets/demo";
  assert.equal(await reader.writeSheetRange(url, "Personal", "a!B4", [[1]]), undefined);
  assert.equal(writes.length, 0);
  assert.equal((await reader.writeSheetRange(url, "Personal", "b!B4", [[1]]))?.range, "b!B4");
  assert.equal(writes.length, 1);
});


test("writeSheetRange refuses any merge overlap", async () => {
  const puts: Array<{ range: string; values: unknown[][] }> = [];
  const sheetValues: unknown[][] = [
    ["h1", "h2", "h3"],
    ["a", "b", "c"],
    ["d", "e", "f"],
  ];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return {
            code: 0,
            data: {
              sheets: [
                {
                  sheet_id: "s1",
                  title: "日志",
                  row_count: 20,
                  column_count: 3,
                  merges: [{ startRowIndex: 1, startColumnIndex: 1, rowCount: 2, columnCount: 1 }],
                },
              ],
            },
          };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          const rows = full.match(/!([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
          if (!rows) return { code: 0, data: { valueRange: { values: [] } } };
          const startCol = rows[1]!.charCodeAt(0) - 64;
          const start = Number(rows[2]);
          const endCol = rows[3]!.charCodeAt(0) - 64;
          const end = Number(rows[4]);
          const out: unknown[][] = [];
          for (let r = start; r <= end; r += 1) {
            const row = sheetValues[r - 1] ?? [];
            out.push(Array.from({ length: endCol - startCol + 1 }, (_, i) => row[startCol - 1 + i] ?? ""));
          }
          return { code: 0, data: { valueRange: { values: out } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          puts.push(data.valueRange);
          const parsed = data.valueRange.range.match(/!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
          if (parsed) {
            const startCol = parsed[1]!.charCodeAt(0) - 64;
            const startRow = Number(parsed[2]);
            data.valueRange.values.forEach((row, r) => {
              const target = (sheetValues[startRow - 1 + r] ??= []);
              row.forEach((cell, c) => { target[startCol - 1 + c] = cell; });
            });
          }
          return { code: 0, data: { updatedCells: data.valueRange.values.flat().length } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const url = "https://x.feishu.cn/sheets/Merge";
  const partial = await reader.writeSheetRange(url, "日志", "B3", [["x"]]);
  assert.equal(partial, undefined);
  assert.equal(puts.length, 0);
  const covered = await reader.writeSheetRange(url, "日志", "B2:B3", [["y"], ["z"]]);
  assert.equal(covered, undefined);
  assert.equal(puts.length, 0);
});

test("writeSheetRange validates dimensions and aborts when previous value read fails", async () => {
  let puts = 0;
  let failRead = false;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          if (failRead) return { code: 1770002, msg: "no permission" };
          return { code: 0, data: { valueRange: { values: [["old"]] } } };
        }
        if (input.method === "PUT") {
          puts += 1;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const url = "https://x.feishu.cn/sheets/Val";
  assert.equal(await reader.writeSheetRange(url, "日志", "A2:B2", [["only-one"]]), undefined);
  assert.equal(puts, 0);
  failRead = true;
  assert.equal(await reader.writeSheetRange(url, "日志", "A2", [["new"]]), undefined);
  assert.equal(puts, 0);
});

test("writeSheetRange reports conflict without overwriting when read-back differs", async () => {
  const puts: Array<{ range: string; values: unknown[][] }> = [];
  let mutated = false;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          if (full.endsWith("!A2")) {
            return { code: 0, data: { valueRange: { values: mutated ? [["wrong"]] : [["old"]] } } };
          }
          return { code: 0, data: { valueRange: { values: [["old", "b", "c"]] } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          puts.push(data.valueRange);
          if (puts.length === 1) mutated = true;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const result = await reader.writeSheetRange("https://x.feishu.cn/sheets/Verify", "日志", "A2", [["new"]]);
  assert.equal(result?.verification, "conflict");
  assert.equal(puts.length, 1);
});

test("writeSheetRange reports unknown without overwriting when read-back fails", async () => {
  const puts: Array<{ range: string; values: unknown[][] }> = [];
  let failRead = false;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          if (failRead) return { code: 1770002, msg: "read failed" };
          return { code: 0, data: { valueRange: { values: [["old"]] } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          puts.push(data.valueRange);
          failRead = true;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const result = await reader.writeSheetRange("https://x.feishu.cn/sheets/Verify", "日志", "A2", [["new"]]);
  assert.equal(result?.verification, "unknown");
  assert.equal(puts.length, 1);
});

test("writeSheetRange aborts when the formula read fails", async () => {
  let puts = 0;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const params = (input.params ?? {}) as Record<string, unknown>;
          if (params.valueRenderOption === "Formula") return { code: 1770002, msg: "formula failed" };
          return { code: 0, data: { valueRange: { values: [["old"]] } } };
        }
        if (input.method === "PUT") {
          puts += 1;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  assert.equal(await reader.writeSheetRange("https://x.feishu.cn/sheets/Verify", "日志", "A2", [["new"]]), undefined);
  assert.equal(puts, 0);
});

test("appendSheetRows refuses to write when the last data row cannot be determined", async () => {
  let puts = 0;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 1000, column_count: 2 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          if (full.includes("!A1:")) {
            return { code: 0, data: { valueRange: { values: [["日期", "事项"], ["2026/12/18", "旧记录"]] } } };
          }
          return { code: 1770002, msg: "read failed" };
        }
        if (input.method === "PUT") {
          puts += 1;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  assert.equal(
    await reader.appendSheetRows("https://x.feishu.cn/sheets/UnknownRow", "日志", [["2026/12/20", "新增"]]),
    undefined,
  );
  assert.equal(puts, 0);
});

test("buildSheetDiffLines shows old to new cell changes", async () => {
  const { buildSheetDiffLines } = await import("../src/core/online-doc-tool.js");
  const lines = buildSheetDiffLines("B2:C2", [["新", "同"]], [["旧", "同"]]);
  assert.deepEqual(lines, ["B2: 旧 → 新"]);
  const created = buildSheetDiffLines("A3:B3", [["x", ""]], [[], []]);
  assert.deepEqual(created, ["A3: （空） → x"]);
});


test("writeSheetRange preserves and verifies formula cells", async () => {
  const puts: Array<{ range: string; values: unknown[][] }> = [];
  const reader = new FeishuDocumentReader({
    logger,
    backupDir: "/tmp/opencode/feishu-doc-formula-test",
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          const params = (input.params ?? {}) as Record<string, unknown>;
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          if (params.valueRenderOption === "Formula") {
            return { code: 0, data: { valueRange: { values: [[full.endsWith("!B2") ? "=SUM(A1:A2)" : "old"]] } } };
          }
          return { code: 0, data: { valueRange: { values: [[full.endsWith("!B2") ? 3 : "old"]] } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          puts.push(data.valueRange);
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const result = await reader.writeSheetRange(
    "https://x.feishu.cn/sheets/Formula1",
    "日志",
    "B2",
    [["=SUM(A1:A2)"]],
  );
  assert.equal(result?.range, "s1!B2");
  assert.equal(puts.length, 1);
});

test("writeSheetRange aborts when backup cannot be saved", async () => {
  let puts = 0;
  const reader = new FeishuDocumentReader({
    logger,
    backupDir: "/dev/null/atme-backup",
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 3 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          return { code: 0, data: { valueRange: { values: [["old"]] } } };
        }
        if (input.method === "PUT") {
          puts += 1;
          return { code: 0, data: { updatedCells: 1 } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const result = await reader.writeSheetRange("https://x.feishu.cn/sheets/BackupFail", "日志", "A2", [["new"]]);
  assert.equal(result, undefined);
  assert.equal(puts, 0);
});

test("concurrent appends to the same sheet are serialized", async () => {
  const sheet: unknown[][] = [["日期", "事项"], ["2026/12/18", "旧记录"]];
  let inFlight = 0;
  let maxInFlight = 0;
  let index = 0;
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s1", title: "日志", row_count: 20, column_count: 2 }] } };
        }
        if (input.method === "GET" && url.includes("/values/")) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          const full = decodeURIComponent(url.split("/values/")[1] ?? "");
          const match = full.match(/!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
          if (!match) return { code: 0, data: { valueRange: { values: [] } } };
          const startRow = Number(match[2]);
          const endRow = Number(match[4] ?? match[2]);
          const out: unknown[][] = [];
          for (let r = startRow; r <= endRow; r += 1) out.push([...(sheet[r - 1] ?? ["", ""])]);
          return { code: 0, data: { valueRange: { values: out } } };
        }
        if (input.method === "PUT") {
          const data = input.data as { valueRange: { range: string; values: unknown[][] } };
          const parsed = data.valueRange.range.match(/!A(\d+)(?::[A-Z]+\d+)?$/);
          if (parsed) {
            const start = Number(parsed[1]) - 1;
            data.valueRange.values.forEach((values, i) => { sheet[start + i] = [...values]; });
          }
          return { code: 0, data: { updatedCells: data.valueRange.values.flat().length } };
        }
        return { code: 0, data: {} };
      },
    },
  });
  const url = "https://x.feishu.cn/sheets/Lock";
  const results = await Promise.all([
    reader.appendSheetRows(url, "日志", [[`a${++index}`, "one"]]),
    reader.appendSheetRows(url, "日志", [[`b${++index}`, "two"]]),
  ]);
  assert.ok(results[0]);
  assert.ok(results[1]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(sheet.slice(2), [["a1", "one"], ["b2", "two"]]);
});

test("write preview retains formulas and rechecks the approved snapshot inside the write lock", async () => {
  let puts = 0;
  let formula = "=1+1";
  const reader = new FeishuDocumentReader({ logger, client: {async request(req: Record<string, unknown>) {
    if (String(req.url).endsWith("/metainfo")) return {code: 0, data: {sheets: [{ sheet_id: "s1", title: "tab", column_count: 2, row_count: 10 }]}};
    if (req.method === "PUT") { puts++; return {code: 0, data: {}}; }
    const mode = (req.params as Record<string, string>).valueRenderOption;
    return {code: 0, data: {valueRange: {values: [[mode === "Formula" ? formula : 2]]}}};
  }}});
  const url = "https://x.feishu.cn/sheets/Doc";
  const preview = await reader.readSheetRange(url, "s1", "A2", true);
  assert.deepEqual(preview?.values, [["=1+1"]]);
  formula = "=4/2";
  const result = await reader.writeSheetRange(url, "s1", "A2", [["new"]], preview);
  assert.equal(result?.verification, "not_written");
  assert.equal(puts, 0);
});

test("a lost PUT response is unknown and must not release the reservation", async () => {
  let puts = 0;
  const reader = new FeishuDocumentReader({
    logger,
    client: { async request(input: Record<string, unknown>) {
      if (String(input.url).endsWith("/metainfo")) {
        return { code: 0, data: { sheets: [{ sheet_id: "s1", row_count: 10, column_count: 2 }] } };
      }
      if (input.method === "PUT") {
        puts++;
        throw new Error("reply lost");
      }
      return { code: 0, data: { valueRange: { values: [["old"]] } } };
    } },
  });
  const result = await reader.writeSheetRange("https://x.feishu.cn/sheets/Doc", "s1", "A2", [["new"]]);
  assert.equal(puts, 1);
  assert.equal(result?.verification, "unknown");
});
