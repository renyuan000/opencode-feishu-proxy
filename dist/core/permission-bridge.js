export function parsePermissionReply(text) {
    const value = text
        .replace(/[。！？!,.，\s]/g, "")
        .trim()
        .toLowerCase();
    if (/^(拒绝|不同意|不允许|不行|不好|反对|取消|不要|别|no|n|stop)$/.test(value)) {
        return "deny";
    }
    if (/^(允许|批准|同意|可以|确认|通过|行|好|好的|ok|okay|yes|y|嗯|中|继续|干吧|没问题)$/.test(value)) {
        return "allow";
    }
    return undefined;
}
export class PermissionBridge {
    options;
    pending = new Map();
    timers = new Map();
    abort;
    started = false;
    constructor(options) {
        this.options = options;
    }
    scheduleTimeout(request) {
        const ttl = this.options.permissionTimeoutMs ?? 15 * 60_000;
        if (!Number.isFinite(ttl) || ttl <= 0)
            return;
        const timer = setTimeout(() => {
            this.timers.delete(request.requestID);
            void this.expireRequest(request.requestID);
        }, ttl);
        timer.unref?.();
        this.timers.set(request.requestID, timer);
    }
    clearTimer(requestId) {
        const timer = this.timers.get(requestId);
        if (!timer)
            return;
        clearTimeout(timer);
        this.timers.delete(requestId);
    }
    async expireRequest(requestId) {
        const request = this.pending.get(requestId);
        if (!request)
            return;
        const result = await this.resolveRequest(request, "reject");
        this.options.logger.warn("permission request timed out; auto-rejected", {
            requestID: request.requestID,
            sessionId: request.sessionID,
            permission: request.permission,
            patterns: request.patterns,
            resolved: result,
        });
        await this.options.sendToOwner([
            "OpenCode 权限请求超时，已自动拒绝以解除会话阻塞。",
            `ID：${request.requestID}`,
            `权限：${request.permission}`,
            `目标：${request.patterns.join("、") || "unknown"}`,
        ].join("\n"));
    }
    async resolveRequest(request, reply) {
        const client = this.options.bridge.getClient();
        if (!client.permission?.reply)
            return "unsupported";
        try {
            const result = await client.permission.reply({ requestID: request.requestID, reply });
            if (result?.error) {
                this.options.logger.warn("permission reply failed", {
                    requestID: request.requestID,
                    reply,
                    error: JSON.stringify(result.error).slice(0, 300),
                });
                return "error";
            }
        }
        catch (error) {
            this.options.logger.warn("permission reply threw", {
                requestID: request.requestID,
                reply,
                error: error instanceof Error ? error.message : String(error),
            });
            return "error";
        }
        this.pending.delete(request.requestID);
        this.clearTimer(request.requestID);
        this.options.logger.info("permission resolved", {
            requestID: request.requestID,
            sessionId: request.sessionID,
            permission: request.permission,
            reply,
        });
        return "ok";
    }
    async start() {
        if (this.started)
            return;
        const client = this.options.bridge.getClient();
        if (!client.event?.subscribe) {
            this.options.logger.warn("opencode event subscribe unavailable; permission bridge disabled");
            return;
        }
        this.started = true;
        this.abort = new AbortController();
        void this.reconcilePending();
        void this.reconnect();
    }
    async reconcilePending() {
        const client = this.options.bridge.getClient();
        const collect = (result) => Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
        const active = new Set();
        let legacyOk = false;
        let v2Ok = false;
        try {
            const legacy = await client.permission?.list().catch(() => undefined);
            if (legacy && !legacy.error) {
                legacyOk = true;
                for (const item of collect(legacy)) {
                    const id = String(item?.id ?? item?.requestID ?? "");
                    if (id)
                        active.add(id);
                    await this.handleRequest({
                        type: "permission.asked",
                        data: {
                            id: item.id ?? item.requestID,
                            permission: item.permission ?? item.action,
                            patterns: item.patterns ?? item.resources,
                            sessionID: item.sessionID ?? item.sessionId,
                            metadata: item.metadata,
                        },
                    });
                }
            }
            const v2 = await client.v2?.permission?.request?.list?.().catch(() => undefined);
            if (v2 && !v2.error) {
                v2Ok = true;
                for (const item of collect(v2)) {
                    const id = String(item?.id ?? item?.requestID ?? "");
                    if (id)
                        active.add(id);
                    await this.handleRequest({
                        type: "permission.v2.asked",
                        data: {
                            id: item.id ?? item.requestID,
                            action: item.action ?? item.permission,
                            resources: item.resources ?? item.patterns,
                            sessionID: item.sessionID ?? item.sessionId,
                            metadata: item.metadata,
                        },
                    });
                }
            }
        }
        catch (error) {
            this.options.logger.debug("permission pending sync failed", {
                error: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        if (!legacyOk && !v2Ok)
            return;
        const now = Date.now();
        for (const [id, request] of [...this.pending.entries()]) {
            if (active.has(id))
                continue;
            if (request.source === "v2" && !v2Ok)
                continue;
            if (request.source !== "v2" && !legacyOk)
                continue;
            if (now - (request.createdAt ?? now) < 15_000)
                continue;
            this.pending.delete(id);
            this.clearTimer(id);
            this.options.logger.info("permission request resolved externally", { requestID: id });
        }
    }
    async reconnect() {
        while (!this.abort?.signal.aborted) {
            try {
                await this.consume();
            }
            catch (error) {
                this.options.logger.warn("permission event stream failed; retrying", {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            if (this.abort?.signal.aborted)
                break;
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 3000);
                timer.unref?.();
            });
        }
    }
    async consume() {
        const client = this.options.bridge.getClient();
        if (!client.event?.subscribe) {
            this.options.logger.warn("opencode event subscribe unavailable; permission bridge disabled");
            return;
        }
        const events = await client.event.subscribe();
        for await (const event of events.stream) {
            if (this.abort?.signal.aborted)
                break;
            if (await this.handleCompaction(event))
                continue;
            if (this.handleReplied(event))
                continue;
            await this.handleRequest(event);
        }
    }
    pendingCount() {
        return this.pending.size;
    }
    pendingSessionIds() {
        return new Set([...this.pending.values()].map((request) => request.sessionID).filter(Boolean));
    }
    async handleCompaction(event) {
        if (event?.type !== "session.compacted" && event?.type !== "session.next.compaction.ended") {
            return false;
        }
        const data = event.data ?? event.properties ?? {};
        const sessionId = String(data.sessionID ?? data.sessionId ?? "");
        if (sessionId)
            await this.options.onSessionCompacted?.(sessionId);
        return true;
    }
    handleReplied(event) {
        if (event?.type !== "permission.replied" &&
            event?.type !== "permission.v2.replied" &&
            event?.type !== "permission.v2.answered") {
            return false;
        }
        const data = event.data ?? event.properties ?? {};
        const requestId = String(data.requestID ?? data.requestId ?? data.permissionID ?? data.id ?? "");
        if (requestId) {
            this.pending.delete(requestId);
            this.clearTimer(requestId);
            this.options.logger.info("permission resolved externally", { requestID: requestId });
        }
        return true;
    }
    async handleRequest(event) {
        if (event?.type !== "permission.asked" && event?.type !== "permission.v2.asked")
            return;
        const data = event.data ?? event.properties ?? {};
        const patterns = Array.isArray(data.patterns)
            ? data.patterns.map(String)
            : Array.isArray(data.resources)
                ? data.resources.map(String)
                : [];
        const request = {
            requestID: String(data.id ?? data.requestID ?? ""),
            permission: String(data.permission ?? data.action ?? "unknown"),
            patterns,
            sessionID: String(data.sessionID ?? data.sessionId ?? ""),
            source: event?.type === "permission.v2.asked" ? "v2" : "legacy",
            ...(data.metadata && typeof data.metadata === "object"
                ? { metadata: data.metadata }
                : {}),
        };
        if (!request.requestID || this.pending.has(request.requestID))
            return;
        if (request.sessionID &&
            this.options.isKnownSession &&
            !this.options.isKnownSession(request.sessionID)) {
            this.options.logger.debug("ignoring permission from unknown session", {
                requestID: request.requestID,
                sessionId: request.sessionID,
            });
            return;
        }
        request.createdAt = Date.now();
        this.pending.set(request.requestID, request);
        this.scheduleTimeout(request);
        this.options.logger.info("permission requested", {
            requestID: request.requestID,
            sessionId: request.sessionID,
            permission: request.permission,
            patterns: request.patterns,
        });
        const view = {
            requestId: request.requestID,
            ...(request.sessionID ? { sessionId: request.sessionID } : {}),
            permission: request.permission,
            patterns: request.patterns,
            ...(request.metadata ? { metadata: request.metadata } : {}),
        };
        const sent = await this.options.sendPermissionCard?.(view);
        if (sent)
            return;
        await this.options.sendToOwner([
            "OpenCode 权限请求",
            `ID：${request.requestID}`,
            `session：${request.sessionID || "unknown"}`,
            `权限：${request.permission}`,
            `目标：${request.patterns.join("、") || "unknown"}`,
            ...(request.metadata ? [`详情：${JSON.stringify(request.metadata).slice(0, 800)}`] : []),
            "可直接回复：允许 / 拒绝",
            `或：/允许 ${request.requestID} / 拒绝 ${request.requestID}`,
        ].join("\n"));
    }
    requestView(requestId) {
        const request = this.pending.get(requestId);
        if (!request)
            return undefined;
        return {
            requestId: request.requestID,
            ...(request.sessionID ? { sessionId: request.sessionID } : {}),
            permission: request.permission,
            patterns: request.patterns,
            ...(request.metadata ? { metadata: request.metadata } : {}),
        };
    }
    async reply(arg, reply) {
        const id = arg.trim() || [...this.pending.keys()][0] || "";
        if (!id)
            return "当前没有待处理权限请求。";
        const request = this.pending.get(id);
        if (!request)
            return `找不到权限请求：${id}`;
        const result = await this.resolveRequest(request, reply);
        if (result === "unsupported")
            return "当前 OpenCode 不支持权限回复。";
        if (result === "error")
            return `权限回复失败：${id}`;
        return reply === "reject" ? `已拒绝权限请求：${id}` : `已允许权限请求：${id}`;
    }
    stop() {
        this.abort?.abort();
        this.abort = undefined;
        this.started = false;
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
        this.pending.clear();
    }
}
//# sourceMappingURL=permission-bridge.js.map