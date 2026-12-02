import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { runWeixinQrLogin } from "../adapters/ilink/auth.ts";
import { ILINK_BASE_URL } from "../adapters/ilink/protocol.ts";

function parseConfigArg(argv: readonly string[]): string | undefined {
  const idx = argv.indexOf("--config");
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

function resolveBridgeDataDir(configPath?: string): { dataDir: string; baseUrl: string } {
  const candidate = configPath ?? process.env.IM_BRIDGE_CONFIG ?? "./im-bridge/config.yaml";
  const resolved = resolve(candidate);
  if (!existsSync(resolved)) {
    return { dataDir: "./.im-bridge-data", baseUrl: process.env.WEIXIN_BASE_URL?.trim() || ILINK_BASE_URL };
  }
  try {
    const raw = (parseYaml(readFileSync(resolved, "utf8")) ?? {}) as Record<string, unknown>;
    const bridge = (raw.bridge && typeof raw.bridge === "object" ? raw.bridge : {}) as Record<string, unknown>;
    const ilink = (raw.ilink && typeof raw.ilink === "object" ? raw.ilink : {}) as Record<string, unknown>;
    const dataDir = typeof bridge.dataDir === "string" && bridge.dataDir.trim() ? bridge.dataDir.trim() : "./.im-bridge-data";
    const baseUrl =
      process.env.WEIXIN_BASE_URL?.trim() ||
      (typeof ilink.baseUrl === "string" && ilink.baseUrl.trim()) ||
      ILINK_BASE_URL;
    return { dataDir, baseUrl };
  } catch {
    return { dataDir: "./.im-bridge-data", baseUrl: process.env.WEIXIN_BASE_URL?.trim() || ILINK_BASE_URL };
  }
}

async function main(): Promise<void> {
  const configPath = parseConfigArg(process.argv.slice(2));
  const { dataDir, baseUrl } = resolveBridgeDataDir(configPath);
  const creds = await runWeixinQrLogin({ dataDir, baseUrl });

  const adminId = creds.userId || "<你的微信_ilink_user_id>";
  process.stdout.write("\n请将以下配置添加到 im-bridge/config.yaml：\n");
  process.stdout.write(
    [
      "ilink:",
      "  enabled: true",
      `  accountId: "${creds.accountId}"`,
      `  baseUrl: "${creds.baseUrl}"`,
      `  dmPolicy: "allowlist"`,
      "  adminUsers:",
      `    - "${adminId}"`,
      "",
    ].join("\n"),
  );
}

void main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[weixin-login] Fatal: ${msg}\n`);
  process.exit(1);
});
