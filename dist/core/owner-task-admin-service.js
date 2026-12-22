import { formatLocalTime, toErrorMessage, truncate } from "./util.js";
export class OwnerTaskAdminService {
    options;
    constructor(options) {
        this.options = options;
    }
    taskGroupFromKey(key) {
        const value = key.trim();
        if (!value)
            return undefined;
        const exact = this.options.config.platforms.feishu.groups.find((group) => group.name === value || group.chatId === value);
        if (exact)
            return exact;
        const matches = this.options.matchGroups(value);
        return matches.length === 1 ? matches[0] : undefined;
    }
    taskScope(arg, defaultStates = []) {
        const tokens = arg.trim().split(/\s+/).filter(Boolean);
        const dayMatch = arg.match(/(\d{1,4})\s*(?:天|日)/);
        const states = [...defaultStates];
        let statesProvided = false;
        let group;
        let groupKey;
        let limit = 20;
        let olderThanDays = dayMatch ? Number(dayMatch[1]) : undefined;
        let includeArchived = false;
        let confirm = false;
        let taskId;
        for (const token of tokens) {
            if (dayMatch && (token === dayMatch[1] || token === "天" || token === "日"))
                continue;
            if (token === "确认" || token === "确认归档") {
                confirm = true;
                continue;
            }
            if (token === "全部" || token === "归档") {
                includeArchived = true;
                continue;
            }
            if (token.startsWith("task_")) {
                taskId = token;
                continue;
            }
            if (/^\d{1,4}天$/.test(token) || /^\d{1,4}日$/.test(token)) {
                olderThanDays = Number(token.replace(/[天日]/g, ""));
                continue;
            }
            if (/^\d{1,3}$/.test(token)) {
                limit = Math.max(1, Math.min(50, Number(token)));
                continue;
            }
            if (["candidate", "analyzing", "needs_info", "awaiting_approval", "approved", "executing", "verifying", "awaiting_merge", "done", "rejected", "failed", "canceled", "expired"].includes(token)) {
                if (!statesProvided) {
                    states.length = 0;
                    statesProvided = true;
                }
                if (!states.includes(token))
                    states.push(token);
                continue;
            }
            if (!groupKey)
                groupKey = token;
        }
        if (taskId)
            states.length = 0;
        if (groupKey)
            group = this.taskGroupFromKey(groupKey);
        return {
            ...(group ? { group } : {}),
            ...(groupKey ? { groupKey } : {}),
            states,
            limit,
            ...(olderThanDays !== undefined ? { olderThanDays } : {}),
            includeArchived,
            confirm,
            ...(taskId ? { taskId } : {}),
        };
    }
    taskMatchesScope(task, scope) {
        if (task.archivedAt && !scope.includeArchived)
            return false;
        if (scope.taskId && task.id !== scope.taskId)
            return false;
        if (scope.group && task.chatId !== scope.group.chatId)
            return false;
        if (scope.states.length > 0 && !scope.states.includes(task.state))
            return false;
        if (scope.olderThanDays !== undefined) {
            const cutoff = Date.now() - scope.olderThanDays * 86_400_000;
            if (task.updatedAt > cutoff)
                return false;
        }
        return true;
    }
    async listTasks(arg) {
        const scope = this.taskScope(arg);
        if (scope.groupKey && !scope.group)
            return `找不到群：${scope.groupKey}`;
        const tasks = (await this.options.tasks.list())
            .filter((task) => this.taskMatchesScope(task, scope))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, scope.limit);
        if (tasks.length === 0)
            return "没有符合条件的任务。";
        const counts = new Map();
        for (const task of tasks)
            counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
        const lines = [
            `任务：${tasks.length} 条${scope.group ? `（${scope.group.name ?? scope.group.chatId}）` : ""}${scope.includeArchived ? "，含归档" : ""}`,
            ...[...counts.entries()].map(([state, count]) => `${state}=${count}`),
            "",
            ...tasks.map((task) => {
                const group = task.chatName ?? this.options.config.platforms.feishu.groups.find((item) => item.chatId === task.chatId)?.name ?? task.chatId;
                return `- ${task.state}｜${group}｜${truncate(task.title, 80)}｜${task.id}${task.archivedAt ? "｜已归档" : ""}`;
            }),
            "",
            "重新分析：/任务分析 <taskId|群名> [状态] [数量]",
            "归档：/任务归档 <群名|taskId> [状态] [天数] 确认",
        ];
        return lines.join("\n");
    }
    async listTombstones(arg) {
        const key = arg.trim();
        const group = key ? this.taskGroupFromKey(key) : undefined;
        const tombstones = this.options.taskLinks.listTombstones();
        const filtered = group
            ? tombstones.filter((item) => item.chatId === group.chatId)
            : tombstones;
        if (filtered.length === 0)
            return "没有已删除的任务（tombstone）。";
        const names = new Map(this.options.config.platforms.feishu.groups.map((item) => [item.chatId, item.name]));
        return [
            `已删除任务（tombstone）：${filtered.length} 条${group ? `（${group.name ?? group.chatId}）` : ""}`,
            ...filtered.slice(0, 100).map((item) => {
                const groupName = names.get(item.chatId) ?? item.chatId;
                const purgedAt = item.purgedAt ? formatLocalTime(item.purgedAt) : "未知";
                return `- ${item.state ?? "?"}｜${groupName}｜${truncate(item.title, 60)}｜${item.taskId}｜${purgedAt}｜${item.reason || "无"}`;
            }),
            "",
            "tombstone 只读；720 天自动清理。恢复需回复原卡或引用原消息。",
        ].join("\n");
    }
    async reanalyzeTasks(arg) {
        const scope = this.taskScope(arg, ["candidate", "needs_info", "awaiting_approval", "failed", "expired"]);
        if (scope.groupKey && !scope.group)
            return `找不到群：${scope.groupKey}`;
        const tasks = (await this.options.tasks.list())
            .filter((task) => this.taskMatchesScope(task, scope))
            .sort((a, b) => a.updatedAt - b.updatedAt)
            .slice(0, Math.min(10, scope.limit));
        if (tasks.length === 0)
            return "没有可重新分析的任务。";
        const started = [];
        const skipped = [];
        for (const task of tasks) {
            if (["executing", "approved", "verifying", "awaiting_merge"].includes(task.state)) {
                skipped.push(task.id);
                continue;
            }
            this.options.pending.deleteForTask(task.id);
            task.state = "analyzing";
            task.archivedAt = undefined;
            task.archivedReason = undefined;
            task.lastAnalyzedAt = Date.now();
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            void this.options.taskEvents.publish(task.chatId, {
                type: "task.reanalyze_requested",
                taskId: task.id,
                chatId: task.chatId,
                payload: { actor: "owner" },
            });
            void this.options.track(this.options.analyzeTask(task)).catch((error) => {
                this.options.logger.error("manual task reanalysis failed", {
                    taskId: task.id,
                    error: toErrorMessage(error),
                });
            });
            started.push(task.id);
        }
        await this.options.pending.flush();
        return [
            `已启动重新分析：${started.length} 条`,
            ...(skipped.length > 0 ? [`跳过执行中：${skipped.length} 条`] : []),
            ...(started.length > 0 ? [`任务：${started.join("、")}`] : []),
        ].join("\n");
    }
    async archiveTasks(arg) {
        const scope = this.taskScope(arg, ["candidate", "needs_info"]);
        if (scope.groupKey && !scope.group)
            return `找不到群：${scope.groupKey}`;
        const tasks = (await this.options.tasks.list())
            .filter((task) => this.taskMatchesScope(task, scope))
            .filter((task) => !task.archivedAt)
            .filter((task) => !["executing", "approved", "verifying", "awaiting_merge"].includes(task.state))
            .sort((a, b) => a.updatedAt - b.updatedAt)
            .slice(0, Math.min(50, scope.limit));
        if (tasks.length === 0)
            return "没有可归档的任务。";
        if (!scope.confirm) {
            return [
                `准备归档 ${tasks.length} 条（不会删除）：`,
                ...tasks.slice(0, 20).map((task) => `- ${task.state}｜${truncate(task.title, 70)}｜${task.id}`),
                "",
                "确认请追加：确认",
            ].join("\n");
        }
        for (const task of tasks) {
            this.options.pending.deleteForTask(task.id);
            task.archivedAt = Date.now();
            task.archivedReason = `owner_archive:${scope.olderThanDays ?? "manual"}`;
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            void this.options.taskEvents.publish(task.chatId, {
                type: "task.archived",
                taskId: task.id,
                chatId: task.chatId,
                payload: { reason: task.archivedReason },
            });
        }
        await this.options.pending.flush();
        return `已归档 ${tasks.length} 条任务；任务文件和审计均保留，可 /任务恢复 恢复。`;
    }
    async listSessions(arg) {
        const value = arg.trim();
        const query = value.toLowerCase();
        const groups = this.options.config.platforms.feishu.groups;
        const names = new Map(groups.map((group) => [group.chatId, group.name ?? group.chatId]));
        const labelFor = (chatId) => chatId ? names.get(chatId) ?? chatId : "私聊";
        const storageEntries = this.options.sessions.storageEntries();
        const storageFor = (chatId) => this.options.sessions.directoryFor(chatId);
        if (/^(存储|storage|存储位置|目录)$/i.test(value)) {
            if (storageEntries.length === 0)
                return "还没有会话存储。";
            const lines = [`Session 存储（${storageEntries.length} 个目录）`];
            for (const entry of [...storageEntries].sort((a, b) => a.dir.localeCompare(b.dir))) {
                const chatId = entry.chatId ?? entry.sessions[0]?.[1].chatId;
                const label = chatId ? labelFor(chatId) : entry.dir.split("/").pop() ?? entry.dir;
                const counts = new Map();
                for (const [, record] of entry.sessions) {
                    counts.set(record.kind, (counts.get(record.kind) ?? 0) + 1);
                }
                const kinds = [...counts.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([kind, count]) => `${kind}=${count}`)
                    .join(", ");
                lines.push(`【${label}${chatId ? ` (${chatId})` : ""}】${entry.sessions.length} 条${kinds ? `（${kinds}）` : ""}\n  文件：${entry.file}`);
            }
            return lines.join("\n");
        }
        const rows = this.options.sessions
            .list()
            .filter(([key, record]) => {
            if (!query)
                return true;
            const label = labelFor(record.chatId);
            return (label.toLowerCase().includes(query) ||
                record.chatId?.toLowerCase().includes(query) ||
                record.sessionId.toLowerCase().includes(query) ||
                key.toLowerCase().includes(query) ||
                record.kind.toLowerCase().includes(query));
        })
            .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
            .slice(0, 200);
        if (rows.length === 0)
            return `没有找到会话${value ? `：${value}` : ""}`;
        const byGroup = new Map();
        for (const [key, record] of rows) {
            const groupKey = record.chatId ?? "";
            const list = byGroup.get(groupKey) ?? [];
            list.push([key, record]);
            byGroup.set(groupKey, list);
        }
        const lines = [`Session 共 ${rows.length} 条（最多显示 200 条）`];
        for (const [groupKey, entries] of [...byGroup.entries()].sort((a, b) => labelFor(a[0] || undefined).localeCompare(labelFor(b[0] || undefined)))) {
            const label = labelFor(groupKey || undefined);
            lines.push(`【${label}${groupKey ? ` (${groupKey})` : ""}】${entries.length} 条\n  存储：${storageFor(groupKey || undefined)}/sessions.json`);
            for (const [key, record] of entries.slice(0, 30)) {
                lines.push(`  ${record.kind.padEnd(11)} ${key} → ${record.sessionId}${record.taskId ? ` task=${record.taskId}` : ""}${record.archivedAt ? " [archived]" : ""}`);
            }
            if (entries.length > 30)
                lines.push(`  …另有 ${entries.length - 30} 条`);
        }
        return lines.join("\n");
    }
    async taskSessions(arg) {
        const taskId = arg.trim();
        const task = await this.options.tasks.get(taskId);
        if (!task)
            return `找不到任务：${taskId}`;
        const links = this.options.taskLinks.findByTask(taskId);
        const run = this.options.taskLinks.currentRun(taskId);
        return [
            `任务：${task.id}`,
            `状态：${task.state}${task.archivedAt ? "（已归档）" : ""}`,
            `标题：${task.title}`,
            ...(run
                ? [`当前 run：${run.role}/${run.stage} ${run.status}${run.sessionId ? ` session=${run.sessionId}` : ""}`]
                : []),
            ...(links.length > 0
                ? ["关联 session：", ...links.map((item) => `- ${item.role}: ${item.sessionId}`)]
                : ["关联 session：暂无记录"]),
        ].join("\n");
    }
    async restoreTask(taskId) {
        const task = await this.options.tasks.get(taskId.trim());
        if (!task)
            return `找不到任务：${taskId}`;
        task.archivedAt = undefined;
        task.archivedReason = undefined;
        task.updatedAt = Date.now();
        await this.options.tasks.save(task);
        return `已恢复任务：${task.id}\n${task.title}`;
    }
    taskIdsFrom(text) {
        return [...new Set(text.match(/task_[a-f0-9]{6,}/gi) ?? [])];
    }
    async handleTaskPurgeIntent(message) {
        if (message.chat.kind !== "direct" || message.sender.id !== this.options.ownerOpenId())
            return undefined;
        if (!/(删除|清理|清掉|删掉)/.test(message.text))
            return undefined;
        const ids = this.taskIdsFrom(message.text);
        if (ids.length === 0)
            return undefined;
        return this.purgeTaskIds(ids, "owner_dm");
    }
    async cancelTasks(arg) {
        const ids = this.taskIdsFrom(arg);
        if (ids.length === 0)
            return "用法：/任务取消 <taskId,...>";
        const client = this.options.bridge.getClient();
        const canceled = [];
        const skipped = [];
        for (const id of ids) {
            const task = await this.options.tasks.get(id);
            if (!task) {
                skipped.push(id);
                continue;
            }
            if (["done", "rejected", "canceled", "expired"].includes(task.state)) {
                skipped.push(id);
                continue;
            }
            for (const link of this.options.taskLinks.findByTask(id)) {
                try {
                    await client.session?.abort({ sessionID: link.sessionId });
                }
                catch (error) {
                    this.options.logger.warn("task cancel session abort failed", {
                        taskId: id,
                        sessionId: link.sessionId,
                        error: toErrorMessage(error),
                    });
                }
            }
            this.options.taskLinks.cancelRuns(id);
            task.state = "canceled";
            task.updatedAt = Date.now();
            await this.options.tasks.save(task);
            this.options.pending.deleteForTask(id);
            await this.options.sessionManager.archiveTaskChildren(id);
            await this.options.onTaskCanceled?.(task);
            await this.options.audit.append({
                actor: { system: true },
                action: "task_canceled",
                taskId: id,
                details: { actor: "owner" },
            });
            canceled.push(id);
        }
        await this.options.pending.flush();
        return [
            `已取消任务：${canceled.length} 条`,
            ...(canceled.length > 0 ? [canceled.join("、")] : []),
            ...(skipped.length > 0 ? [`跳过：${skipped.join("、")}`] : []),
        ].join("\n");
    }
    async handleTaskCancelIntent(message) {
        if (message.chat.kind !== "direct" || message.sender.id !== this.options.ownerOpenId())
            return undefined;
        if (!/(取消|停止|停下|别跑了|终止)/.test(message.text))
            return undefined;
        const ids = this.taskIdsFrom(message.text);
        if (ids.length === 0)
            return undefined;
        return this.cancelTasks(ids.join(" "));
    }
    async purgeTasks(arg) {
        const ids = this.taskIdsFrom(arg);
        if (ids.length === 0) {
            return "用法：/任务清理 <taskId,...> [确认]";
        }
        const confirmed = /(^|\s)确认(\s|$)/.test(arg);
        if (!confirmed) {
            return [
                `准备真正删除 ${ids.length} 条任务（保留 tombstone 和审计）：`,
                ...ids.map((id) => `- ${id}`),
                "",
                "确认请执行：/任务清理 " + ids.join(",") + " 确认",
            ].join("\n");
        }
        return this.purgeTaskIds(ids, "owner_command");
    }
    async purgeTaskIds(ids, reason, cardMessageIds = []) {
        const purged = this.options.taskLinks.purgeTaskIds(ids, reason, cardMessageIds);
        for (const item of purged) {
            await this.options.forgetTask(item.chatId, item.taskId);
            this.options.pending.deleteForTask(item.taskId);
            void this.options.sessionManager.archiveTaskChildren(item.taskId).catch((error) => {
                this.options.logger.warn("purged task session archive failed", {
                    taskId: item.taskId,
                    error: toErrorMessage(error),
                });
            });
        }
        await this.options.pending.flush();
        const skipped = ids.filter((id) => !purged.some((item) => item.taskId === id));
        return [
            `已清理任务：${purged.length} 条`,
            ...(skipped.length > 0 ? [`跳过：${skipped.join("、")}（执行中或不存在）`] : []),
        ].join("\n");
    }
}
//# sourceMappingURL=owner-task-admin-service.js.map