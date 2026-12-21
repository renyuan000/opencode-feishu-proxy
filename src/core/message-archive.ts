import Database from "better-sqlite3";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GroupStateLayout } from "./group-state.js";
import type { Logger } from "./logger.js";
import { createLogger } from "./logger.js";
import type { IncomingMessage } from "./types.js";

export function quarterForTimestamp(at: number): string {
  const utc8 = new Date(at + 8 * 3600_000);
  const year = utc8.getUTCFullYear();
  const quarter = Math.floor(utc8.getUTCMonth() / 3) + 1;
  return `${year}-q${quarter}`;
}

export interface QuoteSnapshot {
  messageId: string;
  chatId?: string;
  platform?: string;
  senderId?: string;
  senderName?: string;
  text: string;
  at?: number;
}

export interface ArchivedMessage {
  platform: string;
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  at: number;
  receivedAt: number;
  seq: number;
  direction: "inbound" | "outbound";
  replyToMessageId?: string;
  replyToChatId?: string;
  threadId?: string;
  sourceMessageId?: string;
  mentions: string[];
  mentionNames: string[];
  addressedTo: string[];
  attachments: Array<{
    kind: string;
    key?: string;
    name?: string;
    size?: number;
    mime?: string;
  }>;
  quote?: QuoteSnapshot;
  traceId?: string;
  originalText?: string;
  recalledAt?: number;
  deletedAt?: number;
  quoteInvalidatedAt?: number;
  replacesMessageId?: string;
}

export class MessageArchive {
  private readonly db: Database.Database;

  constructor(
    path: string,
    private readonly logger: Logger = createLogger({ scope: "message-archive" }),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT,
        text TEXT NOT NULL,
        at INTEGER NOT NULL,
        received_at INTEGER,
        seq INTEGER,
        direction TEXT NOT NULL DEFAULT 'inbound',
        reply_to_message_id TEXT,
        reply_to_chat_id TEXT,
        thread_id TEXT,
        source_message_id TEXT,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        mention_names_json TEXT NOT NULL DEFAULT '[]',
        addressed_to_json TEXT NOT NULL DEFAULT '[]',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        quote_message_id TEXT,
        quote_chat_id TEXT,
        quote_platform TEXT,
        quote_sender_id TEXT,
        quote_sender_name TEXT,
        quote_text TEXT,
        quote_at INTEGER,
        quote_invalidated_at INTEGER,
        trace_id TEXT,
        original_text TEXT,
        recalled_at INTEGER,
        deleted_at INTEGER,
        replaces_message_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
    `);
    this.migrate();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_chat_at
        ON messages(chat_id, at);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_seq
        ON messages(chat_id, seq);
      CREATE INDEX IF NOT EXISTS idx_messages_reply
        ON messages(chat_id, reply_to_message_id);
      CREATE INDEX IF NOT EXISTS idx_messages_thread
        ON messages(chat_id, thread_id);
      CREATE INDEX IF NOT EXISTS idx_messages_trace
        ON messages(trace_id);
      CREATE INDEX IF NOT EXISTS idx_messages_quote
        ON messages(quote_chat_id, quote_message_id);
    `);
  }

  private migrate(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    const additions: Array<[string, string]> = [
      ["received_at", "INTEGER"],
      ["seq", "INTEGER"],
      ["direction", "TEXT NOT NULL DEFAULT 'inbound'"],
      ["reply_to_chat_id", "TEXT"],
      ["source_message_id", "TEXT"],
      ["mention_names_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["quote_message_id", "TEXT"],
      ["quote_chat_id", "TEXT"],
      ["quote_platform", "TEXT"],
      ["quote_sender_id", "TEXT"],
      ["quote_sender_name", "TEXT"],
      ["quote_text", "TEXT"],
      ["quote_at", "INTEGER"],
      ["quote_invalidated_at", "INTEGER"],
      ["trace_id", "TEXT"],
      ["original_text", "TEXT"],
      ["recalled_at", "INTEGER"],
      ["deleted_at", "INTEGER"],
      ["replaces_message_id", "TEXT"],
    ];
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
  }

  private nextSeq(chatId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE chat_id = ?")
      .get(chatId) as { next: number };
    return row.next;
  }

  appendContext(message: {
    messageId: string;
    senderId: string;
    senderName?: string;
    text: string;
    at: number;
    replyToMessageId?: string;
    threadId?: string;
    mentionMe: boolean;
    mentionBot: boolean;
    addressedTo?: string[];
    attachments?: Array<{ kind: string; key?: string; name?: string; size?: number; mime?: string }>;
  }, platform = "feishu", chatId?: string): void {
    const targetChat = chatId ?? "";
    const exists = this.db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND message_id = ?")
      .get(targetChat, message.messageId);
    if (exists) return;
    const now = Date.now();
    this.db.prepare(
      `INSERT OR IGNORE INTO messages(
        chat_id, message_id, platform, sender_id, sender_name, text, at,
        received_at, seq, direction, reply_to_message_id, reply_to_chat_id,
        thread_id, mentions_json, mention_names_json, addressed_to_json,
        attachments_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      targetChat,
      message.messageId,
      platform,
      message.senderId,
      message.senderName ?? null,
      message.text,
      message.at,
      now,
      this.nextSeq(targetChat),
      message.replyToMessageId ?? null,
      targetChat,
      message.threadId ?? null,
      JSON.stringify([]),
      JSON.stringify([]),
      JSON.stringify(message.addressedTo ?? []),
      JSON.stringify(message.attachments ?? []),
      now,
    );
  }

  append(
    message: IncomingMessage,
    addressedTo: string[] = [],
    options: { quote?: QuoteSnapshot; traceId?: string; replyToChatId?: string } = {},
  ): void {
    const exists = this.db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND message_id = ?")
      .get(message.chat.id, message.messageId);
    if (exists) return;
    const now = Date.now();
    const quote = options.quote;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO messages(
          chat_id, message_id, platform, sender_id, sender_name, text, at,
          received_at, seq, direction, reply_to_message_id, reply_to_chat_id,
          thread_id, mentions_json, mention_names_json, addressed_to_json,
          attachments_json, quote_message_id, quote_chat_id, quote_platform,
          quote_sender_id, quote_sender_name, quote_text, quote_at,
          trace_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.chat.id,
        message.messageId,
        message.platform,
        message.sender.id,
        message.sender.displayName ?? null,
        message.text,
        message.createdAt,
        now,
        this.nextSeq(message.chat.id),
        message.replyToMessageId ?? null,
        options.replyToChatId ?? message.chat.id,
        message.threadId ?? null,
        JSON.stringify(message.mentions.map((mention) => mention.id)),
        JSON.stringify(message.mentions.map((mention) => mention.displayName ?? "").filter(Boolean)),
        JSON.stringify(addressedTo),
        JSON.stringify(message.attachments ?? []),
        quote?.messageId ?? null,
        quote?.chatId ?? null,
        quote?.platform ?? null,
        quote?.senderId ?? null,
        quote?.senderName ?? null,
        quote?.text ?? null,
        quote?.at ?? null,
        options.traceId ?? null,
        now,
      );
  }

  appendOutbound(input: {
    chatId: string;
    platform: string;
    messageId: string;
    text: string;
    at?: number;
    senderId?: string;
    senderName?: string;
    replyToMessageId?: string;
    threadId?: string;
    sourceMessageId?: string;
    traceId?: string;
    replacesMessageId?: string;
  }): void {
    const exists = this.db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND message_id = ?")
      .get(input.chatId, input.messageId);
    if (exists) return;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO messages(
          chat_id, message_id, platform, sender_id, sender_name, text, at,
          received_at, seq, direction, reply_to_message_id, reply_to_chat_id,
          thread_id, source_message_id, mentions_json, mention_names_json,
          addressed_to_json, attachments_json, trace_id, replaces_message_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?, '[]', '[]', '[]', '[]', ?, ?, ?)`,
      )
      .run(
        input.chatId,
        input.messageId,
        input.platform,
        input.senderId ?? "bot",
        input.senderName ?? "机器人",
        input.text,
        input.at ?? now,
        now,
        this.nextSeq(input.chatId),
        input.replyToMessageId ?? null,
        input.chatId,
        input.threadId ?? null,
        input.sourceMessageId ?? null,
        input.traceId ?? null,
        input.replacesMessageId ?? null,
        now,
      );
  }

  importArchived(message: ArchivedMessage): void {
    const exists = this.db
      .prepare("SELECT 1 FROM messages WHERE chat_id = ? AND message_id = ?")
      .get(message.chatId, message.messageId);
    if (exists) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO messages(
          chat_id, message_id, platform, sender_id, sender_name, text, at,
          received_at, seq, direction, reply_to_message_id, reply_to_chat_id,
          thread_id, source_message_id, mentions_json, mention_names_json,
          addressed_to_json, attachments_json, quote_message_id, quote_chat_id,
          quote_platform, quote_sender_id, quote_sender_name, quote_text,
          quote_at, quote_invalidated_at, trace_id, original_text, recalled_at,
          deleted_at, replaces_message_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.chatId,
        message.messageId,
        message.platform,
        message.senderId,
        message.senderName ?? null,
        message.text,
        message.at,
        message.receivedAt,
        message.seq,
        message.direction,
        message.replyToMessageId ?? null,
        message.replyToChatId ?? null,
        message.threadId ?? null,
        message.sourceMessageId ?? null,
        JSON.stringify(message.mentions),
        JSON.stringify(message.mentionNames),
        JSON.stringify(message.addressedTo),
        JSON.stringify(message.attachments),
        message.quote?.messageId ?? null,
        message.quote?.chatId ?? null,
        message.quote?.platform ?? null,
        message.quote?.senderId ?? null,
        message.quote?.senderName ?? null,
        message.quote?.text ?? null,
        message.quote?.at ?? null,
        message.quoteInvalidatedAt ?? null,
        message.traceId ?? null,
        message.originalText ?? null,
        message.recalledAt ?? null,
        message.deletedAt ?? null,
        message.replacesMessageId ?? null,
        Date.now(),
      );
  }

  attachQuote(chatId: string, messageId: string, quote: QuoteSnapshot): void {
    this.db
      .prepare(
        `UPDATE messages SET
          quote_message_id = ?, quote_chat_id = ?, quote_platform = ?,
          quote_sender_id = ?, quote_sender_name = ?, quote_text = ?, quote_at = ?,
          reply_to_chat_id = COALESCE(?, reply_to_chat_id), updated_at = ?
         WHERE chat_id = ? AND message_id = ?`,
      )
      .run(
        quote.messageId,
        quote.chatId ?? chatId,
        quote.platform ?? null,
        quote.senderId ?? null,
        quote.senderName ?? null,
        quote.text,
        quote.at ?? null,
        quote.chatId ?? null,
        Date.now(),
        chatId,
        messageId,
      );
  }

  hasReplyFrom(chatId: string, sourceId: string, senderId: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM messages WHERE chat_id = ? AND reply_to_message_id = ?
       AND sender_id = ? AND direction = 'inbound' AND recalled_at IS NULL
       AND deleted_at IS NULL LIMIT 1`,
    ).get(chatId, sourceId, senderId));
  }

  recent(chatId: string, limit = 50, since = 0): ArchivedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE chat_id = ? AND at >= ?
         ORDER BY at DESC, seq DESC LIMIT ?`,
      )
      .all(chatId, since, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.toMessage(row));
  }

  find(chatId: string, messageIds: string[]): ArchivedMessage[] {
    if (messageIds.length === 0) return [];
    const placeholders = messageIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE chat_id = ? AND message_id IN (${placeholders}) ORDER BY at`,
      )
      .all(chatId, ...messageIds) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toMessage(row));
  }

  thread(chatId: string, threadId: string, limit = 50): ArchivedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE chat_id = ? AND thread_id = ?
         ORDER BY at DESC, seq DESC LIMIT ?`,
      )
      .all(chatId, threadId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.toMessage(row));
  }

  replyChain(chatId: string, messageId: string, maxDepth = 5): ArchivedMessage[] {
    const result: ArchivedMessage[] = [];
    let currentChat = chatId;
    let current = messageId;
    const seen = new Set<string>();
    for (let depth = 0; depth < maxDepth; depth += 1) {
      if (seen.has(`${currentChat}:${current}`)) break;
      seen.add(`${currentChat}:${current}`);
      const row = this.db
        .prepare("SELECT * FROM messages WHERE chat_id = ? AND message_id = ?")
        .get(currentChat, current) as Record<string, unknown> | undefined;
      if (!row) break;
      const message = this.toMessage(row);
      result.push(message);
      if (!message.replyToMessageId) break;
      current = message.replyToMessageId;
      currentChat = message.replyToChatId ?? currentChat;
    }
    return result.reverse();
  }

  clearQuoteSources(quoteChatId: string, messageIds: string[], at = Date.now()): void {
    if (messageIds.length === 0) return;
    const update = this.db.prepare(
      `UPDATE messages SET
        quote_text = NULL,
        quote_sender_id = NULL,
        quote_sender_name = NULL,
        quote_invalidated_at = ?,
        updated_at = ?
       WHERE quote_chat_id = ? AND quote_message_id = ?`,
    );
    const transaction = this.db.transaction((ids: string[]) => {
      for (const id of ids) update.run(at, at, quoteChatId, id);
    });
    transaction(messageIds);
  }

  vacuum(): void {
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.exec("VACUUM");
  }

  prune(chatId: string, before: number, keep: Set<string> = new Set()): string[] {
    const rows = this.db
      .prepare("SELECT message_id FROM messages WHERE chat_id = ? AND at < ?")
      .all(chatId, before) as Array<{ message_id: string }>;
    const removable = rows
      .map((row) => row.message_id)
      .filter((messageId) => !keep.has(messageId));
    if (removable.length === 0) return [];
    const remove = this.db.prepare("DELETE FROM messages WHERE chat_id = ? AND message_id = ?");
    const transaction = this.db.transaction((ids: string[]) => {
      for (const id of ids) remove.run(chatId, id);
    });
    transaction(removable);
    return removable;
  }

  markRecalled(chatId: string, messageId: string): void {
    this.db
      .prepare(
        `UPDATE messages
         SET original_text = COALESCE(original_text, text),
             text = ?, attachments_json = ?, recalled_at = ?, updated_at = ?
         WHERE chat_id = ? AND message_id = ?`,
      )
      .run("[已撤回]", "[]", Date.now(), Date.now(), chatId, messageId);
  }

  markDeleted(chatId: string, messageId: string): void {
    this.db
      .prepare(
        `UPDATE messages
         SET original_text = COALESCE(original_text, text),
             text = ?, attachments_json = ?, deleted_at = ?, updated_at = ?
         WHERE chat_id = ? AND message_id = ?`,
      )
      .run("[已删除]", "[]", Date.now(), Date.now(), chatId, messageId);
  }

  close(): void {
    this.db.close();
  }

  private toMessage(row: Record<string, unknown>): ArchivedMessage {
    const quoteText = typeof row.quote_text === "string" && row.quote_text ? row.quote_text : undefined;
    return {
      platform: String(row.platform ?? "unknown"),
      chatId: String(row.chat_id ?? ""),
      messageId: String(row.message_id ?? ""),
      senderId: String(row.sender_id ?? ""),
      ...(typeof row.sender_name === "string" ? { senderName: row.sender_name } : {}),
      text: String(row.text ?? ""),
      at: Number(row.at ?? 0),
      receivedAt: Number(row.received_at ?? row.updated_at ?? 0),
      seq: Number(row.seq ?? 0),
      direction: row.direction === "outbound" ? "outbound" : "inbound",
      ...(typeof row.reply_to_message_id === "string"
        ? { replyToMessageId: row.reply_to_message_id }
        : {}),
      ...(typeof row.reply_to_chat_id === "string"
        ? { replyToChatId: row.reply_to_chat_id }
        : {}),
      ...(typeof row.thread_id === "string" ? { threadId: row.thread_id } : {}),
      ...(typeof row.source_message_id === "string"
        ? { sourceMessageId: row.source_message_id }
        : {}),
      mentions: this.parseArray(row.mentions_json),
      mentionNames: this.parseArray(row.mention_names_json),
      addressedTo: this.parseArray(row.addressed_to_json),
      attachments: this.parseJsonArray(row.attachments_json) as ArchivedMessage["attachments"],
      ...(quoteText
        ? {
            quote: {
              messageId: String(row.quote_message_id ?? ""),
              ...(typeof row.quote_chat_id === "string" ? { chatId: row.quote_chat_id } : {}),
              ...(typeof row.quote_platform === "string" ? { platform: row.quote_platform } : {}),
              ...(typeof row.quote_sender_id === "string" ? { senderId: row.quote_sender_id } : {}),
              ...(typeof row.quote_sender_name === "string"
                ? { senderName: row.quote_sender_name }
                : {}),
              text: quoteText,
              ...(typeof row.quote_at === "number" ? { at: row.quote_at } : {}),
            },
          }
        : {}),
      ...(typeof row.trace_id === "string" ? { traceId: row.trace_id } : {}),
      ...(typeof row.original_text === "string" ? { originalText: row.original_text } : {}),
      ...(typeof row.recalled_at === "number" ? { recalledAt: row.recalled_at } : {}),
      ...(typeof row.deleted_at === "number" ? { deletedAt: row.deleted_at } : {}),
      ...(typeof row.replaces_message_id === "string"
        ? { replacesMessageId: row.replaces_message_id }
        : {}),
      ...(typeof row.quote_invalidated_at === "number"
        ? { quoteInvalidatedAt: row.quote_invalidated_at }
        : {}),
    };
  }

  private parseArray(value: unknown): string[] {
    return this.parseJsonArray(value).filter((item): item is string => typeof item === "string");
  }

  private parseJsonArray(value: unknown): unknown[] {
    if (typeof value !== "string") return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      this.logger.warn("failed to parse archived message field", { error: String(error) });
      return [];
    }
  }
}

export class ScopedMessageArchives {
  private readonly stores = new Map<string, QuarterMessageArchive>();

  constructor(
    private readonly layout: GroupStateLayout,
    private readonly logger: Logger = createLogger({ scope: "message-archives" }),
  ) {}

  forChat(chatId: string): QuarterMessageArchive {
    const existing = this.stores.get(chatId);
    if (existing) return existing;
    const dir = this.layout.dirFor(chatId);
    const store = new QuarterMessageArchive(
      join(dir, "messages"),
      chatId,
      this.logger.child(chatId),
      join(dir, "cache", "messages.db"),
      false,
    );
    this.stores.set(chatId, store);
    return store;
  }

  close(): void {
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }
}

/**
 * Routes a chat's messages into year/quarter SQLite files.
 * The legacy single-file archive is opened only to perform a one-time migration.
 */
export class QuarterMessageArchive {
  private readonly dbs = new Map<string, MessageArchive>();
  private legacy?: MessageArchive;

  constructor(
    private readonly dir: string,
    private readonly chatId: string,
    private readonly logger: Logger = createLogger({ scope: "quarter-message-archive" }),
    legacyPath?: string,
    legacyRead = true,
  ) {
    mkdirSync(dir, { recursive: true });
    if (legacyPath && existsSync(legacyPath)) {
      this.legacy = new MessageArchive(legacyPath, logger);
      const marker = join(dir, ".legacy-migrated");
      if (!existsSync(marker)) {
        try {
          for (const message of this.legacy.recent(chatId, 1_000_000)) {
            this.dbForAt(message.at).importArchived(message);
          }
          writeFileSync(marker, new Date().toISOString(), "utf8");
          logger.info("legacy message archive migrated", { chatId });
        } catch (error) {
          logger.warn("legacy message archive migration failed", {
            chatId,
            error: String(error),
          });
        }
      }
      if (!legacyRead) {
        this.legacy.close();
        this.legacy = undefined;
      }
    }
  }

  private quarterPath(quarter: string): string {
    const [year, q] = quarter.split("-");
    return join(this.dir, year!, `${q}.db`);
  }

  private dbForQuarter(quarter: string): MessageArchive {
    const existing = this.dbs.get(quarter);
    if (existing) return existing;
    const db = new MessageArchive(this.quarterPath(quarter), this.logger);
    this.dbs.set(quarter, db);
    return db;
  }

  private dbForAt(at: number): MessageArchive {
    return this.dbForQuarter(quarterForTimestamp(at));
  }

  private allDbs(): MessageArchive[] {
    const found = new Map<string, MessageArchive>();
    for (const [quarter, db] of this.dbs) found.set(quarter, db);
    try {
      for (const year of readdirSync(this.dir)) {
        const yearDir = join(this.dir, year);
        try {
          for (const file of readdirSync(yearDir)) {
            if (!/^q[1-4]\.db$/i.test(file)) continue;
            const quarter = `${year}-${file.slice(0, 2).toLowerCase()}`;
            if (!found.has(quarter)) {
              found.set(quarter, this.dbForQuarter(quarter));
            }
          }
        } catch {
          // not a year directory
        }
      }
    } catch {
      // no quarterly directory yet
    }
    const dbs = [...found.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, db]) => db);
    if (this.legacy) dbs.unshift(this.legacy);
    return dbs;
  }

  appendContext(
    message: Parameters<MessageArchive["appendContext"]>[0],
    platform = "feishu",
    chatId?: string,
  ): void {
    const target = chatId ?? this.chatId;
    if (this.find(target, [message.messageId]).length > 0) return;
    this.dbForAt(message.at).appendContext(message, platform, target);
  }

  append(
    message: IncomingMessage,
    addressedTo: string[] = [],
    options: Parameters<MessageArchive["append"]>[2] = {},
  ): void {
    if (this.find(message.chat.id, [message.messageId]).length > 0) return;
    this.dbForAt(message.createdAt).append(message, addressedTo, options);
  }

  appendOutbound(input: Parameters<MessageArchive["appendOutbound"]>[0]): void {
    if (this.find(input.chatId, [input.messageId]).length > 0) return;
    this.dbForAt(input.at ?? Date.now()).appendOutbound(input);
  }

  attachQuote(chatId: string, messageId: string, quote: QuoteSnapshot): void {
    for (const db of this.allDbs()) {
      if (db.find(chatId, [messageId]).length > 0) {
        db.attachQuote(chatId, messageId, quote);
        return;
      }
    }
  }

  hasReplyFrom(chatId: string, sourceId: string, senderId: string): boolean {
    return this.allDbs().some((db) => db.hasReplyFrom(chatId, sourceId, senderId));
  }

  recent(chatId: string, limit = 50, since = 0): ArchivedMessage[] {
    const byId = new Map<string, ArchivedMessage>();
    for (const db of this.allDbs()) {
      for (const message of db.recent(chatId, limit, since)) {
        byId.set(message.messageId, message);
      }
    }
    return [...byId.values()]
      .sort((a, b) => a.at - b.at || a.seq - b.seq)
      .slice(-limit);
  }

  find(chatId: string, messageIds: string[]): ArchivedMessage[] {
    const found = new Map<string, ArchivedMessage>();
    for (const db of this.allDbs()) {
      for (const message of db.find(chatId, messageIds)) found.set(message.messageId, message);
    }
    return [...found.values()].sort((a, b) => a.at - b.at || a.seq - b.seq);
  }

  thread(chatId: string, threadId: string, limit = 50): ArchivedMessage[] {
    const byId = new Map<string, ArchivedMessage>();
    for (const db of this.allDbs()) {
      for (const message of db.thread(chatId, threadId, limit)) {
        byId.set(message.messageId, message);
      }
    }
    return [...byId.values()]
      .sort((a, b) => a.at - b.at || a.seq - b.seq)
      .slice(-limit);
  }

  replyChain(chatId: string, messageId: string, maxDepth = 5): ArchivedMessage[] {
    const result: ArchivedMessage[] = [];
    let currentChat = chatId;
    let current = messageId;
    const seen = new Set<string>();
    for (let depth = 0; depth < maxDepth; depth += 1) {
      if (seen.has(`${currentChat}:${current}`)) break;
      seen.add(`${currentChat}:${current}`);
      const message = this.find(currentChat, [current])[0];
      if (!message) break;
      result.push(message);
      if (!message.replyToMessageId) break;
      current = message.replyToMessageId;
      currentChat = message.replyToChatId ?? currentChat;
    }
    return result.reverse();
  }

  clearQuoteSources(quoteChatId: string, messageIds: string[], at = Date.now()): void {
    for (const db of this.allDbs()) db.clearQuoteSources(quoteChatId, messageIds, at);
  }

  prune(chatId: string, before: number, keep: Set<string> = new Set()): string[] {
    const removed = this.allDbs().flatMap((db) => db.prune(chatId, before, keep));
    return [...new Set(removed)];
  }

  vacuum(): void {
    for (const db of this.allDbs()) db.vacuum();
  }

  markRecalled(chatId: string, messageId: string): void {
    for (const db of this.allDbs()) {
      if (db.find(chatId, [messageId]).length > 0) {
        db.markRecalled(chatId, messageId);
        return;
      }
    }
  }

  markDeleted(chatId: string, messageId: string): void {
    for (const db of this.allDbs()) {
      if (db.find(chatId, [messageId]).length > 0) {
        db.markDeleted(chatId, messageId);
        return;
      }
    }
  }

  close(): void {
    for (const db of this.dbs.values()) db.close();
    this.legacy?.close();
  }
}
