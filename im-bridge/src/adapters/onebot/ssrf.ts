import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface CidrRule {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
}

function ipv4ToBigInt(ip: string): bigint {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return parts.reduce((acc, part) => (acc << 8n) | BigInt(part), 0n);
}

function expandIpv6(ip: string): bigint {
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split("::");
  if (halves.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);

  const parseGroups = (part: string): number[] => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        const v4 = ipv4ToBigInt(token);
        groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        const val = Number.parseInt(token, 16);
        if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
          throw new Error(`Invalid IPv6 group in ${ip}`);
        }
        groups.push(val);
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error(`Invalid IPv6 group count in ${ip}`);
  }
  const full = [...left, ...Array<number>(missing).fill(0), ...right];
  return full.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

export function parseCidr(cidr: string): CidrRule {
  const [rawIp, rawPrefix] = cidr.trim().split("/");
  if (!rawIp || rawPrefix === undefined) throw new Error(`Invalid CIDR: ${cidr}`);
  const family = isIP(rawIp);
  if (family !== 4 && family !== 6) throw new Error(`Invalid CIDR IP: ${cidr}`);
  const prefix = Number(rawPrefix);
  const bits = family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) {
    throw new Error(`Invalid CIDR prefix: ${cidr}`);
  }
  const addr = family === 4 ? ipv4ToBigInt(rawIp) : expandIpv6(rawIp);
  const mask = prefix === 0 ? 0n : ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
  return { family, network: addr & mask, mask };
}

const BLOCKED_V4_RULES: CidrRule[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map(parseCidr);

const BLOCKED_V6_RULES: CidrRule[] = [
  "::/128",
  "::1/128",
  "64:ff9b::/96",
  "100::/64",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
].map(parseCidr);

function matchesRule(addr: bigint, family: 4 | 6, rule: CidrRule): boolean {
  return rule.family === family && (addr & rule.mask) === rule.network;
}

/** Returns true when an IP is private, loopback, CGNAT, NAT64, or reserved unless explicitly allowed by allowCidrs. */
export function isBlockedMediaIp(ip: string, allowCidrs: readonly CidrRule[] = []): boolean {
  const family = isIP(ip);
  if (family !== 4 && family !== 6) return true;

  if (family === 4) {
    const addr = ipv4ToBigInt(ip);
    if (allowCidrs.some((r) => matchesRule(addr, 4, r))) return false;
    return BLOCKED_V4_RULES.some((r) => matchesRule(addr, 4, r));
  }

  const addr6 = expandIpv6(ip);
  if (allowCidrs.some((r) => matchesRule(addr6, 6, r))) return false;

  // Check IPv4-mapped IPv6 (::ffff:0:0/96) against IPv4 rules as well.
  const v4MappedPrefix = 0xffffn << 32n;
  if ((addr6 >> 32n) === 0xffffn || (addr6 & ~0xffffffffn) === v4MappedPrefix) {
    const v4Part = addr6 & 0xffffffffn;
    if (allowCidrs.some((r) => matchesRule(v4Part, 4, r))) return false;
    if (BLOCKED_V4_RULES.some((r) => matchesRule(v4Part, 4, r))) return true;
  }

  return BLOCKED_V6_RULES.some((r) => matchesRule(addr6, 6, r));
}

export interface SniffedMedia {
  kind: "image" | "audio" | "unknown";
  mime: string;
  ext: string;
}

/** Sniffs real media type from file magic bytes rather than trusting URL extensions or headers. */
export function sniffMediaMagic(buf: Buffer): SniffedMedia {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { kind: "image", mime: "image/png", ext: ".png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: "image", mime: "image/jpeg", ext: ".jpg" };
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { kind: "image", mime: "image/gif", ext: ".gif" };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { kind: "image", mime: "image/webp", ext: ".webp" };
  }
  if (
    (buf.length >= 9 && buf.subarray(0, 9).toString("ascii") === "#!SILK_V3") ||
    (buf.length >= 10 && buf[0] === 0x02 && buf.subarray(1, 10).toString("ascii") === "#!SILK_V3")
  ) {
    return { kind: "audio", mime: "audio/silk", ext: ".silk" };
  }
  return { kind: "unknown", mime: "application/octet-stream", ext: "" };
}

export interface SafeFetchOptions {
  allowCidrs?: readonly CidrRule[];
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
}

async function assertSafeUrl(
  rawUrl: string,
  allowCidrs: readonly CidrRule[],
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked media URL protocol: ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isBlockedMediaIp(hostname, allowCidrs)) {
      throw new Error(`Blocked SSRF media IP: ${hostname}`);
    }
    return parsed;
  }
  const resolved = await lookupFn(hostname);
  if (resolved.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }
  for (const entry of resolved) {
    if (isBlockedMediaIp(entry.address, allowCidrs)) {
      throw new Error(`Blocked SSRF resolved IP ${entry.address} for ${hostname}`);
    }
  }
  return parsed;
}

/** Downloads media with DNS/IP SSRF validation on the initial URL and every redirect hop. */
export async function safeFetchMedia(
  url: string,
  opts: SafeFetchOptions = {},
): Promise<{ bytes: Buffer; sniffed: SniffedMedia }> {
  const allowCidrs = opts.allowCidrs ?? [];
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxRedirects = opts.maxRedirects ?? 5;
  const lookupFn = opts.lookupFn ?? ((host: string) => lookup(host, { all: true }));

  let currentUrl = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafeUrl(currentUrl, allowCidrs, lookupFn);
    const res = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Redirect (${res.status}) without Location header`);
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (!res.ok) {
      throw new Error(`Media download failed (${res.status} ${res.statusText})`);
    }

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Media exceeds maxBytes (${declared} > ${maxBytes})`);
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Media exceeds maxBytes (${buf.byteLength} > ${maxBytes})`);
    }
    return { bytes: buf, sniffed: sniffMediaMagic(buf) };
  }

  throw new Error(`Exceeded max redirects (${maxRedirects})`);
}
