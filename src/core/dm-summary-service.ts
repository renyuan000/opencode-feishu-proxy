import type { AuditLog } from "./audit.js";
import type { ChatContextStore } from "./chat-context.js";
import type { AppConfig } from "./config.js";
import type { ScopedDmContext } from "./dm-context.js";
import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { SessionManager } from "./session-manager.js";
import { parseJsonLoose } from "./relevance.js";
import { truncateMiddle } from "./util.js";

export interface DmSummaryServiceOptions {
  config: AppConfig;
  chatContext: ChatContextStore;
  dmContext: ScopedDmContext;
  sessionManager: SessionManager;
  bridge: OpenCodeBridge;
  resolveProject(chatId: string): Promise<{ worktree: string }>;
  conversationIdFor(platform: string, chatId: string, kind: "group" | "dm"): string;
  audit: AuditLog;
  logger: Logger;
}

export class DmSummaryService {
  constructor(private readonly options: DmSummaryServiceOptions) {}

  async refresh(platform: string, chatId: string): Promise<void> {
    if (this.options.config.groupSession?.enabled === false) return;
    const every = this.options.config.groupSession?.summaryEveryMessages ?? 8;
    const maxChars = this.options.config.groupSession?.summaryMaxChars ?? 1500;
    const timeoutMs = this.options.config.groupSession?.timeoutMs ?? 30_000;
    const key = `${platform}:${chatId}`;
    const current = this.options.dmContext.get(chatId);
    const since = current?.lastMessageAt ?? 0;
    const messages = this.options.chatContext.recent(key, 50).filter((item) => item.at > since);
    if (messages.length < every) return;
    const directory = (await this.options.resolveProject(chatId)).worktree;
    const sessionId = await this.options.sessionManager.createGroupSession(
      platform,
      chatId,
      directory,
      this.options.conversationIdFor(platform, chatId, "dm"),
      `${this.options.config.opencode.sessionTitlePrefix}:dm-summary:${chatId}`,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("dm summary timed out")), timeoutMs);
    let raw: string;
    try {
      raw = await this.options.sessionManager.prompt(
        sessionId,
        {
          directory,
          title: `${this.options.config.opencode.sessionTitlePrefix}:dm-summary:${chatId}`,
          text: [
            "你是 owner 私聊记录员。只维护私聊长期上下文，不回答问题、不执行操作。",
            "保留：owner 的偏好、已确认决策、进行中的目标、未解决问题、关键约束。",
            "不要记录一次性寒暄、临时闲聊、密码/密钥等敏感信息。",
            `合并现有上下文和新消息；去掉重复；摘要不超过 ${maxChars} 字。`,
            '输出严格 JSON：{summary, preferences, decisions, ongoing_goals, open_questions}。',
            "现有上下文：",
            JSON.stringify(current ?? {}),
            "新增消息：",
            ...messages.map((item) => {
              const attachments = (item.attachments ?? [])
                .map((attachment) => attachment.name ?? attachment.kind)
                .filter(Boolean)
                .join("、");
              return `- ${item.senderName ?? item.senderId}: ${truncateMiddle(item.text, 500)}${attachments ? ` [附件：${attachments}]` : ""}`;
            }),
          ].join("\n"),
          signal: controller.signal,
        },
        { role: "dm_summary", chatId },
      );
    } finally {
      clearTimeout(timer);
    }
    const parsed = parseJsonLoose(raw);
    const summary =
      typeof parsed?.summary === "string" ? parsed.summary.trim() : raw.trim();
    const preferences = stringArray(parsed?.preferences);
    const decisions = stringArray(parsed?.decisions);
    const ongoingGoals = stringArray(parsed?.ongoing_goals);
    const openQuestions = stringArray(parsed?.open_questions);
    const semanticChanged = Boolean(
      current &&
        (JSON.stringify(current.preferences) !== JSON.stringify(preferences) ||
          JSON.stringify(current.decisions) !== JSON.stringify(decisions)),
    );
    const now = Date.now();
    this.options.dmContext.set({
      chatId,
      summary: truncateMiddle(summary, maxChars),
      preferences,
      decisions,
      ongoingGoals,
      openQuestions,
      lastMessageAt: messages[messages.length - 1]?.at ?? now,
      updatedAt: now,
      sessionEpoch: (current?.sessionEpoch ?? 1) + (semanticChanged ? 1 : 0),
    });
    await this.options.dmContext.flush();
    await this.options.audit.append({
      actor: { system: true },
      action: "dm_summary_updated",
      details: { chatId, messages: messages.length },
    });
  }

}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
