import type { AppConfig } from "./config.js";
import type { Classification, IncomingMessage } from "./types.js";
import { checkDirectReplySafety } from "./direct-reply-guard.js";
import { hasCommitmentWord } from "./fast-reply.js";
import { isAcknowledgementOnly } from "./reply-style.js";

export interface GroupAutoReplyPolicy {
  enabled: boolean;
  maxPerBatch: number;
  minConfidence: number;
  maxChars: number;
  cooldownSeconds: number;
}

export const DEFAULT_GROUP_AUTO_REPLY: GroupAutoReplyPolicy = {
  enabled: true,
  maxPerBatch: 1,
  minConfidence: 0.85,
  maxChars: 160,
  cooldownSeconds: 60,
};

export interface AutoReplyNotifyPolicy {
  batchMs: number;
  maxItems: number;
  showConfidence: boolean;
  progressMs?: number;
}

export const DEFAULT_AUTO_REPLY_NOTIFY: AutoReplyNotifyPolicy = {
  batchMs: 15_000,
  maxItems: 5,
  showConfidence: true,
  progressMs: 1500,
};

export function groupAutoReplyPolicy(config: AppConfig): GroupAutoReplyPolicy {
  return { ...DEFAULT_GROUP_AUTO_REPLY, ...(config.reply.groupAutoReply ?? {}) };
}

export function autoReplyNotifyPolicy(config: AppConfig): AutoReplyNotifyPolicy {
  return { ...DEFAULT_AUTO_REPLY_NOTIFY, ...(config.reply.autoReplyNotify ?? {}) };
}

// 只拦截"需要深度分析/动手改代码"的问题；普通定位类问题（字段在哪、哪个文件、
// 什么意思）允许模型在工作空间内做有限的只读查证，不在此处拦截。
const DEPTH_PATTERN =
  /(根因|排查|定位问题|深挖|深度分析|调试|debug|调用链|堆栈|trace|stack|性能(问题|瓶颈|优化|调优|分析|评估)|压测|cpu|内存(泄漏|占用|暴涨)|死锁|并发|锁竞争|io\s*瓶颈|sql\s*优化|索引优化|表结构设计|数据库迁移|重构|架构设计|方案设计|方案对比|怎么设计|如何设计|怎么改|改一下|修改代码|修复|bug|提交|合并|上线|发布|部署|回滚)/i;

const UNCERTAIN_REPLY_PATTERN =
  /(不确定|无法确认|无法确定|不清楚|需要查看|需要确认|请提供|麻烦提供|我查一下|我确认下|查看代码|检查代码|看下代码|需要看代码)/;

export function isDeepQuestion(text: string): boolean {
  return DEPTH_PATTERN.test(text);
}

const SOCIAL_ONLY_PATTERN =
  /^(?:在吗|在不在|早安?|早上好|上午好|中午好|下午好|晚上好|晚安|哈+|嘿+|嗨+|hi|hello|你好|辛苦了?|谢谢|感谢|多谢|拜拜|再见|周末愉快|节日快乐|😂|🤣|👍|🙏|❤️|\[[^\]]+\])+$/i;

export function isCasualChatter(input: string | { text: string }): boolean {
  const raw = typeof input === "string" ? input : input.text;
  if (isAcknowledgementOnly(raw)) return true;
  const compact = raw
    .replace(/@[^\s@]+/g, " ")
    .replace(/[\s,，。.!！?？~～、;；:：'"“”‘’()（）\[\]【】]/g, "");
  if (!compact) return true;
  if (compact.length <= 24 && SOCIAL_ONLY_PATTERN.test(compact)) return true;
  return false;
}

export function isGroupQuestionAutoReplyEligible(input: {
  message: IncomingMessage;
  classification: Classification | undefined;
  config: AppConfig;
}): { ok: boolean; reason?: string } {
  const policy = groupAutoReplyPolicy(input.config);
  if (!policy.enabled) return { ok: false, reason: "disabled" };
  const { message, classification } = input;
  if (!classification?.relevant) return { ok: false, reason: "not_relevant" };
  if (classification.actionability !== "question") return { ok: false, reason: "not_question" };
  if (classification.ownerAction === true) return { ok: false, reason: "owner_action" };
  if (
    classification.ownership === "external" &&
    (classification.ownershipConfidence ?? 0) >= 0.6
  ) {
    return { ok: false, reason: "external" };
  }
  if (classification.confidence < policy.minConfidence) {
    return { ok: false, reason: "low_confidence" };
  }
  const text = message.text.trim();
  if (!text || text.length > policy.maxChars) return { ok: false, reason: "length" };
  if ((message.attachments?.length ?? 0) > 0 || (message.documents?.length ?? 0) > 0) {
    return { ok: false, reason: "attachments" };
  }
  if (message.replyToMessageId || message.threadId) return { ok: false, reason: "thread_reply" };
  if ((message.mentions?.length ?? 0) > 0) return { ok: false, reason: "mentions_other" };
  if (isCasualChatter(text)) return { ok: false, reason: "chatter" };
  if (isDeepQuestion(text)) return { ok: false, reason: "depth" };
  if (hasCommitmentWord(text)) return { ok: false, reason: "commitment" };
  return { ok: true };
}

export function formatAutoReplyBody(input: {
  text: string;
  kind: "owner" | "bot" | "auto";
  confidence?: number;
  showConfidence?: boolean;
}): string {
  const label = input.kind === "owner" ? "代答" : "自动回复";
  const show =
    input.showConfidence !== false &&
    typeof input.confidence === "number" &&
    Number.isFinite(input.confidence);
  const tag = show
    ? `（${label} · 置信度 ${Math.round(Math.max(0, Math.min(1, input.confidence!)) * 100)}%）`
    : `（${label}）`;
  return `${tag} ${input.text}`;
}

export function isUncertainAutoReply(text: string): boolean {
  return UNCERTAIN_REPLY_PATTERN.test(text);
}

export function isSafeAutoReply(text: string): boolean {
  return checkDirectReplySafety(text).ok;
}
