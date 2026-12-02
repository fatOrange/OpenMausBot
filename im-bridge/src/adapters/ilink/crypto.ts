import { createCipheriv, createDecipheriv } from "node:crypto";

export const WEIXIN_CDN_ALLOWLIST = new Set([
  "novac2c.cdn.weixin.qq.com",
  "ilinkai.weixin.qq.com",
  "wx.qlogo.cn",
  "thirdwx.qlogo.cn",
  "res.wx.qq.com",
  "mmbiz.qpic.cn",
  "mmbiz.qlogo.cn",
]);

/** Decodes iLink's base64 AES-128 key (16 raw bytes or 32 ASCII hex chars encoded as base64). */
export function parseAesKey(aesKeyB64: string): Buffer {
  const decoded = Buffer.from(aesKeyB64, "base64");
  if (decoded.byteLength === 16) return decoded;
  if (decoded.byteLength === 32) {
    const ascii = decoded.toString("ascii");
    if (/^[0-9a-fA-F]{32}$/.test(ascii)) {
      return Buffer.from(ascii, "hex");
    }
  }
  throw new Error(`Unexpected iLink aes_key format (${decoded.byteLength} decoded bytes).`);
}

export function aes128EcbEncrypt(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function aes128EcbDecrypt(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const padLen = padded.length > 0 ? padded[padded.length - 1]! : 0;
  if (padLen >= 1 && padLen <= 16 && padded.subarray(padded.length - padLen).every((b) => b === padLen)) {
    return padded.subarray(0, padded.length - padLen);
  }
  return padded;
}

/** Validates that a direct WeChat media URL points only to allowlisted Tencent CDN hosts. */
export function assertWeixinCdnUrl(rawUrl: string, extraAllowedHosts: readonly string[] = []): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed Weixin media protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const extra = new Set(extraAllowedHosts.map((h) => h.toLowerCase()));
  if (!WEIXIN_CDN_ALLOWLIST.has(host) && !extra.has(host)) {
    throw new Error(`Refusing non-Weixin CDN host to prevent SSRF: ${host}`);
  }
  return parsed;
}
