import type { AuditLog } from "./audit.js";
import type { Logger } from "./logger.js";
import type { PendingStore } from "./pending-store.js";
import type { PendingCard } from "./pending-store.js";
import type { PlatformAdapter } from "./ports.js";
import type { TokenBucket } from "./rate-limit.js";
import type { TaskStore } from "./task-store.js";
import type { IncomingMessage, PlatformAction, TaskRecord } from "./types.js";
import type { ReplyStyle } from "./reply-style.js";
import type { OwnerCommand } from "./owner-command.js";
import { canTransition } from "./task-state.js";
import { sha256, truncate } from "./util.js";

export interface OwnerCommandServiceOptions {
  pending: PendingStore;
  tasks: TaskStore;
  audit: AuditLog;
  platform: PlatformAdapter;
  sendLimiter: TokenBucket;
  ownerOpenId(): string | undefined;
  replyOptions: { defaultStyle: ReplyStyle };
  analysisTimeoutMs: number;
  askOpenCode(
    message: IncomingMessage,
    style: ReplyStyle,
    signal: AbortSignal,
  ): Promise<string>;
  approveReply(action: PlatformAction, pending: PendingCard): Promise<boolean>;
  sendReplyManagementCard(message: IncomingMessage): Promise<boolean>;
  setGroupResponsibility(arg: string): Promise<string>;
  manageWorkspace(arg: string): Promise<string>;
  diagnoseProject(arg: string): Promise<string>;
  modelReport(): Promise<string>;
  listTasks(arg: string): Promise<string>;
  reanalyzeTasks(arg: string): Promise<string>;
  archiveTasks(arg: string): Promise<string>;
  restoreTask(arg: string): Promise<string>;
  purgeTasks(arg: string): Promise<string>;
  listTombstones(arg: string): Promise<string>;
  cancelTasks(arg: string): Promise<string>;
  taskSessions(arg: string): Promise<string>;
  listSessions(arg: string): Promise<string>;
  allowPermission(arg: string): Promise<string>;
  denyPermission(arg: string): Promise<string>;
  setOwnerFocus(arg: string, kind: "direction" | "keywords"): Promise<string>;
  analyzeTask(arg: string): Promise<string>;
  queryGroupMessages(arg: string): Promise<string>;
  analyzeGroupMessages(arg: string): Promise<string>;
  queryMentions(arg: string): Promise<string>;
  listOwnerTargets(): string;
  selectOwnerTarget(arg: string): string;
  getGroupKnowledge(arg: string): Promise<string>;
  manageMemory?(message: IncomingMessage, arg: string): Promise<string>;
  logger: Logger;
}

export class OwnerCommandService {
  constructor(private readonly options: OwnerCommandServiceOptions) {}

  async handle(message: IncomingMessage, command: OwnerCommand): Promise<string> {
    const ownerId = this.options.ownerOpenId();
    if (!ownerId) return "owner 未绑定，无法执行命令。";
    if (message.sender.id !== ownerId) return "无权操作。";
    if (command.command === "help") {
      return [
        "可用命令：",
        "/列表                  查看待审批代答",
        "/改写 <新内容>         替换最近一条草稿",
        "/重写 <要求>           重新生成最近一条草稿",
        "/发送                  发送最近一条草稿",
        "/取消 [编号|taskId]    取消指定或最近一条",
        "/回复管理              查看并撤回最近回复",
        "/职责 <群名|chatId> <说明>  设置群职责画像",
        "/工作空间 <群名|chatId> [root] 查看/设置工作空间",
        "/工作空间 <群名|chatId> 添加 <名称> <路径> [说明]",
        "/工作空间 <群名|chatId> 删除 <名称>",
        "/工作空间 <群名|chatId> 测试|检查 <名称> <命令>",
        "/工作空间 <群名|chatId> 自动 自动发现 worktrees 项目",
        "/诊断 <群名|chatId> 检查项目路径、fs-root 白名单和配置建议",
        "/模型                  查看筛选/分析/回复模型链、健康统计与切换建议",
        "/任务 [群名] [状态] [数量] 查看任务，默认不含归档",
        "/任务整理 [群名] [candidate|needs_info|归档] [天数] 查看待整理或归档任务",
        "/任务分析 [群名|taskId] [状态] [数量] 后台重新分析",
        "/任务取消 <taskId,...> 停止运行中的分析/执行",
        "/任务清理 <taskId,...> [确认] 真正删除任务，保留 tombstone/审计",
        "/任务归档 <taskId|群名> [确认] 归档，不删除",
        "/任务恢复 <taskId> 从归档恢复",
        "/任务墓碑 [群名] 查看已删除任务（tombstone，只读）",
        "/任务会话 <taskId> 查看任务关联的 session",
        "/会话 [群名|私聊|存储] 查看各群/私聊的 session 与存储位置",
        "/允许 [requestId] 批准 OpenCode 权限请求",
        "/拒绝 [requestId] 拒绝 OpenCode 权限请求",
        "/方向 <群名|chatId> <说明> 设置我在该群的研发方向",
        "/关键词 <群名|chatId> <关键词1,关键词2> 设置我在该群的研发关键词",
        "/分析 <taskId> 手动触发待分析任务",
        "/群消息分析 <群名关键词> [数量] 主动生成群消息分析卡片",
        "/群消息 <群名关键词> [关键词] [数量] 查询群消息",
        "/提及 <群名关键词> [数量] 查询 @我/@机器人 的消息",
        "/目标 [编号|chatId|messageId] 查看/选择私聊目标",
        "/记忆 [第N页] [关键词] 查看决策与截止日期",
        "/记忆 置顶|取消置顶 <编号>  确认当前版本或取消置顶",
        "/画像 [群名|chatId]      查看群初始画像",
      ].join("\n");
    }
    if (command.command === "memory") {
      if (message.chat.kind !== "direct") return "仅限主人私聊操作。";
      return this.options.manageMemory?.(message, command.arg) ?? "记忆管理未启用。";
    }
    if (command.command === "profile") {
      return this.options.getGroupKnowledge(command.arg);
    }
    if (command.command === "target") {
      return command.arg
        ? this.options.selectOwnerTarget(command.arg)
        : this.options.listOwnerTargets();
    }
    if (command.command === "responsibility") {
      if (!command.arg) return "用法：/职责 <群名|chatId> <职责说明>";
      return this.options.setGroupResponsibility(command.arg);
    }
    if (command.command === "workspace") {
      if (!command.arg) return "用法：/工作空间 <群名|chatId> [root|添加|删除|自动|清空]";
      return this.options.manageWorkspace(command.arg);
    }
    if (command.command === "tasks") {
      return this.options.listTasks(command.arg);
    }
    if (command.command === "task_analyze") {
      return this.options.reanalyzeTasks(command.arg);
    }
    if (command.command === "task_cancel") {
      return this.options.cancelTasks(command.arg);
    }
    if (command.command === "task_purge") {
      return this.options.purgeTasks(command.arg);
    }
    if (command.command === "task_archive") {
      return this.options.archiveTasks(command.arg);
    }
    if (command.command === "permission_allow") {
      return this.options.allowPermission(command.arg);
    }
    if (command.command === "permission_deny") {
      return this.options.denyPermission(command.arg);
    }
    if (command.command === "task_sessions") {
      if (!command.arg) return "用法：/任务会话 <taskId>";
      return this.options.taskSessions(command.arg);
    }
    if (command.command === "sessions") {
      return this.options.listSessions(command.arg);
    }
    if (command.command === "task_tombstones") {
      return this.options.listTombstones(command.arg);
    }
    if (command.command === "task_restore") {
      if (!command.arg) return "用法：/任务恢复 <taskId>";
      return this.options.restoreTask(command.arg);
    }
    if (command.command === "diagnose") {
      if (!command.arg) return "用法：/诊断 <群名|chatId>";
      return this.options.diagnoseProject(command.arg);
    }
    if (command.command === "model") {
      return this.options.modelReport();
    }
    if (command.command === "direction") {
      return this.options.setOwnerFocus(command.arg, "direction");
    }
    if (command.command === "keywords") {
      return this.options.setOwnerFocus(command.arg, "keywords");
    }
    if (command.command === "analyze") {
      if (!command.arg) return "用法：/分析 <taskId>";
      return this.options.analyzeTask(command.arg);
    }
    if (command.command === "analyze_group") {
      if (!command.arg) return "用法：/群消息分析 <群名关键词> [数量]";
      return this.options.analyzeGroupMessages(command.arg);
    }
    if (command.command === "group_messages") {
      if (!command.arg) return "用法：/群消息 <群名关键词> [关键词] [数量]";
      return this.options.queryGroupMessages(command.arg);
    }
    if (command.command === "mentions") {
      if (!command.arg) return "用法：/提及 <群名关键词> [数量]";
      return this.options.queryMentions(command.arg);
    }
    if (command.command === "replies") {
      const sent = await this.options.sendReplyManagementCard(message);
      return sent ? "" : "回复卡片发送失败。";
    }
    const list = this.replyPendingList();
    if (command.command === "list") {
      if (list.length === 0) return "当前没有待处理的代答草稿。";
      const lines = ["待审批代答："];
      list.forEach(([, card], index) => {
        lines.push(`${index + 1}. ${card.taskId}  ${truncate(card.draft ?? "(无草稿)", 40)}`);
      });
      lines.push("用 /取消 <编号|taskId> 撤销指定草稿。");
      return lines.join("\n");
    }
    let target: [string, PendingCard] | undefined;
    if (command.command === "cancel" && command.arg) {
      target = this.resolveReplyPending(list, command.arg);
      if (!target) return "找不到指定的草稿，用 /列表 查看编号。";
    } else {
      target = list[0];
      if (!target) return "当前没有待处理的代答草稿。";
    }
    const [key, pending] = target;
    const task = await this.options.tasks.get(pending.taskId);
    if (command.command === "cancel") {
      this.options.pending.delete(key);
      await this.options.pending.flush();
      if (task && canTransition(task.state, "canceled")) {
        task.state = "canceled";
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
      }
      await this.options.audit.append({
        actor: message.sender,
        action: "question_cancelled",
        taskId: pending.taskId,
        details: { messageId: pending.sourceMessageId },
      });
      return `已取消 ${pending.taskId}，草稿不会发送。`;
    }
    if (command.command === "send") {
      const action: PlatformAction = {
        platform: message.platform,
        actionId: `dm:${message.messageId}`,
        taskId: pending.taskId,
        planHash: pending.planHash,
        action: "approve",
        ...(pending.chatId ? { chatId: pending.chatId } : {}),
        ...(pending.sourceMessageId ? { messageId: pending.sourceMessageId } : {}),
        actor: message.sender,
      };
      const sent = await this.options.approveReply(action, pending);
      return sent ? "已按当前草稿发送到群里。" : "发送失败，草稿已保留。";
    }
    if (!command.arg) {
      return command.command === "rewrite" ? "用法：/改写 <新内容>" : "用法：/重写 <要求>";
    }
    let draft = command.arg;
    if (command.command === "regenerate") {
      const original = this.replyOriginal(pending, task);
      if (!original) return "缺少原消息，无法重写。";
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("rewrite timed out")),
        this.options.analysisTimeoutMs,
      );
      try {
        draft = await this.options.askOpenCode(
          { ...original, text: `${original.text}\n\n请按以下要求重写：${command.arg}` },
          pending.style ?? this.options.replyOptions.defaultStyle,
          controller.signal,
        );
      } finally {
        clearTimeout(timer);
      }
    }
    const planHash = sha256(
      `${pending.taskId}:${pending.sourceMessageId}:${pending.style ?? ""}:${draft}`,
    ).slice(0, 16);
    const updated = { ...pending, draft, planHash, createdAt: Date.now() };
    this.options.pending.set(key, updated);
    await this.options.pending.flush();
    await this.resendReplyCard(updated, task);
    return command.command === "rewrite" ? "已更新草稿，审批卡已重发。" : "已重写并重发审批卡。";
  }

  private replyPendingList(): Array<[string, PendingCard]> {
    return this.options.pending
      .snapshot()
      .filter(([key, card]) => key.endsWith(":reply") && card.mode === "reply")
      .sort((a, b) => b[1].createdAt - a[1].createdAt);
  }

  private resolveReplyPending(
    list: Array<[string, PendingCard]>,
    arg: string,
  ): [string, PendingCard] | undefined {
    const value = arg.trim();
    if (/^\d+$/.test(value)) return list[Number(value) - 1];
    return list.find(
      ([key, card]) =>
        key === `${value}:reply` ||
        card.taskId === value ||
        card.taskId.endsWith(value),
    );
  }

  private replyOriginal(pending: PendingCard, task?: TaskRecord): IncomingMessage | undefined {
    if (!pending.chatId || !pending.sourceMessageId) return undefined;
    return {
      platform: pending.platform,
      messageId: pending.sourceMessageId,
      chat: { id: pending.chatId, kind: "group" },
      sender: { platform: pending.platform, id: pending.actorId },
      senderType: "user",
      text: task?.excerpt ?? "",
      mentions: [],
      createdAt: task?.createdAt ?? Date.now(),
      rawType: "text",
    };
  }

  private async resendReplyCard(pending: PendingCard, task?: TaskRecord): Promise<void> {
    const ownerId = this.options.ownerOpenId();
    if (!ownerId) throw new Error("owner is not bound; cannot send approval card");
    const view = {
      taskId: pending.taskId,
      planHash: pending.planHash,
      mode: "reply" as const,
      title:
        pending.style === "detailed"
          ? "对方要求详细回答，将给出完整信息"
          : "将用极简格式代答",
      summary: task?.title ?? pending.draft ?? "代答草稿",
      ...(pending.draft ? { draft: pending.draft } : {}),
      chatId: pending.chatId ?? "",
      sourceMessageId: pending.sourceMessageId ?? "",
      senderId: pending.actorId,
      repo: "—",
      baseBranch: "—",
      targetBranch: "—",
      commands: [],
      risks: ["代答会以机器人身份发送并标注（助手代答）"],
      acceptanceCriteria: ["引用原消息", "简洁回复，除非对方要求详细"],
      openQuestions: [],
    };
    const outbound = this.options.platform.renderApproval(view);
    await this.options.sendLimiter.take();
    const result = await this.options.platform.send({ kind: "user", userId: ownerId }, outbound);
    if (task && result.messageId) {
      task.approvalMessageId = result.messageId;
      await this.options.tasks.save(task);
    }
    this.options.pending.set(`${pending.taskId}:reply`, {
      ...pending,
      ...(result.messageId ? { messageId: result.messageId } : {}),
      createdAt: Date.now(),
    });
    await this.options.pending.flush();
  }
}
