import { sendWeixinDirect } from "../adapters/ilink/direct.ts";
import { resolveWeixinMcpConfig } from "../mcp/weixin-mcp-server.ts";

function parseArgs(argv: readonly string[]): { configPath?: string; to?: string; text: string } {
  let configPath: string | undefined;
  let to: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg === "--to" && argv[i + 1]) {
      to = argv[++i];
    } else {
      positional.push(arg);
    }
  }
  return { ...(configPath ? { configPath } : {}), ...(to ? { to } : {}), text: positional.join(" ").trim() };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.text) {
    process.stderr.write("Usage: pnpm im-bridge:weixin-send [--config PATH] [--to USER_ID] <message>\n");
    process.exit(2);
  }
  const cfg = resolveWeixinMcpConfig(args.configPath ? ["--config", args.configPath] : []);
  const res = await sendWeixinDirect({
    dataDir: cfg.dataDir,
    ...(cfg.accountId ? { accountId: cfg.accountId } : {}),
    ...(cfg.token ? { token: cfg.token } : {}),
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    toUserId: args.to ?? cfg.defaultTarget,
    text: args.text,
  });

  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (!res.success) process.exit(1);
}

void main().catch((err) => {
  process.stderr.write(`[weixin-send] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
