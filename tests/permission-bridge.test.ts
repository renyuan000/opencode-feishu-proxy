import assert from "node:assert/strict";
import test from "node:test";
import { parseExplicitPermissionReply, parsePermissionReply, PermissionBridge, requiresExplicitPermissionApproval } from "../src/core/permission-bridge.js";
import type { OpenCodeBridge } from "../src/core/opencode.js";
import type { PermissionView } from "../src/core/types.js";

test("permission bridge does not render the same pending request twice", async () => {
  const cards: PermissionView[] = [];
  let releaseStream: (() => void) | undefined;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const bridge = {
    getClient: () => ({
      permission: {
        list: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { data: [{ id: "perm_1", permission: "bash", patterns: ["*"], sessionID: "ses_1" }] };
        },
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            await streamReady;
            yield {
              type: "permission.asked",
              data: { id: "perm_1", permission: "bash", patterns: ["*"], sessionID: "ses_1" },
            };
            await new Promise(() => {});
          })(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {}, child() { return this; } } as never,
  });
  await permissionBridge.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseStream?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
  permissionBridge.stop();
  assert.equal(cards.length, 1);
});

test("permission request times out and is auto-rejected with owner notice", async () => {
  const cards: PermissionView[] = [];
  const replies: Array<{ requestID: string; reply: string }> = [];
  const notices: string[] = [];
  let releaseStream: (() => void) | undefined;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const bridge = {
    getClient: () => ({
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; reply: string }) => {
          replies.push(input);
          return { data: true };
        },
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            await streamReady;
            yield {
              type: "permission.asked",
              data: { id: "perm_timeout", permission: "external_directory", patterns: ["/repo/*"], sessionID: "ses_1" },
            };
            await new Promise(() => {});
          })(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    permissionTimeoutMs: 20,
    sendToOwner: async (text) => {
      notices.push(text);
      return true;
    },
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await permissionBridge.start();
  releaseStream?.();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(cards.length, 1);
  assert.deepEqual(replies, [{ requestID: "perm_timeout", reply: "reject" }]);
  assert.equal(permissionBridge.pendingCount(), 0);
  assert.match(notices.join("\n"), /权限请求超时，已自动拒绝/);
  permissionBridge.stop();
});

test("permission bridge reads SSE properties payload and v2 action/resources fields", async () => {
  const cards: PermissionView[] = [];
  const replies: Array<{ requestID: string; reply: string }> = [];
  let releaseStream: (() => void) | undefined;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const bridge = {
    getClient: () => ({
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: { requestID: string; reply: string }) => {
          replies.push(input);
          return { data: true };
        },
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            await streamReady;
            yield {
              id: "evt_1",
              type: "permission.asked",
              properties: {
                id: "per_legacy",
                sessionID: "ses_legacy",
                permission: "external_directory",
                patterns: ["/home/renyuan/opencode-atme-proxy.git/*"],
                metadata: { path: "/home/renyuan/opencode-atme-proxy.git" },
              },
            };
            yield {
              id: "evt_2",
              type: "permission.v2.asked",
              properties: {
                id: "per_v2",
                sessionID: "ses_v2",
                action: "bash",
                resources: ["git status"],
              },
            };
            yield {
              id: "evt_3",
              type: "permission.replied",
              properties: { sessionID: "ses_legacy", requestID: "per_legacy", reply: "reject" },
            };
            await new Promise(() => {});
          })(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await permissionBridge.start();
  releaseStream?.();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(cards.length, 2);
  assert.equal(cards[0]?.requestId, "per_legacy");
  assert.equal(cards[0]?.permission, "external_directory");
  assert.deepEqual(cards[0]?.patterns, ["/home/renyuan/opencode-atme-proxy.git/*"]);
  assert.equal(cards[1]?.requestId, "per_v2");
  assert.equal(cards[1]?.permission, "bash");
  assert.deepEqual(cards[1]?.patterns, ["git status"]);
  // External permission.replied clears the pending request.
  assert.equal(permissionBridge.pendingCount(), 1);
  const reply = await permissionBridge.reply("per_v2", "once");
  assert.match(reply, /已允许/);
  assert.deepEqual(replies, [{ requestID: "per_v2", reply: "once" }]);
  assert.equal(permissionBridge.pendingCount(), 0);
  permissionBridge.stop();
});

test("permission reconcile recovers missed request and prunes externally resolved one", async () => {
  const cards: PermissionView[] = [];
  let items: any[] = [
    { id: "perm_missed", permission: "external_directory", patterns: ["/repo/*"], sessionID: "ses_1" },
  ];
  const bridge = {
    getClient: () => ({
      permission: {
        list: async () => ({ data: items }),
        reply: async () => ({ data: true }),
      },
      event: {
        subscribe: async () => ({
          stream: (async function* () {})(),
        }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await permissionBridge.reconcilePending();
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.requestId, "perm_missed");
  assert.equal(permissionBridge.pendingCount(), 1);
  const request = (permissionBridge as any).pending.get("perm_missed");
  request.createdAt = Date.now() - 20_000;
  items = [];
  await permissionBridge.reconcilePending();
  assert.equal(permissionBridge.pendingCount(), 0);
  permissionBridge.stop();
});

test("permission bridge ignores requests from unknown sessions", async () => {
  const cards: PermissionView[] = [];
  const bridge = {
    getClient: () => ({
      permission: {
        list: async () => ({ data: [] }),
        reply: async () => ({ data: true }),
      },
      event: {
        subscribe: async () => ({ stream: (async function* () {})() }),
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    isKnownSession: (id) => id === "ses_known",
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await (permissionBridge as any).handleRequest({
    type: "permission.asked",
    properties: {
      id: "perm_unknown",
      sessionID: "ses_other",
      permission: "bash",
      patterns: ["*"],
    },
  });
  assert.equal(cards.length, 0);
  assert.equal(permissionBridge.pendingCount(), 0);
  permissionBridge.stop();
});

test("permission bridge consumes global events and replies in the event directory", async () => {
  const cards: PermissionView[] = [];
  const replies: Array<Record<string, unknown>> = [];
  let releaseStream: (() => void) | undefined;
  const streamReady = new Promise<void>((resolve) => {
    releaseStream = resolve;
  });
  const bridge = {
    getClient: () => ({
      global: {
        event: async () => ({
          stream: (async function* () {
            yield {
              directory: "/mnt/d/Work/source/demo.git",
              project: "p1",
              payload: {
                type: "permission.asked",
                properties: {
                  id: "per_global",
                  sessionID: "ses_other_dir",
                  permission: "external_directory",
                  patterns: ["/home/renyuan/opencode-atme-proxy.git/*"],
                },
              },
            };
            await streamReady;
          })(),
        }),
      },
      permission: {
        list: async () => ({ data: [] }),
        reply: async (input: Record<string, unknown>) => {
          replies.push(input);
          return { data: true };
        },
      },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    isKnownSession: (id) => id === "ses_other_dir",
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await permissionBridge.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseStream?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.requestId, "per_global");
  const reply = await permissionBridge.reply("per_global", "once");
  assert.match(reply, /已允许/);
  assert.deepEqual(replies, [
    { requestID: "per_global", reply: "once", directory: "/mnt/d/Work/source/demo.git" },
  ]);
  permissionBridge.stop();
});

test("permission reconcile queries each known session directory", async () => {
  const cards: PermissionView[] = [];
  const listed: unknown[] = [];
  const bridge = {
    getClient: () => ({
      permission: {
        list: async (input: unknown) => {
          listed.push(input);
          if (JSON.stringify(input).includes("dir-b")) {
            return {
              data: [
                {
                  id: "perm_b",
                  permission: "external_directory",
                  patterns: ["/repo/*"],
                  sessionID: "ses_b",
                },
              ],
            };
          }
          return { data: [] };
        },
        reply: async () => ({ data: true }),
      },
      event: { subscribe: async () => ({ stream: (async function* () {})() }) },
    }),
  } as unknown as OpenCodeBridge;
  const permissionBridge = new PermissionBridge({
    bridge,
    knownDirectories: () => ["dir-a", "dir-b"],
    sendToOwner: async () => true,
    sendPermissionCard: async (view) => {
      cards.push(view);
      return true;
    },
    logger: { info() {}, warn() {}, debug() {}, error() {}, child() { return this; } } as never,
  });
  await permissionBridge.reconcilePending();
  assert.deepEqual(listed, [{ directory: "dir-a" }, { directory: "dir-b" }]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.requestId, "perm_b");
  permissionBridge.stop();
});


test("dangerous or sensitive permission requests require explicit approval wording", () => {
  assert.equal(parsePermissionReply("好的"), "allow");
  assert.equal(parseExplicitPermissionReply("好的"), undefined);
  assert.equal(parseExplicitPermissionReply("可以"), undefined);
  assert.equal(parseExplicitPermissionReply("允许"), "allow");
  assert.equal(parseExplicitPermissionReply("批准"), "allow");
  assert.equal(parseExplicitPermissionReply("拒绝"), "deny");
  assert.equal(
    requiresExplicitPermissionApproval({ permission: "bash", patterns: ["rm -rf /tmp/x"] }),
    true,
  );
  assert.equal(
    requiresExplicitPermissionApproval({ permission: "bash", patterns: ["cat ~/.ssh/id_rsa"] }),
    true,
  );
  assert.equal(
    requiresExplicitPermissionApproval({ permission: "read", patterns: ["/root/.config/opencode/auth.json"] }),
    true,
  );
  assert.equal(
    requiresExplicitPermissionApproval({ permission: "bash", patterns: ["ls -la /home/renyuan"] }),
    false,
  );
});
