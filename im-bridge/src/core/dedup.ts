/** Bounded TTL deduplicator to drop redelivered inbound message IDs across reconnects. */
export class MessageDeduplicator {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly seenAt = new Map<string, number>();

  constructor(ttlMs = 300_000, maxEntries = 5_000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  /** Returns true if the key was already seen within TTL; otherwise records it and returns false. */
  seen(key: string, now = Date.now()): boolean {
    const existing = this.seenAt.get(key);
    if (existing !== undefined && now - existing < this.ttlMs) {
      return true;
    }
    this.seenAt.delete(key);
    this.seenAt.set(key, now);
    this.prune(now);
    return false;
  }

  private prune(now: number): void {
    for (const [k, ts] of this.seenAt) {
      if (now - ts >= this.ttlMs || this.seenAt.size > this.maxEntries) {
        this.seenAt.delete(k);
      } else {
        break;
      }
    }
  }
}
