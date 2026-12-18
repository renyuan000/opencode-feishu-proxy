import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  detectWorkspacePlatform,
  ensureWorkspaceRoot,
  normalizeWorkspaceRootInput,
  resolveWorkspaceRoot,
} from "../src/core/workspace-root.js";

test("detects WSL, macOS and Linux platforms", () => {
  assert.equal(detectWorkspacePlatform({ WSL_DISTRO_NAME: "Ubuntu" }, "linux", ""), "wsl");
  assert.equal(detectWorkspacePlatform({}, "linux", "Linux version 5.15 Microsoft"), "wsl");
  assert.equal(detectWorkspacePlatform({}, "darwin", ""), "macos");
  assert.equal(detectWorkspacePlatform({}, "linux", "Linux version 6.1"), "linux");
});

test("explicit config root wins", () => {
  const resolved = resolveWorkspaceRoot({
    configRoot: "/custom/atme",
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    platform: "linux",
    procVersion: "",
    exists: () => false,
  });
  assert.equal(resolved.root, "/custom/atme");
  assert.equal(resolved.source, "config");
});

test("tmp state dir keeps everything under the tmp dir", () => {
  const resolved = resolveWorkspaceRoot({
    stateDir: "/tmp/atme-test/state",
    home: "/home/u",
    platform: "linux",
    procVersion: "",
    exists: () => true,
  });
  assert.equal(resolved.root, "/tmp/atme-test/state/atme-groups");
  assert.equal(resolved.source, "default");
});

test("existing home workspace is reused instead of creating a new one", () => {
  const resolved = resolveWorkspaceRoot({
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    platform: "linux",
    procVersion: "",
    exists: (path) => path === "/home/u/atme-groups",
  });
  assert.equal(resolved.root, "/home/u/atme-groups");
  assert.equal(resolved.source, "existing");
});

test("WSL and Linux default to the XDG data directory", () => {
  const wsl = resolveWorkspaceRoot({
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    platform: "linux",
    exists: () => false,
  });
  assert.equal(wsl.root, "/home/u/.local/share/opencode-atme-proxy/atme-groups");
  assert.equal(wsl.platform, "wsl");
  assert.equal(wsl.source, "default");
  const linux = resolveWorkspaceRoot({
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    platform: "linux",
    env: {},
    procVersion: "",
    exists: () => false,
  });
  assert.equal(linux.root, "/home/u/.local/share/opencode-atme-proxy/atme-groups");
});

test("XDG_DATA_HOME overrides the Linux/WSL data directory", () => {
  const resolved = resolveWorkspaceRoot({
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    env: { XDG_DATA_HOME: "/data/xdg" },
    platform: "linux",
    procVersion: "",
    exists: () => false,
  });
  assert.equal(resolved.root, "/data/xdg/opencode-atme-proxy/atme-groups");
});

test("legacy /mnt/d/Work/atme-groups is still reused when it exists", () => {
  const resolved = resolveWorkspaceRoot({
    stateDir: "/home/u/.local/state/opencode-atme-proxy",
    home: "/home/u",
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    platform: "linux",
    exists: (path) => path === "/mnt/d/Work/atme-groups",
  });
  assert.equal(resolved.root, "/mnt/d/Work/atme-groups");
  assert.equal(resolved.platform, "wsl");
  assert.equal(resolved.source, "existing");
});

test("macOS defaults to Application Support", () => {
  const mac = resolveWorkspaceRoot({
    stateDir: "/Users/u/.local/state/opencode-atme-proxy",
    home: "/Users/u",
    platform: "darwin",
    env: {},
    exists: () => false,
  });
  assert.equal(
    mac.root,
    "/Users/u/Library/Application Support/opencode-atme-proxy/atme-groups",
  );
  assert.equal(mac.platform, "macos");
});

test("normalizes workspace root input across shells", () => {
  assert.equal(normalizeWorkspaceRootInput("/abs/atme", "linux"), "/abs/atme");
  assert.equal(normalizeWorkspaceRootInput("~/atme-groups", "linux"), `${process.env.HOME ?? ""}/atme-groups`);
  assert.equal(normalizeWorkspaceRootInput("D:\\Work\\atme-groups", "wsl"), "/mnt/d/Work/atme-groups");
  assert.equal(normalizeWorkspaceRootInput("D:\\Work\\atme-groups", "linux"), undefined);
  assert.equal(normalizeWorkspaceRootInput("好的", "linux"), undefined);
});

test("ensureWorkspaceRoot creates nested directories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atme-ws-"));
  try {
    const root = join(dir, "nested", "atme-groups");
    assert.equal(await ensureWorkspaceRoot(root), root);
    const info = await stat(root);
    assert.equal(info.isDirectory(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
