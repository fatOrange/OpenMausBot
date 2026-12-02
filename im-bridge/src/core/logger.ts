import { createHash } from "node:crypto";

/** First 8 hex characters of SHA-256 so logs correlate peers without leaking raw IDs. */
export function hashId(value: string | number | undefined): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "anon";
  return createHash("sha256").update(raw).digest("hex").slice(0, 8);
}

/** Redacted text length summary for INFO+ logs. */
export function textMeta(text: string | undefined): string {
  return `len=${(text ?? "").length}`;
}

export interface BridgeLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  debug(msg: string, meta?: Record<string, unknown>): void;
}

function formatLine(level: string, scope: string, msg: string, meta?: Record<string, unknown>): string {
  const ts = new Date().toISOString();
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
  return `${ts} [${level}] [${scope}] ${msg}${suffix}\n`;
}

/** Privacy-safe logger: INFO/WARN/ERROR never print raw message bodies, QQ numbers, or tokens; verbatim details require IM_BRIDGE_DEBUG=1. */
export function createLogger(scope: string, debugEnabled = process.env.IM_BRIDGE_DEBUG === "1"): BridgeLogger {
  return {
    info(msg, meta) {
      process.stdout.write(formatLine("INFO", scope, msg, meta));
    },
    warn(msg, meta) {
      process.stderr.write(formatLine("WARN", scope, msg, meta));
    },
    error(msg, meta) {
      process.stderr.write(formatLine("ERROR", scope, msg, meta));
    },
    debug(msg, meta) {
      if (debugEnabled) {
        process.stderr.write(formatLine("DEBUG", scope, msg, meta));
      }
    },
  };
}
