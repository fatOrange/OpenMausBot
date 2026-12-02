import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TrustLevel } from "./types.ts";

export interface SessionRecord {
  botId?: string;
  botName?: string;
  threadId?: string;
  trustLevel: TrustLevel;
  updatedAt: number;
}

interface StoredSessionsFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

/** Atomic JSON store mapping IM session keys to OpenMausBot bot/thread bindings. */
export class SessionStore {
  private readonly filePath: string;
  private sessions: Record<string, SessionRecord> = {};

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "sessions.json");
    this.load();
  }

  get(sessionKey: string): SessionRecord | undefined {
    return this.sessions[sessionKey];
  }

  set(sessionKey: string, record: SessionRecord): void {
    this.sessions[sessionKey] = record;
    this.save();
  }

  clearThread(sessionKey: string): void {
    const existing = this.sessions[sessionKey];
    if (!existing) return;
    this.sessions[sessionKey] = {
      ...existing,
      threadId: undefined,
      updatedAt: Date.now(),
    };
    this.save();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StoredSessionsFile>;
      if (parsed && typeof parsed.sessions === "object" && parsed.sessions) {
        this.sessions = parsed.sessions;
      }
    } catch {
      this.sessions = {};
    }
  }

  private save(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    const payload: StoredSessionsFile = { version: 1, sessions: this.sessions };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems.
    }
  }
}
