import { ILinkAdapter } from "./adapters/ilink/adapter.ts";
import { OneBotAdapter } from "./adapters/onebot/adapter.ts";
import { loadBridgeConfig } from "./core/config.ts";
import { createLogger } from "./core/logger.ts";
import { BridgeRouter } from "./core/router.ts";
import { SessionStore } from "./core/session-store.ts";
import type { ChannelAdapter } from "./core/types.ts";
import { OwnerOpenMausClient } from "./openmaus/owner-client.ts";
import { SandboxOpenMausClient } from "./openmaus/sandbox-client.ts";

function parseConfigArg(argv: readonly string[]): string | undefined {
  const idx = argv.indexOf("--config");
  if (idx >= 0 && argv[idx + 1]) {
    return argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const logger = createLogger("main");
  const configPath = parseConfigArg(process.argv.slice(2));
  const config = loadBridgeConfig(configPath);

  const ownerClient = new OwnerOpenMausClient({
    baseUrl: config.openmaus.baseUrl,
    ...(config.openmaus.token ? { token: config.openmaus.token } : {}),
  });
  await ownerClient.health();
  logger.info("Connected to OpenMausBot health endpoint", { baseUrl: config.openmaus.baseUrl });

  const sandboxClient = new SandboxOpenMausClient({
    hooksBaseUrl: config.openmaus.hooksBaseUrl ?? config.openmaus.baseUrl,
  });

  const sessions = new SessionStore(config.bridge.dataDir);
  const adapters: ChannelAdapter[] = [];

  if (config.onebot.enabled) {
    adapters.push(new OneBotAdapter(config.onebot, { dataDir: config.bridge.dataDir }));
  }
  if (config.ilink.enabled) {
    adapters.push(new ILinkAdapter(config.ilink, { dataDir: config.bridge.dataDir }));
  }
  if (adapters.length === 0) {
    throw new Error("No IM adapters are enabled in config (set onebot.enabled or ilink.enabled).");
  }

  const router = new BridgeRouter({
    config,
    adapters,
    sessions,
    ownerClient,
    sandboxClient,
  });

  router.attach();
  for (const adapter of adapters) {
    await adapter.start();
  }

  const shutdown = async () => {
    logger.info("Shutting down IM bridge");
    router.stop();
    await Promise.allSettled(adapters.map((a) => a.stop()));
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

void main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[im-bridge] Fatal: ${msg}\n`);
  process.exit(1);
});
