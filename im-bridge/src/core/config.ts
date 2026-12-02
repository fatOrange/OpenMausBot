import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const rateLimitSchema = z.object({
  maxRequests: z.number().int().positive(),
  windowMs: z.number().int().positive(),
});

const writeGateSchema = z.object({
  maxPerMinute: z.number().int().positive().default(12),
  maxPerDay: z.number().int().positive().default(200),
  homeChannel: z
    .object({
      chatType: z.enum(["dm", "group"]),
      peerId: z.string().min(1),
    })
    .optional(),
  auditFile: z.string().min(1).optional(),
});

const onebotSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(["reverse_ws", "forward_ws"]).default("reverse_ws"),
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(8643),
  path: z.string().min(1).default("/onebot/v11/ws"),
  forwardUrl: z.string().url().optional(),
  accessToken: z.string().optional(),
  reconnectSendWaitMs: z.number().int().nonnegative().default(8_000),
  rpcTimeoutMs: z.number().int().positive().default(15_000),
  dmPolicy: z.enum(["allowlist", "open", "disabled"]).default("allowlist"),
  allowAllUsers: z.boolean().default(false),
  allowFrom: z.array(z.string().min(1)).default([]),
  adminUsers: z.array(z.string().min(1)).default([]),
  groupPolicy: z.enum(["allowlist", "open", "disabled"]).default("allowlist"),
  groupAllowFrom: z.array(z.string().min(1)).default([]),
  requireMention: z.boolean().default(true),
  triggerPrefixes: z.array(z.string().min(1)).default([]),
  perChatRateLimit: rateLimitSchema.default({ maxRequests: 10, windowMs: 60_000 }),
  perMemberSoftLimit: rateLimitSchema.default({ maxRequests: 6, windowMs: 60_000 }),
  allowCidrs: z.array(z.string().min(1)).default([]),
  mediaDir: z.string().min(1).optional(),
  maxDownloadBytes: z.number().int().positive().default(10 * 1024 * 1024),
  textImageThreshold: z.number().int().nonnegative().default(400),
  maxImageBytes: z.number().int().positive().default(2 * 1024 * 1024),
  writeGate: writeGateSchema.default({ maxPerMinute: 12, maxPerDay: 200 }),
});

const ilinkSchema = z.object({
  enabled: z.boolean().default(false),
  accountId: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
  baseUrl: z.string().url().default("https://ilinkai.weixin.qq.com"),
  cdnBaseUrl: z.string().url().default("https://novac2c.cdn.weixin.qq.com/c2c"),
  dmPolicy: z.enum(["allowlist", "open", "disabled"]).default("allowlist"),
  allowAllUsers: z.boolean().default(false),
  allowFrom: z.array(z.string().min(1)).default([]),
  adminUsers: z.array(z.string().min(1)).default([]),
  groupPolicy: z.enum(["allowlist", "open", "disabled"]).default("disabled"),
  groupAllowFrom: z.array(z.string().min(1)).default([]),
  requireMention: z.boolean().default(false),
  triggerPrefixes: z.array(z.string().min(1)).default([]),
  perChatRateLimit: rateLimitSchema.default({ maxRequests: 10, windowMs: 60_000 }),
  perMemberSoftLimit: rateLimitSchema.default({ maxRequests: 6, windowMs: 60_000 }),
  mediaDir: z.string().min(1).optional(),
  maxDownloadBytes: z.number().int().positive().default(10 * 1024 * 1024),
  maxChunkChars: z.number().int().positive().default(2_000),
  sendChunkDelayMs: z.number().int().nonnegative().default(300),
  typingEnabled: z.boolean().default(true),
});

const openmausSchema = z.object({
  baseUrl: z.string().url().default("http://127.0.0.1:8799"),
  hooksBaseUrl: z.string().url().optional(),
  token: z.string().min(1).optional(),
  tokenFile: z.string().min(1).optional(),
  defaultBot: z.string().min(1),
  botApiKeys: z.record(z.string().min(1), z.string().min(1)).default({}),
  turnTimeoutMs: z.number().int().positive().default(180_000),
  openUrlBase: z.string().url().optional(),
});

const bridgeMetaSchema = z.object({
  dataDir: z.string().min(1).default("./.im-bridge-data"),
  debounceMs: z.number().int().nonnegative().default(1_500),
  workingNoticeMs: z.number().int().nonnegative().default(12_000),
});

export const bridgeConfigSchema = z.object({
  openmaus: openmausSchema,
  bridge: bridgeMetaSchema.default({
    dataDir: "./.im-bridge-data",
    debounceMs: 1_500,
    workingNoticeMs: 12_000,
  }),
  onebot: onebotSchema.default(() => onebotSchema.parse({})),
  ilink: ilinkSchema.default(() => ilinkSchema.parse({})),
});

export type BridgeConfig = z.output<typeof bridgeConfigSchema>;
export type OneBotConfig = BridgeConfig["onebot"];
export type ILinkConfig = BridgeConfig["ilink"];
export type OpenMausConfig = BridgeConfig["openmaus"];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Security invariant: refuse binding a Reverse WS server on a non-loopback address without an access token. */
export function validateBridgeSecurity(config: BridgeConfig): void {
  if (
    config.onebot.enabled &&
    config.onebot.mode === "reverse_ws" &&
    !LOOPBACK_HOSTS.has(config.onebot.host.trim().toLowerCase()) &&
    !(config.onebot.accessToken && config.onebot.accessToken.trim().length > 0)
  ) {
    throw new Error(
      `Refusing to bind OneBot Reverse WS on non-loopback host "${config.onebot.host}" without onebot.accessToken.`,
    );
  }
  if (config.onebot.enabled && config.onebot.mode === "forward_ws" && !config.onebot.forwardUrl) {
    throw new Error("onebot.forwardUrl is required when onebot.mode is 'forward_ws'.");
  }
}

export function parseBridgeConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const input = (raw && typeof raw === "object" ? structuredClone(raw) : {}) as Record<string, unknown>;
  const openmaus = ((input.openmaus && typeof input.openmaus === "object" ? input.openmaus : {}) as Record<string, unknown>);
  const onebot = ((input.onebot && typeof input.onebot === "object" ? input.onebot : {}) as Record<string, unknown>);
  const ilink = ((input.ilink && typeof input.ilink === "object" ? input.ilink : {}) as Record<string, unknown>);

  if (openmaus.botApiKeys === null) openmaus.botApiKeys = {};

  if (env.OPENMAUSBOT_URL?.trim()) openmaus.baseUrl = env.OPENMAUSBOT_URL.trim();
  if (env.OPENMAUSBOT_HOOKS_URL?.trim()) openmaus.hooksBaseUrl = env.OPENMAUSBOT_HOOKS_URL.trim();
  if (env.OPENMAUSBOT_TOKEN?.trim()) openmaus.token = env.OPENMAUSBOT_TOKEN.trim();
  if (env.OPENMAUSBOT_TOKEN_FILE?.trim()) openmaus.tokenFile = env.OPENMAUSBOT_TOKEN_FILE.trim();
  if (env.ONEBOT_ACCESS_TOKEN?.trim()) onebot.accessToken = env.ONEBOT_ACCESS_TOKEN.trim();
  if (env.WEIXIN_ACCOUNT_ID?.trim()) ilink.accountId = env.WEIXIN_ACCOUNT_ID.trim();
  if (env.WEIXIN_TOKEN?.trim()) ilink.token = env.WEIXIN_TOKEN.trim();
  if (env.WEIXIN_BASE_URL?.trim()) ilink.baseUrl = env.WEIXIN_BASE_URL.trim();
  if (env.WEIXIN_CDN_BASE_URL?.trim()) ilink.cdnBaseUrl = env.WEIXIN_CDN_BASE_URL.trim();

  input.openmaus = openmaus;
  input.onebot = onebot;
  input.ilink = ilink;

  const parsed = bridgeConfigSchema.parse(input);
  if (!parsed.openmaus.token && parsed.openmaus.tokenFile) {
    const rawPath = parsed.openmaus.tokenFile;
    const expanded = rawPath === "~" ? homedir() : rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
    const resolvedTokenFile = resolve(expanded);
    if (!existsSync(resolvedTokenFile)) {
      throw new Error(`OpenMausBot tokenFile not found at ${resolvedTokenFile}.`);
    }
    const fileToken = readFileSync(resolvedTokenFile, "utf8").trim();
    if (!fileToken) {
      throw new Error(`OpenMausBot tokenFile at ${resolvedTokenFile} is empty.`);
    }
    parsed.openmaus.token = fileToken;
  }
  validateBridgeSecurity(parsed);
  return parsed;
}

export function loadBridgeConfig(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const candidate = explicitPath ?? env.IM_BRIDGE_CONFIG ?? "./im-bridge/config.yaml";
  const resolved = resolve(candidate);
  if (!existsSync(resolved)) {
    throw new Error(`Bridge config not found at ${resolved}. Copy im-bridge/config.example.yaml to ${candidate}.`);
  }
  const text = readFileSync(resolved, "utf8");
  const raw = parseYaml(text) ?? {};
  return parseBridgeConfig(raw, env);
}
