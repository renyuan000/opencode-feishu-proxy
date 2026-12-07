import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import { toErrorMessage } from "./util.js";

export interface StoredDocument {
  messageId: string;
  name?: string;
  path: string;
  chars: number;
}

const UNSAFE = /[/\\:*?"<>|\s]+/g;

function safeName(value: string): string {
  return (value.replace(UNSAFE, "_").trim() || "document").slice(0, 80);
}

export class DocumentStore {
  private readonly logger: Logger;

  constructor(
    private readonly dirFor: (chatId: string) => string,
    logger?: Logger,
  ) {
    this.logger = logger ?? createLogger({ scope: "documents" });
  }

  async save(
    chatId: string,
    messageId: string,
    name: string | undefined,
    text: string,
  ): Promise<StoredDocument> {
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

  async load(chatId: string, messageId: string): Promise<string | undefined> {
    const dir = this.dirFor(chatId);
    const prefix = `${safeName(messageId)}-`;
    try {
      const entries = await readdir(dir);
      const match = entries.find((entry) => entry.startsWith(prefix) && entry.endsWith(".txt"));
      if (!match) return undefined;
      return await readFile(join(dir, match), "utf8");
    } catch (error) {
      this.logger.debug("failed to load document", {
        chatId,
        messageId,
        error: toErrorMessage(error),
      });
      return undefined;
    }
  }
}
