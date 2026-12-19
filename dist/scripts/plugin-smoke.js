import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultConfigPath, loadConfig, resolveStateDir } from "../core/config.js";
import pluginModule from "../index.js";
import { toErrorMessage } from "../core/util.js";
function argValue(name) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}
async function main() {
    const live = process.argv.includes("--live");
    const configPath = argValue("--config") ?? process.env.ATME_CONFIG ?? defaultConfigPath();
    const moduleOk = pluginModule?.id === "atme-proxy" && typeof pluginModule?.server === "function";
    if (!moduleOk) {
        process.stdout.write(`${JSON.stringify({ ok: false, mode: "module", error: "invalid plugin export" }, null, 2)}\n`);
        process.exitCode = 1;
        return;
    }
    if (!live) {
        process.stdout.write(`${JSON.stringify({ ok: true, mode: "module", id: pluginModule.id }, null, 2)}\n`);
        return;
    }
    const loaded = await loadConfig({ path: configPath });
    const stateDir = resolveStateDir(loaded.config);
    const lockPath = join(stateDir, "instance.lock");
    const seconds = Math.max(1, Number(argValue("--seconds") ?? "5"));
    if (process.argv.includes("--use-env-config")) {
        delete process.env.ATME_CONFIG;
    }
    else {
        process.env.ATME_CONFIG = configPath;
    }
    const instance = await pluginModule.server({
        directory: loaded.config.project.worktree,
    });
    const deadline = Date.now() + seconds * 1000;
    let started = false;
    while (Date.now() < deadline) {
        if (existsSync(lockPath)) {
            started = true;
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!started) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        started = existsSync(lockPath);
    }
    await instance.dispose?.();
    const lockReleased = !existsSync(lockPath);
    const ok = started && lockReleased;
    process.stdout.write(`${JSON.stringify({ ok, mode: "live", id: pluginModule.id, started, lockReleased, stateDir }, null, 2)}\n`);
    if (!ok)
        process.exitCode = 1;
}
void main().catch((error) => {
    process.stderr.write(`${toErrorMessage(error)}\n`);
    process.exit(1);
});
//# sourceMappingURL=plugin-smoke.js.map