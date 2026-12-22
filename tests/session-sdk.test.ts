import assert from "node:assert/strict";
import test from "node:test";
import { createOpencodeClient as createLegacy } from "@opencode-ai/sdk";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { HttpOpenCodeBridge, InjectedOpenCodeBridge } from "../src/core/opencode.js";

for (const mode of ["http", "injected", "legacy"] as const) {
  test(`${mode} SDK uses real session IDs, model, directory and checks archive responses`, async (t) => {
    const requests: Request[] = [];
    const baseUrl = "http://sdk.invalid";
    const transport = async (input: string | URL | Request) => {
      const req = new Request(input);
      requests.push(req);
      if (req.method === "PATCH") return Response.json({ message: "failed" }, { status: 400 });
      if (req.url.includes("/summarize")) return Response.json(true);
      if (req.url.endsWith("/context")) return Response.json({ data: [
        { type: "user", text: "hello", id: "msg_1", time: { created: 20 } },
      ] });
      return Response.json({ id: "ses_test", title: "test", directory: "/repo" });
    };
    t.mock.method(globalThis, "fetch", transport);
    const config = { baseUrl, fetch: transport as typeof fetch };
    const bridge = mode === "http" ? new HttpOpenCodeBridge({ baseUrl }) :
      new InjectedOpenCodeBridge(mode === "legacy" ? createLegacy(config) : createOpencodeClient(config));
    await bridge.createSession({ title: "test", directory: "/repo", parentID: "ses_parent" });
    assert.equal((await requests[0]!.json() as { parentID: string }).parentID, "ses_parent");
    await bridge.getSession("ses_test", "/repo");
    assert.equal(new URL(requests[1]!.url).pathname, "/session/ses_test");
    assert.equal((await bridge.readSessionContext("ses_test"))[0]?.text, "hello");
    const model = { providerID: "provider", modelID: "model" };
    await bridge.summarizeSession("ses_test", model, "/repo");
    const req = requests.at(-1)!;
    assert.equal(new URL(req.url).pathname, "/session/ses_test/summarize");
    assert.equal(new URL(req.url).searchParams.get("directory"), "/repo");
    assert.deepEqual(await req.json(), model);
    await assert.rejects(bridge.archiveSession("ses_test", "/repo"), /archiveSession/);
  });
}
