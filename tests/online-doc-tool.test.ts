import assert from "node:assert/strict";
import test from "node:test";
import {
  executeOnlineDocToolCall,
  extractFeishuDocUrls,
  isExplicitDocWriteRequest,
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

test("write tool requires explicit owner write wording and known document url", async () => {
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
  assert.equal(isExplicitDocWriteRequest("帮我看看这个表 " + URL), false);
  assert.equal(isExplicitDocWriteRequest("把 B2 改成 x " + URL), true);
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

test("extracts only Feishu doc urls", () => {
  assert.deepEqual(
    extractFeishuDocUrls(`看 ${URL} 和 https://example.com/x 以及 https://x.feishu.cn/wiki/W1`),
    [URL, "https://x.feishu.cn/wiki/W1"],
  );
});
