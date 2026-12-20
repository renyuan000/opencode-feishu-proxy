import { readFile } from "node:fs/promises";
import { createOpencodeClient } from "@opencode-ai/sdk/v2/client";
import { defaultConfigPath, loadConfig } from "../core/config.js";
import { toErrorMessage } from "../core/util.js";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const configPath = argValue("--config") ?? process.env.ATME_CONFIG ?? defaultConfigPath();
  const raw = JSON.parse(await readFile(configPath, "utf8")) as {
    platforms?: { feishu?: { appSecretEnv?: string } };
  };
  const secretEnv = raw.platforms?.feishu?.appSecretEnv ?? "FEISHU_APP_SECRET";
  const env = {
    ...process.env,
    [secretEnv]: process.env[secretEnv] ?? "probe-placeholder",
  };
  const loaded = await loadConfig({ path: configPath, env });
  const seconds = Number(argValue("--seconds") ?? "10");
  const out = argValue("--out");
  const password = loaded.secrets.opencodePassword;
  const client = createOpencodeClient({
    baseUrl: loaded.config.opencode.baseUrl,
    ...(password
      ? {
          fetch: ((input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            headers.set(
              "authorization",
              `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
            );
            return fetch(input, { ...init, headers });
          }) as typeof fetch,
        }
      : {}),
  }) as unknown as {
    global?: {
      event?(options?: { signal?: AbortSignal }): Promise<{ stream: AsyncIterable<any> }>;
    };
    event?: {
      subscribe(
        input?: { directory?: string },
        options?: { signal?: AbortSignal },
      ): Promise<{ stream: AsyncIterable<any> }>;
    };
  };
  const controller = new AbortController();
  const events =
    typeof client.global?.event === "function"
      ? await client.global.event({ signal: controller.signal })
      : typeof client.event?.subscribe === "function"
        ? await client.event.subscribe(undefined, { signal: controller.signal })
        : undefined;
  if (!events) throw new Error("OpenCode event subscribe unavailable");
  const eventsList: any[] = [];
  const counts: Record<string, number> = {};
  const shape: Record<string, string[]> = {};
  const timeout = setTimeout(() => controller.abort(), Math.max(1, seconds) * 1000);
  try {
    for await (const raw of events.stream) {
      const event =
        raw && typeof raw === "object" && (raw as any).payload && typeof (raw as any).payload === "object"
          ? { ...(raw as any).payload, ...(typeof (raw as any).directory === "string" ? { directory: (raw as any).directory } : {}) }
          : raw;
      const type = typeof event?.type === "string" ? event.type : "unknown";
      counts[type] = (counts[type] ?? 0) + 1;
      const payload = event?.data ?? event?.properties;
      if (payload && typeof payload === "object") {
        shape[type] = Object.keys(payload as Record<string, unknown>).sort();
      }
      eventsList.push(event);
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (out) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(out, eventsList.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  }
  process.stdout.write(
    `${JSON.stringify({ seconds, events: eventsList.length, counts, payloadKeys: shape, out: out ?? null }, null, 2)}\n`,
  );
}

void main().catch((error) => {
  process.stderr.write(`${toErrorMessage(error)}\n`);
  process.exit(1);
});
