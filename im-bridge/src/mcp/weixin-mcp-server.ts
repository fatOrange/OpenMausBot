import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parse as parseYaml } from "yaml";
import { listWeixinPeers, sendWeixinDirect } from "../adapters/ilink/direct.ts";
import { ILINK_BASE_URL } from "../adapters/ilink/protocol.ts";
import { findLatestWeixinAccount, loadWeixinAccount } from "../adapters/ilink/storage.ts";
import { SlidingWindowRateLimiter } from "../core/rate-limit.ts";

export interface WeixinMcpRuntimeConfig {
  dataDir: string;
  accountId?: string;
  token?: string;
  baseUrl?: string;
  allowedTargets: string[];
  defaultTarget?: string;
  maxChunkChars?: number;
  sendChunkDelayMs?: number;
  maxPerMinute?: number;
  maxPerDay?: number;
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

const TOOLS = [
  {
    name: "weixin_list_peers",
    description:
      "List the configured WeChat iLink account, allowed target user IDs, default recipient, and peers with cached active context tokens.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "weixin_send_message",
    description:
      "Send a proactive WeChat message via Tencent iLink to an authorized peer (defaults to the owner user ID when to_user_id is omitted).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Plain-text message to send to WeChat.",
        },
        to_user_id: {
          type: "string",
          description: "Optional iLink user ID from weixin_list_peers; defaults to the configured owner.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function formatResponse(id: unknown, result?: unknown, error?: { code: number; message: string }): string {
  const payload: Record<string, unknown> = { jsonrpc: "2.0", id: id ?? null };
  if (error) {
    payload.error = error;
  } else {
    payload.result = result;
  }
  return JSON.stringify(payload);
}

/** Creates a JSON-RPC 2.0 MCP message handler enforcing fail-closed allowlist and rate limits. */
export function createWeixinMcpHandler(config: WeixinMcpRuntimeConfig): (line: string) => Promise<string | null> {
  const allowed = new Set(config.allowedTargets.map((t) => t.trim()).filter(Boolean));
  if (config.defaultTarget?.trim()) {
    allowed.add(config.defaultTarget.trim());
  }
  const minuteLimiter = new SlidingWindowRateLimiter(config.maxPerMinute ?? 10, 60_000);
  const dayLimiter = new SlidingWindowRateLimiter(config.maxPerDay ?? 100, 86_400_000);

  return async (line: string): Promise<string | null> => {
    const trimmed = line.trim();
    if (!trimmed) return null;

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
        return formatResponse(null, undefined, { code: -32600, message: "Invalid JSON-RPC 2.0 request" });
      }
      msg = parsed;
    } catch {
      return formatResponse(null, undefined, { code: -32700, message: "Parse error" });
    }

    const id = msg.id;
    const isNotification = id === undefined;
    const method = msg.method as string;
    const params = msg.params;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "initialize") {
      if (isNotification) return null;
      const requested = isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1]!;
      return formatResponse(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "openmausbot-weixin-mcp", version: "1.0.0" },
        instructions:
          "Use weixin_list_peers to inspect active WeChat contacts before sending. Only allowlisted recipients may receive messages.",
      });
    }

    if (method === "ping") {
      return isNotification ? null : formatResponse(id, {});
    }

    if (method === "tools/list") {
      return isNotification ? null : formatResponse(id, { tools: TOOLS });
    }

    if (method === "tools/call") {
      if (!isRecord(params) || typeof params.name !== "string") {
        return isNotification ? null : formatResponse(id, undefined, { code: -32602, message: "Invalid params: tool name required" });
      }
      const toolName = params.name;
      const args = isRecord(params.arguments) ? params.arguments : {};

      if (toolName === "weixin_list_peers") {
        const summary = listWeixinPeers({
          dataDir: config.dataDir,
          ...(config.accountId ? { accountId: config.accountId } : {}),
        });
        const result = {
          configured: Boolean(summary),
          accountId: summary?.accountId ?? config.accountId ?? null,
          defaultTarget: config.defaultTarget ?? summary?.ownerUserId ?? null,
          allowedTargets: Array.from(allowed),
          activePeers: summary?.activePeers ?? [],
        };
        return isNotification
          ? null
          : formatResponse(id, {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              structuredContent: result,
            });
      }

      if (toolName === "weixin_send_message") {
        const text = typeof args.text === "string" ? args.text.trim() : "";
        if (!text) {
          return isNotification
            ? null
            : formatResponse(id, undefined, { code: -32602, message: "Invalid params: text must be a non-empty string" });
        }
        const summary = listWeixinPeers({
          dataDir: config.dataDir,
          ...(config.accountId ? { accountId: config.accountId } : {}),
        });
        const target =
          (typeof args.to_user_id === "string" && args.to_user_id.trim()) ||
          config.defaultTarget?.trim() ||
          summary?.ownerUserId ||
          "";

        if (!target) {
          const errRes = { success: false, error: "No recipient specified and no defaultTarget/ownerUserId configured." };
          return isNotification
            ? null
            : formatResponse(id, {
                content: [{ type: "text", text: JSON.stringify(errRes, null, 2) }],
                isError: true,
              });
        }

        // Security invariant: fail closed when target is not in allowlist.
        if (!allowed.has(target)) {
          const errRes = { success: false, error: `Recipient '${target}' is not in the WeChat allowlist.` };
          return isNotification
            ? null
            : formatResponse(id, {
                content: [{ type: "text", text: JSON.stringify(errRes, null, 2) }],
                isError: true,
              });
        }

        if (!minuteLimiter.allow("weixin-mcp") || !dayLimiter.allow("weixin-mcp")) {
          const errRes = { success: false, error: "WeChat MCP rate limit exceeded." };
          return isNotification
            ? null
            : formatResponse(id, {
                content: [{ type: "text", text: JSON.stringify(errRes, null, 2) }],
                isError: true,
              });
        }

        const sendRes = await sendWeixinDirect({
          dataDir: config.dataDir,
          ...(config.accountId ? { accountId: config.accountId } : {}),
          ...(config.token ? { token: config.token } : {}),
          ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
          toUserId: target,
          text,
          ...(config.maxChunkChars !== undefined ? { maxChunkChars: config.maxChunkChars } : {}),
          ...(config.sendChunkDelayMs !== undefined ? { sendChunkDelayMs: config.sendChunkDelayMs } : {}),
        });

        return isNotification
          ? null
          : formatResponse(id, {
              content: [{ type: "text", text: JSON.stringify(sendRes, null, 2) }],
              structuredContent: sendRes,
              ...(sendRes.success ? {} : { isError: true }),
            });
      }

      return isNotification ? null : formatResponse(id, undefined, { code: -32601, message: `Unknown tool: ${toolName}` });
    }

    return isNotification ? null : formatResponse(id, undefined, { code: -32601, message: `Method not found: ${method}` });
  };
}

function parseConfigArg(argv: readonly string[]): string | undefined {
  const idx = argv.indexOf("--config");
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined;
}

function resolveDataDir(rawDataDir: string, resolvedConfigPath?: string): string {
  const expanded =
    rawDataDir === "~"
      ? homedir()
      : rawDataDir.startsWith("~/")
        ? join(homedir(), rawDataDir.slice(2))
        : rawDataDir;
  if (isAbsolute(expanded)) return expanded;

  if (resolvedConfigPath) {
    const configDir = dirname(resolvedConfigPath);
    const candidates = [
      resolve(configDir, "..", expanded),
      resolve(configDir, expanded),
      resolve(expanded),
    ];
    for (const candidate of candidates) {
      if (existsSync(join(candidate, "weixin", "accounts"))) return candidate;
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return candidates[0]!;
  }

  return resolve(expanded);
}

export function resolveWeixinMcpConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): WeixinMcpRuntimeConfig {
  const configPath = parseConfigArg(argv) ?? env.IM_BRIDGE_CONFIG ?? "./im-bridge/config.yaml";
  const resolved = resolve(configPath);
  const configExists = existsSync(resolved);

  let rawDataDir = env.WEIXIN_DATA_DIR?.trim() || "./.im-bridge-data";
  let accountId = env.WEIXIN_ACCOUNT_ID?.trim() || undefined;
  let token = env.WEIXIN_TOKEN?.trim() || undefined;
  let baseUrl = env.WEIXIN_BASE_URL?.trim() || undefined;
  const allowedTargets = new Set<string>(
    (env.WEIXIN_ALLOWED_TARGETS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  let defaultTarget: string | undefined;
  let maxChunkChars: number | undefined;
  let sendChunkDelayMs: number | undefined;

  if (configExists) {
    const raw = (parseYaml(readFileSync(resolved, "utf8")) ?? {}) as Record<string, unknown>;
    const bridge = (isRecord(raw.bridge) ? raw.bridge : {}) as Record<string, unknown>;
    const ilink = (isRecord(raw.ilink) ? raw.ilink : {}) as Record<string, unknown>;
    if (!env.WEIXIN_DATA_DIR && typeof bridge.dataDir === "string" && bridge.dataDir.trim()) {
      rawDataDir = bridge.dataDir.trim();
    }
    if (!accountId && typeof ilink.accountId === "string" && ilink.accountId.trim()) {
      accountId = ilink.accountId.trim();
    }
    if (!token && typeof ilink.token === "string" && ilink.token.trim()) {
      token = ilink.token.trim();
    }
    if (!baseUrl && typeof ilink.baseUrl === "string" && ilink.baseUrl.trim()) {
      baseUrl = ilink.baseUrl.trim();
    }
    const admins = Array.isArray(ilink.adminUsers) ? ilink.adminUsers.map((v) => String(v).trim()).filter(Boolean) : [];
    const allowFrom = Array.isArray(ilink.allowFrom) ? ilink.allowFrom.map((v) => String(v).trim()).filter(Boolean) : [];
    for (const id of [...admins, ...allowFrom]) allowedTargets.add(id);
    if (admins[0]) defaultTarget = admins[0];
    if (typeof ilink.maxChunkChars === "number") maxChunkChars = ilink.maxChunkChars;
    if (typeof ilink.sendChunkDelayMs === "number") sendChunkDelayMs = ilink.sendChunkDelayMs;
  }

  const dataDir = resolveDataDir(rawDataDir, configExists ? resolved : undefined);
  const saved = accountId ? loadWeixinAccount(dataDir, accountId) : findLatestWeixinAccount(dataDir);
  if (saved?.userId) {
    allowedTargets.add(saved.userId);
    if (!defaultTarget) defaultTarget = saved.userId;
  }

  return {
    dataDir,
    ...(accountId ? { accountId } : saved?.accountId ? { accountId: saved.accountId } : {}),
    ...(token ? { token } : {}),
    baseUrl: baseUrl ?? saved?.baseUrl ?? ILINK_BASE_URL,
    allowedTargets: Array.from(allowedTargets),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(maxChunkChars !== undefined ? { maxChunkChars } : {}),
    ...(sendChunkDelayMs !== undefined ? { sendChunkDelayMs } : {}),
  };
}

export function runWeixinMcpStdio(config = resolveWeixinMcpConfig()): Promise<void> {
  process.stderr.write("[openmausbot-weixin-mcp] running on stdio\n");
  const handler = createWeixinMcpHandler(config);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();

  return new Promise((done) => {
    rl.on("line", (line) => {
      const task = handler(line)
        .then((response) => {
          if (response) process.stdout.write(`${response}\n`);
        })
        .catch((err) => {
          process.stderr.write(`[openmausbot-weixin-mcp] error: ${err instanceof Error ? err.message : String(err)}\n`);
        });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    });

    rl.on("close", () => {
      void Promise.allSettled(Array.from(pending)).then(() => {
        process.exitCode = 0;
        done();
      });
    });
  });
}

if (process.argv[1]?.endsWith("weixin-mcp-server.ts")) {
  void runWeixinMcpStdio();
}
