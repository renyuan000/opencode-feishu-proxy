import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { EvidenceStore } from "./evidence-store.js";
import type { GroupContextStore } from "./group-context.js";
import type { MemoryStore } from "./memory-store.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, TaskRecord } from "./types.js";
import { formatLocalTime, truncate, truncateMiddle } from "./util.js";
import { inspectUntrusted, type SecurityReview } from "./security.js";
import type { ArchivedMessage } from "./message-archive.js";
import type {
  DocumentBundle,
  DocumentSelectCandidate,
  DocumentSelection,
  DocumentStore,
} from "./document-store.js";

export interface ContextServiceOptions {
  config: AppConfig;
  chatContext: ChatContextStore;
  memory: MemoryStore;
  tasks: TaskStore;
  groupContext: GroupContextStore;
  evidence: EvidenceStore;
  documentStore?: DocumentStore;
  documentSelectFor?(input: {
    task: TaskRecord;
    maxChars: number;
    documents: DocumentSelectCandidate[];
  }): Promise<DocumentSelection | undefined>;
  documentSummaryFor?(input: {
    task: TaskRecord;
    bundle: DocumentBundle;
  }): Promise<string | undefined>;
  archiveFor?(chatId: string): {
    find(chatId: string, messageIds: string[]): ArchivedMessage[];
    recent(chatId: string, limit: number, since?: number): ArchivedMessage[];
    replyChain(chatId: string, messageId: string, maxDepth?: number): ArchivedMessage[];
  } | undefined;
  groupProfileFor?(chatId: string):
    | {
        summary?: string;
        product?: string;
        initialDirection?: string;
        currentDirection?: string;
        auxiliaryDirections?: string[];
        features?: string[];
        ownerDirection?: string;
        ownerKeywords?: string[];
      }
    | undefined;
  rollingContextFor?(chatId: string): string | undefined;
  instructionSearch?(text: string): Array<{
    project: string;
    kind: string;
    path: string;
    name: string;
    description: string;
  }>;
  memberProfileFor?(chatId: string, userId: string):
    | {
        userId?: string;
        groupName?: string;
        names?: string[];
        aliases?: string[];
        summary?: string;
        profile?: string;
        roleHint?: string;
      }
    | undefined;
  membersFor?(chatId: string): Array<{
    userId?: string;
    groupName?: string;
    names?: string[];
    aliases?: string[];
    summary?: string;
    profile?: string;
    roleHint?: string;
  }>;
}

export interface SourceCandidate {
  chatId: string;
  name: string;
  score: number;
  evidence: string[];
}

export interface SourceCandidates {
  groups: SourceCandidate[];
  projects: string[];
}

export interface AnalysisContext {
  sourceMessages: string[];
  supplements: string[];
  recentContext: string[];
  documents: string[];
  documentHandled: boolean;
  pinned: string[];
  memory: string[];
  openTasks: string[];
  summary: string;
  layered: string;
  security: SecurityReview;
  corpus: string;
}

export class ContextService {
  constructor(private readonly options: ContextServiceOptions) {}

  memoryBlock(platform: string, chatId: string | undefined, text: string): string {
    const { config, memory } = this.options;
    if (!config.memory.enabled) return "";
    const records = memory.query({
      platform,
      ...(chatId ? { chatId } : {}),
      text,
      limit: config.memory.injectLimit,
    });
    if (records.length === 0) return "";
    const lines = records.map(
      (record) => `- [${record.kind}${record.pinned ? ",pin" : ""}] ${record.key}: ${record.value}`,
    );
    return truncate(
      ["已知关键信息（优先参考，与当前消息冲突时以当前消息为准）：", ...lines].join("\n"),
      config.memory.injectMaxChars,
    );
  }

  summaryText(_platform: string, chatId: string): string {
    return this.options.rollingContextFor?.(chatId) ?? "";
  }

  sourceCandidates(text: string, currentChatId?: string): SourceCandidates {
    const haystack = text.toLowerCase();
    if (!haystack.trim()) return { groups: [], projects: [] };
    const groups = this.options.config.platforms.feishu.groups
      .filter((group) => group.enabled)
      .map((group) => {
        const profile = this.options.groupProfileFor?.(group.chatId);
        const terms = [
          group.name,
          group.responsibility?.summary,
          ...(group.responsibility?.owns ?? []),
          ...(group.responsibility?.dependsOn ?? []),
          profile?.product,
          profile?.summary,
          profile?.initialDirection,
          profile?.currentDirection,
          ...(profile?.auxiliaryDirections ?? []),
          ...(profile?.features ?? []),
          profile?.ownerDirection,
          ...(profile?.ownerKeywords ?? []),
          ...(group.project?.primary ?? []),
          ...(group.project?.core ?? []),
          ...(group.project?.reference ?? []),
          ...(group.project?.secondary ?? []),
        ]
          .filter((value): value is string => typeof value === "string" && value.trim().length >= 2)
          .map((value) => value.toLowerCase());
        let score = 0;
        const evidence = new Set<string>();
        for (const term of terms) {
          if (term === group.chatId.toLowerCase()) continue;
          if (haystack.includes(term)) {
            score += term.length >= 4 ? 3 : 1;
            evidence.add(term);
          }
        }
        return {
          chatId: group.chatId,
          name: group.name ?? profile?.product ?? group.chatId,
          score,
          evidence: [...evidence].slice(0, 6),
        };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .filter((candidate) => candidate.chatId !== currentChatId || candidate.score >= 3);
    const projects = [
      ...this.options.config.repos.map((repo) => repo.id),
      ...this.options.config.repos.map((repo) => repo.path.split("/").filter(Boolean).pop() ?? ""),
    ]
      .filter((value) => value.length >= 3)
      .filter((value) => haystack.includes(value.toLowerCase()))
      .slice(0, 5);
    return { groups, projects: [...new Set(projects)] };
  }

  instructionBlock(text: string): string {
    const hits = this.options.instructionSearch?.(text) ?? [];
    if (hits.length === 0) return "";
    return [
      "可用项目规范/技能索引（辅助，按相关性选取）：",
      ...hits.map(
        (hit) =>
          `- [${hit.kind}] ${hit.project} / ${hit.name}：${hit.description || "(无描述)"}（${hit.path}）`,
      ),
    ].join("\n");
  }

  async layeredContext(message: IncomingMessage): Promise<string> {
    if (!this.options.config.context.enabled) return "";
    const blocks: string[] = [];
    if (message.chat.kind === "direct") {
      const groups = this.options.config.platforms.feishu.groups
        .filter((group) => group.enabled)
        .map((group) => {
          const profile = this.options.groupProfileFor?.(group.chatId);
          const direction = profile?.currentDirection || profile?.initialDirection || profile?.product;
          const projects = [
            ...new Set([
              ...(group.project?.primary ?? []),
              ...(group.project?.core ?? []),
              ...(group.project?.reference ?? []),
              ...(group.project?.secondary ?? []),
              ...(group.workspace?.projects ?? []).map((item) => item.name),
            ]),
          ];
          const members = (this.options.membersFor?.(group.chatId) ?? [])
            .map((member) => {
              const name = member.groupName ?? member.names?.at(-1);
              const aliases = (member.aliases ?? []).filter((alias) => alias && alias !== name);
              if (!name && aliases.length === 0) return "";
              const suffix = [
                ...(aliases.length > 0 ? [aliases.join("、")] : []),
                ...(member.userId ? [`id=${member.userId}`] : []),
              ];
              return `${name ?? "未命名"}${suffix.length > 0 ? `（${suffix.join("；")}）` : ""}`;
            })
            .filter(Boolean)
            .slice(0, 8);
          const files = (this.options.archiveFor?.(group.chatId)?.recent(group.chatId, 20) ?? [])
            .flatMap((item) =>
              (item.attachments ?? [])
                .filter((attachment) => attachment.kind === "file")
                .map(
                  (attachment) =>
                    `${attachment.name ?? "未命名文件"}（${formatLocalTime(item.at)}，${item.senderName ?? item.senderId}）`,
                ),
            )
            .slice(-3);
          return `- ${group.name ?? group.chatId}（${group.chatId}）${direction ? `：${direction}` : ""}${projects.length > 0 ? `；项目：${projects.join("、")}` : ""}${members.length > 0 ? `；成员：${members.join("、")}` : ""}${files.length > 0 ? `；文件：${files.join("、")}` : ""}`;
        });
      if (groups.length > 0) {
        blocks.push(["可用产品群（含成员称呼）：", ...groups].join("\n"));
      }
    }
    const instructions = this.instructionBlock(message.text);
    if (instructions) blocks.push(instructions);
    const group = this.options.groupProfileFor?.(message.chat.id);
    if (group) {
      const backbone = [
        group.initialDirection ? `初始方向：${group.initialDirection}` : "",
        group.currentDirection ? `当前方向：${group.currentDirection}` : "",
        group.auxiliaryDirections?.length
          ? `辅助方向：${group.auxiliaryDirections.slice(0, 4).join("、")}`
          : "",
        group.product ? `产品：${group.product}` : "",
        group.summary && !group.summary.startsWith("[待识别]") ? `职责：${group.summary}` : "",
        group.ownerDirection ? `owner 方向：${group.ownerDirection}` : "",
        group.features?.length ? `核心能力：${group.features.slice(0, 8).join("、")}` : "",
        group.ownerKeywords?.length ? `owner 关注：${group.ownerKeywords.slice(0, 8).join("、")}` : "",
      ].filter(Boolean);
      if (backbone.length > 0) blocks.push(["群主心骨：", ...backbone.map((line) => `- ${line}`)].join("\n"));
    }
    const related = new Map<string, NonNullable<ReturnType<NonNullable<ContextServiceOptions["memberProfileFor"]>>>>();
    for (const userId of [message.sender.id, ...message.mentions.map((mention) => mention.id)]) {
      if (!userId || related.has(userId)) continue;
      const profile = this.options.memberProfileFor?.(message.chat.id, userId);
      if (profile) related.set(userId, profile);
      if (related.size >= 3) break;
    }
    if (related.size > 0) {
      const lines: string[] = [];
      for (const [userId, profile] of related) {
        const name = profile.groupName ?? profile.names?.at(-1) ?? userId;
        const aliases = (profile.aliases ?? []).filter((alias) => alias && alias !== name);
        const suffix = [
          ...(aliases.length > 0 ? [aliases.join("、")] : []),
          ...(profile.userId ? [`id=${profile.userId}`] : []),
        ];
        const label = `${name}${suffix.length > 0 ? `（${suffix.join("；")}）` : ""}`;
        const detail = [profile.roleHint, profile.summary, profile.profile].filter(Boolean).join("；");
        if (detail || suffix.length > 0) lines.push(`- ${label}：${detail}`);
      }
      if (lines.length > 0) blocks.push(["相关成员画像（辅助，不是当前事实）：", ...lines].join("\n"));
    }
    const memberDirectory = (this.options.membersFor?.(message.chat.id) ?? [])
      .map((profile) => {
        const name = profile.groupName ?? profile.names?.at(-1);
        const aliases = (profile.aliases ?? []).filter((alias) => alias && alias !== name);
        if (!name && aliases.length === 0) return "";
        const label = [
          aliases.join("、"),
          profile.userId ? `id=${profile.userId}` : "",
        ]
          .filter(Boolean)
          .join("；");
        return `- ${name ?? "未命名"}${label ? `（${label}）` : ""}`;
      })
      .filter(Boolean)
      .slice(0, 12);
    if (memberDirectory.length > 0) {
      blocks.push(["群成员称呼（辅助，用于识别别名）：", ...memberDirectory].join("\n"));
    }
    const rolling = this.options.rollingContextFor?.(message.chat.id);
    if (rolling) blocks.push(["最近滚动摘要（辅助，不是当前事实）：", rolling].join("\n"));
    const tasks = await this.options.tasks.list();
    const open = tasks
      .filter(
        (task) =>
          task.platform === message.platform &&
          task.chatId === message.chat.id &&
          !task.archivedAt &&
          ["candidate", "analyzing", "needs_info", "awaiting_approval", "approved", "executing", "verifying"].includes(task.state),
      )
      .slice(-5)
      .map((task) => `- ${task.state}｜${truncate(task.title, 100)}｜${task.id}`);
    if (open.length > 0) blocks.push(["未关闭任务：", ...open].join("\n"));
    return truncate(blocks.join("\n"), 1600);
  }

  async layeredTaskContext(task: TaskRecord): Promise<string> {
    const blocks: string[] = [];
    const instructions = this.instructionBlock(`${task.title} ${task.excerpt}`);
    if (instructions) blocks.push(instructions);
    const group = this.options.groupProfileFor?.(task.chatId);
    if (group) {
      const lines = [
        group.initialDirection ? `初始方向：${group.initialDirection}` : "",
        group.currentDirection ? `当前方向：${group.currentDirection}` : "",
        group.auxiliaryDirections?.length
          ? `辅助方向：${group.auxiliaryDirections.slice(0, 4).join("、")}`
          : "",
        group.product ? `产品：${group.product}` : "",
        group.summary && !group.summary.startsWith("[待识别]") ? `职责：${group.summary}` : "",
        group.ownerDirection ? `owner 方向：${group.ownerDirection}` : "",
        group.features?.length ? `核心能力：${group.features.slice(0, 8).join("、")}` : "",
      ].filter(Boolean);
      if (lines.length > 0) blocks.push(["群主心骨：", ...lines.map((line) => `- ${line}`)].join("\n"));
    }
    const requester = this.options.memberProfileFor?.(task.chatId, task.requester.id);
    if (requester) {
      const name =
        requester.groupName ??
        requester.names?.at(-1) ??
        task.requester.displayName ??
        task.requester.id;
      const aliases = (requester.aliases ?? []).filter((alias) => alias && alias !== name);
      const suffix = [
        ...(aliases.length > 0 ? [aliases.join("、")] : []),
        ...(requester.userId ? [`id=${requester.userId}`] : []),
      ];
      const label = `${name}${suffix.length > 0 ? `（${suffix.join("；")}）` : ""}`;
      const detail = [requester.roleHint, requester.summary, requester.profile].filter(Boolean).join("；");
      if (detail || suffix.length > 0) blocks.push(`相关成员画像（辅助）：\n- ${label}：${detail}`);
    }
    const memberDirectory = (this.options.membersFor?.(task.chatId) ?? [])
      .map((profile) => {
        const name = profile.groupName ?? profile.names?.at(-1);
        const aliases = (profile.aliases ?? []).filter((alias) => alias && alias !== name);
        if (!name && aliases.length === 0) return "";
        const label = [
          aliases.join("、"),
          profile.userId ? `id=${profile.userId}` : "",
        ]
          .filter(Boolean)
          .join("；");
        return `- ${name ?? "未命名"}${label ? `（${label}）` : ""}`;
      })
      .filter(Boolean)
      .slice(0, 12);
    if (memberDirectory.length > 0) {
      blocks.push(["群成员称呼（辅助）：", ...memberDirectory].join("\n"));
    }
    return truncate(blocks.join("\n"), 1800);
  }

  async archivedQuote(message: IncomingMessage): Promise<string[]> {
    if (!this.options.config.context.enabled) return [];
    const archive = this.options.archiveFor?.(message.chat.id);
    const record = archive?.find(message.chat.id, [message.messageId])[0];
    const quote = record?.quote;
    if (!quote?.text) return [];
    const crossChat = Boolean(quote.chatId && quote.chatId !== message.chat.id);
    if (crossChat && message.chat.kind !== "direct") {
      return [`- 跨聊天引用（来源会话：${quote.chatId}；内容仅主人私聊可见，群聊中已省略）`];
    }
    const source = crossChat ? `跨聊天引用（来源会话：${quote.chatId}）` : "引用";
    if (crossChat && quote.chatId && quote.messageId) {
      const sourceArchive = this.options.archiveFor?.(quote.chatId);
      const chain = sourceArchive?.replyChain(quote.chatId, quote.messageId, 5) ?? [];
      if (chain.length > 0) {
        return chain.map(
          (item) =>
            `- ${source} ${item.senderName ?? item.senderId}: ${truncateMiddle(item.text, 500)}`,
        );
      }
    }
    return [
      `- ${source} ${quote.senderName ?? quote.senderId ?? "未知"}: ${truncateMiddle(quote.text, 500)}`,
    ];
  }

  async recentConversation(
    platform: string,
    chatId: string,
    excludeMessageId?: string,
    limit = 30,
  ): Promise<string[]> {
    const { config, chatContext } = this.options;
    if (!config.context.enabled) return [];
    const archive = this.options.archiveFor?.(chatId);
    const archived = archive?.recent(chatId, limit + 1) ?? [];
    const contextual = chatContext.recent(
      `${platform}:${chatId}`,
      limit + 1,
      excludeMessageId,
    );
    const messages = archived.length > 0 ? archived : contextual;
    const lines = messages
      .filter((message) => message.messageId !== excludeMessageId)
      .slice(-limit)
      .map((message) => {
        const reply = message.replyToMessageId ? `（回复 ${message.replyToMessageId}）` : "";
        return `- ${message.senderName ?? message.senderId}: ${truncateMiddle(message.text, 300)}${reply}`;
      });
    const maxChars = 6000;
    const selected: string[] = [];
    let chars = 0;
    for (const line of lines.reverse()) {
      if (selected.length > 0 && chars + line.length > maxChars) break;
      selected.push(line);
      chars += line.length + 1;
    }
    return selected.reverse();
  }

  async quotedContext(message: IncomingMessage): Promise<string[]> {
    if (!message.replyToMessageId && !message.threadId) return [];
    const chatKey = `${message.platform}:${message.chat.id}`;
    const lines: string[] = [];
    const chain = await this.options.evidence.findMessageChain({
      chatId: message.chat.id,
      messageId: message.messageId,
      maxDepth: 5,
      maxThread: 10,
      days: 30,
    });
    for (const item of chain.reply.slice(1)) {
      lines.push(
        `- ${item.senderName ?? item.senderId ?? "未知"}: ${truncateMiddle(item.text, 500)}`,
      );
    }
    for (const item of chain.thread) {
      lines.push(
        `- [同线程] ${item.senderName ?? item.senderId ?? "未知"}: ${truncateMiddle(item.text, 300)}`,
      );
    }
    if (lines.length > 0) return lines;
    if (message.replyToMessageId) {
      const [quoted] = this.options.chatContext.find(chatKey, [message.replyToMessageId]);
      if (quoted) {
        lines.push(
          `- ${quoted.senderName ?? quoted.senderId}: ${truncateMiddle(quoted.text, 500)}`,
        );
      } else {
        const evidence = await this.options.evidence.findByMessageId({
          chatId: message.chat.id,
          messageId: message.replyToMessageId,
        });
        if (evidence) {
          lines.push(
            `- ${evidence.senderName ?? evidence.senderId ?? "未知"}: ${truncateMiddle(evidence.text, 500)}`,
          );
        }
      }
    }
    if (message.threadId) {
      const thread = this.options.chatContext
        .recent(chatKey, 50)
        .filter(
          (item) => item.threadId === message.threadId && item.messageId !== message.messageId,
        )
        .slice(-5);
      for (const item of thread) {
        lines.push(
          `- [同线程] ${item.senderName ?? item.senderId}: ${truncateMiddle(item.text, 300)}`,
        );
      }
    }
    return lines;
  }

  async evidenceRecall(message: IncomingMessage): Promise<string[]> {
    const { config, chatContext, evidence } = this.options;
    if (config.evidence?.enabled === false) return [];
    const text = message.text.trim();
    const referential =
      text.length <= 20 ||
      /(哪个|这个|那个|上面|之前|上次|刚才|继续|那条|第.步)/.test(text);
    if (!referential && !message.replyToMessageId) return [];
    const quoted = (await this.quotedContext(message)).join(" ");
    const split = (value: string): string[] =>
      value
        .split(/[\s,，。；;、:：!！?？]+/)
        .map((item) => item.trim())
        .filter((item) => item.length >= 2);
    let terms = split(`${quoted} ${text}`).slice(0, 8);
    if (terms.length === 0) {
      const recent = chatContext
        .recent(`${message.platform}:${message.chat.id}`, 3, message.messageId)
        .map((item) => item.text)
        .join(" ");
      terms = split(recent).slice(0, 8);
    }
    if (terms.length === 0) return [];
    return (await evidence.search({ chatId: message.chat.id, terms, days: 7, limit: 5 }))
      .filter((record) => record.messageId !== message.messageId)
      .map(
        (record) =>
          `- ${new Date(record.ts).toLocaleString()} ${record.senderName ?? record.senderId ?? ""}: ${truncateMiddle(record.text, 200)}`,
      );
  }

  async ownerOverview(message: IncomingMessage): Promise<string> {
    const { config, memory, tasks } = this.options;
    const groups = config.platforms.feishu.groups;
    const names = new Map(groups.map((group) => [group.chatId, group.name ?? group.chatId]));
    const summaries = groups
      .map((group) => ({
        group,
        summary: this.options.rollingContextFor?.(group.chatId) ?? "",
      }))
      .filter((item) => item.summary.trim())
      .slice(0, 2)
      .map(
        (item) =>
          `【${item.group.name ?? item.group.chatId}】${item.summary}`,
      );
    const allTasks = tasks.list ? await tasks.list() : [];
    const openTasks = allTasks
      .filter(
        (task) =>
          !task.archivedAt &&
          !(task.state === "needs_info" && task.source === "group_scan" && !task.lastAnalyzedAt) &&
          ["analyzing", "needs_info", "awaiting_approval"].includes(task.state),
      )
      .slice(0, 5)
      .map((task) => `- ${names.get(task.chatId) ?? task.chatName ?? task.chatId}: ${task.title} [${task.state}]`);
    const records = config.memory.enabled
      ? memory.query({ platform: message.platform, text: message.text, limit: config.memory.injectLimit })
      : [];
    const memoryItems = records.slice(0, 8).map(
      (record) => `- [${record.kind}${record.pinned ? ",pin" : ""}] ${record.key}: ${record.value}`,
    );
    const blocks = [
      ...(summaries.length > 0 ? ["群摘要（跨群，仅供主人参考）：", ...summaries] : []),
      ...(openTasks.length > 0 ? ["未关闭任务（跨群）：", ...openTasks] : []),
      ...(memoryItems.length > 0 ? ["相关群记忆：", ...memoryItems] : []),
    ];
    return truncate(blocks.join("\n"), 2200);
  }

  async analysisContext(task: TaskRecord): Promise<AnalysisContext> {
    const { config, chatContext, memory, tasks } = this.options;
    const chatKey = `${task.platform}:${task.chatId}`;
    const archive = this.options.archiveFor?.(task.chatId);
    const archivedSource = archive && config.context.enabled
      ? archive.find(task.chatId, task.messageIds ?? [])
      : [];
    const source = config.context.enabled
      ? archivedSource.length > 0
        ? archivedSource
        : chatContext.find(chatKey, task.messageIds ?? [])
      : [];
    const archivedRecent = archive && config.context.enabled && config.context.includeInAnalysis
      ? archive.recent(task.chatId, 60)
      : [];
    const contextRecent = chatContext.recent(chatKey, 60);
    const recent =
      config.context.enabled && config.context.includeInAnalysis
        ? archivedRecent.length > 0
          ? archivedRecent
          : contextRecent
        : [];
    const replyChain =
      archive && task.messageIds[0]
        ? archive.replyChain(task.chatId, task.messageIds[0], 5)
        : [];
    const explicitDocMessageIds = new Set([
      ...(task.messageIds ?? []),
      ...replyChain.map((item) => item.messageId),
    ]);
    const documentSources = new Map<
      string,
      {
        text: string;
        sender?: string;
        name?: string;
        bundle?: DocumentBundle;
      }
    >();
    for (const item of [...source, ...replyChain]) {
      const fileAttachment = (item.attachments ?? []).find(
        (attachment) => attachment.kind === "file",
      );
      if (
        !fileAttachment &&
        !(explicitDocMessageIds.has(item.messageId) && /^\[文件/u.test(item.text.trim()))
      ) {
        continue;
      }
      const bundle = await this.options.documentStore?.loadBundle(
        task.chatId,
        item.messageId,
        fileAttachment?.name,
      );
      const text = bundle?.text.trim() || item.text.trim();
      if (text.length < 200) continue;
      const existing = documentSources.get(item.messageId);
      if (!existing || existing.text.length < text.length) {
        documentSources.set(item.messageId, {
          text,
          ...(fileAttachment?.name ? { name: fileAttachment.name } : {}),
          ...(bundle ? { bundle } : {}),
          ...(item.senderName ? { sender: item.senderName } : {}),
        });
      }
    }
    const records = (config.memory.enabled
      ? memory.query({
          platform: task.platform,
          chatId: task.chatId,
          text: `${task.title} ${task.excerpt}`,
          limit: config.memory.injectLimit,
        })
      : []).filter((record) => !record.key.startsWith(`task:${task.id}`));
    const format = (record: (typeof records)[number]): string =>
      `${record.kind}${record.pinned ? "/pin" : ""}: ${record.key} = ${record.value}`;
    const sourceEntries = [
      ...replyChain,
      ...source,
    ].filter((item, index, all) => all.findIndex((candidate) => candidate.messageId === item.messageId) === index);
    const sourceMessages = sourceEntries.map(
      (item) => `${item.senderName ?? item.senderId}: ${truncateMiddle(item.text, 400)}`,
    );
    const targetIsGroup = config.platforms.feishu.groups.some(
      (group) => group.chatId === task.chatId,
    );
    const crossChatQuotes = (archive?.find(task.chatId, task.messageIds ?? []) ?? [])
      .flatMap((item) => {
        const quote = item.quote;
        if (!quote?.text) return [];
        const fromOtherChat = Boolean(quote.chatId && quote.chatId !== task.chatId);
        if (fromOtherChat && targetIsGroup) {
          return [
            `[跨聊天引用 ${quote.chatId}] 内容仅主人私聊可见，群任务中已省略`,
          ];
        }
        return [
          `[跨聊天引用 ${quote.chatId ?? task.chatId}] ${quote.senderName ?? quote.senderId ?? "未知"}: ${truncateMiddle(quote.text, 400)}`,
        ];
      });
    sourceMessages.unshift(...crossChatQuotes);
    const supplements = (task.supplements ?? []).map(
      (item) => `${item.senderName ?? item.senderId ?? "owner"}: ${truncateMiddle(item.text, 400)}`,
    );
    const recentContext = recent.map((item) => {
      const files = (item.attachments ?? [])
        .filter((attachment) => attachment.kind === "file")
        .map((attachment) => attachment.name ?? "未命名文件");
      return `${item.senderName ?? item.senderId}: ${truncateMiddle(item.text, 300)}${files.length > 0 ? ` [附件：${files.join("、")}]` : ""}`;
    });
    const documentEntries = [...documentSources.values()].slice(-2);
    const documentBudget =
      documentEntries.length > 0 ? Math.max(3_000, Math.floor(14_000 / documentEntries.length)) : 0;
    let selectedDocuments: DocumentSelection | undefined;
    if (
      this.options.documentSelectFor &&
      documentEntries.some(
        (item) =>
          item.bundle &&
          item.bundle.text.length > documentBudget &&
          (item.bundle.outline.length > 0 || item.bundle.chunks.length > 1),
      )
    ) {
      const candidates: DocumentSelectCandidate[] = documentEntries
        .filter((item): item is typeof item & { bundle: DocumentBundle } => Boolean(item.bundle))
        .map((item) => ({
          messageId: item.bundle.messageId,
          ...(item.bundle.name ? { name: item.bundle.name } : {}),
          chars: item.bundle.chars,
          quality: item.bundle.quality,
          outline: item.bundle.outline,
          chunks: item.bundle.chunks.slice(0, 120).map((chunk) => ({
            id: chunk.id,
            headingPath: chunk.headingPath,
            preview: truncate(chunk.text, 300),
          })),
        }));
      try {
        selectedDocuments = await this.options.documentSelectFor({
          task,
          maxChars: documentBudget,
          documents: candidates,
        });
      } catch {
        selectedDocuments = undefined;
      }
    }
    const selectedById = new Map(
      (selectedDocuments?.documents ?? []).map((item) => [item.messageId, item] as const),
    );
    const documents: string[] = [];
    for (const item of documentEntries) {
      const sender = item.sender ? `${item.sender}: ` : "";
      if (!item.bundle) {
        documents.push(`${sender}${truncate(item.text, documentBudget)}`);
        continue;
      }
      const bundle = item.bundle;
      const selected = selectedDocuments ? selectedById.get(bundle.messageId) : undefined;
      if (selectedDocuments && !selected) continue;
      const requestedChunkIds = selected?.chunkIds;
      const validChunkIds = requestedChunkIds?.filter((id) =>
        bundle.chunks.some((chunk) => chunk.id === id),
      );
      if (selectedDocuments && requestedChunkIds && requestedChunkIds.length === 0) continue;
      const chunkIds =
        selectedDocuments && requestedChunkIds && requestedChunkIds.length > 0 && validChunkIds?.length === 0
          ? undefined
          : validChunkIds;
      const outline = this.options.documentStore?.outlineText(bundle, 40) ?? "";
      const body =
        this.options.documentStore?.renderChunks(bundle, chunkIds, documentBudget) ??
        truncate(bundle.text, documentBudget);
      let summary: string | undefined;
      if (bundle.text.length > documentBudget && this.options.documentSummaryFor) {
        try {
          summary = await this.options.documentSummaryFor({ task, bundle });
        } catch {
          summary = undefined;
        }
      }
      documents.push(
        [
          `${sender}文档：${bundle.name ?? bundle.messageId}`,
          `messageId=${bundle.messageId}，字符=${bundle.chars}，分块=${bundle.chunkCount}，提取质量=${bundle.quality.score.toFixed(2)}${bundle.quality.flags.length > 0 ? `（${bundle.quality.flags.join("、")}）` : ""}`,
          ...(summary ? ["文档摘要（可能不完整，逐章内容优先）：", summary] : []),
          ...(outline ? ["目录：", outline] : []),
          ...(selected?.reason ? [`选择原因：${selected.reason}`] : []),
          "章节内容：",
          body,
          ...(bundle.text.length > documentBudget
            ? [`[文档较大，本次只带入了约 ${documentBudget} 字符；未覆盖章节不得当作不存在]`]
            : []),
        ].join("\n"),
      );
    }
    const pinned = records.filter((record) => record.pinned).map(format);
    const memoryItems = records.filter((record) => !record.pinned).map(format);
    const openTasks = (await tasks.list())
      .filter(
        (item) =>
          item.platform === task.platform &&
          item.chatId === task.chatId &&
          item.id !== task.id &&
          !item.archivedAt &&
          ["candidate", "analyzing", "needs_info", "awaiting_approval"].includes(item.state),
      )
      .slice(0, 5)
      .map((item) => `${item.id} ${item.title} [${item.state}]`);
    const summary = this.options.rollingContextFor?.(task.chatId) ?? this.summaryText(task.platform, task.chatId);
    const security = inspectUntrusted(
      [task.excerpt, ...sourceMessages, ...recentContext].join("\n"),
    );
    return {
      sourceMessages,
      supplements,
      recentContext,
      documents,
      documentHandled: documentEntries.length > 0,
      pinned,
      memory: memoryItems,
      openTasks,
      summary,
      layered: await this.layeredTaskContext(task),
      security,
      corpus: [
        task.title,
        task.excerpt,
        ...(task.messageIds ?? []),
        ...sourceMessages,
        ...supplements,
        ...recentContext,
        ...documents,
        ...pinned,
        ...memoryItems,
        ...openTasks,
        summary,
      ].join("\n"),
    };
  }
}
