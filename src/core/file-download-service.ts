import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AuditLog } from "./audit.js";
import type { AppConfig } from "./config.js";
import type { ChatContextStore } from "./chat-context.js";
import type { GroupWorkspaceManager } from "./group-workspace.js";
import type { LlmClient } from "./relevance.js";
import type { Logger } from "./logger.js";
import type { OwnerTargetStore } from "./owner-target.js";
import type { PlatformAdapter } from "./ports.js";
import type { IncomingMessage } from "./types.js";
import { parseJsonLoose } from "./relevance.js";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";

interface FileDownloadRecord {
  messageId: string;
  fileKey: string;
  path: string;
  downloadedAt: number;
  bytes: number;
  sha256: string;
}

export interface FileDownloadServiceOptions {
  config: AppConfig;
  stateDir: string;
  platform: PlatformAdapter;
  chatContext: ChatContextStore;
  ownerOpenId(): string | undefined;
  ownerTargets: OwnerTargetStore;
  findGroupMentionedIn(text: string): AppConfig["platforms"]["feishu"]["groups"][number] | undefined;
  groupWorkspace: GroupWorkspaceManager;
  resolveWorkspaceProjects(chatId: string): Promise<Array<{ name: string; path: string }>>;
  llm: LlmClient;
  safeReply(message: IncomingMessage, text: string): Promise<unknown>;
  markProcessed(message: IncomingMessage): Promise<unknown>;
  audit: AuditLog;
  logger: Logger;
}

export class FileDownloadService {
  private loaded = false;
  private readonly records = new Map<string, FileDownloadRecord>();

  constructor(private readonly options: FileDownloadServiceOptions) {}

  fileDownloadKey(messageId: string, fileKey: string): string {
    return `${messageId}:${fileKey}`;
  }

  localDay(ts = Date.now()): string {
    const date = new Date(ts);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = await readJsonFile<{ version: 1; records: FileDownloadRecord[] }>(
        join(this.options.stateDir, "file-downloads.json"),
        { version: 1, records: [] },
      );
      for (const record of data.records ?? []) {
        if (!record?.messageId || !record.fileKey || !record.path) continue;
        this.records.set(this.fileDownloadKey(record.messageId, record.fileKey), record);
      }
    } catch (error) {
      this.options.logger.warn("failed to load file download records", { error: toErrorMessage(error) });
    }
  }

  private async flush(): Promise<void> {
    try {
      await writeJsonAtomic(join(this.options.stateDir, "file-downloads.json"), {
        version: 1,
        records: [...this.records.values()],
      });
    } catch (error) {
      this.options.logger.warn("failed to persist file download records", { error: toErrorMessage(error) });
    }
  }

  private isFileDownloadRequest(text: string): boolean {
    return /(下载|保存|放到|存到|拿到)/i.test(text);
  }

  async handle(message: IncomingMessage): Promise<boolean> {
    if (message.sender.id !== this.options.ownerOpenId()) return false;
    if (!this.isFileDownloadRequest(message.text)) return false;
    await this.load();
    if (!this.options.platform.fetchResource) {
      await this.options.safeReply(message, "当前平台没有文件下载能力");
      await this.options.markProcessed(message);
      return true;
    }
    const ownerId = this.options.ownerOpenId();
    const ownerTarget = ownerId ? this.options.ownerTargets.get(ownerId) : undefined;
    const group = message.chat.kind === "group"
      ? this.options.config.platforms.feishu.groups.find((item) => item.chatId === message.chat.id)
      : this.options.findGroupMentionedIn(message.text) ??
        (ownerTarget
          ? this.options.config.platforms.feishu.groups.find((item) => item.chatId === ownerTarget.chatId)
          : undefined);
    if (!group) {
      await this.options.safeReply(message, "请说明要下载哪个群的文件，例如：把项目群里的文件下载到 docs");
      await this.options.markProcessed(message);
      return true;
    }
    const chatKey = `feishu:${group.chatId}`;
    const recent = this.options.chatContext.recent(chatKey, 80);
    const wantedName = message.text.match(/[^\s，。；;]+?\.(?:md|docx?|pdf|xlsx?|txt|json|zip|tar|gz)/i)?.[0];
    const files = recent
      .flatMap((item) => (item.attachments ?? []).filter((attachment) => attachment.kind === "file" && attachment.key).map((attachment) => ({ messageId: item.messageId, attachment, at: item.at })))
      .filter((item) => !wantedName || (item.attachment.name ?? "").includes(wantedName))
      .sort((a, b) => b.at - a.at);
    if (files.length === 0) {
      await this.options.safeReply(message, `没有在「${group.name ?? group.chatId}」最近上下文中找到文件`);
      await this.options.markProcessed(message);
      return true;
    }
    let selected = files[0]!;
    if (files.length > 1 || !wantedName) {
      const picked = await this.pickFileCandidate(message.text, files, group);
      if (picked === null) {
        await this.options.safeReply(
          message,
          `找到多个文件，请明确是哪个：\n${files.slice(0, 5).map((item, index) => `${index + 1}. ${item.attachment.name ?? item.messageId}`).join("\n")}`,
        );
        await this.options.markProcessed(message);
        return true;
      }
      if (picked !== undefined) selected = files[picked]!;
    }
    const recordKey = this.fileDownloadKey(selected.messageId, selected.attachment.key!);
    const previousDownload = this.records.get(recordKey);
    if (
      previousDownload &&
      this.localDay(previousDownload.downloadedAt) === this.localDay() &&
      await stat(previousDownload.path).then(() => true).catch(() => false)
    ) {
      await this.options.safeReply(message, `今天已经下载过，不重复下载\n${previousDownload.path}`);
      await this.options.markProcessed(message);
      return true;
    }
    const rawTarget = message.text.match(/(?:下载到|保存到|放到|存到|拿到)\s*([^\s，。；;]+)/)?.[1]
      ?.replace(/[下目录]+$/, "")
      .replace(/[，。；;]+$/, "");
    const workspace = this.options.groupWorkspace.dirFor(group.chatId) ?? join(this.options.stateDir, "scratch");
    const fileName = basename(selected.attachment.name ?? `${selected.messageId}.bin`);
    let targetPath: string;
    if (rawTarget) {
      if (isAbsolute(rawTarget)) {
        targetPath = rawTarget.endsWith(sep) || !basename(rawTarget).includes(".") ? join(rawTarget, fileName) : rawTarget;
      } else {
        const baseCandidates = [join(workspace, rawTarget), join(workspace, "worktrees", rawTarget), join(workspace, "docs", rawTarget)];
        let base = baseCandidates[0]!;
        for (const candidate of baseCandidates) {
          try {
            if ((await stat(dirname(candidate))).isDirectory()) {
              base = candidate;
              break;
            }
          } catch {
            // try the next workspace-relative candidate
          }
        }
        targetPath = base.endsWith(sep) || !basename(base).includes(".") ? join(base, fileName) : base;
      }
    } else {
      const projects = await this.options.resolveWorkspaceProjects(group.chatId);
      if (projects.length > 1) {
        await this.options.safeReply(
          message,
          `要放到哪个项目的文档目录？\n${projects.map((item, index) => `${index + 1}. ${item.name}：${item.path}/docs`).join("\n")}`,
        );
        await this.options.markProcessed(message);
        return true;
      }
      targetPath = projects[0]
        ? join(workspace, projects[0].path, "docs", fileName)
        : join(workspace, "docs", fileName);
    }
    const targetDir = dirname(targetPath);
    let createdDir = false;
    try {
      await stat(targetDir);
    } catch {
      createdDir = true;
    }
    const workspaceRoot = resolve(workspace);
    if (!resolve(targetPath).startsWith(`${workspaceRoot}${sep}`)) {
      await this.options.safeReply(message, "拒绝下载：目标路径不在当前群工作空间内");
      await this.options.markProcessed(message);
      return true;
    }
    try {
      const resource = await this.options.platform.fetchResource(selected.messageId, selected.attachment.key!, "file");
      const digest = createHash("sha256").update(resource.data).digest("hex");
      let duplicate: FileDownloadRecord | undefined;
      for (const record of this.records.values()) {
        if (record.sha256 !== digest) continue;
        if (this.localDay(record.downloadedAt) !== this.localDay()) continue;
        if (await stat(record.path).then(() => true).catch(() => false)) {
          duplicate = record;
          break;
        }
      }
      if (duplicate) {
        await this.options.safeReply(
          message,
          `今天已经下载过相同文件，不重复下载\n${duplicate.path}`,
        );
        await this.options.markProcessed(message);
        return true;
      }
      await mkdir(targetDir, { recursive: true });
      await writeFile(targetPath, resource.data);
      this.records.set(recordKey, {
        messageId: selected.messageId,
        fileKey: selected.attachment.key!,
        path: targetPath,
        downloadedAt: Date.now(),
        bytes: resource.data.length,
        sha256: digest,
      });
      await this.flush();
      await this.options.safeReply(
        message,
        `${createdDir ? `已创建目录：${targetDir}\n` : ""}文件已下载\n${targetPath}\n大小：${resource.data.length} 字节`,
      );
      await this.options.audit.append({
        actor: { system: true },
        action: "file_downloaded",
        details: {
          chatId: group.chatId,
          messageId: selected.messageId,
          targetPath,
          bytes: resource.data.length,
          sha256: digest,
        },
      });
    } catch (error) {
      await this.options.safeReply(message, `下载失败：${toErrorMessage(error)}`);
    }
    await this.options.markProcessed(message);
    return true;
  }

  private async pickFileCandidate(
    request: string,
    files: Array<{ messageId: string; attachment: { name?: string; key?: string }; at: number }>,
    group: { chatId: string; name?: string },
  ): Promise<number | undefined | null> {
    if (files.length === 1) return 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("file choice timed out")), 20_000);
    try {
      const completion = await this.options.llm.complete([
        {
          role: "system",
          content: [
            "你是文件选择器。根据 owner 的请求，从群聊最近文件中选择最可能的一个。",
            "只输出严格 JSON：{\'index\': 0-based index 或 null, \'confidence\': 0-1, \'need_clarification\': boolean, \'reason\': \'...\'}。",
            "如果请求没有明确指向、候选接近、或 confidence < 0.7，index=null，need_clarification=true。",
            "不要编造文件；只能在 candidates 中选择。",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            request,
            group: group.name ?? group.chatId,
            candidates: files.slice(0, 10).map((item, index) => ({
              index,
              name: item.attachment.name ?? "",
              at: new Date(item.at).toISOString(),
              ageMinutes: Math.round((Date.now() - item.at) / 60_000),
            })),
          }),
        },
      ], controller.signal, { sessionKey: group.chatId, chatId: group.chatId });
      const parsed = parseJsonLoose(completion.text) as Record<string, unknown>;
      if (parsed?.need_clarification === true) return null;
      const index = Number(parsed?.index);
      const confidence = Number(parsed?.confidence ?? 0);
      if (!Number.isInteger(index) || index < 0 || index >= files.length || confidence < 0.7) return null;
      return index;
    } catch (error) {
      this.options.logger.warn("file candidate choice failed", {
        group: group.chatId,
        error: toErrorMessage(error),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

}
