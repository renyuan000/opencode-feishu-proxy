import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { extractAbsolutePaths, isSensitivePath } from "../src/core/known-projects.js";

test("extractAbsolutePaths finds project paths and skips punctuation", () => {
  const paths = extractAbsolutePaths("看看 /home/renyuan/opencode-atme-proxy.git 和 /mnt/d/Work/foo，谢谢");
  assert.deepEqual(paths, [
    "/home/renyuan/opencode-atme-proxy.git",
    "/mnt/d/Work/foo",
  ]);
  assert.deepEqual(extractAbsolutePaths("~/steerBox.git 里"), [resolve(homedir(), "steerBox.git")]);
});

test("sensitive paths cover credentials, auth and opencode config", () => {
  assert.equal(isSensitivePath(join(homedir(), ".ssh", "id_rsa")), true);
  assert.equal(isSensitivePath(join(homedir(), ".config", "opencode", "auth.json")), true);
  assert.equal(isSensitivePath(join(homedir(), ".local", "state", "opencode-atme-proxy")), true);
  assert.equal(isSensitivePath(join(homedir(), ".aws", "config")), true);
  assert.equal(isSensitivePath(join(homedir(), ".ssh", "id_rsa")), true);
  assert.equal(isSensitivePath("/home/renyuan/opencode-atme-proxy.git"), false);
  assert.equal(isSensitivePath("/root/some-project"), false);
  assert.equal(isSensitivePath("/var/lib/some-config"), false);
  assert.equal(isSensitivePath("/etc/some-config"), false);
  assert.equal(isSensitivePath("/mnt/d/Work/source/foo"), false);
});
