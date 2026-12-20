import type { Logger } from "./logger.js";
import type { NotificationView } from "./types.js";
import { toErrorMessage } from "./util.js";

export interface FlowCardTransport {
  send(view: NotificationView): Promise<{ ok: boolean; messageId?: string }>;
  update(messageId: string, view: NotificationView): Promise<void>;
  recall?(messageId: string): Promise<void>;
}

export interface FlowPermissionItem {
  requestId: string;
  permission: string;
  patterns: string[];
  sessionId?: string;
}

export type FlowCardState = "streaming" | "waiting" | "done";

export interface FlowCardViewInput {
  text: string;
  finalText?: string;
  state: FlowCardState;
  expanded: boolean;
  permissions: FlowPermissionItem[];
}

export interface FlowCardOptions {
  transport: FlowCardTransport;
  viewFor(input: FlowCardViewInput): NotificationView;
  logger: Logger;
  intervalMs?: number;
  previewChars?: number;
  maxChars?: number;
  caveman?: boolean;
  now?: () => number;
}

export interface FlowCardFinalizeResult {
  result: "card" | "none" | "failed";
  truncated: boolean;
}

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_PREVIEW_CHARS = 400;
const DEFAULT_MAX_CHARS = 3_500;
const CAVEMAN_PREVIEW_CHARS = 120;

function clipPreview(text: string, maxChars: number): string {
  const value = text.trim();
  if (value.length <= maxChars) return value;
  const marker = `\n…（前略 ${value.length - maxChars} 字）\n`;
  const keep = Math.max(0, maxChars - marker.length);
  return `${marker}${value.slice(value.length - keep)}`;
}

function cavemanPreview(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*`_~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const cap = Math.max(40, Math.min(maxChars, CAVEMAN_PREVIEW_CHARS));
  return cleaned.length <= cap ? cleaned : `…${cleaned.slice(cleaned.length - cap)}`;
}

export class FlowCard {
  private readonly intervalMs: number;
  private readonly previewChars: number;
  private readonly maxChars: number;
  private readonly caveman: boolean;
  private readonly now: () => number;
  private latest = "";
  private permissions: FlowPermissionItem[] = [];
  private renderedKey = "";
  private lastUpdateAt = 0;
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  private cardId?: string;
  private finished = false;
  private disabled = false;
  private failed = false;
  private expanded = false;
  private lastError: string | undefined;
  private finalizedText?: string;

  constructor(private readonly options: FlowCardOptions) {
    this.intervalMs = Math.max(200, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.previewChars = Math.max(80, options.previewChars ?? DEFAULT_PREVIEW_CHARS);
    this.maxChars = Math.max(this.previewChars, options.maxChars ?? DEFAULT_MAX_CHARS);
    this.caveman = options.caveman ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  get messageId(): string | undefined {
    return this.cardId;
  }

  get active(): boolean {
    return Boolean(this.cardId);
  }

  get isExpanded(): boolean {
    return this.expanded;
  }

  get lastUpdateError(): string | undefined {
    return this.lastError;
  }

  private schedule(delayMs: number): void {
    if (this.timer || this.finished || this.disabled || this.failed) return;
    const timer = setTimeout(() => {
      this.timer = undefined;
      this.enqueueFlush();
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.timer = timer;
  }

  push(text: string): void {
    if (this.finished || this.disabled) return;
    const value = text.trim();
    if (!value || value === this.latest) return;
    this.latest = value;
    this.schedule(this.nextDelay());
  }

  private permissionsKey(items: FlowPermissionItem[]): string {
    return items
      .map((item) => `${item.requestId}\u0000${item.permission}\u0000${item.patterns.join("|")}`)
      .join("\u0001");
  }

  setPermissions(permissions: FlowPermissionItem[]): void {
    const key = this.permissionsKey(permissions);
    if (key === this.permissionsKey(this.permissions)) return;
    this.permissions = permissions;
    this.schedule(0);
  }

  private nextDelay(): number {
    if (!this.cardId) return this.intervalMs;
    const remain = this.intervalMs - (this.now() - this.lastUpdateAt);
    return remain > 0 ? remain : 0;
  }

  private viewText(text: string): string {
    if (this.expanded) return clipPreview(text, this.maxChars);
    if (this.caveman && !this.finished) {
      return cavemanPreview(text, this.previewChars);
    }
    return clipPreview(text, this.previewChars);
  }

  private state(): FlowCardState {
    if (this.finished) return "done";
    return this.permissions.length > 0 ? "waiting" : "streaming";
  }

  private view(text: string, finalText?: string): NotificationView {
    return this.options.viewFor({
      text: this.viewText(text),
      ...(finalText !== undefined ? { finalText } : {}),
      state: this.state(),
      expanded: this.expanded,
      permissions: this.permissions.map((item) => ({ ...item, patterns: [...item.patterns] })),
    });
  }

  private keyFor(text: string, finalText?: string): string {
    return `${this.state()}\u0002${this.expanded ? "1" : "0"}\u0002${this.viewText(text)}\u0002${finalText ?? ""}\u0002${this.permissionsKey(this.permissions)}`;
  }

  private enqueueFlush(): void {
    this.chain = this.chain
      .catch(() => undefined)
      .then(() => this.flushLatest());
  }

  private async flushLatest(): Promise<void> {
    if (this.finished || this.disabled || this.failed) return;
    if (!this.latest && this.permissions.length === 0 && !this.cardId) return;
    const key = this.keyFor(this.latest);
    if (key === this.renderedKey && this.cardId) return;
    if (!this.cardId) {
      try {
        const view = this.view(this.latest);
        const sent = await this.options.transport.send(view);
        if (!sent.ok || !sent.messageId) {
          this.failed = true;
          this.lastError = "initial send failed";
          this.options.logger.warn("flow card initial send failed; falling back to text");
          return;
        }
        this.cardId = sent.messageId;
        this.renderedKey = key;
        this.lastUpdateAt = this.now();
      } catch (error) {
        this.failed = true;
        this.lastError = toErrorMessage(error);
        this.options.logger.warn("flow card initial send threw; falling back to text", {
          error: this.lastError,
        });
      }
      return;
    }
    try {
      await this.options.transport.update(this.cardId, this.view(this.latest));
      this.renderedKey = key;
      this.lastUpdateAt = this.now();
    } catch (error) {
      this.lastError = toErrorMessage(error);
      this.options.logger.warn("flow card update failed", {
        messageId: this.cardId,
        error: this.lastError,
      });
    }
  }

  async flushNow(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.enqueueFlush();
    await this.chain.catch(() => undefined);
  }

  async toggleExpanded(): Promise<boolean> {
    this.expanded = !this.expanded;
    if (this.finished) {
      if (this.cardId && this.finalizedText !== undefined) {
        await this.options.transport
          .update(
            this.cardId,
            this.options.viewFor({
              text: this.latest
                ? this.expanded
                  ? clipPreview(this.latest, this.maxChars)
                  : clipPreview(this.latest, this.previewChars)
                : "",
              finalText: clipPreview(this.finalizedText, this.maxChars),
              state: "done",
              expanded: this.expanded,
              permissions: [],
            }),
          )
          .catch((error) => {
            this.lastError = toErrorMessage(error);
          });
      }
      return this.expanded;
    }
    await this.flushNow();
    return this.expanded;
  }

  async finalize(finalText: string): Promise<FlowCardFinalizeResult> {
    if (this.finished) {
      return { result: this.cardId ? "card" : "none", truncated: false };
    }
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.chain.catch(() => undefined);
    if (!this.cardId || this.disabled || this.failed) {
      return { result: "none", truncated: false };
    }
    const text = finalText.trim() || this.latest;
    this.finalizedText = text;
    const truncated = text.length > this.maxChars;
    const processText = this.latest
      ? this.expanded
        ? clipPreview(this.latest, this.maxChars)
        : clipPreview(this.latest, this.previewChars)
      : "";
    let delivered: "card" | "failed" = "failed";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await this.options.transport.update(
          this.cardId,
          this.options.viewFor({
            text: processText,
            finalText: clipPreview(text, this.maxChars),
            state: "done",
            expanded: this.expanded,
            permissions: [],
          }),
        );
        this.renderedKey = this.keyFor(this.latest, clipPreview(text, this.maxChars));
        delivered = "card";
        break;
      } catch (error) {
        this.lastError = toErrorMessage(error);
        this.options.logger.warn("flow card final update failed", {
          messageId: this.cardId,
          attempt,
          attempts: 2,
          error: this.lastError,
        });
        if (attempt < 2) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 300);
            timer.unref?.();
          });
        }
      }
    }
    if (delivered === "card") return { result: "card", truncated };
    if (this.options.transport.recall) {
      await this.options.transport.recall(this.cardId).catch(() => undefined);
    }
    return { result: "failed", truncated };
  }

  async cancel(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.chain.catch(() => undefined);
    if (this.cardId && this.options.transport.recall) {
      await this.options.transport.recall(this.cardId).catch(() => undefined);
    }
  }
}
