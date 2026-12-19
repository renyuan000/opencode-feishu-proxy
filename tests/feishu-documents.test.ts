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

test("writeSheetRange and appendSheetRows call expected Feishu sheet endpoints", async () => {
  const requests: Array<{ url: string; method: string; data?: any }> = [];
  const reader = new FeishuDocumentReader({
    logger,
    client: {
      async request(input: Record<string, unknown>) {
        const url = String(input.url ?? "");
        requests.push({ url, method: String(input.method), data: input.data });
        if (url.includes("/metainfo")) {
          return { code: 0, data: { sheets: [{ sheet_id: "s_log", title: "日志", row_count: 100, column_count: 5 }] } };
        }
        if (input.method === "PUT") {
          return { code: 0, data: { updatedCells: 2 } };
        }
        if (url.includes("/values_append")) {
          return { code: 0, data: { tableRange: "s_log!A100:B100" } };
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
  assert.equal(written?.updatedCells, 2);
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
  assert.equal(appended?.updatedRange, "s_log!A100:B100");
  const post = requests.find((item) => item.method === "POST");
  assert.match(String(post?.url), /\/open-apis\/sheets\/v2\/spreadsheets\/Token3\/values_append$/);
  assert.deepEqual(post?.data, {
    valueRange: {
      range: "s_log!A1:B1",
      values: [["12/19", "新增"]],
    },
  });
});

test("a qualified range cannot select a different sheet than the resolved target", async () => {
  const reader = new FeishuDocumentReader({
    logger,
    client: { async request(input: Record<string, unknown>) {
      if (input.method === "PUT") writes.push(input.data);
      return { code: 0, data: { sheets: [{ sheet_id: "a", title: "Team" }, { sheet_id: "b", title: "Personal" }] } };
    } },
  });
  const writes: unknown[] = [];
  const url = "https://x.feishu.cn/sheets/demo";
  assert.equal(await reader.writeSheetRange(url, "Personal", "a!B4", [[1]]), undefined);
  assert.equal(writes.length, 0);
  assert.equal((await reader.writeSheetRange(url, "Personal", "b!B4", [[1]]))?.range, "b!B4");
  assert.equal(writes.length, 1);
});
