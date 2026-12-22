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

test("migrated session protects original history but clears later scratch turns across restarts", async (t) => {
  const { OpenCodeLlmClient } = await import("../src/core/opencode-llm.js");
  const { SessionStore } = await import("../src/core/session-store.js");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "atme-sdk-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "sessions.json");
  const store = new SessionStore(file);
  store.set("filter:explore:v3:oc_a", "ses_original", "/repo", { kind: "filter", chatId: "oc_a" });
  await store.flush();
  const messages = new Set(["msg_history"]);
  const deleted: string[] = [];
  const fetch = async (input: Request | URL | string) => {
    const req = new Request(input);
    const path = new URL(req.url).pathname;
    if (req.method === "DELETE") {
      const id = path.split("/").at(-1)!;
      deleted.push(id);
      messages.delete(id);
      return Response.json(true);
    }
    if (req.method === "POST") {
      assert.equal(path, "/session/ses_original/message");
      messages.add("msg_scratch");
      return Response.json({ parts: [{ type: "text", text: "ok" }] });
    }
    if (req.method === "PATCH") throw Error("Unexpected rename");
    if (path.endsWith("/message")) return Response.json([...messages].map(id => ({ info: { id } })));
    return Response.json({ id: "ses_original", title: "legacy", directory: "/repo" });
  };
  const bridge = new InjectedOpenCodeBridge(createOpencodeClient({ baseUrl: "http://sdk.invalid", fetch: fetch as typeof globalThis.fetch }));
  for (let i = 0; i < 2; i++) {
    const sessionStore = new SessionStore(file);
    await sessionStore.load();
    await new OpenCodeLlmClient({ sessionStore, persistentSession: true, directory: "/repo", titlePrefix: "atme", bridge,
      model: { providerID: "p", modelID: "m" } }).complete([], undefined, { chatId: "oc_a" });
  }
  assert.deepEqual(deleted, ["msg_scratch"]);
  assert.ok(messages.has("msg_history"));
});

test("promptWithUsage counts cached prompt tokens in the context size", async (t) => {
  const fetch = async (input: string | URL | Request) => {
    const req = new Request(input);
    const path = new URL(req.url).pathname;
    if (path.endsWith("/message")) {
      return Response.json({
        info: { id: "msg_assistant", parentID: "msg_user", sessionID: "ses_test" },
        parts: [
          { type: "text", text: "ok" },
          {
            type: "step-finish",
            tokens: {
              input: 1000,
              output: 50,
              reasoning: 0,
              total: 5700,
              cache: { read: 5000, write: 200 },
            },
          },
        ],
      });
    }
    return Response.json({ id: "ses_test", title: "test", directory: "/repo" });
  };
  t.mock.method(globalThis, "fetch", fetch);
  const bridge = new InjectedOpenCodeBridge(
    createOpencodeClient({ baseUrl: "http://sdk.invalid", fetch: fetch as typeof globalThis.fetch }),
  );
  const result = await bridge.promptWithUsage("ses_test", {
    directory: "/repo",
    title: "test",
    text: "hi",
  });
  assert.equal(result.usage.promptTokens, 1000);
  assert.equal(result.usage.cacheRead, 5000);
  assert.equal(result.usage.cacheWrite, 200);
  assert.equal(result.usage.contextTokens, 6200);
  assert.deepEqual(result.messageIds, ["msg_user", "msg_assistant"]);
});
