import { consumeOpenCodeEvents } from "./opencode-events.js";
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
export function parseExplicitPermissionReply(text) {
    const value = text
        .replace(/[。！？!,.，\s]/g, "")
        .trim()
        .toLowerCase();
    if (/^(拒绝|不同意|不允许|不行|不好|反对|取消|不要|别|no|n|stop)$/.test(value)) {
        return "deny";
    }
    if (/^(允许|批准|同意|approve|allow)$/.test(value)) {
        return "allow";
    }
    return undefined;
}
const DANGEROUS_PATTERNS = [
    /rm\s+-[a-z]*r[a-z]*f/i,
    /\bmkfs/i,
    /\bdd\s+if=/i,
    /\bshutdown\b/i,
    /\breboot\b/i,
    /\bpoweroff\b/i,
    /\bgit\s+push\s+(?:--force|-f)\b/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bdrop\s+(?:database|schema)\b/i,
    /\btruncate\s+table\b/i,
];
const SENSITIVE_TOKENS = [
    "\.ssh",
    "\.env",
    "auth\.json",
    "\.credentials",
    "\.netrc",
    "\.git-credentials",
    "\.aws",
    "\.kube",
    "\.npmrc",
    "\.pypirc",
    "/\.docker/config\.json",
    "/\.config/gh",
    "/\.config/gcloud",
    "/\.config/opencode",
    "/\.local/share/opencode",
    "/\.local/state/opencode-atme-proxy",
    "\.pem",
    "id_rsa",
    "id_ed25519",
];
export function requiresExplicitPermissionApproval(view) {
    const text = view.patterns.join(" ");
    if (view.permission === "bash" && DANGEROUS_PATTERNS.some((pattern) => pattern.test(text))) {
        return true;
    }
    return SENSITIVE_TOKENS.some((token) => new RegExp(token, "i").test(text));
}
export function pendingRequestText(request) {
    return JSON.stringify({ permission: request.permission, patterns: request.patterns });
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
            const result = await client.permission.reply({
                requestID: request.requestID,
                reply,
                ...(request.directory ? { directory: request.directory } : {}),
            });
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
        void this.notifyPendingChanged(request.sessionID);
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
        if (!client.global?.event && !client.event?.subscribe) {
            this.options.logger.warn("opencode event subscribe unavailable; permission bridge disabled");
            return;
        }
        this.started = true;
        this.abort = new AbortController();
        void this.reconcilePending();
        void consumeOpenCodeEvents(this.options.bridge, this.abort.signal, this.options.logger, async (event) => {
            if (await this.handleCompaction(event))
                return;
            if (!this.handleReplied(event))
                await this.handleRequest(event);
        });
    }
    async reconcilePending() {
        const signal = this.abort?.signal;
        const client = this.options.bridge.getClient();
        const collect = (result) => Array.isArray(result?.data) ? result.data : Array.isArray(result) ? result : [];
        const active = new Set();
        let legacyOk = false;
        let v2Ok = false;
        const directories = [
            ...new Set((this.options.knownDirectories?.() ?? [])
                .map((value) => value.trim())
                .filter(Boolean)),
        ];
        const scopes = directories.length > 0 ? directories : [undefined];
        const queriedLegacy = new Set();
        const queriedV2 = new Set();
        try {
            for (const directory of scopes) {
                const legacy = await client.permission
                    ?.list(directory ? { directory } : undefined)
                    .catch(() => undefined);
                if (signal?.aborted)
                    return;
                if (legacy && !legacy.error) {
                    legacyOk = true;
                    if (directory)
                        queriedLegacy.add(directory);
                    for (const item of collect(legacy)) {
                        if (signal?.aborted)
                            return;
                        const id = String(item?.id ?? item?.requestID ?? "");
                        if (id)
                            active.add(id);
                        await this.handleRequest({
                            type: "permission.asked",
                            ...(directory ? { directory } : {}),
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
                const v2 = await client.v2?.permission?.request
                    ?.list?.(directory ? { location: { directory } } : undefined)
                    .catch(() => undefined);
                if (signal?.aborted)
                    return;
                if (v2 && !v2.error) {
                    v2Ok = true;
                    if (directory)
                        queriedV2.add(directory);
                    for (const item of collect(v2)) {
                        if (signal?.aborted)
                            return;
                        const id = String(item?.id ?? item?.requestID ?? "");
                        if (id)
                            active.add(id);
                        await this.handleRequest({
                            type: "permission.v2.asked",
                            ...(directory ? { directory } : {}),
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
        }
        catch (error) {
            this.options.logger.debug("permission pending sync failed", {
                error: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        if (signal?.aborted || (!legacyOk && !v2Ok))
            return;
        const now = Date.now();
        for (const [id, request] of [...this.pending.entries()]) {
            if (active.has(id))
                continue;
            if (request.source === "v2" && !v2Ok)
                continue;
            if (request.source !== "v2" && !legacyOk)
                continue;
            if (request.directory) {
                if (request.source === "v2" && !queriedV2.has(request.directory))
                    continue;
                if (request.source !== "v2" && !queriedLegacy.has(request.directory))
                    continue;
            }
            if (now - (request.createdAt ?? now) < 15_000)
                continue;
            this.pending.delete(id);
            this.clearTimer(id);
            void this.notifyPendingChanged(request.sessionID);
            this.options.logger.info("permission request resolved externally", { requestID: id });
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
            const request = this.pending.get(requestId);
            this.pending.delete(requestId);
            this.clearTimer(requestId);
            void this.notifyPendingChanged(request?.sessionID);
            this.options.logger.info("permission resolved externally", { requestID: requestId });
        }
        return true;
    }
    async notifyPendingChanged(sessionId) {
        try {
            await this.options.onPendingChanged?.(sessionId);
        }
        catch (error) {
            this.options.logger.warn("permission pending change callback failed", {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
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
        const sessionID = String(data.sessionID ?? data.sessionId ?? "");
        const directory = (typeof event?.directory === "string" && event.directory) ||
            (typeof data.directory === "string" && data.directory) ||
            (sessionID ? this.options.directoryFor?.(sessionID) : undefined);
        const request = {
            requestID: String(data.id ?? data.requestID ?? ""),
            permission: String(data.permission ?? data.action ?? "unknown"),
            patterns,
            sessionID,
            ...(directory ? { directory } : {}),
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
        void this.notifyPendingChanged(request.sessionID);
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
    pendingRequests() {
        return [...this.pending.values()].map((request) => ({
            requestId: request.requestID,
            permission: request.permission,
            patterns: request.patterns,
        }));
    }
    pendingViews(sessionId) {
        return [...this.pending.values()]
            .filter((request) => !sessionId || request.sessionID === sessionId)
            .map((request) => ({
            requestId: request.requestID,
            ...(request.sessionID ? { sessionId: request.sessionID } : {}),
            permission: request.permission,
            patterns: request.patterns,
            ...(request.metadata ? { metadata: request.metadata } : {}),
        }));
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