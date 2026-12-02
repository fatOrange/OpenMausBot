import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface WeixinAccountCredentials {
  accountId: string;
  token: string;
  baseUrl: string;
  userId?: string;
  savedAt: string;
}

function accountDir(dataDir: string): string {
  const dir = join(dataDir, "weixin", "accounts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode });
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, mode);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
}

function readJsonSafe(filePath: string): unknown {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function safeAccountFilePrefix(accountId: string): string {
  return accountId.replace(/[^a-zA-Z0-9._@-]/g, "_");
}

export function saveWeixinAccount(
  dataDir: string,
  creds: Omit<WeixinAccountCredentials, "savedAt">,
): WeixinAccountCredentials {
  const full: WeixinAccountCredentials = {
    ...creds,
    savedAt: new Date().toISOString(),
  };
  const path = join(accountDir(dataDir), `${safeAccountFilePrefix(creds.accountId)}.json`);
  atomicWriteJson(path, full, 0o600);
  return full;
}

export function loadWeixinAccount(dataDir: string, accountId: string): WeixinAccountCredentials | null {
  const path = join(accountDir(dataDir), `${safeAccountFilePrefix(accountId)}.json`);
  const parsed = readJsonSafe(path) as Partial<WeixinAccountCredentials> | null;
  if (!parsed || typeof parsed.token !== "string" || !parsed.token) return null;
  return {
    accountId: parsed.accountId ?? accountId,
    token: parsed.token,
    baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl ? parsed.baseUrl : "https://ilinkai.weixin.qq.com",
    ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}),
    savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
  };
}

export function findLatestWeixinAccount(dataDir: string): WeixinAccountCredentials | null {
  const dir = accountDir(dataDir);
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".json") && !f.endsWith(".sync.json") && !f.endsWith(".context-tokens.json"),
  );
  let latest: WeixinAccountCredentials | null = null;
  for (const file of files) {
    const parsed = readJsonSafe(join(dir, file)) as Partial<WeixinAccountCredentials> | null;
    if (!parsed || typeof parsed.accountId !== "string" || typeof parsed.token !== "string") continue;
    const candidate: WeixinAccountCredentials = {
      accountId: parsed.accountId,
      token: parsed.token,
      baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl ? parsed.baseUrl : "https://ilinkai.weixin.qq.com",
      ...(typeof parsed.userId === "string" ? { userId: parsed.userId } : {}),
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
    };
    if (!latest || candidate.savedAt > latest.savedAt) {
      latest = candidate;
    }
  }
  return latest;
}

export function loadSyncBuf(dataDir: string, accountId: string): string {
  const path = join(accountDir(dataDir), `${safeAccountFilePrefix(accountId)}.sync.json`);
  const parsed = readJsonSafe(path) as { get_updates_buf?: unknown } | null;
  return parsed && typeof parsed.get_updates_buf === "string" ? parsed.get_updates_buf : "";
}

export function saveSyncBuf(dataDir: string, accountId: string, syncBuf: string): void {
  const path = join(accountDir(dataDir), `${safeAccountFilePrefix(accountId)}.sync.json`);
  atomicWriteJson(path, { get_updates_buf: syncBuf }, 0o600);
}

/** Disk-backed context_token cache keyed by accountId + userId with serialized atomic flushes. */
export class ContextTokenStore {
  private readonly dataDir: string;
  private readonly cache = new Map<string, string>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  restore(accountId: string): number {
    const path = join(accountDir(this.dataDir), `${safeAccountFilePrefix(accountId)}.context-tokens.json`);
    const parsed = readJsonSafe(path) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return 0;
    let count = 0;
    for (const [userId, token] of Object.entries(parsed)) {
      if (typeof token === "string" && token) {
        this.cache.set(`${accountId}:${userId}`, token);
        count += 1;
      }
    }
    return count;
  }

  get(accountId: string, userId: string): string | undefined {
    return this.cache.get(`${accountId}:${userId}`);
  }

  listPeers(accountId: string): string[] {
    const prefix = `${accountId}:`;
    const peers: string[] = [];
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) {
        peers.push(k.slice(prefix.length));
      }
    }
    return peers;
  }

  async set(accountId: string, userId: string, token: string): Promise<void> {
    this.cache.set(`${accountId}:${userId}`, token);
    await this.flush(accountId);
  }

  async delete(accountId: string, userId: string): Promise<void> {
    if (!this.cache.delete(`${accountId}:${userId}`)) return;
    await this.flush(accountId);
  }

  private flush(accountId: string): Promise<void> {
    const prefix = `${accountId}:`;
    const snapshot: Record<string, string> = {};
    for (const [k, v] of this.cache) {
      if (k.startsWith(prefix)) {
        snapshot[k.slice(prefix.length)] = v;
      }
    }
    const path = join(accountDir(this.dataDir), `${safeAccountFilePrefix(accountId)}.context-tokens.json`);
    this.persistChain = this.persistChain
      .catch(() => {})
      .then(() => {
        atomicWriteJson(path, snapshot, 0o600);
      });
    return this.persistChain;
  }
}

/** In-memory TTL cache for WeChat typing_ticket values returned by ilink/bot/getconfig. */
export class TypingTicketCache {
  private readonly ttlMs: number;
  private readonly entries = new Map<string, { ticket: string; expiresAt: number }>();

  constructor(ttlMs = 600_000) {
    this.ttlMs = ttlMs;
  }

  get(userId: string, now = Date.now()): string | undefined {
    const entry = this.entries.get(userId);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      this.entries.delete(userId);
      return undefined;
    }
    return entry.ticket;
  }

  set(userId: string, ticket: string, now = Date.now()): void {
    this.entries.set(userId, { ticket, expiresAt: now + this.ttlMs });
  }
}
