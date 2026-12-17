import { config as loadDotenv } from "dotenv";
import { dirname, join } from "node:path";
import { defaultConfigPath, loadConfig } from "../core/config.js";
import { createLogger } from "../core/logger.js";
import { FeishuAdapter } from "../adapters/feishu/adapter.js";
import { runDoctor } from "../setup/wizard.js";
import { toErrorMessage } from "../core/util.js";
function bootstrapEnv() {
    const configIndex = process.argv.indexOf("--config");
    const explicit = configIndex >= 0 ? process.argv[configIndex + 1] : undefined;
    const configPath = explicit ?? process.env.ATME_CONFIG ?? defaultConfigPath();
    loadDotenv({ path: join(dirname(configPath), ".env"), override: true, quiet: true });
    loadDotenv({ override: true, quiet: true });
}
async function main() {
    bootstrapEnv();
    const loaded = await loadConfig();
    const logger = createLogger({
        scope: "e2e-smoke",
        level: loaded.config.app.logLevel,
        ...(loaded.config.app.logToFile
            ? { file: `${resolveStateDirFor(loaded.config)}/e2e-smoke.log` }
            : {}),
    });
    const checks = await runDoctor(loaded.path);
    const appSecret = loaded.secrets.appSecret;
    if (!appSecret)
        throw new Error("Feishu app secret is required");
    const adapter = new FeishuAdapter({
        config: loaded.config.platforms.feishu,
        appSecret,
        logger,
    });
    const groups = loaded.config.platforms.feishu.groups.filter((group) => group.enabled);
    const endTime = Date.now();
    const startTime = endTime - 5 * 60_000;
    const probes = [];
    for (const group of groups) {
        try {
            const result = await adapter.listMessages({
                chatId: group.chatId,
                startTime,
                endTime,
                maxPages: 2,
                maxMessages: 50,
            });
            probes.push({
                chatId: group.chatId,
                ...(group.name ? { name: group.name } : {}),
                messages: result.messages.length,
                ok: true,
            });
        }
        catch (error) {
            probes.push({
                chatId: group.chatId,
                ...(group.name ? { name: group.name } : {}),
                messages: 0,
                ok: false,
                error: toErrorMessage(error),
            });
        }
    }
    const failedChecks = checks.filter((check) => !check.ok).length;
    const failedProbes = probes.filter((probe) => !probe.ok).length;
    const report = {
        ok: failedChecks === 0 && failedProbes === 0,
        checks: {
            total: checks.length,
            failed: failedChecks,
            items: checks,
        },
        groups: probes,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok)
        process.exitCode = 1;
}
function resolveStateDirFor(config) {
    return config.app.stateDir.replace(/^~/, process.env.HOME ?? "");
}
void main().catch((error) => {
    process.stderr.write(`${toErrorMessage(error)}\n`);
    process.exit(1);
});
//# sourceMappingURL=e2e-smoke.js.map