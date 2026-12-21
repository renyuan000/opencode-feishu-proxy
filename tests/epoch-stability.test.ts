import assert from "node:assert/strict";
import test from "node:test";
import { GroupKnowledgeService } from "../src/core/group-knowledge-service.js";
import { DmSummaryService } from "../src/core/dm-summary-service.js";
import type { GroupKnowledgeServiceOptions } from "../src/core/group-knowledge-service.js";
import type { GroupKnowledge } from "../src/core/group-knowledge.js";
import type { DmContext } from "../src/core/dm-context.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } } as never;

test("automatic group profile refresh does not bump sessionEpoch", async () => {
  let stored: GroupKnowledge = {
    chatId: "chat",
    name: "资产测绘",
    product: "旧产品",
    summary: "旧摘要",
    initialDirection: "旧摘要",
    currentDirection: "旧摘要",
    directionHistory: [],
    auxiliaryDirections: [],
    features: ["旧功能"],
    tasks: [],
    dependsOn: [],
    excludes: [],
    terms: {},
    ownerDirection: "旧方向",
    ownerKeywords: [],
    sessionEpoch: 4,
    source: "owner",
    confidence: 1,
    updatedAt: 1,
  };
  let setCalls = 0;
  const service = new GroupKnowledgeService({
    config: {
      platforms: { feishu: { groups: [{ chatId: "chat", name: "资产测绘" }] } },
    },
    tasks: { list: async () => [{ chatId: "chat", title: "新任务" }] },
    groupKnowledge: {
      get: () => stored,
      set: async (profile: GroupKnowledge) => { setCalls += 1; stored = profile; },
    },
    logger,
  } as unknown as GroupKnowledgeServiceOptions);
  await service.refreshAll();
  assert.equal(stored.sessionEpoch, 4);
  assert.equal(setCalls, 0);
});

test("dm summary refresh keeps sessionEpoch while updating preferences and decisions", async () => {
  let current: DmContext = {
    chatId: "dm",
    summary: "旧摘要",
    preferences: ["旧偏好"],
    decisions: ["旧决策"],
    ongoingGoals: [],
    openQuestions: [],
    lastMessageAt: 0,
    updatedAt: 1,
    sessionEpoch: 6,
  };
  let saved: DmContext | undefined;
  const service = new DmSummaryService({
    config: {
      groupSession: { enabled: true, summaryEveryMessages: 1, summaryMaxChars: 500, timeoutMs: 1000 },
      opencode: { sessionTitlePrefix: "atme" },
    },
    chatContext: {
      recent: () => [
        { messageId: "m1", senderId: "owner", text: "以后先给结论", at: 10 },
      ],
    },
    dmContext: {
      get: () => current,
      set: (value: DmContext) => { saved = value; current = value; },
      flush: async () => {},
    },
    sessionManager: {
      createGroupSession: async () => "s1",
      prompt: async () =>
        JSON.stringify({
          summary: "新摘要",
          preferences: ["新偏好"],
          decisions: ["新决策"],
          ongoing_goals: [],
          open_questions: [],
        }),
    },
    bridge: {},
    resolveProject: async () => ({ worktree: "/repo" }),
    conversationIdFor: () => "feishu:cli:dm:dm",
    audit: { append: async () => {} },
    logger,
  } as never);
  await service.refresh("feishu", "dm");
  assert.equal(saved?.sessionEpoch, 6);
  assert.deepEqual(saved?.preferences, ["新偏好"]);
  assert.deepEqual(saved?.decisions, ["新决策"]);
});
