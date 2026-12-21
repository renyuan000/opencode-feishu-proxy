export type OwnerCommandName = "rewrite" | "regenerate" | "send" | "cancel" | "list" | "replies" | "responsibility" | "workspace" | "tasks" | "task_analyze" | "task_archive" | "task_purge" | "task_cancel" | "task_restore" | "task_tombstones" | "task_sessions" | "sessions" | "permission_allow" | "permission_deny" | "diagnose" | "model" | "direction" | "keywords" | "analyze" | "analyze_group" | "group_messages" | "mentions" | "target" | "memory" | "profile" | "help";
export interface OwnerCommand {
    command: OwnerCommandName;
    arg: string;
}
export declare function parseOwnerCommand(text: string): OwnerCommand | undefined;
