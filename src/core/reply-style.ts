export type ReplyStyle = "concise" | "detailed";
export type ReplyDepth = "ack" | "answer" | "detail";

export interface ReplyStyleOptions {
  defaultStyle: ReplyStyle;
  maxChars: number;
  detailMaxChars: number;
  detailTriggers: string[];
}

export function detectReplyStyle(
  input: string | { text: string },
  options: ReplyStyleOptions,
): ReplyStyle {
  const text = typeof input === "string" ? input : input.text;
  if (options.detailTriggers.some((trigger) => trigger && text.includes(trigger))) {
    return "detailed";
  }
  return options.defaultStyle;
}

const ACK_END = /(可以|好的|好|行|收到|没问题|够了|够用|ok|okay|嗯|对|同意)[。！!，,\s]*$/i;

export function detectReplyDepth(
  input: string | { text: string },
  options: ReplyStyleOptions,
): ReplyDepth {
  const text = (typeof input === "string" ? input : input.text).trim();
  if (!text) return "answer";
  if (options.detailTriggers.some((trigger) => trigger && text.includes(trigger))) {
    return "detail";
  }
  if (/^(不行|不可以|不能|不要|不对|不好|不是|拒绝)/.test(text)) return "answer";
  if (text.length <= 30 && ACK_END.test(text)) return "ack";
  return "answer";
}

export function styleLimit(style: ReplyStyle, options: ReplyStyleOptions): number {
  return style === "detailed" ? options.detailMaxChars : options.maxChars;
}

export function buildStyleInstruction(
  style: ReplyStyle,
  options: ReplyStyleOptions,
  depth: ReplyDepth = "answer",
): string {
  if (depth === "ack") {
    return [
      "回答风格：回执。",
      "对方只是确认或同意：只回一句“收到”或“好”，不分析、不查资料、不追问。",
    ].join("\n");
  }
  if (style === "detailed") {
    return [
      "回答风格：详细。",
      `最多 ${options.detailMaxChars} 字。`,
      "给出背景、关键步骤、风险与建议；仍避免空话。",
    ].join("\n");
  }
  return [
    "回答风格：极简。",
    `最多 ${options.maxChars} 字。`,
    "只回答对方问到的内容；不补充未被问到的分析；不要为了完整而追问。",
    "如果信息不足，只问一个最关键的问题；不要向正在向 owner 提问/索要材料的人反问同一内容。",
  ].join("\n");
}

export function enforceReplyLength(text: string, style: ReplyStyle, options: ReplyStyleOptions): string {
  const limit = styleLimit(style, options);
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

export function trimReply(text: string, style: ReplyStyle, options: ReplyStyleOptions): string {
  return enforceReplyLength(text, style, options);
}
