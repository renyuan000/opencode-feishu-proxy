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

const COMMITMENT_PATTERN =
  /(承诺|保证|一定|肯定|没问题|我来|我去|我安排|我处理|我负责|马上|立刻|今天|明天|本周|下周|本月|下月|月底|上线|交付|排期|发版|部署|提交|合并|修复|改好|完成|提供)/i;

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
