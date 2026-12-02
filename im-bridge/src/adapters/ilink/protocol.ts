import { randomBytes } from "node:crypto";
import { aes128EcbDecrypt, assertWeixinCdnUrl, parseAesKey } from "./crypto.ts";

export const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const WEIXIN_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const ILINK_APP_ID = "bot";
export const CHANNEL_VERSION = "2.2.0";
export const ILINK_APP_CLIENT_VERSION = (2 << 16) | (2 << 8) | 0;

export const EP_GET_UPDATES = "ilink/bot/getupdates";
export const EP_SEND_MESSAGE = "ilink/bot/sendmessage";
export const EP_SEND_TYPING = "ilink/bot/sendtyping";
export const EP_GET_CONFIG = "ilink/bot/getconfig";
export const EP_GET_UPLOAD_URL = "ilink/bot/getuploadurl";
export const EP_GET_BOT_QR = "ilink/bot/get_bot_qrcode";
export const EP_GET_QR_STATUS = "ilink/bot/get_qrcode_status";

export const ITEM_TEXT = 1;
export const ITEM_IMAGE = 2;
export const ITEM_VOICE = 3;
export const ITEM_FILE = 4;
export const ITEM_VIDEO = 5;

export const MSG_TYPE_BOT = 2;
export const MSG_STATE_FINISH = 2;
export const TYPING_START = 1;
export const TYPING_STOP = 2;

export const SESSION_EXPIRED_ERRCODE = -14;
export const RATE_LIMIT_ERRCODE = -2;

export function buildIlinkHeaders(token: string | undefined, bodyBytesLen?: number): Record<string, string> {
  const uinNum = randomBytes(4).readUInt32BE(0);
  const uin = Buffer.from(String(uinNum), "utf8").toString("base64");
  return {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    ...(bodyBytesLen !== undefined ? { "Content-Length": String(bodyBytesLen) } : {}),
    "X-WECHAT-UIN": uin,
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function ilinkPost(
  baseUrl: string,
  endpoint: string,
  payload: Record<string, unknown>,
  token: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({ ...payload, base_info: { channel_version: CHANNEL_VERSION } });
  const bodyLen = Buffer.byteLength(body, "utf8");
  const url = `${baseUrl.replace(/\/+$/, "")}/${endpoint}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const res = await fetch(url, {
    method: "POST",
    headers: buildIlinkHeaders(token, bodyLen),
    body,
    signal: combined,
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`iLink POST ${endpoint} HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function ilinkGet(
  baseUrl: string,
  endpoint: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const url = `${baseUrl.replace(/\/+$/, "")}/${endpoint}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
    },
    signal: combined,
  });
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`iLink GET ${endpoint} HTTP ${res.status}: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Recognizes stale-session variants of iLink's -2 response rather than genuine rate limits. */
export function isStaleSessionRet(ret: unknown, errcode: unknown, errmsg: unknown): boolean {
  const msg = typeof errmsg === "string" ? errmsg.toLowerCase() : "";
  return (ret === RATE_LIMIT_ERRCODE || errcode === RATE_LIMIT_ERRCODE) && (msg === "unknown error" || msg === "prepare failed");
}

export function isSessionExpired(resp: Record<string, unknown>, ret: unknown, errcode: unknown): boolean {
  return (
    ret === SESSION_EXPIRED_ERRCODE ||
    errcode === SESSION_EXPIRED_ERRCODE ||
    isStaleSessionRet(ret, errcode, resp.errmsg ?? resp.msg)
  );
}

/** Extracts text (including quote summaries and voice transcript fallback) from an iLink item_list. */
export function extractIlinkText(itemList: readonly Record<string, unknown>[]): string {
  for (const item of itemList) {
    if (item.type === ITEM_TEXT) {
      const textItem = item.text_item as Record<string, unknown> | undefined;
      const text = typeof textItem?.text === "string" ? textItem.text : "";
      const ref = item.ref_msg as Record<string, unknown> | undefined;
      const refItem = ref?.message_item as Record<string, unknown> | undefined;
      if (refItem && (refItem.type === ITEM_IMAGE || refItem.type === ITEM_VIDEO || refItem.type === ITEM_FILE || refItem.type === ITEM_VOICE)) {
        const title = typeof ref?.title === "string" ? ref.title : "";
        return (title ? `[引用媒体: ${title}]\n${text}` : `[引用媒体]\n${text}`).trim();
      }
      if (refItem) {
        const refTitle = typeof ref?.title === "string" ? ref.title : "";
        const refText = extractIlinkText([refItem]);
        const parts = [refTitle, refText].filter(Boolean);
        if (parts.length > 0) {
          return `[引用: ${parts.join(" | ")}]\n${text}`.trim();
        }
      }
      return text;
    }
  }

  for (const item of itemList) {
    if (item.type === ITEM_VOICE) {
      const voiceItem = item.voice_item as Record<string, unknown> | undefined;
      const voiceText = typeof voiceItem?.text === "string" ? voiceItem.text : "";
      const hasRawAudio = Boolean(voiceItem?.media && typeof voiceItem.media === "object" && Object.keys(voiceItem.media as object).length > 0);
      if (!hasRawAudio && voiceText) {
        return `[Voice transcription provided by Weixin]\n${voiceText}`;
      }
    }
  }
  return "";
}

/** Splits long WeChat replies cleanly along paragraph/line boundaries without exceeding maxChars. */
export function splitWeixinText(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitAt = window.lastIndexOf("\n\n");
    if (splitAt < maxChars * 0.4) splitAt = window.lastIndexOf("\n");
    if (splitAt < maxChars * 0.4) splitAt = maxChars;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

export async function downloadAndDecryptWeixinMedia(opts: {
  cdnBaseUrl: string;
  encryptedQueryParam?: string;
  fullUrl?: string;
  aesKeyB64?: string;
  maxBytes?: number;
  timeoutMs?: number;
  extraAllowedHosts?: readonly string[];
}): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let url: string;
  if (opts.encryptedQueryParam) {
    url = `${opts.cdnBaseUrl.replace(/\/+$/, "")}/download?encrypted_query_param=${encodeURIComponent(opts.encryptedQueryParam)}`;
  } else if (opts.fullUrl) {
    assertWeixinCdnUrl(opts.fullUrl, opts.extraAllowedHosts);
    url = opts.fullUrl;
  } else {
    throw new Error("Weixin media item has neither encrypt_query_param nor full_url.");
  }

  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`Weixin CDN download failed (${res.status} ${res.statusText})`);
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Weixin media exceeds maxBytes (${declared} > ${maxBytes})`);
  }
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new Error(`Weixin media exceeds maxBytes (${raw.byteLength} > ${maxBytes})`);
  }
  return opts.aesKeyB64 ? aes128EcbDecrypt(raw, parseAesKey(opts.aesKeyB64)) : raw;
}
