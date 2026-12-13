import { config as loadDotenv } from "dotenv";
import { dirname, join } from "node:path";
import { defaultConfigPath, loadConfig } from "../core/config.js";
import { createLogger } from "../core/logger.js";
import { FeishuAdapter } from "../adapters/feishu/adapter.js";
import { HttpOpenCodeBridge } from "../core/opencode.js";
import { ProxyRuntime } from "../core/runtime.js";
import { truncate, toErrorMessage } from "../core/util.js";
function parseArgs(argv) {
    const value = (name, fallback) => {
        const index = argv.indexOf(name);
        return index >= 0 ? argv[index + 1] : fallback;
    };
    const group = value("--group");
    if (!group) {
        throw new Error("用法：npm run replay:cards -- --group <群名|chatId> [--limit 5] [--minutes 1440] [--mentions-only] [--owner-mention] [--dry-run]");
    }
    return {
        group,
        limit: Math.max(1, Math.min(20, Number(value("--limit", "5")))),
        minutes: Math.max(1, Math.min(7 * 24 * 60, Number(value("--minutes", "1440")))),
        mentionsOnly: argv.includes("--mentions-only"),
        ownerMention: argv.includes("--owner-mention"),
        dryRun: argv.includes("--dry-run"),
    };
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function main() {
    const options = parseArgs(process.argv.slice(2));
    const configPath = process.env.ATME_CONFIG ?? defaultConfigPath();
    loadDotenv({ path: join(dirname(configPath), ".env"), override: true, quiet: true });
    loadDotenv({ override: true, quiet: true });
    const loaded = await loadConfig({ path: configPath });
    loaded.config.polling.enabled = false;
    loaded.config.recovery.onStartup = false;
    const logger = createLogger({
        scope: "replay-cards",
        level: loaded.config.app.logLevel,
    });
    const appSecret = loaded.secrets.appSecret;
    if (!appSecret)
        throw new Error("Feishu app secret is required");
    const adapter = new FeishuAdapter({
        config: loaded.config.platforms.feishu,
        appSecret,
        logger: logger.child("feishu"),
    });
    const group = loaded.config.platforms.feishu.groups.find((item) => item.chatId === options.group || item.name === options.group);
    if (!group) {
        throw new Error(`找不到群：${options.group}；可用群：${loaded.config.platforms.feishu.groups
            .map((item) => item.name ?? item.chatId)
            .join("、")}`);
    }
    const endTime = Date.now();
    const startTime = endTime - options.minutes * 60_000;
    const history = await adapter.listMessages({
        chatId: group.chatId,
        startTime,
        endTime,
        maxPages: 3,
        maxMessages: Math.max(options.limit * 3, 30),
    });
    const ownerId = loaded.config.platforms.feishu.me.openId;
    const selected = history.messages
        .filter((message) => message.senderType === "user")
        .filter((message) => message.text.trim().length > 0)
        .filter((message) => !options.mentionsOnly || message.mentions.length > 0)
        .slice(-options.limit);
    if (selected.length === 0) {
        process.stdout.write("没有可回放的旧消息。\n");
        return;
    }
    process.stdout.write(`群：${group.name ?? group.chatId}，回放 ${selected.length} 条旧消息${options.dryRun ? "（dry-run）" : ""}\n`);
    for (const message of selected) {
        process.stdout.write(`- ${new Date(message.createdAt).toISOString()} ${message.sender.id} ${truncate(message.text, 120)}\n`);
    }
    if (options.dryRun)
        return;
    const bridge = new HttpOpenCodeBridge({
        baseUrl: loaded.config.opencode.baseUrl,
        ...(loaded.secrets.opencodePassword
            ? { password: loaded.secrets.opencodePassword }
            : {}),
        logger: logger.child("opencode"),
    });
    const runtime = new ProxyRuntime({
        platform: adapter,
        bridge,
        loaded,
        logger: logger.child("runtime"),
    });
    await runtime.start();
    const now = Date.now();
    const replayMessages = selected.map((message, index) => ({
        ...message,
        messageId: `replay_${now}_${index}`,
        createdAt: now - (selected.length - index) * 1000,
        chat: {
            ...message.chat,
            ...(group.name ? { name: group.name } : {}),
        },
        ...(options.ownerMention && ownerId
            ? {
                mentions: [
                    ...message.mentions,
                    { platform: "feishu", id: ownerId, displayName: "owner" },
                ],
            }
            : {}),
        replyToMessageId: undefined,
    }));
    await runtime.ingestBatch(replayMessages);
    await sleep(15_000);
    await Promise.race([runtime.stop(), sleep(5_000)]).catch(() => { });
    process.stdout.write(`已回放 ${replayMessages.length} 条。请检查私聊卡片；确认后点按钮验证。\n`);
    process.exit(0);
}
void main().catch((error) => {
    process.stderr.write(`${toErrorMessage(error)}\n`);
    process.exit(1);
});
//# sourceMappingURL=replay-cards.js.map