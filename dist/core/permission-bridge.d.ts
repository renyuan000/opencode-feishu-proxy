import type { Logger } from "./logger.js";
import type { OpenCodeBridge } from "./opencode.js";
import type { PermissionView } from "./types.js";
export interface PermissionBridgeOptions {
    bridge: OpenCodeBridge;
    sendToOwner(text: string): Promise<boolean>;
    sendPermissionCard?(view: PermissionView): Promise<boolean>;
    onPendingChanged?(sessionId?: string): void | Promise<void>;
    onSessionCompacted?(sessionId: string): void | Promise<void>;
    isKnownSession?(sessionId: string): boolean;
    directoryFor?(sessionId: string): string | undefined;
    knownDirectories?(): string[];
    permissionTimeoutMs?: number;
    logger: Logger;
}
export declare function parsePermissionReply(text: string): "allow" | "deny" | undefined;
export declare class PermissionBridge {
    private readonly options;
    private pending;
    private readonly timers;
    private abort?;
    private started;
    constructor(options: PermissionBridgeOptions);
    private scheduleTimeout;
    private clearTimer;
    private expireRequest;
    private resolveRequest;
    start(): Promise<void>;
    reconcilePending(): Promise<void>;
    pendingCount(): number;
    pendingSessionIds(): Set<string>;
    private handleCompaction;
    private handleReplied;
    private notifyPendingChanged;
    private handleRequest;
    pendingViews(sessionId?: string): PermissionView[];
    requestView(requestId: string): PermissionView | undefined;
    reply(arg: string, reply: "once" | "always" | "reject"): Promise<string>;
    stop(): void;
}
