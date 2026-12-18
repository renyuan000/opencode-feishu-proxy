import assert from "node:assert/strict";
import test from "node:test";
import { PermissionBridge } from "../src/core/permission-bridge.js";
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
