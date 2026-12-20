import type { AppConfig } from "./config.js";
import type { GroupKnowledge, ScopedGroupKnowledge } from "./group-knowledge.js";
import type { GroupKnowledgeService } from "./group-knowledge-service.js";
import type { GroupWorkspaceLayout } from "./group-workspace.js";
import type { Logger } from "./logger.js";
import type { OwnerTargetStore } from "./owner-target.js";
import type { PlatformAdapter } from "./ports.js";
import { formatLocalTime, readJsonFile, toErrorMessage, truncate, writeJsonAtomic } from "./util.js";

export interface OwnerGroupAdminServiceOptions {
  config: AppConfig;
  configPath?: string;
  platform: PlatformAdapter;
  ownerTargets: OwnerTargetStore;
  groupKnowledge: ScopedGroupKnowledge;
  groupKnowledgeService: GroupKnowledgeService;
  ensureWorkspace(
    chatId: string,
    name?: string,
    project?: {
      primary?: string[];
      core?: string[];
      reference?: string[];
      secondary?: string[];
    },
    workspace?: GroupWorkspaceLayout,
  ): Promise<void>;
  matchGroups(key: string): AppConfig["platforms"]["feishu"]["groups"];
  ownerOpenId(): string | undefined;
  logger: Logger;
}

export class OwnerGroupAdminService {
  constructor(private readonly options: OwnerGroupAdminServiceOptions) {}

  async getGroupKnowledge(arg: string): Promise<string> {
    await this.options.groupKnowledgeService.refreshAll();
    const profiles = this.options.groupKnowledge.list();
    if (profiles.length === 0) return "还没有群画像。";
    const key = arg.trim();
    const selected = key
      ? profiles.filter(
          (profile) => profile.chatId === key || profile.name === key || profile.product === key,
        )
      : profiles;
    if (selected.length === 0) return `找不到群画像：${key}`;
    return selected
      .map((profile) =>
        [
          `群：${profile.name} (${profile.chatId})`,
          `产品：${profile.product}`,
          `摘要：${profile.summary}`,
          `功能：${profile.features.join("、") || "待补充"}`,
          `我的方向：${profile.ownerDirection || "待补充"}`,
          `我的关键词：${profile.ownerKeywords.join("、") || "待补充"}`,
          `依赖：${profile.dependsOn.join("、") || "无"}`,
          `排除：${profile.excludes.join("、") || "无"}`,
          `术语：${Object.entries(profile.terms)
            .map(([term, meaning]) => `${term}=${meaning}`)
            .join("；") || "待补充"}`,
          `会话代际：e${profile.sessionEpoch}`,
          `来源：${profile.source}｜置信度：${profile.confidence}｜更新：${new Date(profile.updatedAt).toLocaleString()}`,
        ].join("\n"),
      )
      .join("\n\n");
  }

  listOwnerTargets(): string {
    const ownerId = this.options.ownerOpenId();
    if (!ownerId) return "owner 未绑定。";
    const targets = this.options.ownerTargets.list(ownerId);
    if (targets.length === 0) return "当前没有私聊关联目标。";
    return [
      "当前私聊目标：",
      ...targets.map(
        (target, index) =>
          `${index + 1}. ${target.chatName ?? target.chatId} chatId=${target.chatId}${target.sourceMessageId ? ` messageId=${target.sourceMessageId}` : ""}`,
      ),
      "用 /目标 <编号|chatId|messageId> 选择。",
    ].join("\n");
  }

  selectOwnerTarget(arg: string): string {
    const ownerId = this.options.ownerOpenId();
    if (!ownerId) return "owner 未绑定。";
    const target = this.options.ownerTargets.select(ownerId, arg.trim());
    if (!target) return "找不到目标，用 /目标 查看列表。";
    return `已选择目标：${target.chatName ?? target.chatId} ${target.sourceMessageId ?? ""}`.trim();
  }

  async setGroupResponsibility(arg: string): Promise<string> {
    const match = arg.trim().match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) return "用法：/职责 <群名|chatId> <职责说明>";
    const key = match[1] ?? "";
    const description = (match[2] ?? "").trim();
    const group = this.options.config.platforms.feishu.groups.find(
      (item) => item.chatId === key || item.name === key,
    );
    if (!group) return `找不到群：${key}`;
    group.responsibility = {
      summary: description,
      owns: [],
      dependsOn: [],
      excludes: [],
      notes: "",
    };
    const path = this.options.configPath;
    if (path) {
      try {
        const raw = await readJsonFile<Record<string, any>>(path, {});
        const groups = raw.platforms?.feishu?.groups;
        if (Array.isArray(groups)) {
          const target = groups.find((item: any) => item?.chatId === group.chatId);
          if (target) target.responsibility = group.responsibility;
        }
        await writeJsonAtomic(path, raw);
      } catch (error) {
        this.options.logger.warn("failed to persist group responsibility", {
          chatId: group.chatId,
          error: toErrorMessage(error),
        });
      }
    }
    await this.options.ensureWorkspace(group.chatId, group.name, group.project, group.workspace);
    await this.options.groupKnowledgeService.refreshAll();
    await this.options.groupKnowledge.bumpSessionEpoch(group.chatId);
    return `已设置「${group.name ?? group.chatId}」职责：${description}`;
  }

  async queryGroupMessages(arg: string): Promise<string> {
    return this.queryConversationMessages(arg, false);
  }

  async queryMentions(arg: string): Promise<string> {
    return this.queryConversationMessages(arg, true);
  }

  async setOwnerFocus(
    arg: string,
    kind: "direction" | "keywords",
  ): Promise<string> {
    const match = arg.trim().match(/^(\S+)\s+([\s\S]+)$/);
    if (!match) {
      return kind === "direction"
        ? "用法：/方向 <群名|chatId> <说明>"
        : "用法：/关键词 <群名|chatId> <关键词1,关键词2>";
    }
    const key = match[1] ?? "";
    const value = (match[2] ?? "").trim();
    if (!value) return kind === "direction" ? "方向不能为空。" : "关键词不能为空。";
    const group = this.options.config.platforms.feishu.groups.find(
      (item) => item.chatId === key || item.name === key,
    );
    if (!group) return `找不到群：${key}`;
    const existing = group.ownerFocus ?? { summary: "", keywords: [] };
    group.ownerFocus =
      kind === "direction"
        ? { ...existing, summary: value }
        : {
            ...existing,
            keywords: [...new Set(value.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean))],
          };
    await this.persistGroupOwnerFocus(group);
    await this.options.groupKnowledgeService.refreshAll();
    const epoch = await this.options.groupKnowledge.bumpSessionEpoch(group.chatId);
    const profile = this.options.groupKnowledge.get(group.chatId);
    return `已设置「${group.name ?? group.chatId}」${kind === "direction" ? "研发方向" : "研发关键词"}：${
      kind === "direction" ? group.ownerFocus.summary : group.ownerFocus.keywords.join("、")
    }\n会话代际：e${epoch}`;
  }

  private async persistGroupOwnerFocus(
    group: AppConfig["platforms"]["feishu"]["groups"][number],
  ): Promise<void> {
    const path = this.options.configPath;
    if (!path) return;
    try {
      const raw = await readJsonFile<Record<string, any>>(path, {});
      const groups = raw.platforms?.feishu?.groups;
      if (Array.isArray(groups)) {
        const target = groups.find((item: any) => item?.chatId === group.chatId);
        if (target) target.ownerFocus = group.ownerFocus;
      }
      await writeJsonAtomic(path, raw);
    } catch (error) {
      this.options.logger.warn("failed to persist owner focus", {
        chatId: group.chatId,
        error: toErrorMessage(error),
      });
    }
  }

  private async queryConversationMessages(arg: string, mentionsOnly: boolean): Promise<string> {
    if (!this.options.platform.capabilities().groupHistory) {
      return "当前平台不支持群历史查询。";
    }
    const match = arg.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) return mentionsOnly
      ? "用法：/提及 <群名关键词> [数量]"
      : "用法：/群消息 <群名关键词> [关键词] [数量]";
    const key = match[1] ?? "";
    let rest = (match[2] ?? "").trim();
    let limit = 20;
    const limitMatch = rest.match(/^(.*?)(?:\s+|^)(\d{1,3})$/);
    if (limitMatch) {
      limit = Math.max(1, Math.min(50, Number(limitMatch[2])));
      rest = (limitMatch[1] ?? "").trim();
    }
    const candidates = this.options.matchGroups(key);
    if (candidates.length === 0) {
      if (key.startsWith("oc_")) {
        return "请用群名关键词查询，不需要输入 chatId。";
      }
      return `找不到群：${key}\n可用群：\n${this.options.config.platforms.feishu.groups.map((group) => `- ${group.name ?? group.chatId}`).join("\n")}`;
    }
    if (candidates.length > 1) {
      return [
        `匹配到多个群，请用更完整的群名：`,
        ...candidates.map((group) => `- ${group.name ?? "未命名群"}`),
      ].join("\n");
    }
    const group = candidates[0]!;
    const chatId = group.chatId;
    const endTime = Date.now();
    const startTime = endTime - 7 * 24 * 3600_000;
    let result;
    try {
      result = await this.options.platform.listMessages({
        chatId,
        startTime,
        endTime,
        maxPages: 5,
        maxMessages: 200,
      });
    } catch (error) {
      return `查询群消息失败：${toErrorMessage(error)}`;
    }
    const ownerId = this.options.ownerOpenId();
    const botId =
      (this.options.platform as { getBotOpenId?: () => string | undefined }).getBotOpenId?.() ??
      this.options.config.platforms.feishu.botOpenId;
    const keyword = rest.trim();
    const terms = keyword
      .split(/[\s,，。；;、:：]+/)
      .map((term) => term.trim())
      .filter((term) => term.length >= 2);
    const messages = result.messages
      .filter((message) => message.senderType === "user" && message.text.trim())
      .filter((message) =>
        !mentionsOnly ||
        message.mentions.some((mention) => mention.id === ownerId || mention.id === botId),
      )
      .filter((message) => {
        if (!keyword) return true;
        const haystack = `${message.text}\n${message.sender.displayName ?? ""}`;
        if (haystack.includes(keyword)) return true;
        return terms.length > 0 && terms.every((term) => haystack.includes(term));
      })
      .slice(-limit);
    if (messages.length === 0) {
      return `没有找到符合条件的群消息。\n群：${group.name ?? "未命名群"}\n时间范围：最近 7 天${keyword ? `\n关键词：${keyword}` : ""}`;
    }
    const names = new Map<string, string>();
    for (const message of messages) {
      if (message.sender.displayName) {
        names.set(message.sender.id, message.sender.displayName);
        continue;
      }
      if (names.has(message.sender.id)) continue;
      try {
        names.set(
          message.sender.id,
          (await this.options.platform.fetchUserName?.(message.sender.id)) ?? "成员",
        );
      } catch {
        names.set(message.sender.id, "成员");
      }
    }
    const title = mentionsOnly ? "@提及" : "群消息";
    return [
      `${title}｜群：${group.name ?? "未命名群"}`,
      `时间范围：最近 7 天${keyword ? `｜关键词：${keyword}` : ""}｜显示最近 ${messages.length} 条`,
      `打开群聊：https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`,
      "",
      ...messages.map((message) => {
        const link = message.messageLink ? ` [打开](${message.messageLink})` : "";
        return `${formatLocalTime(message.createdAt)} ${names.get(message.sender.id) ?? "成员"}（${message.messageId}）${link}：${truncate(message.text.replace(/\s+/g, " "), 300)}`;
      }),
    ].join("\n");
  }

}
