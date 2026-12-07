import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";
const UNSAFE = /[/\\:*?"<>|\s]+/g;
function safeName(value) {
    return (value.replace(UNSAFE, "_").trim() || "document").slice(0, 80);
}
export class DocumentStore {
    dirFor;
    logger;
    constructor(dirFor, logger) {
        this.dirFor = dirFor;
        this.logger = logger ?? createLogger({ scope: "documents" });
    }
    async save(chatId, messageId, name, text) {
        const dir = this.dirFor(chatId);
        await mkdir(dir, { recursive: true });
        const suffix = `${safeName(messageId)}-${safeName(name ?? "document")}.txt`;
        const path = join(dir, suffix);
        await writeFile(path, text, "utf8");
        return {
            messageId,
            ...(name ? { name } : {}),
            path,
            chars: text.length,
        };
    }
    async load(chatId, messageId) {
        const dir = this.dirFor(chatId);
        const prefix = `${safeName(messageId)}-`;
        try {
            const entries = await readdir(dir);
            const match = entries.find((entry) => entry.startsWith(prefix) && entry.endsWith(".txt"));
            if (!match)
                return undefined;
            return await readFile(join(dir, match), "utf8");
        }
        catch (error) {
            this.logger.debug("failed to load document", {
                chatId,
                messageId,
                error: toErrorMessage(error),
            });
            return undefined;
        }
    }
}
//# sourceMappingURL=document-store.js.map