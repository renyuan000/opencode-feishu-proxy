import type { PlatformAdapter } from "./ports.js";
import type { Classification, IncomingMessage, NotificationView } from "./types.js";
import { formatLocalTime, readJsonFile, toErrorMessage, truncate, writeJsonAtomic } from "./util.js";

export interface OwnerDigestServiceOptions {
  platform: PlatformAdapter;
  sendOwnerNotification?(view: NotificationView): Promise<boolean>;
  sendToOwner(text: string): Promise<boolean>;
  ownerOpenId(): string | undefined;
  minAttentionConfidence?: number;
  minUncertainConfidence?: number;
  groupLabel(chatId: string, fallback?: string): Promise<string>;
  resolveSenderLabel(message: IncomingMessage): Promise<string>;
  rememberAttention(message: IncomingMessage, classification: Classification): Promise<string>;
  stateFile?: string;
  reviewDue?(messages: IncomingMessage[], items: Classification[]): Promise<Classification[]>;
}

type RetryEntry =
  | { kind: "view"; view: NotificationView; createdAt: number }
  | { kind: "text"; text: string; createdAt: number };

interface DigestStateFile {
  version: 1;
  uncertain: Record<string, { messages: IncomingMessage[]; items: Classification[]; since?: number; sinceById?: Record<string, number> }>;
  retries: RetryEntry[];
}

const UNCERTAIN_ESCALATE_MS = 15 * 60_000;

const MAX_RETRIES = 30;
const MAX_UNCERTAIN_PER_CHAT = 50;
const RETRY_TTL_MS = 24 * 3600_000;

export class OwnerDigestService {
  private readonly pendingUncertain = new Map<
    string,
    DigestStateFile["uncertain"][string]
  >();
  private flushingPending = false;
  private retries: RetryEntry[] = [];
  private loaded = false;
  private persistChain: Promise<void> = Promise.resolve();
  private flushingRetries = false;

  constructor(private readonly options: OwnerDigestServiceOptions) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const file = this.options.stateFile;
    if (!file) return;
    try {
      const data = await readJsonFile<DigestStateFile>(file, {
        version: 1,
        uncertain: {},
        retries: [],
      });
      const now = Date.now();
      for (const [chatId, entry] of Object.entries(data.uncertain ?? {})) {
        if (!entry || !Array.isArray(entry.messages) || !Array.isArray(entry.items)) continue;
        const messages = entry.messages.slice(-MAX_UNCERTAIN_PER_CHAT);
        if (messages.length === 0) continue;
        this.pendingUncertain.set(chatId, {
          messages,
          items: entry.items,
          sinceById: entry.sinceById,
          ...(typeof entry.since === "number" ? { since: entry.since } : {}),
        });
      }
      this.retries = (data.retries ?? [])
        .filter(
          (entry): entry is RetryEntry =>
            Boolean(entry) &&
            typeof entry.createdAt === "number" &&
            now - entry.createdAt <= RETRY_TTL_MS,
        )
        .slice(-MAX_RETRIES);
    } catch {
      // ignore load failure; fall back to empty state
    }
  }

  private schedulePersist(): Promise<void> {
    const file = this.options.stateFile;
    if (!file) return Promise.resolve();
    const snapshot: DigestStateFile = {
      version: 1,
      uncertain: Object.fromEntries(this.pendingUncertain),
      retries: [...this.retries],
    };
    const write = this.persistChain.then(() => writeJsonAtomic(file, snapshot));
    this.persistChain = write.catch(() => undefined);
    return write;
  }

  async flushPersist(): Promise<void> {
    await this.persistChain.catch(() => undefined);
  }

  async forgetPending(chatId: string, messageId: string): Promise<void> {
    await this.load();
    await this.updatePending(chatId, new Set([messageId]), [], []);
  }

  async flushPending(): Promise<number> {
    await this.load();
    if (this.flushingPending) return 0;
    this.flushingPending = true;
    let sent = 0;
    try {
      const now = Date.now();
      for (const [chatId, entry] of [...this.pendingUncertain.entries()]) {
        if (entry.messages.length === 0) continue;
        if (now - (entry.since ?? 0) < UNCERTAIN_ESCALATE_MS) continue;
        try {
          const due = entry.messages.filter(({ messageId }) =>
            now - (entry.sinceById?.[messageId] ?? entry.since ?? 0) >= UNCERTAIN_ESCALATE_MS,
          ).slice(0, 20);
          if (!due.length) continue;
          const dueIds = new Set(due.map((m) => m.messageId));
          const original = entry.items.filter((i) => dueIds.has(i.messageId));
          const eligible = original.filter((i) => i.confidence >= (this.options.minUncertainConfidence ?? 0.65));
          const decisions = await this.options.reviewDue?.(due, eligible).catch(() => eligible) ?? eligible;
          const reviewed = original.map((item) => {
            if (!eligible.includes(item)) return { ...item, relevant: false };
            const decision = decisions.find((d) => d.messageId === item.messageId);
            if (decision?.ownerAttention && decision.confidence < (this.options.minAttentionConfidence ?? 0.75)) return item;
            return decision ?? item;
          });
          // New evidence may have changed this chat while the model was running.
          if (this.pendingUncertain.get(chatId) !== entry) continue;
          await this.send(due, reviewed, { escalate: true });
          if (reviewed.some((i) => i.relevant)) sent += 1;
        } catch {
          // keep pending for the next sweep
        }
      }
      return sent;
    } finally {
      this.flushingPending = false;
    }
  }

  private async deliver(view: NotificationView, text: string): Promise<boolean> {
    try {
      if (this.options.sendOwnerNotification) {
        return await this.options.sendOwnerNotification(view);
      }
      return await this.options.sendToOwner(text);
    } catch {
      return false;
    }
  }

  async flushRetries(): Promise<number> {
    if (this.flushingRetries) return 0;
    await this.load();
    if (this.retries.length === 0) return 0;
    this.flushingRetries = true;
    try {
      const now = Date.now();
      const before = this.retries.length;
      const remaining: RetryEntry[] = [];
      let delivered = 0;
      for (const entry of this.retries) {
        if (now - entry.createdAt > RETRY_TTL_MS) continue;
        const ok =
          entry.kind === "view"
            ? await this.deliver(entry.view, this.viewText(entry.view))
            : await this.deliver(this.textView(entry.text), entry.text);
        if (ok) delivered += 1;
        else remaining.push(entry);
      }
      this.retries = remaining.slice(-MAX_RETRIES);
      if (delivered > 0 || remaining.length !== before) this.schedulePersist();
      return delivered;
    } finally {
      this.flushingRetries = false;
    }
  }

  private textView(text: string): NotificationView {
    return { title: "群消息分析", sections: [{ title: "内容", detail: text }] };
  }

  private viewText(view: NotificationView): string {
    return [
      view.title,
      ...view.sections.map((section) => `${section.title}
${section.detail ?? ""}`),
      view.footer ?? "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private async enqueueRetry(entry: RetryEntry): Promise<void> {
    this.retries.push(entry);
    while (this.retries.length > MAX_RETRIES) this.retries.shift();
    await this.schedulePersist();
  }

  async queueNoticeRetry(view: NotificationView, text: string): Promise<boolean> {
    await this.load();
    await this.enqueueRetry(this.options.sendOwnerNotification
      ? { kind: "view", view, createdAt: Date.now() }
      : { kind: "text", text, createdAt: Date.now() });
    return true;
  }

  private async updatePending(chatId: string, updated: Set<string>, uncertain: IncomingMessage[], items: Classification[]): Promise<void> {
    const pending = this.pendingUncertain.get(chatId);
    if (!uncertain.length && !pending?.messages.some((m) => updated.has(m.messageId))) return;
    const waiting = [
      ...(pending?.messages ?? []).filter((m) => !updated.has(m.messageId)), ...uncertain,
    ].slice(-MAX_UNCERTAIN_PER_CHAT);
    if (waiting.length) {
      const byId = new Map([...(pending?.items ?? []), ...items].map((item) => [item.messageId, item]));
      const now = Date.now();
      const sinceById = Object.fromEntries(waiting.map(({ messageId }) => [
        messageId, pending?.sinceById?.[messageId] ??
          (pending?.messages.some((m) => m.messageId === messageId) ? pending.since : undefined) ?? now,
      ]));
      this.pendingUncertain.set(chatId, {
        messages: waiting, items: waiting.map((m) => byId.get(m.messageId)!).filter(Boolean),
        sinceById, since: Math.min(...Object.values(sinceById)),
      });
    } else {
      this.pendingUncertain.delete(chatId);
    }
    await this.schedulePersist();
  }

  async send(
    messages: IncomingMessage[],
    items: Classification[],
    options: { force?: boolean; escalate?: boolean } = {},
  ): Promise<void> {
    await this.load();
    await this.flushRetries().catch(() => 0);
    const firstMessage = messages[0];
    const chatId = firstMessage?.chat.id ?? "unknown";
    const byId = new Map(items.map((item) => [item.messageId, item]));
    const ownerId = this.options.ownerOpenId();
    const minAttentionConfidence = this.options.minAttentionConfidence ?? 0.75;
    const minUncertainConfidence = this.options.minUncertainConfidence ?? 0.65;
    const lines: string[] = [];
    const related: IncomingMessage[] = [];
    const attention: IncomingMessage[] = [];
    const uncertain: IncomingMessage[] = [];
    for (const message of messages) {
      const item = byId.get(message.messageId);
      const external =
        item?.ownership === "external" && (item.ownershipConfidence ?? 0) >= 0.6;
      if (!item?.relevant || external) continue;
      related.push(message);
      const mentionedOwner = ownerId
        ? message.mentions.some((mention) => mention.id === ownerId)
        : false;
      if (
        mentionedOwner ||
        ((item.ownerAttention === true || item.ownerAction === true) &&
          item.confidence >= minAttentionConfidence)
      ) {
        attention.push(message);
      } else if (
        item.ownerUncertain === true &&
        item.confidence >= minUncertainConfidence &&
        item.confidence < minAttentionConfidence
      ) {
        if (options.escalate) attention.push(message);
        else uncertain.push(message);
      }
    }
    // A new batch must not promote unrelated pending messages in the same chat.
    const updated = new Set(messages.filter((m) => byId.has(m.messageId)).map((m) => m.messageId));
    const uncertainCount = uncertain.length;
    const finish = () => this.updatePending(chatId, updated, options.force ? [] : uncertain, items);
    let highlighted: IncomingMessage[];
    if (options.force) {
      highlighted = related.length > 0
        ? related
        : items.length === 0
          ? messages.slice(0, 5)
          : [];
    } else {
      highlighted = attention;
    }
    if (highlighted.length === 0) return finish();
    const senderNames = new Map<string, string>();
    await Promise.all(
      highlighted.slice(0, 20).map(async (message) => {
        senderNames.set(message.messageId, await this.options.resolveSenderLabel(message));
      }),
    );
    for (const message of highlighted.slice(0, 20)) {
      const item = byId.get(message.messageId);
      const sender = senderNames.get(message.messageId) ?? "成员";
      const time = formatLocalTime(message.createdAt);
      const reason = item?.reason ? `｜判断：${truncate(item.reason, 80)}` : "";
      const action = item?.actionability ? `｜类型：${item.actionability}` : "";
      const confidence = item?.confidence !== undefined ? `｜置信度：${Math.round(item.confidence * 100)}%` : "";
      lines.push(
        [
          `• ${time} ${sender}${action}${confidence}${reason}`,
          `  > ${truncate(message.text.replace(/\s+/g, " "), 160)}`,
        ].join("\n"),
      );
    }
    const summary =
      options.force
        ? related.length > 0
          ? `与你相关 ${related.length} 条，共 ${messages.length} 条`
          : `本轮 ${messages.length} 条，未识别出与本群职责强相关的消息`
        : `需关注 ${attention.length} 条，待判断 ${uncertainCount} 条，共 ${messages.length} 条`;
    const first = messages[0];
    const group = first
      ? await this.options.groupLabel(first.chat.id, first.chat.name)
      : "未知群";
    const displayedMessages = highlighted.slice(0, 20);
    const remainingCount = highlighted.length - displayedMessages.length;
    const messageLinks = await Promise.all(
      displayedMessages.map((message) => this.resolveMessageLink(message)),
    );
    const firstLink =
      messageLinks.find((link): link is string => Boolean(link)) ??
      (first ? await this.resolveMessageLink(first) : undefined);
    const allAttention = new Map<string, string | undefined>();
    for (const message of highlighted) {
      const item = byId.get(message.messageId);
      allAttention.set(
        message.messageId,
        item?.ownerAttention || item?.ownerUncertain
          ? await this.options.rememberAttention(message, item)
          : undefined,
      );
    }
    const attentionIds = displayedMessages.map((message) => allAttention.get(message.messageId));
    const view: NotificationView = {
      title: `群消息分析 · ${group}`,
      subtitle:
        remainingCount > 0
          ? `${summary}；另有 ${remainingCount} 条已记录关注项`
          : summary,
      sections: displayedMessages.map((message, index) => {
        const item = byId.get(message.messageId);
        const link = messageLinks[index];
        const attentionId = attentionIds[index];
        const confidence = item?.confidence !== undefined ? `${Math.round(item.confidence * 100)}%` : "未知";
        const decision = item?.ownerAction
          ? "需要你执行/决策"
          : item?.ownerUncertain
            ? "不确定，待你判断"
            : item?.ownerAttention
              ? "需要你关注"
              : "仅作参考";
        return {
          title: `${formatLocalTime(message.createdAt)} ${senderNames.get(message.messageId) ?? "成员"}`,
          ...(item?.actionability ? { meta: `${item.actionability} · ${confidence}` } : {}),
          quote: truncate(message.text.replace(/\s+/g, " "), 160),
          ...(item?.reason
            ? {
                detail: [
                  `判断依据：${truncate(item.reason, 160)}`,
                  `判断点：${decision}；置信度 ${confidence}`,
                  ...(item.confidence < 0.7
                    ? ["参考要点：模型不确定，以上仅作为待判断信息。"]
                    : []),
                ].join("\n"),
              }
            : {}),
          ...(link ? { link: { label: "查看原消息", url: link } } : {}),
          ...(attentionId
            ? {
                actions: [
                  { label: "建任务并分析", action: "attention_task", taskId: attentionId, type: "primary" as const },
                  { label: "仅知会", action: "attention_ack", taskId: attentionId },
                  { label: "忽略", action: "attention_ignore", taskId: attentionId },
                ],
              }
            : {}),
        };
      }),
      ...(first
        ? {
            link: firstLink
              ? { label: "打开原消息", url: firstLink }
              : { label: "打开群聊", url: this.chatLink(first.chat.id) },
          }
        : {}),
    };
    const text = [
      `群消息分析（${group}）：${summary}`,
      ...(first ? [`群聊：${this.chatLink(first.chat.id)}`] : []),
      ...lines,
    ].join("\n\n");
    const ok = await this.deliver(view, text);
    if (!ok) {
      await this.queueNoticeRetry(view, text);
    }
    await finish();
  }

  private chatLink(chatId: string): string {
    return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
  }

  private async resolveMessageLink(message: IncomingMessage): Promise<string | undefined> {
    if (message.messageLink) return message.messageLink;
    try {
      return (await this.options.platform.fetchMessage?.(message.messageId))?.messageLink;
    } catch {
      return undefined;
    }
  }

}
