import { toErrorMessage, truncate } from "./util.js";

export type LlmCriticalKind = "billing" | "auth" | "gateway" | "rate_limit";

export interface LlmErrorContext {
  model?: string;
  sessionId?: string;
  kind?: string;
}

export interface LlmCriticalError {
  kind: LlmCriticalKind;
  title: string;
  detail: string;
  action: string;
}

export function classifyLlmCriticalError(
  error: unknown,
  context: LlmErrorContext = {},
): LlmCriticalError | undefined {
  const message = toErrorMessage(error);
  let kind: LlmCriticalKind | undefined;
  if (/(没钱|余额|欠费|insufficient|quota|billing|payment|credit)/i.test(message)) {
    kind = "billing";
  } else if (/(forbidden|unauthorized|invalid.{0,12}(api.?)?key|authentication|401|403)/i.test(message)) {
    kind = "auth";
  } else if (/(upstream|gateway|bad gateway|502|503|504|econn|socket|tls|http\/2|network)/i.test(message)) {
    kind = "gateway";
  } else if (/(rate.?limit|too many requests|429)/i.test(message)) {
    kind = "rate_limit";
  }
  if (!kind) return undefined;
  const titles: Record<LlmCriticalKind, string> = {
    billing: "模型账户余额不足",
    auth: "模型鉴权失败",
    gateway: "模型网关/网络异常",
    rate_limit: "模型请求被限流",
  };
  const actions: Record<LlmCriticalKind, string> = {
    billing: "请充值，或切换到有余额的 provider/key；恢复后重新分析。",
    auth: "请检查 API key、权限和环境变量；必要时轮换 key。",
    gateway: "请检查代理/网络/网关；持续失败时切换 provider。",
    rate_limit: "请降低并发或稍后重试；持续触发时切换 provider。",
  };
  return {
    kind,
    title: titles[kind],
    detail: [
      context.model ? `模型：${context.model}` : "",
      context.sessionId ? `session：${context.sessionId}` : "",
      `错误：${truncate(message.replace(/\s+/g, " "), 400)}`,
    ].filter(Boolean).join("\n"),
    action: actions[kind],
  };
}
