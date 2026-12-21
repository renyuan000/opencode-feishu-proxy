import type { PlatformAdapter } from "../../core/ports.js";
import type {
  ApprovalView,
  CapabilitySet,
  IncomingMessage,
  OutboundMessage,
  OutboundTarget,
  PlatformAction,
  PlatformActionResult,
} from "../../core/types.js";
import type { FeishuAdapter } from "./adapter.js";
import type { FeishuEventSource } from "./events.js";

export class HybridFeishuAdapter implements PlatformAdapter {
  readonly platform = "feishu";

  constructor(
    private readonly adapter: FeishuAdapter,
    private readonly events: FeishuEventSource,
  ) {}

  capabilities(): CapabilitySet {
    return this.adapter.capabilities();
  }

  async start(handlers: Parameters<PlatformAdapter["start"]>[0]): Promise<void> {
    await this.adapter.start(handlers);
    await this.events.start(handlers);
  }

  async stop(): Promise<void> {
    await this.events.stop();
    await this.adapter.stop();
  }

  healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    return this.adapter.healthCheck();
  }

  listMessages(input: Parameters<PlatformAdapter["listMessages"]>[0]) {
    return this.adapter.listMessages(input);
  }

  listGroups(): Promise<Array<{ chatId: string; name?: string }>> {
    return this.adapter.listGroups();
  }

  fetchMessage(messageId: string): Promise<IncomingMessage | undefined> {
    return this.adapter.fetchMessage(messageId);
  }

  fetchUserName(openId: string): Promise<string | undefined> {
    return this.adapter.fetchUserName(openId);
  }

  forwardMessage(
    messageId: string,
    target: OutboundTarget,
  ): Promise<{ messageId: string }> {
    return this.adapter.forwardMessage(messageId, target);
  }

  send(target: OutboundTarget, message: OutboundMessage): Promise<{ messageId: string }> {
    return this.adapter.send(target, message);
  }

  updateMessage(messageId: string, message: OutboundMessage): Promise<void> {
    return this.adapter.updateMessage(messageId, message);
  }

  reply(
    target: { chatId: string; messageId: string },
    message: OutboundMessage,
  ): Promise<{ messageId: string }> {
    return this.adapter.reply(target, message);
  }

  renderApproval(view: ApprovalView): OutboundMessage {
    return this.adapter.renderApproval(view);
  }

  renderPermissionRequest(
    view: Parameters<NonNullable<PlatformAdapter["renderPermissionRequest"]>>[0],
  ): OutboundMessage {
    return this.adapter.renderPermissionRequest(view);
  }

  renderNotification(
    view: Parameters<NonNullable<PlatformAdapter["renderNotification"]>>[0],
  ): OutboundMessage {
    return this.adapter.renderNotification(view);
  }

  renderReplyManagement(
    view: Parameters<NonNullable<PlatformAdapter["renderReplyManagement"]>>[0],
  ): OutboundMessage {
    return this.adapter.renderReplyManagement(view);
  }

  renderCancelConfirm(
    input: Parameters<NonNullable<PlatformAdapter["renderCancelConfirm"]>>[0],
  ): OutboundMessage {
    return this.adapter.renderCancelConfirm(input);
  }

  recallMessage(chatId: string, messageId: string): Promise<void> {
    return this.adapter.recallMessage(chatId, messageId);
  }

  fetchDocumentText(
    url: string,
  ): Promise<{ title?: string; text: string; url: string } | undefined> {
    return this.adapter.fetchDocumentText(url);
  }

  inspectOnlineDocument(url: string) {
    return this.adapter.inspectOnlineDocument(url);
  }

  readOnlineSheet(url: string, sheet: string | undefined, range: string | undefined, forWrite = false) {
    return this.adapter.readOnlineSheet(url, sheet, range, forWrite);
  }

  writeOnlineSheet(
    url: string,
    sheet: string | undefined,
    range: string | undefined,
    values: unknown[][],
    expected?: import("../../core/online-doc.js").OnlineSheetReadResult,
  ) {
    return this.adapter.writeOnlineSheet(url, sheet, range, values, expected);
  }

  appendOnlineSheetRows(url: string, sheet: string | undefined, values: unknown[][]) {
    return this.adapter.appendOnlineSheetRows(url, sheet, values);
  }

  fetchResource(
    messageId: string,
    key: string,
    kind?: "image" | "file",
  ): Promise<{ data: Buffer; mime: string; filename?: string }> {
    return this.adapter.fetchResource(messageId, key, kind);
  }

  acknowledge(messageId: string, emojiType?: string): Promise<void> {
    return this.adapter.acknowledge(messageId, emojiType);
  }

  verifyActor(actor: { platform: string; id: string; displayName?: string }): Promise<boolean> {
    return this.adapter.verifyActor(actor);
  }

  getBotOpenId(): string | undefined {
    return this.adapter.getBotOpenId();
  }

  getBotName(): string | undefined {
    return this.adapter.getBotName();
  }
}
