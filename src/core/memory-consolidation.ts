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

const cursor = z.object({ at: z.number().finite(), ids: items });
export const ConsolidationProgress = z.object({
  lastConsolidatedAt: z.number().finite().default(0),
  lastMessageAt: z.number().finite().default(0),
  sessions: z.record(cursor).optional(),
  pending: z.boolean().optional(),
});
export type ConsolidationProgress = z.infer<typeof ConsolidationProgress>;

export function memorySources(messages: SessionContextMessage[]): string[] {
  return [...new Set(messages.flatMap(message => message.sourceMessageIds ?? [message.id]).filter(Boolean))];
}

// Different sessions have independent clocks. A timestamp alone cannot mark
// a page boundary because multiple messages can share the same millisecond.
export function pendingContext(
  messages: SessionContextMessage[],
  progress: ConsolidationProgress | undefined,
  sessionId: string,
): SessionContextMessage[] {
  const previous = progress?.sessions?.[sessionId];
  const since = previous?.at ?? (progress?.sessions ? 0 : progress?.lastMessageAt ?? 0);
  const seen = new Set(previous?.ids);
  const pending = messages.filter(message => {
    if (!message.id || !message.text.trim() || message.role === "other") return false;
    if (message.at < since || seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
  return pending.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

export function advanceCursor(
  progress: ConsolidationProgress,
  sessionId: string,
  batch: SessionContextMessage[],
): void {
  const at = batch.at(-1)!.at;
  const sessions = progress.sessions ??= {};
  const previous = sessions[sessionId];
  const ids = new Set(previous?.at === at ? previous.ids : []);
  for (const message of batch) if (message.at === at) ids.add(message.id);
  sessions[sessionId] = { at, ids: [...ids] };
  progress.lastMessageAt = Math.max(progress.lastMessageAt, at);
}
