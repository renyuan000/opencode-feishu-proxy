import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { createLogger } from "./logger.js";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
const SENSITIVE_ROOTS = [
    resolve(homedir(), ".ssh"),
    resolve(homedir(), ".aws"),
    resolve(homedir(), ".kube"),
    resolve(homedir(), ".config", "opencode"),
    resolve(homedir(), ".config", "gh"),
    resolve(homedir(), ".config", "gcloud"),
    resolve(homedir(), ".local", "share", "opencode"),
    resolve(homedir(), ".local", "state", "opencode-atme-proxy"),
];
const SYSTEM_ROOTS = ["/etc", "/usr", "/var", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/run", "/root"];
export function isSensitivePath(path) {
    const normalized = resolve(path);
    if (normalized === "/" || normalized === resolve(homedir()))
        return true;
    if (SYSTEM_ROOTS.some((root) => normalized === root || normalized.startsWith(root + sep))) {
        return true;
    }
    return SENSITIVE_ROOTS.some((root) => normalized === root || normalized.startsWith(root + sep));
}
export function extractAbsolutePaths(text) {
    const matches = text.match(/(?:^|[\s"'`（(：:，,])((?:~\/|\/)[^\s"'`）)（）()<>，。；;,]+)/g) ?? [];
    const found = new Set();
    for (const raw of matches) {
        const value = raw
            .replace(/^[\s"'`（(：:，,]+/, "")
            .replace(/[),.;:!?，。；：！？]+$/, "");
        if (!value)
            continue;
        const expanded = value.startsWith("~/")
            ? resolve(homedir(), value.slice(2))
            : resolve(value);
        if (expanded !== value && value.startsWith("~/")) {
            found.add(expanded);
        }
        else if (value.startsWith("/")) {
            found.add(expanded);
        }
    }
    return [...found];
}
export class KnownProjectsStore {
    file;
    projects = new Map();
    dirty = false;
    logger;
    constructor(file, logger) {
        this.file = file;
        this.logger = logger ?? createLogger({ scope: "known-projects" });
    }
    async load() {
        try {
            const data = await readJsonFile(this.file, { version: 1, projects: [] });
            for (const item of data.projects ?? []) {
                if (!item || typeof item.path !== "string" || !item.path)
                    continue;
                const path = resolve(item.path);
                if (isSensitivePath(path))
                    continue;
                this.projects.set(path, {
                    path,
                    ...(typeof item.name === "string" && item.name ? { name: item.name } : {}),
                    source: item.source ?? "detected",
                    addedAt: typeof item.addedAt === "number" ? item.addedAt : Date.now(),
                });
            }
        }
        catch (error) {
            this.logger.error("failed to load known projects; starting empty", {
                error: toErrorMessage(error),
            });
        }
    }
    has(path) {
        return this.projects.has(resolve(path));
    }
    add(input) {
        const path = resolve(input.path);
        if (!path || isSensitivePath(path))
            return undefined;
        const existing = this.projects.get(path);
        if (existing) {
            if (input.name && !existing.name) {
                existing.name = input.name;
                this.dirty = true;
            }
            return existing;
        }
        const record = {
            path,
            ...(input.name ? { name: input.name } : {}),
            source: input.source,
            addedAt: Date.now(),
        };
        this.projects.set(path, record);
        this.dirty = true;
        return record;
    }
    list() {
        return [...this.projects.values()];
    }
    paths() {
        return [...this.projects.keys()];
    }
    async flush() {
        if (!this.dirty)
            return;
        await writeJsonAtomic(this.file, {
            version: 1,
            projects: this.list(),
        });
        this.dirty = false;
    }
}
//# sourceMappingURL=known-projects.js.map