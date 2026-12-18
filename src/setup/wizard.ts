import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  AppConfigSchema,
  loadConfig,
  defaultConfigPath,
  type AppConfig,
} from "../core/config.js";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import * as Lark from "@larksuiteoapi/node-sdk";
import { registerBotApp } from "./device-flow.js";
import { expandHome, toErrorMessage } from "../core/util.js";
import { resolveWorkspaceRoot, ensureWorkspaceRoot } from "../core/workspace-root.js";

export interface WizardDefaults {
  configPath?: string;
  envPath?: string;
  nonInteractive?: boolean;
  autoFilterModel?: boolean;
}

const execFileAsync = promisify(execFile);

interface DetectedModel {
  providerID: string;
  modelID: string;
  label: string;
}

async function detectFreeFilterModel(): Promise<DetectedModel | undefined> {
  try {
    const { stdout } = await execFileAsync("opencode", ["models", "--verbose"], {
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const blocks = stdout.split(
      /\n(?=[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\n\{)/,
    );
    const free: DetectedModel[] = [];
    for (const block of blocks) {
      const lines = block.split("\n");
      const key = lines[0]?.trim();
      if (!key || !key.includes("/") || key.includes(" ")) continue;
      try {
        const data = JSON.parse(lines.slice(1).join("\n")) as {
          cost?: { input?: number; output?: number };
          limit?: { context?: number };
          status?: string;
        };
        if (data.status !== "active") continue;
        if (data.cost?.input !== 0 || data.cost?.output !== 0) continue;
        if (!data.limit?.context || data.limit.context <= 0) continue;
        const [providerID, modelID] = key.split("/");
        if (!providerID || !modelID) continue;
        free.push({ providerID, modelID, label: key });
      } catch {
        // Ignore non-model output.
      }
    }
    return (
      free.find((item) => item.label === "opencode/deepseek-v4.1-flash-free") ??
      free.find((item) => item.providerID === "opencode") ??
      free[0]
    );
  } catch (error) {
    output.write(`自动探测免费模型失败：${toErrorMessage(error)}\n`);
    return undefined;
  }
}

interface Answers {
  appId: string;
  appSecretFromQr: boolean;
  appSecret: string;
  meOpenId: string;
  approverOpenId: string;
  chatIds: string[];
  opencodeUrl: string;
  filterBaseUrl: string;
  filterModel: string;
  filterApiKey: string;
  projectWorktree: string;
  workspaceRoot: string;
  llmSource: "opencode" | "separate";
}

const CONFIG_DIR = join(homedir(), ".config", "opencode-atme-proxy");

export async function runSetup(defaults: WizardDefaults = {}): Promise<void> {
  const configPath = defaults.configPath ?? defaultConfigPath();
  const envPath = defaults.envPath ?? join(dirname(configPath), ".env");

  output.write("opencode-atme-proxy setup\n\n");
  output.write("本向导只写入本机配置，不会上传任何内容。\n");
  output.write(`配置: ${configPath}\n密钥: ${envPath}\n\n`);
  output.write("提示：open_id 是你在飞书里的用户 ID（ou_...）。\n");
  output.write("扫码创建应用时会自动带出，通常不用手填。\n\n");

  const existing = await readExisting(configPath);
  const answers = defaults.nonInteractive
    ? fromEnv(existing)
    : await ask(existing);

  if (defaults.nonInteractive) {
    const missing = [
      ["FEISHU_APP_ID", answers.appId],
      ["FEISHU_APP_SECRET", answers.appSecret],
      ["ATME_ME_OPEN_ID", answers.meOpenId],
    ].filter(([, value]) => !value).map(([key]) => key);
    if (missing.length > 0) {
      throw new Error(
        `非交互 setup 缺少环境变量: ${missing.join(", ")}。先 export 这些变量，或去掉 --yes 使用交互模式。`,
      );
    }
  }

  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const config = buildConfig(existing, answers);
  if (config.workspace?.root) {
    try {
      await ensureWorkspaceRoot(config.workspace.root);
      output.write(`群工作空间根目录：${config.workspace.root}（已创建）\n`);
    } catch (error) {
      output.write(`群工作空间根目录创建失败：${toErrorMessage(error)}\n`);
    }
  }
  if (defaults.autoFilterModel) {
    const detected = await detectFreeFilterModel();
    if (detected) {
      config.opencode = {
        ...(config.opencode ?? {}),
        filterModel: {
          providerID: detected.providerID,
          modelID: detected.modelID,
          enabled: true,
        },
      };
      output.write(`自动使用免费筛选模型：${detected.label}\n`);
    } else {
      output.write("没有探测到可用免费模型，保留默认 OpenCode 筛选模型。\n");
    }
  }
  const validated = AppConfigSchema.safeParse(config);
  if (!validated.success) {
    const details = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`生成的配置未通过校验: ${details}`);
  }
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(configPath, 0o600);

  const envLines = [
    "# generated by atme-proxy setup",
    `FEISHU_APP_ID=${answers.appId}`,
    `FEISHU_APP_SECRET=${answers.appSecret}`,
    `ATME_ME_OPEN_ID=${answers.meOpenId}`,
    `ATME_APPROVER_OPEN_IDS=${answers.approverOpenId}`,
    `ATME_OPENCODE_URL=${answers.opencodeUrl}`,
    ...(answers.filterBaseUrl ? [`ATME_FILTER_BASE_URL=${answers.filterBaseUrl}`] : []),
    ...(answers.filterModel ? [`ATME_FILTER_MODEL=${answers.filterModel}`] : []),
    ...(answers.filterApiKey ? [`ATME_FILTER_API_KEY=${answers.filterApiKey}`] : []),
    ...(answers.projectWorktree ? [`ATME_PROJECT_WORKTREE=${answers.projectWorktree}`] : []),
    ...(answers.workspaceRoot ? [`ATME_WORKSPACE_ROOT=${answers.workspaceRoot}`] : []),
    "",
  ];
  await writeFile(envPath, envLines.join("\n"), { encoding: "utf8", mode: 0o600 });
  await chmod(envPath, 0o600);

  output.write(`\n已写入：\n  ${configPath}\n  ${envPath}\n\n`);
  if (answers.appSecretFromQr) {
    output.write("扫码已预填机器人能力、权限、事件和卡片回调。\n");
    output.write("仍需你完成：\n");
    output.write("  1. 管理员审批敏感权限 im:message.group_msg\n");
    output.write("  2. 发布应用\n");
    output.write("  3. 把机器人拉进目标群\n\n");
  }
  if (answers.chatIds.length === 0) {
    output.write("未配置群（正常）：先把机器人拉进群，再运行：\n");
    output.write("  atme-proxy chats --sync\n");
    output.write("它会自动发现群并写入 config。\n\n");
  }
  output.write("下一步：\n");
  output.write("  atme-proxy chats\n");
  output.write("  atme-proxy doctor\n");
  output.write("  atme-proxy agents\n");
  output.write("  atme-proxy start\n");
  output.write("\n开机自启（可选）：运行 atme-proxy init 会提示 systemd 安装命令；详见 README 3.1。\n\n");
}

function maskIfSecret(label: string, value: string): string {
  if (/secret|key|password/i.test(label)) {
    return value ? "已设置" : "";
  }
  return value;
}

async function readExisting(path: string): Promise<Partial<AppConfig>> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as AppConfig;
  } catch {
    return {};
  }
}

function fromEnv(existing: Partial<AppConfig>): Answers {
  const env = process.env;
  return {
    appId: env.FEISHU_APP_ID ?? existing.platforms?.feishu?.appId ?? "",
    appSecretFromQr: false,
    appSecret: env.FEISHU_APP_SECRET ?? "",
    meOpenId: env.ATME_ME_OPEN_ID ?? existing.platforms?.feishu?.me?.openId ?? "",
    approverOpenId:
      env.ATME_APPROVER_OPEN_IDS ??
      existing.platforms?.feishu?.approvers?.[0]?.openId ??
      env.ATME_ME_OPEN_ID ??
      existing.platforms?.feishu?.me?.openId ??
      "",
    chatIds:
      existing.platforms?.feishu?.groups?.map((group: { chatId: string }) => group.chatId) ?? [],
    opencodeUrl:
      env.ATME_OPENCODE_URL ?? existing.opencode?.baseUrl ?? "http://127.0.0.1:19876",
    filterBaseUrl: env.ATME_FILTER_BASE_URL ?? existing.filter?.baseUrl ?? "",
    filterModel: env.ATME_FILTER_MODEL ?? existing.filter?.model ?? "",
    filterApiKey: env.ATME_FILTER_API_KEY ?? "",
    projectWorktree: env.ATME_PROJECT_WORKTREE ?? existing.project?.worktree ?? "",
    workspaceRoot:
      env.ATME_WORKSPACE_ROOT ??
      existing.workspace?.root ??
      resolveWorkspaceRoot({
        stateDir: expandHome(existing.app?.stateDir ?? "~/.local/state/opencode-atme-proxy"),
      }).defaultRoot,
    llmSource: "separate",
  };
}

async function ask(existing: Partial<AppConfig>): Promise<Answers> {
  const rl = createInterface({ input, output });
  const askText = async (
    label: string,
    fallback: string,
    required = true,
  ): Promise<string> => {
    const hint = fallback ? ` [${maskIfSecret(label, fallback)}]` : "";
    const value = (await rl.question(`${label}${hint}: `)).trim();
    const result = value || fallback;
    if (required && !result) {
      rl.close();
      throw new Error(`${label} 不能为空`);
    }
    return result;
  };

  const feishu = existing.platforms?.feishu;
  let appId = "";
  let appSecret = "";
  let appSecretFromQr = false;
  let claimedOpenId = "";

  output.write(
    "\n选择应用凭证方式：\n" +
      "  1. 扫码自动创建飞书应用（推荐）\n" +
      "  2. 手动输入 App ID / App Secret\n",
  );
  const mode = (await rl.question("请选择 [1]: ")).trim() || "1";
  if (mode === "1") {
    let qrUrl = "";
    const result = await registerBotApp({
      onQrReady: (info) => {
        qrUrl = info.url;
        output.write(`\n用飞书扫一扫完成创建（${Math.round(info.expireIn / 60)} 分钟内有效）\n`);
        void (async () => {
          try {
            const qrcode = await import("qrcode");
            const text = await qrcode.toString(info.url, {
              type: "terminal",
              small: true,
              errorCorrectionLevel: "L",
              margin: 1,
            });
            output.write(`${text}\n`);
          } catch {
            // The link below is always printed as a fallback.
          }
          output.write("方式二（二维码扫不了时，在飞书里打开链接）：\n");
          output.write(`${info.url}\n`);
        })();
        output.write("等待飞书授权...\n");
      },
      onStatus: (info) => {
        if (info.status === "slow_down") {
          output.write(`飞书要求降低轮询频率，间隔 ${info.interval ?? "?"} 秒\n`);
        }
      },
    });
    appId = result.appId;
    appSecret = result.appSecret;
    appSecretFromQr = true;
    claimedOpenId = result.openId ?? "";
    output.write(`\n已创建机器人应用：${appId}\n`);
    if (!qrUrl) output.write("注意：没有拿到二维码链接，但授权已完成。\n");
  } else {
    appId = await askText("飞书 App ID (cli_...)", feishu?.appId ?? "");
    appSecret = await askText(
      "飞书 App Secret (留空则只写环境变量占位)",
      process.env.FEISHU_APP_SECRET ?? "",
      false,
    );
  }
  const meOpenId =
    claimedOpenId ||
    (await askText("你的 open_id (ou_...)", feishu?.me?.openId ?? ""));
  const approverOpenId =
    claimedOpenId ||
    (await askText(
      "审批人 open_id (回车等于你自己)",
      feishu?.approvers?.[0]?.openId ?? meOpenId,
    ));
  output.write(
    "\n群先不用填。机器人进群后运行 atme-proxy chats --sync 会自动发现并写入。\n\n",
  );
  const chatIdsRaw = await askText(
    "群 chat_id (可留空，回车跳过)",
    feishu?.groups?.map((group: { chatId: string }) => group.chatId).join(",") ?? "",
    false,
  );
  const opencodeUrl = await askText(
    "OpenCode 服务地址",
    existing.opencode?.baseUrl ?? "http://127.0.0.1:19876",
  );

  output.write(
    "\n关于“配置 LLM”：\n" +
      "  OpenCode 已配置的模型用于群回复、任务分析、开发执行。\n" +
      "  批量筛选默认走 OpenCode 的筛选模型；如不单独配置，直接留空即可。\n" +
      "  想用独立低成本模型，再填写下面的 baseUrl/model；会切换为 filter.mode=external。\n\n",
  );
  const filterBaseUrl = await askText(
    "低成本模型 baseUrl (OpenAI 兼容，含 /v1)",
    existing.filter?.baseUrl ?? "",
    false,
  );
  const filterModel = await askText(
    "低成本模型名",
    existing.filter?.model ?? "",
    false,
  );
  const filterApiKey = await askText(
    "低成本模型 API Key (只写入 .env)",
    process.env.ATME_FILTER_API_KEY ?? "",
    false,
  );
  const workspaceDefault = resolveWorkspaceRoot({
    configRoot: existing.workspace?.root,
    stateDir: expandHome(existing.app?.stateDir ?? "~/.local/state/opencode-atme-proxy"),
  }).defaultRoot;
  output.write(
    "\n关于群工作空间根目录：\n" +
      "  每群一个目录，代码项目放 <root>/<群名__短ID>/worktrees/<项目>，任务产物在 files/ docs/ analysis/ execution/。\n" +
      "  默认按当前系统标准目录：Linux/WSL2 用 $XDG_DATA_HOME/opencode-atme-proxy/atme-groups（通常是 ~/.local/share/...），macOS 用 ~/Library/Application Support/...。\n" +
      "  直接回车使用默认；也可以输入自定义绝对路径（WSL2 支持 D:\\Work\\atme-groups）。目录会自动创建。\n\n",
  );
  const workspaceRoot = await askText(
    "群工作空间根目录（默认即可，自动创建）",
    workspaceDefault,
    true,
  );
  const projectWorktree = await askText(
    "主项目代码目录绝对路径（可选，旧模式；回车跳过）",
    existing.project?.worktree ?? "",
    false,
  );
  rl.close();

  return {
    appId,
    appSecretFromQr,
    appSecret,
    meOpenId,
    approverOpenId,
    chatIds: chatIdsRaw
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean),
    opencodeUrl,
    filterBaseUrl,
    filterModel,
    filterApiKey,
    projectWorktree,
    workspaceRoot,
    llmSource: filterBaseUrl && filterModel ? "separate" : "opencode",
  };
}

function buildConfig(existing: Partial<AppConfig>, answers: Answers): AppConfig {
  const base = structuredClone(existing) as Record<string, any>;
  base.version = base.version ?? 1;
  base.app = {
    stateDir: "~/.local/state/opencode-atme-proxy",
    logLevel: "info",
    ...(base.app ?? {}),
  };
  base.platforms = base.platforms ?? {};
  base.platforms.feishu = {
    enabled: true,
    appId: answers.appId,
    appSecretEnv: "FEISHU_APP_SECRET",
    domain: "feishu",
    me: { openId: answers.meOpenId, name: "我" },
    approvers: [{ openId: answers.approverOpenId, name: "我" }],
    bootstrap: {
      claimCodeEnv: "ATME_CLAIM_CODE",
      allowPrivateClaim: false,
      maxClaimAttemptsPer10Min: 5,
    },
    groups: answers.chatIds.map((chatId) => ({
      chatId,
      name: chatId,
      enabled: true,
    })),
    receiveAllGroupMessages: false,
    autoSyncGroups: true,
    rateLimit: { sendPerSecond: 5, burst: 10 },
    ...(base.platforms.feishu ?? {}),
  };
  base.filter = base.filter ?? {};
  const separateFilter = Boolean(answers.filterBaseUrl && answers.filterModel);
  base.filter.mode = separateFilter ? "external" : "opencode";
  if (separateFilter) {
    base.filter.enabled = true;
  } else {
    base.filter.enabled = base.filter.enabled ?? true;
  }
  if (answers.filterBaseUrl) base.filter.baseUrl = answers.filterBaseUrl;
  if (answers.filterModel) base.filter.model = answers.filterModel;
  base.filter.apiKeyEnv = "ATME_FILTER_API_KEY";
  base.opencode = {
    ...(base.opencode ?? {}),
    baseUrl: answers.opencodeUrl,
    passwordEnv: "ATME_OPENCODE_PASSWORD",
    sessionTitlePrefix: "atme",
    keepSessions: true,
    sessionListVisible: true,
  };
  base.project = {
    ...(base.project ?? {}),
    mode: answers.projectWorktree ? "explicit" : "auto",
    ...(answers.projectWorktree ? { worktree: answers.projectWorktree } : {}),
  };
  if (answers.workspaceRoot) {
    base.workspace = { ...(base.workspace ?? {}), root: answers.workspaceRoot };
  }
  return base as AppConfig;
}

export interface DoctorCheck {
  ok: boolean;
  label: string;
  detail?: string;
  fix?: string;
}

export async function runDoctor(configPath?: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const path = configPath ?? defaultConfigPath();

  let loaded: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    loaded = await loadConfig({ path, enforcePermissions: false });
    checks.push({ ok: true, label: "配置文件", detail: path });
    const mode = (await stat(path)).mode & 0o777;
    checks.push({
      ok: (mode & 0o077) === 0,
      label: "配置权限",
      detail: `mode ${mode.toString(8)}`,
      fix: (mode & 0o077) !== 0 ? `chmod 600 ${path}` : undefined,
    });
  } catch (error) {
    checks.push({
      ok: false,
      label: "配置文件",
      detail: toErrorMessage(error),
      fix: "运行 atme-proxy setup",
    });
    return checks;
  }

  const feishu = loaded.config.platforms.feishu;
  checks.push({
    ok: feishu.appId.startsWith("cli_"),
    label: "App ID 格式",
    detail: feishu.appId,
    fix: feishu.appId.startsWith("cli_") ? undefined : "App ID 应以 cli_ 开头",
  });
  checks.push({
    ok: !!loaded.secrets.appSecret,
    label: "App Secret",
    detail: loaded.secrets.appSecret ? "已设置" : "缺失",
    fix: loaded.secrets.appSecret ? undefined : "在 .env 设置 FEISHU_APP_SECRET",
  });

  if (loaded.secrets.appSecret) {
    try {
      const client = new Lark.Client({
        appId: feishu.appId,
        appSecret: loaded.secrets.appSecret,
        domain: feishu.domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu,
        logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} },
      });
      const info: any = await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
      const botOpenId = info?.bot?.open_id ?? info?.data?.bot?.open_id;
      if (info?.code !== 0) {
        checks.push({
          ok: false,
          label: "飞书凭据",
          detail: `App Secret 无效或应用未发布: ${info?.msg ?? info?.code ?? "unknown"}`,
          fix: "核对 App ID/Secret，并在开放平台发布应用",
        });
      } else if (!botOpenId) {
        checks.push({
          ok: false,
          label: "机器人能力",
          detail: "凭据有效，但应用没有机器人能力",
          fix: "在开放平台开启机器人能力并发布",
        });
      } else {
        checks.push({
          ok: true,
          label: "飞书凭据与机器人",
          detail: `bot open_id=${botOpenId}`,
        });
        const chatId = feishu.groups[0]?.chatId;
        if (chatId) {
          const now = Date.now();
          try {
            await client.request({
              method: "GET",
              url: "/open-apis/im/v1/messages",
              params: {
                container_id_type: "chat",
                container_id: chatId,
                start_time: String(Math.floor((now - 300_000) / 1000)),
                end_time: String(Math.floor(now / 1000)),
                page_size: 1,
              },
            });
            checks.push({ ok: true, label: "历史消息权限", detail: "可用" });
          } catch (error) {
            const data = (error as { response?: { data?: { msg?: string } } }).response?.data;
            checks.push({
              ok: false,
              label: "历史消息权限",
              detail: data?.msg ?? toErrorMessage(error),
              fix: "开放平台添加 im:message:readonly（或 im:message）并发布",
            });
          }
        }
        try {
          await client.request({
            method: "GET",
            url: "/open-apis/im/v1/chats",
            params: { page_size: 1 },
          });
          checks.push({ ok: true, label: "群列表权限", detail: "可用" });
        } catch (error) {
          const data = (error as { response?: { data?: { msg?: string } } }).response?.data;
          checks.push({
            ok: false,
            label: "群列表权限",
            detail: data?.msg ?? toErrorMessage(error),
            fix: "开放平台添加 im:chat:readonly（或 im:chat）并发布",
          });
        }
      }
    } catch (error) {
      checks.push({
        ok: false,
        label: "飞书凭据",
        detail: toErrorMessage(error),
        fix: "检查网络、App ID/Secret，以及应用是否已发布",
      });
    }
  }
  checks.push({
    ok: !!feishu.me.openId || !!feishu.approvers[0]?.openId,
    label: "owner（我）",
    detail: feishu.me.openId ?? feishu.approvers[0]?.openId ?? "未设置",
    fix: "设置 platforms.feishu.me.openId 或私聊 claim code",
  });
  checks.push({
    ok: feishu.groups.length > 0,
    label: "群白名单",
    detail:
      feishu.groups.length > 0
        ? feishu.groups
            .map((group) => (group.name && group.name !== group.chatId ? `${group.name} (${group.chatId})` : group.chatId))
            .join(", ")
        : "0 个群",
    fix:
      feishu.groups.length > 0
        ? undefined
        : "先把机器人拉进群，再运行 atme-proxy chats --sync",
  });

  try {
    const client = createOpencodeClient({ baseUrl: loaded.config.opencode.baseUrl });
    const result = await client.provider.list({});
    if (result.error || !result.data) throw new Error("provider.list failed");
    const connected = result.data.connected ?? [];
    checks.push({
      ok: true,
      label: "OpenCode 服务",
      detail: loaded.config.opencode.baseUrl,
    });
    checks.push({
      ok: connected.length > 0,
      label: "OpenCode 模型",
      detail: connected.length > 0 ? connected.join(", ") : "没有已连接的 provider",
      fix:
        connected.length > 0
          ? undefined
          : "在 OpenCode 里配置并登录一个 provider，或检查 opencode.json",
    });
    const subagentModels = result.data.all
      .filter((provider) => connected.includes(provider.id))
      .flatMap((provider) =>
        Object.values(provider.models ?? {}).map((model) => `${provider.id}/${model.id}`),
      );
    checks.push({
      ok: subagentModels.length > 0,
      label: "可用模型",
      detail: subagentModels.slice(0, 5).join(", "),
    });
  } catch (error) {
    checks.push({
      ok: false,
      label: "OpenCode 服务",
      detail: toErrorMessage(error),
      fix: `启动 opencode serve --port 19876`,
    });
  }

  if (loaded.config.filter.enabled) {
    if (loaded.config.filter.mode === "external") {
      checks.push({
        ok: Boolean(loaded.config.filter.baseUrl && loaded.config.filter.model),
        label: "筛选模型配置",
        detail: `${loaded.config.filter.baseUrl ?? "?"} / ${loaded.config.filter.model ?? "?"}`,
      });
      checks.push({
        ok: Boolean(loaded.secrets.filterApiKey),
        label: "筛选模型 API Key",
        detail: loaded.secrets.filterApiKey ? "已设置" : "缺失",
        fix: "在 .env 设置 ATME_FILTER_API_KEY",
      });
    } else {
      checks.push({
        ok: true,
        label: "筛选模型配置",
        detail: loaded.config.opencode.filterModel
          ? `${loaded.config.opencode.filterModel.providerID}/${loaded.config.opencode.filterModel.modelID}`
          : "OpenCode 默认/会话模型",
      });
    }
  } else {
    checks.push({
      ok: true,
      label: "筛选模型配置",
      detail: "未启用；@ 消息仍会走 OpenCode 主模型",
    });
  }

  const worktree = loaded.config.project.worktree;
  let worktreeOk = false;
  let worktreeDetail = "未设置，将自动解析";
  if (worktree) {
    try {
      const info = await stat(worktree);
      worktreeOk = info.isDirectory();
      worktreeDetail = worktree;
    } catch {
      worktreeDetail = `目录不存在: ${worktree}`;
    }
  } else {
    worktreeOk = true;
  }
  checks.push({
    ok: worktreeOk,
    label: "项目目录",
    detail: worktreeDetail,
    fix: worktreeOk ? undefined : "设置 project.worktree 为存在的仓库绝对路径",
  });

  const workspaceInfo = resolveWorkspaceRoot({
    configRoot: loaded.config.workspace?.root,
    stateDir: expandHome(loaded.config.app.stateDir),
  });
  const workspaceExists = await stat(workspaceInfo.root)
    .then((info) => info.isDirectory())
    .catch(() => false);
  const workspaceSourceLabel =
    workspaceInfo.source === "config"
      ? "已配置"
      : workspaceInfo.source === "existing"
        ? "复用已有目录"
        : workspaceExists
          ? "平台默认（已存在）"
          : "平台默认（首次启动自动创建）";
  checks.push({
    ok: workspaceInfo.source === "config" ? workspaceExists : true,
    label: "群工作空间根目录",
    detail: `${workspaceInfo.root}（${workspaceSourceLabel}）`,
    fix:
      workspaceInfo.source === "config"
        ? workspaceExists
          ? undefined
          : "配置的目录不存在，请检查 workspace.root"
        : "当前使用平台默认路径（Linux/WSL2 为 ~/.local/share/opencode-atme-proxy/atme-groups，macOS 为 ~/Library/Application Support/opencode-atme-proxy/atme-groups）；如需修改，私聊 /工作空间 <群名> <路径>，或运行 atme-proxy setup / 设置 workspace.root",
  });

  return checks;
}
