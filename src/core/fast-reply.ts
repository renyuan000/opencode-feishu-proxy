export interface FastReplyPolicy {
  enabled: boolean;
  maxChars: number;
  minConfidence: number;
}

export interface FastReplyInput {
  text: string;
  confidence?: number;
  actionability?: string;
  policy: FastReplyPolicy;
}

// 只在消息本身像是“要求承诺/排期/动手”时拦截；避免误伤普通提问（如“接口提供哪些字段”）。
const COMMITMENT_PATTERN =
  /(承诺|保证|包在我|我(?:来|去|安排|处理|负责|马上|立刻|今天|明天|本周|下周|本月|下月|月底)|(?:今天|明天|本周|下周|本月|下月|月底).{0,10}(?:上线|交付|发版|部署|修复|改好|完成|提交|合并)|上线|交付|排期|发版|部署|提交|合并|修复|改好)/i;

export function hasCommitmentWord(text: string): boolean {
  return COMMITMENT_PATTERN.test(text);
}

export function isFastReplyEligible(input: FastReplyInput): boolean {
  if (!input.policy.enabled) return false;
  if (input.actionability !== "question") return false;
  if (input.text.trim().length > input.policy.maxChars) return false;
  if ((input.confidence ?? 0) < input.policy.minConfidence) return false;
  if (COMMITMENT_PATTERN.test(input.text)) return false;
  return true;
}
