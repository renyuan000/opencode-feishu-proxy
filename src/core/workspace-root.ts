import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expandHome } from "./util.js";

export type WorkspacePlatform = "wsl" | "macos" | "linux";

export interface WorkspaceRootResolution {
  root: string;
  source: "config" | "existing" | "default";
  platform: WorkspacePlatform;
  defaultRoot: string;
}

export interface WorkspaceRootInput {
  configRoot?: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  procVersion?: string;
  exists?: (path: string) => boolean;
}

const DEFAULT_FOLDER = "atme-groups";
const LEGACY_ROOT = "/mnt/d/Work/atme-groups";

function readProcVersion(): string {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return "";
  }
}

export function detectWorkspacePlatform(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  procVersion?: string,
): WorkspacePlatform {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return "wsl";
  if (platform === "darwin") return "macos";
  if (platform === "linux") {
    const version = procVersion ?? readProcVersion();
    if (/microsoft|wsl/i.test(version)) return "wsl";
  }
  return "linux";
}

export function defaultWorkspaceRoot(input: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  procVersion?: string;
  exists?: (path: string) => boolean;
} = {}): { root: string; platform: WorkspacePlatform } {
  const env = input.env ?? process.env;
  const home = input.home ?? env.HOME ?? homedir();
  const platform = detectWorkspacePlatform(env, input.platform ?? process.platform, input.procVersion);
  if (platform === "macos") {
    return {
      root: join(home, "Library", "Application Support", "opencode-atme-proxy", DEFAULT_FOLDER),
      platform,
    };
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const dataHome =
    xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(home, ".local", "share");
  return {
    root: join(dataHome, "opencode-atme-proxy", DEFAULT_FOLDER),
    platform,
  };
}

export function resolveWorkspaceRoot(input: WorkspaceRootInput): WorkspaceRootResolution {
  const env = input.env ?? process.env;
  const home = input.home ?? env.HOME ?? homedir();
  const platform = detectWorkspacePlatform(env, input.platform ?? process.platform, input.procVersion);
  const exists = input.exists ?? existsSync;
  const fallback = defaultWorkspaceRoot({
    env,
    home,
    platform: input.platform ?? process.platform,
    ...(input.procVersion !== undefined ? { procVersion: input.procVersion } : {}),
  }).root;
  const configRoot = input.configRoot?.trim();
  if (configRoot) {
    return { root: expandHome(configRoot), source: "config", platform, defaultRoot: fallback };
  }
  if (input.stateDir.startsWith("/tmp/")) {
    const tmpRoot = join(input.stateDir, DEFAULT_FOLDER);
    return { root: tmpRoot, source: "default", platform, defaultRoot: tmpRoot };
  }
  const candidates = [
    join(input.stateDir, DEFAULT_FOLDER),
    join(home, DEFAULT_FOLDER),
    ...(platform === "wsl" ? [LEGACY_ROOT] : []),
  ];
  const existing = candidates.find((candidate) => exists(candidate));
  if (existing) {
    return { root: existing, source: "existing", platform, defaultRoot: fallback };
  }
  return { root: fallback, source: "default", platform, defaultRoot: fallback };
}

export function normalizeWorkspaceRootInput(
  text: string,
  platform: WorkspacePlatform,
): string | undefined {
  let value = text.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  if (!value) return undefined;
  const windows = value.match(/^([A-Za-z]):[\\/](.*)$/);
  if (windows) {
    if (platform !== "wsl") return undefined;
    const drive = windows[1]!.toLowerCase();
    const rest = windows[2]!.replace(/\\/g, "/").replace(/^\/+/, "");
    value = rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  if (value === "~" || value.startsWith("~/") || value.startsWith("/")) {
    return expandHome(value);
  }
  return undefined;
}

export async function ensureWorkspaceRoot(root: string): Promise<string> {
  const resolved = root.trim();
  if (!resolved) throw new Error("工作空间根目录不能为空");
  await mkdir(resolved, { recursive: true });
  return resolved;
}
