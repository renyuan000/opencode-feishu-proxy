export type WorkspacePlatform = "wsl" | "macos" | "linux";
export interface WorkspaceRootResolution {
    root: string;
    source: "config" | "existing" | "default";
    platform: WorkspacePlatform;
    defaultRoot: string;
}
export interface WorkspaceRootInput {
    configRoot?: string;
    stateDir: string;
    env?: NodeJS.ProcessEnv;
    home?: string;
    platform?: NodeJS.Platform;
    procVersion?: string;
    exists?: (path: string) => boolean;
}
export declare function detectWorkspacePlatform(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, procVersion?: string): WorkspacePlatform;
export declare function defaultWorkspaceRoot(input?: {
    env?: NodeJS.ProcessEnv;
    home?: string;
    platform?: NodeJS.Platform;
    procVersion?: string;
    exists?: (path: string) => boolean;
}): {
    root: string;
    platform: WorkspacePlatform;
};
export declare function resolveWorkspaceRoot(input: WorkspaceRootInput): WorkspaceRootResolution;
export declare function normalizeWorkspaceRootInput(text: string, platform: WorkspacePlatform): string | undefined;
export declare function ensureWorkspaceRoot(root: string): Promise<string>;
