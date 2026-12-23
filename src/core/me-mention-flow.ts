import type { AppConfig } from "./config.js";
import type { AuditLog } from "./audit.js";
import type { IntentService } from "./intent-service.js";
import type { Logger } from "./logger.js";
import type { ReplyService } from "./reply-service.js";
import type { TaskService } from "./task-service.js";
import type { TaskStore } from "./task-store.js";
import { expandClassification } from "./relevance.js";
import type { Classification, IncomingMessage, TaskRecord } from "./types.js";
import { detectReplyDepth, detectReplyStyle, isAcknowledgementOnly } from "./reply-style.js";
import { toErrorMessage, truncate } from "./util.js";
import { isFastReplyEligible } from "./fast-reply.js";
import { checkDirectReplySafety } from "./direct-reply-guard.js";
import {
  autoReplyNotifyPolicy,
  formatAutoReplyBody,
  isUncertainAutoReply,
} from "./auto-reply.js";
import { mergeBurst } from "./burst.js";

const ASSISTANT_LABEL = "（助手代答）";

export interface MeMentionFlowOptions {
  config: AppConfig;
  logger: Logger;
  intentService: IntentService;
  replyService: ReplyService;
  taskService: TaskService;
  tasks: TaskStore;
  audit: AuditLog;
  prepare(message: IncomingMessage, signal: AbortSignal): Promise<{
    enriched: IncomingMessage;
    burst: IncomingMessage[];
  }>;
  collectFollowups?(message: IncomingMessage, knownIds: Set<string>): Promise<IncomingMessage[]>;
  collectMentionThreads?(
    message: IncomingMessage,
    knownIds: Set<string>,
  ): Promise<{ followups: IncomingMessage[]; extraThreads: IncomingMessage[][] }>;
  handleExtraThreads?(threads: IncomingMessage[][], signal: AbortSignal): Promise<void>;
  routeRemainingParts?(message: IncomingMessage, parts: Classification[]): Promise<boolean>;
  linkMatterTask?(message: IncomingMessage, task: TaskRecord): Promise<void>;
  markProcessed(message: IncomingMessage): Promise<void>;
  safeReply(message: IncomingMessage, text: string): Promise<boolean>;
  safeReplyResult?(message: IncomingMessage, text: string): Promise<{ ok: boolean; messageId?: string }>;
  beginAutoReply?(input: {
    task: TaskRecord;
    message: IncomingMessage;
    confidence?: number;
  }): void | Promise<void>;
  cancelAutoReply?(input: {
    task: TaskRecord;
    message: IncomingMessage;
    reason?: string;
  }): void | Promise<void>;
  notifyAutoReply?(input: {
    task: TaskRecord;
    message: IncomingMessage;
    reply: string;
    sentMessageId?: string;
    kind?: "owner" | "auto";
    confidence?: number;
  }): Promise<void>;
  sendToApprover(text: string): Promise<boolean>;
  notifyMention?(input: {
    kind: "owner";
    message: IncomingMessage;
    classification?: Classification;
    reason?: string;
    analysis?: string;
    action: string;
    followups?: IncomingMessage[];
    extraThreads?: IncomingMessage[][];
  }): Promise<void> | void;
}

export class MeMentionFlow {
  constructor(private readonly options: MeMentionFlowOptions) {}

  async handle(message: IncomingMessage, signal: AbortSignal): Promise<void> {
    let outcome = "处理中";
    let finalClassification: Classification | undefined;
    let noticeFollowups: IncomingMessage[] = [];
    let noticeExtraThreads: IncomingMessage[][] = [];
    let noticeAnalysis: string | undefined;
    try {
    let { enriched, burst } = await this.options.prepare(message, signal);
    noticeFollowups = burst;
    const hasAttachmentsEarly = (enriched.attachments?.length ?? 0) > 0;
    if (!hasAttachmentsEarly && isAcknowledgementOnly(enriched.text)) {
      this.options.logger.info("mention skipped as acknowledgement", {
        messageId: message.messageId,
      });
      await this.options.markProcessed(message);
      for (const followup of burst) await this.options.markProcessed(followup);
      await this.options.audit.append({
        actor: { system: true },
        action: "mention_skipped",
        details: { messageId: message.messageId, reason: "acknowledgement" },
      });
      outcome = "纯确认/致谢，未进入回复流程";
      return;
    }
    let classification = await this.options.intentService.classifyOne(enriched, signal);
    finalClassification = classification;
    const knownIds = new Set([...(enriched.messageIds ?? []), message.messageId]);
    const collected = this.options.collectMentionThreads
      ? await this.options.collectMentionThreads(enriched, knownIds)
      : {
          followups: (await this.options.collectFollowups?.(enriched, knownIds)) ?? [],
          extraThreads: [] as IncomingMessage[][],
        };
    noticeExtraThreads = collected.extraThreads;
    if (collected.extraThreads.length > 0 && this.options.handleExtraThreads) {
      try {
        await this.options.handleExtraThreads(collected.extraThreads, signal);
      } catch (error) {
        this.options.logger.warn("split mention threads handling failed", {
          messageId: message.messageId,
          error: toErrorMessage(error),
        });
      }
    }
    const late = collected.followups;
    if (late.length > 0) {
      enriched = mergeBurst(enriched, late);
      burst = [...burst, ...late];
      noticeFollowups = burst;
      classification = await this.options.intentService.classifyOne(enriched, signal);
      finalClassification = classification;
      this.options.logger.info("late followups attached to mention", {
        messageId: message.messageId,
        count: late.length,
        messageIds: late.map((item) => item.messageId),
      });
    }
    if (classification?.actionability === "task") {
      const instruction = await this.options.intentService.classifyOwnerInstruction(enriched, signal);
      if (instruction.error) {
        this.options.logger.warn("owner mention blocked by model error", {
          messageId: message.messageId,
          error: instruction.error,
        });
        await this.options.sendToApprover(
          [
            instruction.error,
            `来源群：${enriched.chat.name ?? enriched.chat.id}`,
            `消息：${truncate(enriched.text.replace(/\s+/g, " "), 160)}`,
          ].join("\n"),
        );
        await this.options.markProcessed(message);
        for (const followup of burst) await this.options.markProcessed(followup);
        outcome = `模型判断失败：${instruction.error}`;
        return;
      }
      if (instruction.action === "hold") {
        this.options.logger.info("mention hold/cancel instruction skipped", {
          messageId: message.messageId,
          reason: instruction.reason,
        });
        await this.options.markProcessed(message);
        for (const followup of burst) await this.options.markProcessed(followup);
        await this.options.audit.append({
          actor: { system: true },
          action: "mention_hold_instruction",
          details: { messageId: message.messageId, reason: instruction.reason },
        });
        outcome = `按 owner 指令暂缓/取消：${instruction.reason}`;
        return;
      }
    }
    const parts = classification ? expandClassification(classification) : [];
    const taskParts = parts.filter(
      (part) =>
        part.actionability === "task" &&
        part.confidence >= this.options.config.filter.minTaskConfidence,
    );
    if (taskParts.length > 0) {
      let created = false;
      for (const [index, part] of taskParts.entries()) {
        const task = await this.options.taskService.ensureTask(
          enriched,
          part,
          "mention_me",
          { isolated: taskParts.length > 1, noMessageLink: index > 0 },
        );
        if (task) {
          created = true;
          await this.options.linkMatterTask?.(message, task);
        }
      }
      if (created) {
        const remaining = parts.filter((part) => !taskParts.includes(part));
        if (remaining.length && await this.options.routeRemainingParts?.(enriched, remaining) === false) {
          outcome = "已建任务，其他事项通知待重试";
          return;
        }
        await this.options.markProcessed(message);
        for (const followup of burst) await this.options.markProcessed(followup);
        outcome = `已创建 ${taskParts.length} 个任务`;
        return;
      }
    }
    const style = detectReplyStyle(enriched, this.options.config.reply);
    const hasAttachments = (enriched.attachments?.length ?? 0) > 0;
    const depth = hasAttachments
      ? "detail"
      : detectReplyDepth(enriched, this.options.config.reply);
    let decision = await this.options.replyService.shouldReplyToMention(
      enriched,
      classification,
    );
    if (!decision.reply && hasAttachments) {
      decision = { reply: true, reason: "owner mention with attachment" };
    }
    if (!decision.reply) {
      this.options.logger.info("mention skipped by reply necessity", {
        messageId: message.messageId,
        reason: decision.reason,
      });
      await this.options.markProcessed(message);
      for (const followup of burst) await this.options.markProcessed(followup);
      await this.options.audit.append({
        actor: { system: true },
        action: "mention_skipped",
        details: { messageId: message.messageId, reason: decision.reason },
      });
      outcome = `未代答：${decision.reason}`;
      return;
    }
    const task = await this.options.replyService.createReplyTask(enriched, classification);
    if (
      task.archivedAt ||
      (task.messageIds.includes(message.messageId) &&
        ["done", "rejected", "canceled", "expired"].includes(task.state))
    ) {
      this.options.logger.info("mention skipped for terminal task", {
        messageId: message.messageId,
        taskId: task.id,
        state: task.state,
      });
      await this.options.markProcessed(message);
      for (const followup of burst) await this.options.markProcessed(followup);
      outcome = `任务已${task.archivedAt ? "归档" : `处于 ${task.state} 状态`}，未处理`;
      return;
    }
    const autoReply =
      this.options.config.policy.autoReplyOnMention &&
      classification?.actionability !== "task" &&
      (classification?.confidence ?? 0) >= this.options.config.filter.minTaskConfidence;
    const fastReply = isFastReplyEligible({
      text: enriched.text,
      confidence: classification?.confidence,
      actionability: classification?.actionability,
      policy: this.options.config.reply.fastReply ?? {
        enabled: true,
        maxChars: 160,
        minConfidence: 0.85,
      },
    });
    // An attachment requires a detailed draft, never implicit permission to send.
    if (!hasAttachments && (autoReply || fastReply)) {
      const startedAutoReply = depth !== "ack";
      if (startedAutoReply) {
        await this.options.beginAutoReply?.({
          task,
          message: enriched,
          ...(classification?.confidence !== undefined
            ? { confidence: classification.confidence }
            : {}),
        });
      }
      try {
        const reply =
          depth === "ack"
            ? "收到"
            : await this.options.replyService.draft(enriched, style, signal, depth);
        const safeText = this.sanitize(reply);
        if (message.chat.kind === "group" && isUncertainAutoReply(safeText)) {
          this.options.logger.warn("auto reply uncertain; falling back to approval", {
            taskId: task.id,
          });
          throw new Error("direct reply uncertain; needs owner approval");
        }
        if (message.chat.kind === "group") {
          const guard = checkDirectReplySafety(safeText);
          if (!guard.ok) {
            this.options.logger.warn("auto reply blocked by safety guard; falling back to approval", {
              taskId: task.id,
              reasons: guard.reasons,
            });
            throw new Error(`direct reply blocked: ${guard.reasons.join(",")}`);
          }
        }
        const body = formatAutoReplyBody({
          text: safeText,
          kind: "owner",
          ...(classification?.confidence !== undefined
            ? { confidence: classification.confidence }
            : {}),
          showConfidence: autoReplyNotifyPolicy(this.options.config).showConfidence,
        });
        const sent = this.options.safeReplyResult
          ? await this.options.safeReplyResult(message, body)
          : { ok: await this.options.safeReply(message, body) };
        if (!sent.ok) throw new Error("reply failed");
        await this.complete(task);
        await this.options.audit.append({
          actor: { system: true },
          action: "mention_auto_replied",
          taskId: task.id,
          details: { messageId: message.messageId, style },
        });
        try {
          await this.options.notifyAutoReply?.({
            task,
            message,
            reply: safeText,
            kind: "owner",
            ...(sent.messageId ? { sentMessageId: sent.messageId } : {}),
            ...(classification?.confidence !== undefined
              ? { confidence: classification.confidence }
              : {}),
          });
        } catch (error) {
          this.options.logger.warn("failed to notify auto reply card", {
            taskId: task.id,
            error: toErrorMessage(error),
          });
        }
        await this.options.markProcessed(message);
        for (const followup of burst) await this.options.markProcessed(followup);
        noticeAnalysis = safeText;
        outcome = "已自动回复群消息，并私聊通知";
        return;
      } catch (error) {
        if (startedAutoReply) {
          await this.options.cancelAutoReply?.({
            task,
            message: enriched,
            reason: "已转为审批",
          });
        }
        this.options.logger.error("auto reply failed; falling back to approval", {
          taskId: task.id,
          error: toErrorMessage(error),
        });
      }
    }
    try {
      await this.options.replyService.sendReplyApproval(task, message, enriched, depth);
      await this.options.markProcessed(message);
      for (const followup of burst) await this.options.markProcessed(followup);
      outcome = "已发起代答审批";
    } catch (error) {
      this.options.logger.error("failed to send reply approval", {
        taskId: task.id,
        error: toErrorMessage(error),
      });
      const notified = await this.options.sendToApprover(
        `有人 @你，但审批卡发送失败：${truncate(message.text, 200)}\n发送人：${message.sender.displayName ?? message.sender.id}`,
      );
      if (notified) await this.options.markProcessed(message);
      outcome = `代答审批发送失败：${toErrorMessage(error)}`;
    }
    } catch (error) {
      outcome = `处理失败：${toErrorMessage(error)}`;
      throw error;
    } finally {
      try {
        await this.options.notifyMention?.({
          kind: "owner",
          message,
          ...(finalClassification ? { classification: finalClassification } : {}),
          ...(noticeAnalysis ? { analysis: noticeAnalysis } : {}),
          action: outcome,
          followups: noticeFollowups,
          extraThreads: noticeExtraThreads,
        });
      } catch (error) {
        this.options.logger.warn("failed to notify owner mention analysis", {
          messageId: message.messageId,
          error: toErrorMessage(error),
        });
      }
    }
  }

  private async complete(task: TaskRecord): Promise<void> {
    task.state = "done";
    task.updatedAt = Date.now();
    await this.options.tasks.save(task);
  }

  private sanitize(text: string): string {
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  }
}
