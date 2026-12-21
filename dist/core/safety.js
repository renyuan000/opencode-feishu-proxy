const DANGEROUS_COMMAND_PATTERNS = [
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$)/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/\*/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/root(?:\/|\s|$)/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/home(?:\/|\s|$)/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/opt(?:\/|\s|$)/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/var(?:\/|\s|$)/i,
    /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/mnt(?:\/|\s|$)/i,
    /\bmkfs(\.\w+)?\b/i,
    /\bdd\s+if=/i,
    /\bshutdown\b/i,
    /\breboot\b/i,
    /\bpoweroff\b/i,
    /\binit\s+0\b/i,
    /\bgit\s+push\s+--force\b/i,
    /\bgit\s+push\s+-f\b/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bdrop\s+(database|schema)\b/i,
    /\btruncate\s+table\b/i,
    /\bchmod\s+-R\s+777\s+\/(?:\s|$)/i,
    />\s*\/dev\/sd[a-z]/i,
];
const DANGEROUS_BASH_RULES = [
    { permission: "bash", pattern: "*rm -rf /*", action: "ask" },
    { permission: "bash", pattern: "*rm -rf /root*", action: "ask" },
    { permission: "bash", pattern: "*rm -rf /home*", action: "ask" },
    { permission: "bash", pattern: "*rm -rf /opt*", action: "ask" },
    { permission: "bash", pattern: "*rm -rf /var*", action: "ask" },
    { permission: "bash", pattern: "*mkfs*", action: "ask" },
    { permission: "bash", pattern: "*dd if=*", action: "ask" },
    { permission: "bash", pattern: "*shutdown*", action: "ask" },
    { permission: "bash", pattern: "*reboot*", action: "ask" },
    { permission: "bash", pattern: "*poweroff*", action: "ask" },
    { permission: "bash", pattern: "*git push --force*", action: "ask" },
    { permission: "bash", pattern: "*git reset --hard*", action: "ask" },
    { permission: "bash", pattern: "*DROP DATABASE*", action: "ask" },
    { permission: "bash", pattern: "*TRUNCATE TABLE*", action: "ask" },
];
export function isDangerousCommand(command) {
    return DANGEROUS_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}
export function dangerousBashRules() {
    return [...DANGEROUS_BASH_RULES];
}
export function protectedProjectRules(paths) {
    return [...new Set(paths.filter(Boolean))].flatMap((path) => [
        { permission: "bash", pattern: `*rm -rf ${path}*`, action: "deny" },
        { permission: "bash", pattern: `*rm -rf ${path}/*`, action: "deny" },
    ]);
}
const SENSITIVE_PATH_GLOBS = [
    "**/.env",
    "**/.env.*",
    "**/auth.json",
    "**/.credentials*",
    "**/.netrc",
    "**/.git-credentials",
    "**/.ssh",
    "**/.ssh/**",
    "**/.aws/**",
    "**/.npmrc",
    "**/.pypirc",
    "**/.docker/config.json",
    "**/.kube/**",
    "**/.config/gh/**",
    "**/.config/gcloud/**",
    "**/*.pem",
    "**/id_rsa**",
    "**/id_ed25519**",
    "/root/.config/opencode",
    "/root/.config/opencode/**",
    "/root/.local/share/opencode",
    "/root/.local/share/opencode/**",
    "/root/.local/state/opencode-atme-proxy",
    "/root/.local/state/opencode-atme-proxy/**",
];
const SENSITIVE_BASH_PATTERNS = [
    "*.env*",
    "*auth.json*",
    "*.credentials*",
    "*.netrc*",
    "*.git-credentials*",
    "*.ssh*",
    "*.aws*",
    "*.npmrc*",
    "*.pypirc*",
    "*/.docker/config.json*",
    "*.kube*",
    "*/.config/gh*",
    "*/.config/gcloud*",
    "*.pem*",
    "*id_rsa*",
    "*id_ed25519*",
    "*/root/.config/opencode*",
    "*/root/.local/share/opencode*",
    "*/root/.local/state/opencode-atme-proxy*",
];
export function sensitiveFileRules(action) {
    return SENSITIVE_PATH_GLOBS.flatMap((pattern) => [
        { permission: "read", pattern, action },
        { permission: "edit", pattern, action },
        { permission: "glob", pattern, action },
        { permission: "grep", pattern, action },
        { permission: "list", pattern, action },
    ]);
}
const SENSITIVE_BASH_READ_COMMANDS = [
    "cat",
    "head",
    "tail",
    "less",
    "more",
    "grep",
    "rg",
    "sed",
    "awk",
    "base64",
    "xxd",
    "strings",
    "openssl",
    "cp",
    "mv",
    "tee",
    "tar",
    "python",
    "python3",
    "node",
];
const SENSITIVE_BASH_READ_TARGETS = [
    ".ssh",
    ".aws",
    ".kube",
    ".config/opencode",
    ".config/gh",
    ".config/gcloud",
    ".local/share/opencode",
    ".local/state/opencode-atme-proxy",
    "auth.json",
    ".env",
    ".credentials",
    ".netrc",
    ".git-credentials",
    ".npmrc",
    ".pypirc",
    ".docker/config.json",
    "id_rsa",
    "id_ed25519",
    ".pem",
];
export function sensitiveBashReadRules(action) {
    return SENSITIVE_BASH_READ_COMMANDS.flatMap((command) => SENSITIVE_BASH_READ_TARGETS.map((target) => ({
        permission: "bash",
        pattern: `*${command}*${target}*`,
        action,
    })));
}
export function sensitivePathRules(action) {
    return [
        ...sensitiveFileRules(action),
        ...SENSITIVE_BASH_PATTERNS.map((pattern) => ({
            permission: "bash",
            pattern,
            action,
        })),
    ];
}
//# sourceMappingURL=safety.js.map