import type { RepoConfig } from "./config.js";
import type { Logger } from "./logger.js";
export interface Worktree {
    path: string;
    branch: string;
    baseCommit: string;
}
export interface WorktreeOptions {
    root?: string;
    name?: string;
}
export interface CommandResult {
    passed: boolean;
    summary: string;
}
export interface GitExecutorOptions {
    worktreeRoot: string;
    timeoutMs: number;
    logger?: Logger;
}
export declare class GitExecutor {
    private readonly options;
    private readonly logger;
    constructor(options: GitExecutorOptions);
    prepare(repo: RepoConfig, taskId: string, options?: WorktreeOptions): Promise<Worktree>;
    runConfiguredCommands(repo: RepoConfig, worktree: Worktree): Promise<CommandResult>;
    diffStat(worktree: Worktree): Promise<string>;
    commitState(worktree: Worktree): Promise<string>;
    hasChanges(worktree: Worktree): Promise<boolean>;
    commitAll(worktree: Worktree, message: string): Promise<string>;
    push(worktree: Worktree): Promise<{
        branch: string;
        remoteUrl: string;
    }>;
    merge(repoPath: string, defaultBranch: string, worktree: Worktree): Promise<{
        branch: string;
        commit: string;
    }>;
    ensurePullRequestTool(): Promise<void>;
    createPullRequest(worktree: Worktree, input: {
        title: string;
        body: string;
        base?: string;
    }): Promise<{
        url: string;
    }>;
    tag(worktree: Worktree, name: string): Promise<string>;
    pushTag(worktree: Worktree, name: string): Promise<boolean>;
    cleanupClean(worktree: Worktree, repoPath: string, defaultBranch: string): Promise<"removed" | "dirty" | "unmerged" | "missing" | "failed">;
    cleanup(worktree: Worktree): Promise<void>;
    private git;
}
