import assert from "node:assert/strict";
import test from "node:test";
import type { AppConfig } from "../src/core/config.js";
import { TaskService } from "../src/core/task-service.js";
import type { IncomingMessage, NotificationView, TaskRecord } from "../src/core/types.js";

function message(): IncomingMessage {
  return {
    platform: "feishu",
    messageId: "m-candidate",
    chat: { id: "chat", kind: "group" },
    sender: { platform: "feishu", id: "u1" },
    senderType: "user",
    text: "系统日志页合并流分/引擎日志",
    messageLink: "https://applink.feishu.cn/client/chat/open?openChatId=chat&position=99",
    mentions: [{ platform: "feishu", id: "u2", displayName: "张三" }],
    createdAt: Date.now(),
    rawType: "text",
  };
}

test("candidate card resolves group and sender without active reminders", async () => {
  const saved = new Map<string, TaskRecord>();
  let view: NotificationView | undefined;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    chatLabelFor: async () => "产品-资产测绘",
    senderLabelFor: async () => "张雪",
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: {} as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async (input: NotificationView) => {
      view = input;
      return true;
    },
    sendApproval: async () => {},
  });

  const task = await service.ensureTask(message(), undefined, "group_scan", {
    autoAnalyze: false,
  });
  assert.ok(task);
  assert.equal(task.chatName, "产品-资产测绘");
  assert.equal(task.requester.displayName, "张雪");
  assert.equal(task.state, "candidate");
  assert.equal(task.lastNudgeAt, undefined);
  assert.equal(
    task.messageLink,
    "https://applink.feishu.cn/client/chat/open?openChatId=chat&position=99",
  );
  assert.ok(view);
  assert.equal(view.title, "候选任务 · 产品-资产测绘");
  assert.match(view.headerMeta?.right ?? "", /张雪 · @张三 · task/);
  assert.equal(view.link?.label, "打开原消息");
  assert.match(view.link?.url ?? "", /position=99/);
  assert.deepEqual(
    view.actions?.map((item) => item.action),
    ["candidate_analyze", "candidate_skip", "task_delete_request"],
  );
  assert.equal(view.actions?.[0]?.taskId, task.id);
  assert.equal(saved.get(task.id)?.chatName, "产品-资产测绘");
});


test("appends a reply supplement to the task", async () => {
  const saved = new Map<string, TaskRecord>();
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    sendToApprover: async () => true,
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: {} as any,
    startAnalysis: () => {},
    sendApproval: async () => {},
  });
  const base = await service.ensureTask(message(), undefined, "group_scan", { autoAnalyze: false });
  assert.ok(base);
  assert.equal(base.actionability, "task");
  const state = await service.appendSupplement(base, {
    ...message(),
    messageId: "m-supplement",
    replyToMessageId: base.messageIds[0],
    text: "补充：看 npb-engine 默认配置",
  });
  assert.equal(state, "candidate");
  assert.equal(base.supplements?.[0]?.messageId, "m-supplement");
  assert.match(base.supplements?.[0]?.text ?? "", /npb-engine/);
});

test("analysis with a supplement queued during the run schedules a rerun", async () => {
  const saved = new Map<string, TaskRecord>();
  let analyses = 0;
  let started = 0;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      concurrency: { analysisTimeoutMs: 5000 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {
      started += 1;
    },
    sendToApprover: async () => true,
    sendApproval: async () => {},
  } as any);
  const task: TaskRecord = {
    ...candidateTaskForRerun(),
    state: "analyzing",
  };
  saved.set(task.id, task);
  (service as any).buildAnalysis = async (current: TaskRecord) => {
    analyses += 1;
    const latest = saved.get(current.id)!;
    latest.analysisPendingAt = Date.now();
    await (service as any).options.tasks.save(latest);
    return {
      taskId: current.id,
      version: 1,
      needsInfo: false,
      goal: "g",
      scope: ["s"],
      outOfScope: [],
      repos: [],
      plan: [{ step: "s" }],
      commands: [],
      risks: [],
      openQuestions: [],
      acceptanceCriteria: ["a"],
      model: "m",
      createdAt: Date.now(),
      planHash: "h",
    };
  };
  (service as any).verifyAnalysis = async () => ({ drift: "none", reasons: [], unverifiedIdentifiers: [], checked: [] });
  await service.analyzeTask(task);
  assert.equal(analyses, 1);
  assert.equal(started, 1);
  assert.equal(saved.get(task.id)?.state, "analyzing");
});

test("analysis follows up in the same session for supplements received during analysis", async () => {
  const saved = new Map<string, TaskRecord>();
  let started = 0;
  let approvedGoal = "";
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      concurrency: { analysisTimeoutMs: 5000 },
      opencode: { sessionTitlePrefix: "atme" },
      platforms: { feishu: { groups: [] } },
      repos: [],
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {
      started += 1;
    },
    sendToApprover: async () => true,
    sendApproval: async (_task: TaskRecord, analysis: { goal: string }) => {
      approvedGoal = analysis.goal;
    },
  } as any);
  const task: TaskRecord = {
    ...candidateTaskForRerun(),
    id: "task_followup",
    state: "analyzing",
  };
  saved.set(task.id, task);
  (service as any).buildAnalysis = async (
    current: TaskRecord,
    _signal?: AbortSignal,
    onSession?: (sessionId: string) => void,
  ) => {
    await onSession?.("ses_analysis");
    const latest = saved.get(current.id)!;
    latest.supplements = [
      {
        messageId: "m-supp",
        text: "补充：只关注 npb-engine",
        senderId: "u",
        senderName: "张三",
        createdAt: Date.now(),
      },
    ];
    latest.analysisPendingAt = Date.now();
    await (service as any).options.tasks.save(latest);
    return {
      taskId: current.id,
      version: 1,
      needsInfo: false,
      goal: "old goal",
      scope: ["s"],
      outOfScope: [],
      repos: [],
      files: ["a.ts"],
      plan: [{ step: "s" }],
      commands: [],
      risks: [],
      openQuestions: [],
      acceptanceCriteria: ["a"],
      model: "m",
      createdAt: Date.now(),
      planHash: "h",
    };
  };
  (service as any).verifyAnalysis = async () => ({
    drift: "none",
    reasons: [],
    unverifiedIdentifiers: [],
    checked: [],
  });
  (service as any).options.sessionManager = {
    prompt: async (sessionId: string, input: { text: string }) => {
      prompts.push({ sessionId, text: input.text });
      return JSON.stringify({
        needs_info: false,
        goal: "updated goal",
        scope: ["s"],
        files: ["a.ts"],
        plan: [{ step: "s2" }],
        acceptance_criteria: ["a"],
      });
    },
  };
  await service.analyzeTask(task);
  assert.equal(started, 0);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.sessionId, "ses_analysis");
  assert.match(prompts[0]?.text ?? "", /只关注 npb-engine/);
  assert.equal(approvedGoal, "updated goal");
  assert.equal(saved.get(task.id)?.state, "awaiting_approval");
  assert.equal(saved.get(task.id)?.analysisPendingAt, undefined);
  assert.equal(saved.get(task.id)?.analysisRerunCount, undefined);
});

function candidateTaskForRerun(): TaskRecord {
  return {
    id: "task_rerun",
    platform: "feishu",
    chatId: "chat",
    messageIds: ["m"],
    source: "group_scan",
    requester: { platform: "feishu", id: "u" },
    title: "t",
    excerpt: "e",
    keywords: [],
    relevance: { reason: "r", confidence: 1 },
    dedupKey: "d",
    actionability: "task",
    state: "candidate",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

test("task action notices include reanalyze and archive buttons", async () => {
  let view: NotificationView | undefined;
  const service = new TaskService({
    config: { memory: { enabled: false, extract: false } } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      findByDedupKey: () => undefined,
      get: async () => undefined,
      list: async () => [],
      save: async () => {},
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: {} as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async (input: NotificationView) => {
      view = input;
      return true;
    },
    sendApproval: async () => {},
  } as any);
  await (service as any).notifyTaskAction({
    title: "任务分析失败",
    task: candidateTaskForRerun(),
    detail: "原因：test",
    footer: "可以重试",
    actions: [
      { label: "重新分析", action: "task_reanalyze", taskId: "task_rerun" },
      { label: "归档/不再提醒", action: "task_archive", taskId: "task_rerun" },
    ],
  });
  assert.ok(view);
  assert.equal(view.title, "任务分析失败 · 群");
  assert.deepEqual(view.actions?.map((item) => item.action), [
    "task_reanalyze",
    "task_archive",
    "task_delete_request",
  ]);
});

function abortAfterAbort(): (
  task: TaskRecord,
  signal: AbortSignal,
  onSession: (id: string) => void,
) => Promise<void> {
  return async (_task, signal, onSession) => {
    await onSession("session-1");
    await new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () =>
        reject(signal.reason ?? new Error("aborted")),
      );
    });
  };
}

test("analysis timeout harvests a late result instead of failing", async () => {
  const saved = new Map<string, TaskRecord>();
  let approved = 0;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      platforms: { feishu: { groups: [] } },
      repos: [],
      concurrency: { analysisTimeoutMs: 20, analysisLateResultGraceMs: 1000 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {
      readLastAssistantMessage: async () => ({
        state: "completed",
        text: JSON.stringify({
          goal: "g",
          scope: ["s"],
          files: ["a.ts"],
          plan: [{ step: "do it" }],
          acceptance_criteria: ["ok"],
          needs_info: false,
        }),
      }),
    } as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendApproval: async () => {
      approved += 1;
    },
  } as any);

  const task: TaskRecord = { ...candidateTaskForRerun(), state: "analyzing" };
  saved.set(task.id, task);
  (service as any).buildAnalysis = abortAfterAbort();
  (service as any).verifyAnalysis = async () => ({
    drift: "none",
    reasons: [],
    unverifiedIdentifiers: [],
    checked: [],
  });

  await service.analyzeTask(task);
  assert.equal(approved, 1);
  assert.equal(saved.get(task.id)?.state, "awaiting_approval");
});

test("analysis timeout without a late result aborts and clears the session", async () => {
  const saved = new Map<string, TaskRecord>();
  let view: NotificationView | undefined;
  const aborted: string[] = [];
  const cleared: string[] = [];
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      platforms: { feishu: { groups: [] } },
      repos: [],
      concurrency: { analysisTimeoutMs: 20, analysisLateResultGraceMs: 0 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {
      readLastAssistantMessage: async () => ({ state: "running" }),
      abortSession: async (id: string) => {
        aborted.push(id);
      },
      clearSessionMessages: async (id: string) => {
        cleared.push(id);
      },
    } as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async (input: NotificationView) => {
      view = input;
      return true;
    },
    sendApproval: async () => {},
  } as any);

  const task: TaskRecord = { ...candidateTaskForRerun(), state: "analyzing" };
  saved.set(task.id, task);
  (service as any).buildAnalysis = abortAfterAbort();

  await service.analyzeTask(task);
  assert.deepEqual(aborted, ["session-1"]);
  assert.deepEqual(cleared, ["session-1"]);
  assert.equal(saved.get(task.id)?.state, "needs_info");
  assert.ok(view);
  assert.equal(view.title, "任务分析超时 · 群");
});

test("analysis stays alive while opencode session is busy", async () => {
  const saved = new Map<string, TaskRecord>();
  let approved = 0;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      platforms: { feishu: { groups: [] } },
      repos: [],
      concurrency: { analysisTimeoutMs: 40, analysisMaxTimeoutMs: 2000 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {
      sessionStatus: async () => "busy",
    } as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendApproval: async () => {
      approved += 1;
    },
  } as any);

  const task: TaskRecord = { ...candidateTaskForRerun(), state: "analyzing" };
  saved.set(task.id, task);
  const analysis = {
    taskId: task.id,
    version: 1,
    needsInfo: false,
    goal: "g",
    scope: ["s"],
    outOfScope: [],
    repos: [],
    files: ["a.ts"],
    plan: [{ step: "s" }],
    commands: [],
    risks: [],
    openQuestions: [],
    acceptanceCriteria: ["a"],
    model: "m",
    createdAt: Date.now(),
    planHash: "h",
  };
  (service as any).buildAnalysis = async (_t: TaskRecord, _signal: AbortSignal, onSession?: (id: string) => void) => {
    await onSession?.("session-busy");
    await new Promise((resolve) => setTimeout(resolve, 200));
    return analysis;
  };
  (service as any).verifyAnalysis = async () => ({
    drift: "none",
    reasons: [],
    unverifiedIdentifiers: [],
    checked: [],
  });

  await service.analyzeTask(task);
  assert.equal(approved, 1);
  assert.equal(saved.get(task.id)?.state, "awaiting_approval");
});

test("analysis aborts when opencode session stays idle past timeout", async () => {
  const saved = new Map<string, TaskRecord>();
  let view: NotificationView | undefined;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      platforms: { feishu: { groups: [] } },
      repos: [],
      concurrency: { analysisTimeoutMs: 40, analysisMaxTimeoutMs: 2000, analysisLateResultGraceMs: 0 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {
      sessionStatus: async () => "idle",
      abortSession: async () => undefined,
      clearSessionMessages: async () => undefined,
    } as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {},
    sendToApprover: async () => true,
    sendOwnerNotification: async (input: NotificationView) => {
      view = input;
      return true;
    },
    sendApproval: async () => {},
  } as any);

  const task: TaskRecord = { ...candidateTaskForRerun(), state: "analyzing" };
  saved.set(task.id, task);
  (service as any).buildAnalysis = async (_t: TaskRecord, signal: AbortSignal, onSession?: (id: string) => void) => {
    await onSession?.("session-idle");
    await new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")));
    });
  };

  await service.analyzeTask(task);
  assert.equal(saved.get(task.id)?.state, "needs_info");
  assert.ok(view);
  assert.equal(view.title, "任务分析超时 · 群");
});

test("analysis stops quietly when task is canceled while building analysis", async () => {
  const saved = new Map<string, TaskRecord>();
  let approved = 0;
  let stages = 0;
  const service = new TaskService({
    config: {
      policy: { autoAnalyzeTasks: false },
      filter: { profile: { keywords: [] } },
      memory: { enabled: false, extract: false },
      platforms: { feishu: { groups: [] } },
      repos: [],
      concurrency: { analysisTimeoutMs: 5000 },
    } as unknown as AppConfig,
    stateDir: "/tmp",
    tasks: {
      get: async (taskId: string) => saved.get(taskId),
      list: async () => [...saved.values()],
      save: async (task: TaskRecord) => {
        saved.set(task.id, task);
      },
    } as any,
    audit: { append: async () => undefined } as any,
    contextService: {} as any,
    sessionManager: {} as any,
    logger: { warn() {}, info() {}, error() {}, child() { return this; } } as any,
    readOnlyPermission: [],
    resolveProject: async () => ({ worktree: "/tmp", resolved: true }),
    projectId: () => undefined,
    memory: { upsert: () => {}, flush: async () => {} } as any,
    startAnalysis: () => {},
    onAnalysisStage: async () => {
      stages += 1;
    },
    sendToApprover: async () => true,
    sendApproval: async () => {
      approved += 1;
    },
  } as any);

  const task: TaskRecord = { ...candidateTaskForRerun(), state: "analyzing" };
  saved.set(task.id, task);
  (service as any).buildAnalysis = async (current: TaskRecord, _signal: AbortSignal, onSession?: (id: string) => void) => {
    await onSession?.("session-cancel");
    const latest = saved.get(current.id)!;
    latest.state = "canceled";
    latest.updatedAt = Date.now();
    await (service as any).options.tasks.save(latest);
    return {
      taskId: current.id,
      version: 1,
      needsInfo: false,
      goal: "g",
      scope: ["s"],
      outOfScope: [],
      repos: [],
      plan: [{ step: "s" }],
      commands: [],
      risks: [],
      openQuestions: [],
      acceptanceCriteria: ["a"],
      model: "m",
      createdAt: Date.now(),
      planHash: "h",
    };
  };
  (service as any).verifyAnalysis = async () => ({
    drift: "none",
    reasons: [],
    unverifiedIdentifiers: [],
    checked: [],
  });

  await service.analyzeTask(task);
  assert.equal(approved, 0);
  assert.equal(stages, 1);
  assert.equal(saved.get(task.id)?.state, "canceled");
});
