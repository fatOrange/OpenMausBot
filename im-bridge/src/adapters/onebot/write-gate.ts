import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { hashId } from "../../core/logger.ts";
import type { ChatType } from "../../core/types.ts";

export interface WriteGateConfig {
  maxPerMinute: number;
  maxPerDay: number;
  homeChannel?: { chatType: ChatType; peerId: string };
  auditFile?: string;
}

export interface WriteGateRequest {
  action: string;
  targetChatType: ChatType;
  targetPeerId: string;
  sessionChatType: ChatType;
  sessionPeerId: string;
  isAdminSession: boolean;
}

export interface WriteGateDecision {
  allowed: boolean;
  reason?: string;
}

export interface WriteGateStats {
  sentLastMinute: number;
  sentLastDay: number;
  maxPerMinute: number;
  maxPerDay: number;
  deniedCount: number;
}

/** Enforces minute/day proactive-send caps, target scope locks, and JSONL audit logging. */
export class OneBotWriteGate {
  private readonly config: WriteGateConfig;
  private readonly timestamps: number[] = [];
  private deniedCount = 0;

  constructor(config: WriteGateConfig) {
    this.config = config;
  }

  checkAndRecord(req: WriteGateRequest, now = Date.now()): WriteGateDecision {
    if (!req.isAdminSession) {
      const sameChat = req.targetChatType === req.sessionChatType && req.targetPeerId === req.sessionPeerId;
      const isHome =
        this.config.homeChannel !== undefined &&
        req.targetChatType === this.config.homeChannel.chatType &&
        req.targetPeerId === this.config.homeChannel.peerId;
      if (!sameChat && !isHome) {
        return this.deny(req, "non-admin session cannot send outside current chat or homeChannel", now);
      }
    }

    this.prune(now);
    const minuteCutoff = now - 60_000;
    const sentLastMinute = this.timestamps.filter((t) => t > minuteCutoff).length;
    if (sentLastMinute >= this.config.maxPerMinute) {
      return this.deny(req, "per-minute write gate quota exceeded", now);
    }
    if (this.timestamps.length >= this.config.maxPerDay) {
      return this.deny(req, "per-day write gate quota exceeded", now);
    }

    this.timestamps.push(now);
    this.audit({
      ts: new Date(now).toISOString(),
      allowed: true,
      action: req.action,
      target: `${req.targetChatType}:${hashId(req.targetPeerId)}`,
      session: `${req.sessionChatType}:${hashId(req.sessionPeerId)}`,
    });
    return { allowed: true };
  }

  stats(now = Date.now()): WriteGateStats {
    this.prune(now);
    const minuteCutoff = now - 60_000;
    return {
      sentLastMinute: this.timestamps.filter((t) => t > minuteCutoff).length,
      sentLastDay: this.timestamps.length,
      maxPerMinute: this.config.maxPerMinute,
      maxPerDay: this.config.maxPerDay,
      deniedCount: this.deniedCount,
    };
  }

  private deny(req: WriteGateRequest, reason: string, now: number): WriteGateDecision {
    this.deniedCount += 1;
    this.audit({
      ts: new Date(now).toISOString(),
      allowed: false,
      reason,
      action: req.action,
      target: `${req.targetChatType}:${hashId(req.targetPeerId)}`,
      session: `${req.sessionChatType}:${hashId(req.sessionPeerId)}`,
    });
    return { allowed: false, reason };
  }

  private prune(now: number): void {
    const dayCutoff = now - 86_400_000;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= dayCutoff) {
      this.timestamps.shift();
    }
  }

  private audit(entry: Record<string, unknown>): void {
    if (!this.config.auditFile) return;
    mkdirSync(dirname(this.config.auditFile), { recursive: true });
    appendFileSync(this.config.auditFile, `${JSON.stringify(entry)}\n`, "utf8");
  }
}
