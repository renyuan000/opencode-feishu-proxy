import { mkdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readJsonFile, toErrorMessage, writeJsonAtomic } from "./util.js";
export class WorkspaceAdminService {
    options;
    constructor(options) {
        this.options = options;
    }
    async diagnoseProject(arg) {
        const key = arg.trim();
        const group = this.options.config.platforms.feishu.groups.find((item) => item.chatId === key || item.name === key);
        if (!group)
            return `找不到群：${key}`;
        const project = group.project;
        const paths = [];
        for (const path of project?.primary ?? [])
            paths.push(["primary", path]);
        for (const path of project?.core ?? [])
            paths.push(["core", path]);
        for (const path of project?.reference ?? [])
            paths.push(["reference", path]);
        for (const path of project?.secondary ?? [])
            paths.push(["secondary", path]);
        for (const item of group.workspace?.projects ?? []) {
            paths.push(["workspace", item.path]);
        }
        const worktree = group.workspace?.root ?? project?.primary?.[0];
        const configPath = join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? "", ".config"), "opencode", "opencode.json");
        let fsRoots = [];
        let fsError = "";
        try {
            const raw = await readJsonFile(configPath, {});
            const command = raw?.mcp?.["fs-root"]?.command;
            if (Array.isArray(command)) {
                fsRoots = command.filter((item) => typeof item === "string" && isAbsolute(item));
            }
        }
        catch (error) {
            fsError = toErrorMessage(error);
        }
        const normalize = (path) => resolve(path).replace(/\/+$/, "").toLowerCase();
        const roots = fsRoots.map(normalize);
        const covered = (path) => {
            const normalized = normalize(path);
            return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
        };
        const lines = [`配置诊断：${group.name ?? group.chatId}`];
        if (worktree) {
            const info = await stat(resolve(worktree)).catch(() => undefined);
            lines.push(`worktree：${worktree}${info?.isDirectory() ? "" : "（不存在）"}`);
        }
        if (paths.length === 0) {
            lines.push("项目路径：未配置");
        }
        else {
            lines.push("项目路径：");
            for (const [role, path] of paths) {
                const info = await stat(resolve(path)).catch(() => undefined);
                const exists = Boolean(info?.isDirectory());
                const inRoot = covered(path);
                lines.push(`- ${role}: ${path} [${exists ? "存在" : "不存在"}] [fs-root ${inRoot ? "已覆盖" : "未覆盖"}]`);
            }
        }
        lines.push(fsError
            ? `fs-root：读取失败（${fsError}）`
            : `fs-root：${roots.length > 0 ? roots.join("、") : "未配置"}`);
        const writableRoles = new Set(["primary", "core", "workspace"]);
        const missingWritable = paths.filter(([role, path]) => writableRoles.has(role) && !covered(path));
        const missingReadonly = paths.filter(([role, path]) => !writableRoles.has(role) && !covered(path));
        if (missingWritable.length > 0) {
            lines.push("", "需要加入 fs-root 的可写路径：");
            for (const [role, path] of missingWritable)
                lines.push(`- ${role}: ${path}`);
            lines.push("", `修改 ${configPath} 的 mcp.fs-root.command，追加上述路径，然后执行：`, "systemctl restart opencode-serve atme-proxy");
        }
        else {
            lines.push("", "可写路径已覆盖。若仍提示无权限，重启服务并新开消息会话；旧 session 会缓存旧权限。");
        }
        if (missingReadonly.length > 0) {
            lines.push("", "只读路径未在 fs-root 中（不要加入 fs-root，否则会变可写）：");
            for (const [role, path] of missingReadonly)
                lines.push(`- ${role}: ${path}`);
            lines.push("只读读取依赖 atme 的 reference 权限；如果读不到，检查 external_directory 配置。");
        }
        return lines.join("\n");
    }
    async manageWorkspace(arg) {
        const match = arg.trim().match(/^(\S+)\s*([\s\S]*)$/);
        if (!match)
            return "用法：/工作空间 <群名|chatId> [root|添加|删除|自动|清空]";
        const key = match[1] ?? "";
        const rest = (match[2] ?? "").trim();
        const group = this.options.config.platforms.feishu.groups.find((item) => item.chatId === key || item.name === key);
        if (!group)
            return `找不到群：${key}`;
        if (!rest)
            return this.describeWorkspace(group);
        if (rest === "清空") {
            delete group.workspace;
            await this.persistGroupWorkspace(group);
            await this.options.ensureWorkspace(group.chatId, group.name, group.project);
            const epoch = await this.options.groupKnowledge.bumpSessionEpoch(group.chatId);
            return `已清空「${group.name ?? group.chatId}」工作空间配置。${epoch ? `当前会话代际 e${epoch}。` : ""}`;
        }
        const existing = group.workspace ?? { projects: [], docs: [] };
        const workspace = {
            ...(existing.root ? { root: existing.root } : {}),
            projects: [...(existing.projects ?? [])],
            docs: [...(existing.docs ?? [])],
            ...(existing.autoDiscover !== undefined
                ? { autoDiscover: existing.autoDiscover }
                : {}),
        };
        if (rest === "自动" || rest === "auto") {
            workspace.projects = [];
            workspace.autoDiscover = true;
        }
        else if (rest.startsWith("添加 ")) {
            const add = rest.match(/^添加\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/);
            if (!add)
                return "用法：/工作空间 <群名|chatId> 添加 <名称> <路径> [说明]";
            const [, name, path, description] = add;
            workspace.projects = workspace.projects.filter((project) => project.name !== name);
            workspace.projects.push({
                name: name,
                path: path,
                ...(description ? { description } : {}),
                defaultBranch: "HEAD",
                testCommand: [],
                lintCommand: [],
            });
            workspace.autoDiscover = false;
        }
        else if (rest.startsWith("删除 ")) {
            const name = rest.slice("删除 ".length).trim();
            if (!name)
                return "用法：/工作空间 <群名|chatId> 删除 <名称>";
            const before = workspace.projects.length;
            workspace.projects = workspace.projects.filter((project) => project.name !== name);
            if (workspace.projects.length === before)
                return `找不到项目：${name}`;
            workspace.autoDiscover = false;
        }
        else if (rest.startsWith("测试 ") || rest.startsWith("检查 ")) {
            const matchCommand = rest.match(/^(测试|检查)\s+(\S+)\s+([\s\S]+)$/);
            if (!matchCommand) {
                return "用法：/工作空间 <群名|chatId> 测试|检查 <项目名> <命令>";
            }
            const [, kind, name, commandText] = matchCommand;
            const project = workspace.projects.find((item) => item.name === name);
            if (!project)
                return `找不到项目：${name}`;
            const command = commandText.trim().split(/\s+/).filter(Boolean);
            if (command.length === 0)
                return "命令不能为空。";
            if (kind === "测试")
                project.testCommand = [command];
            else
                project.lintCommand = [command];
        }
        else {
            const root = rest.replace(/^设置\s+/, "").trim();
            if (!root)
                return "工作空间根目录不能为空。";
            const groupRoot = this.options.groupWorkspace.dirFor(group.chatId);
            const resolved = resolve(isAbsolute(root) ? root : join(groupRoot ?? process.cwd(), root));
            await mkdir(resolved, { recursive: true }).catch(() => undefined);
            const info = await stat(resolved).catch(() => undefined);
            if (!info?.isDirectory())
                return `无法创建或访问工作空间目录：${resolved}`;
            workspace.root = resolved;
            workspace.projects = [];
            workspace.autoDiscover = true;
        }
        group.workspace = workspace;
        await this.persistGroupWorkspace(group);
        await this.options.ensureWorkspace(group.chatId, group.name, group.project, group.workspace);
        const epoch = await this.options.groupKnowledge.bumpSessionEpoch(group.chatId);
        return `${this.describeWorkspace(group)}${epoch ? `\n会话代际：e${epoch}` : ""}`;
    }
    describeWorkspace(group) {
        const workspace = group.workspace;
        if (!workspace)
            return `「${group.name ?? group.chatId}」还没有配置工作空间。
用法：/工作空间 ${group.name ?? group.chatId} <root>`;
        const provider = this.options.groupWorkspace.dirFor(group.chatId);
        const lines = [
            `群：${group.name ?? group.chatId}`,
            `工作空间：${workspace.root ?? provider ?? "(未设置)"}`,
        ];
        if ((workspace.projects ?? []).length > 0) {
            lines.push("代码项目：");
            (workspace.projects ?? []).forEach((project, index) => {
                lines.push(`${index + 1}. ${project.name}: ${project.path}${project.description ? `（${project.description}）` : ""}`);
                for (const command of project.lintCommand ?? []) {
                    lines.push(`   lint: ${command.join(" ")}`);
                }
                for (const command of project.testCommand ?? []) {
                    lines.push(`   test: ${command.join(" ")}`);
                }
            });
        }
        else if (workspace.autoDiscover === false) {
            lines.push("代码项目：未配置");
        }
        else {
            lines.push("代码项目：自动发现 worktrees/");
        }
        return lines.join("\n");
    }
    async persistGroupWorkspace(group) {
        const path = this.options.configPath;
        if (!path)
            return;
        try {
            const raw = await readJsonFile(path, {});
            const groups = raw.platforms?.feishu?.groups;
            if (Array.isArray(groups)) {
                const target = groups.find((item) => item?.chatId === group.chatId);
                if (target) {
                    if (group.workspace)
                        target.workspace = group.workspace;
                    else
                        delete target.workspace;
                }
            }
            await writeJsonAtomic(path, raw);
        }
        catch (error) {
            this.options.logger.warn("failed to persist group workspace", {
                chatId: group.chatId,
                error: toErrorMessage(error),
            });
        }
    }
}
//# sourceMappingURL=workspace-admin-service.js.map