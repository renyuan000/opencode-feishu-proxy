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
