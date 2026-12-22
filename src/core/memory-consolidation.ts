import { z } from "zod";
import type { SessionContextMessage } from "./opencode.js";

const items = z.array(z.string());
export const ConsolidatedMemory = z.object({
  summary: z.string(),
  facts: items,
  decisions: items,
  preferences: items,
  deadlines: items,
  open_questions: items,
});

export function memorySources(messages: SessionContextMessage[]): string[] {
  return [...new Set(messages.flatMap(message => message.sourceMessageIds ?? [message.id]).filter(Boolean))];
}
