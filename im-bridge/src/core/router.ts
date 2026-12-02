import { readFileSync } from "node:fs";

import { AccessPolicy } from "./access-policy.ts";
import type { BridgeConfig } from "./config.ts";
import { parseControlCommand, SessionDebouncer, type DebouncedBatch } from "./debouncer.ts";
import { MessageDeduplicator } from "./dedup.ts";
import { stripEchoedBoundaries, wrapUntrustedInbound } from "./formatter.ts";
import { createLogger, hashId, textMeta, type BridgeLogger } from "./logger.ts";
import { SlidingWindowRateLimiter } from "./rate-limit.ts";
import type { SessionStore } from "./session-store.ts";
import type { ChannelAdapter, InboundEvent, PlatformKind, TrustLevel } from "./types.ts";
import type { OwnerOpenMausClient } from "../openmaus/owner-client.ts";
import type { SandboxOpenMausClient } from "../openmaus/sandbox-client.ts";

export interface BridgeRouterDeps {
  config: BridgeConfig;
  adapter?: ChannelAdapter;
  adapters?: ChannelAdapter[];
  sessions: SessionStore;
  ownerClient: OwnerOpenMausClient;
  sandboxClient: SandboxOpenMausClient;
  logger?: BridgeLogger;
}

interface PlatformRuntime {
  adapter: ChannelAdapter;
  accessPolicy: AccessPolicy;
  chatLimiter: SlidingWindowRateLimiter;
  memberLimiter: SlidingWindowRateLimiter;
  requireMention: boolean;
  triggerPrefixes: readonly string[];
}

/** Routes normalized IM events across platforms through access control, rate limits, dual-gate commands, and OpenMausBot channels. */
export class BridgeRouter {
  private readonly config: BridgeConfig;
  private readonly platforms = new Map<PlatformKind, PlatformRuntime>();
  private readonly sessions: SessionStore;
  private readonly ownerClient: OwnerOpenMausClient;
  private readonly sandboxClient: SandboxOpenMausClient;
  private readonly logger: BridgeLogger;
  private readonly dedup = new MessageDeduplicator();
  private readonly debouncer: SessionDebouncer;
  private readonly activeTurns = new Set<string>();
  private readonly sessionQueues = new Map<string, Promise<void>>();

  constructor(deps: BridgeRouterDeps) {
    this.config = deps.config;
    this.sessions = deps.sessions;
    this.ownerClient = deps.ownerClient;
    this.sandboxClient = deps.sandboxClient;
    this.logger = deps.logger ?? createLogger("router");

    const list = [...(deps.adapters ?? []), ...(deps.adapter ? [deps.adapter] : [])];
    for (const adapter of list) {
      const pCfg = adapter.platform === "ilink" ? deps.config.ilink : deps.config.onebot;
      this.platforms.set(adapter.platform, {
        adapter,
        accessPolicy: new AccessPolicy(pCfg),
        chatLimiter: new SlidingWindowRateLimiter(pCfg.perChatRateLimit.maxRequests, pCfg.perChatRateLimit.windowMs),
        memberLimiter: new SlidingWindowRateLimiter(pCfg.perMemberSoftLimit.maxRequests, pCfg.perMemberSoftLimit.windowMs),
        requireMention: pCfg.requireMention,
        triggerPrefixes: pCfg.triggerPrefixes,
      });
    }

    this.debouncer = new SessionDebouncer(deps.config.bridge.debounceMs, (batch) => {
      this.enqueueSessionWork(batch.sessionKey, () => this.processBatch(batch));
    });
  }

  attach(): void {
    for (const runtime of this.platforms.values()) {
      runtime.adapter.onMessage((event) => this.handleInbound(event));
    }
  }

  stop(): void {
    this.debouncer.clearAll();
  }

  async handleInbound(event: InboundEvent): Promise<void> {
    if (this.dedup.seen(`${event.platform}:${event.messageId}`)) {
      return;
    }

    const runtime = this.platforms.get(event.platform);
    if (!runtime) return;

    if (event.chatType === "dm") {
      if (!runtime.accessPolicy.isDmAllowed(event.senderId)) {
        this.logger.warn("Dropped unauthorized DM", { platform: event.platform, sender: hashId(event.senderId) });
        return;
      }
    } else {
      if (!runtime.accessPolicy.isGroupAllowed(event.peerId)) {
        return;
      }
      const matchedPrefix = runtime.triggerPrefixes.find((p) => event.text.startsWith(p));
      if (runtime.requireMention && !event.mentionedBot && !matchedPrefix) {
        return;
      }
      if (matchedPrefix) {
        event = { ...event, text: event.text.slice(matchedPrefix.length).trim() };
      }
    }

    const sessionKey = `${event.platform}:${event.chatType}:${event.peerId}`;
    if (!runtime.chatLimiter.allow(sessionKey)) {
      this.logger.warn("Chat rate limit exceeded", { session: hashId(sessionKey) });
      return;
    }
    if (event.chatType === "group" && !runtime.memberLimiter.allow(`${sessionKey}:${event.senderId}`)) {
      this.logger.warn("Group member soft limit exceeded", {
        session: hashId(sessionKey),
        sender: hashId(event.senderId),
      });
      return;
    }

    const trustLevel = runtime.accessPolicy.trustLevelFor(event.chatType, event.senderId);
    const command = parseControlCommand(event.text);
    if (command) {
      await this.handleControlCommand(runtime.adapter, sessionKey, event, trustLevel, command);
      return;
    }

    if (!event.text.trim() && event.attachments.length === 0) {
      return;
    }

    this.debouncer.enqueue(sessionKey, event);
  }

  private async handleControlCommand(
    adapter: ChannelAdapter,
    sessionKey: string,
    event: InboundEvent,
    trustLevel: TrustLevel,
    command: NonNullable<ReturnType<typeof parseControlCommand>>,
  ): Promise<void> {
    if (command.kind === "stop") {
      this.debouncer.cancel(sessionKey);
      const record = this.sessions.get(sessionKey);
      if (trustLevel === "owner" && record?.botId && record?.threadId) {
        const stopped = await this.ownerClient.interrupt(record.botId, record.threadId).catch(() => false);
        await adapter.send({
          chatType: event.chatType,
          peerId: event.peerId,
          replyToMessageId: event.messageId,
          forceText: true,
          text: stopped ? "Stopped the active turn." : "No active turn to stop.",
        });
      } else {
        await adapter.send({
          chatType: event.chatType,
          peerId: event.peerId,
          replyToMessageId: event.messageId,
          forceText: true,
          text: trustLevel === "owner" ? "No active thread to stop." : "Only owner DMs can interrupt running turns.",
        });
      }
      return;
    }

    if (command.kind === "new") {
      this.debouncer.cancel(sessionKey);
      this.sessions.clearThread(sessionKey);
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: "Started a fresh conversation thread.",
      });
      return;
    }

    if (command.kind === "bot") {
      if (trustLevel !== "owner") {
        await adapter.send({
          chatType: event.chatType,
          peerId: event.peerId,
          replyToMessageId: event.messageId,
          forceText: true,
          text: "Switching bots is restricted to owner DMs.",
        });
        return;
      }
      const resolved = await this.ownerClient.resolveBot(command.target).catch(() => null);
      if (!resolved) {
        await adapter.send({
          chatType: event.chatType,
          peerId: event.peerId,
          replyToMessageId: event.messageId,
          forceText: true,
          text: `Bot not found: ${command.target}`,
        });
        return;
      }
      this.sessions.set(sessionKey, {
        botId: resolved.id,
        botName: resolved.name,
        trustLevel,
        updatedAt: Date.now(),
      });
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: `Switched bot to ${resolved.name} (${resolved.id}) in a fresh thread.`,
      });
      return;
    }

    if (command.kind === "status") {
      const record = this.sessions.get(sessionKey);
      const botLabel = record?.botName ?? record?.botId ?? this.config.openmaus.defaultBot;
      const busy = this.activeTurns.has(sessionKey);
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: `Bot: ${botLabel}\nTrust: ${trustLevel}\nThread: ${record?.threadId ?? "(new)"}\nStatus: ${busy ? "working" : "idle"}`,
      });
    }
  }

  private enqueueSessionWork(sessionKey: string, task: () => Promise<void>): void {
    const prev = this.sessionQueues.get(sessionKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(task)
      .finally(() => {
        if (this.sessionQueues.get(sessionKey) === next) {
          this.sessionQueues.delete(sessionKey);
        }
      });
    this.sessionQueues.set(sessionKey, next);
  }

  private async processBatch(batch: DebouncedBatch): Promise<void> {
    const { sessionKey, latestEvent, combinedText, attachments } = batch;
    const runtime = this.platforms.get(latestEvent.platform);
    if (!runtime) return;

    const trustLevel = runtime.accessPolicy.trustLevelFor(latestEvent.chatType, latestEvent.senderId);
    this.activeTurns.add(sessionKey);
    try {
      if (trustLevel === "owner") {
        await this.runOwnerTurn(runtime.adapter, sessionKey, latestEvent, combinedText, attachments);
      } else {
        await this.runSandboxTurn(runtime.adapter, sessionKey, latestEvent, combinedText);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.logger.error("Failed to process IM turn", {
        session: hashId(sessionKey),
        trustLevel,
        error: errMsg,
      });
      await runtime.adapter.send({
        chatType: latestEvent.chatType,
        peerId: latestEvent.peerId,
        replyToMessageId: latestEvent.messageId,
        forceText: true,
        text: "OpenMausBot could not complete this request. Please check the bridge logs.",
      });
    } finally {
      this.activeTurns.delete(sessionKey);
    }
  }

  private async resolveBoundBot(sessionKey: string, trustLevel: TrustLevel): Promise<{ id: string; name?: string }> {
    const existing = this.sessions.get(sessionKey);
    if (existing?.botId) {
      return { id: existing.botId, ...(existing.botName ? { name: existing.botName } : {}) };
    }
    const target = this.config.openmaus.defaultBot;
    if (trustLevel === "owner") {
      const resolved = await this.ownerClient.resolveBot(target);
      if (!resolved) {
        throw new Error(`Configured defaultBot '${target}' was not found on OpenMausBot.`);
      }
      return { id: resolved.id, name: resolved.name };
    }
    const resolved = await this.ownerClient.resolveBot(target).catch(() => null);
    return resolved ? { id: resolved.id, name: resolved.name } : { id: target };
  }

  private async runOwnerTurn(
    adapter: ChannelAdapter,
    sessionKey: string,
    event: InboundEvent,
    text: string,
    attachments: InboundEvent["attachments"],
  ): Promise<void> {
    const bot = await this.resolveBoundBot(sessionKey, "owner");
    const existing = this.sessions.get(sessionKey);
    let threadId = existing?.threadId;
    if (!threadId) {
      const prefix = event.platform === "ilink" ? "WeChat DM" : "QQ DM";
      const title = `${prefix}: ${text.slice(0, 40) || "Image"}`;
      threadId = await this.ownerClient.createThread(bot.id, title);
      this.sessions.set(sessionKey, {
        botId: bot.id,
        ...(bot.name ? { botName: bot.name } : {}),
        threadId,
        trustLevel: "owner",
        updatedAt: Date.now(),
      });
    }

    const uploadedPaths: string[] = [];
    for (const att of attachments) {
      if (att.kind === "image" && att.localPath) {
        const bytes = readFileSync(att.localPath);
        const path = await this.ownerClient.uploadImage(bytes, att.mime);
        uploadedPaths.push(path);
      }
    }

    void adapter.sendTyping?.(event.chatType, event.peerId, event.replyContext).catch(() => {});
    const receipt = await this.ownerClient.sendMessage(bot.id, threadId, text, uploadedPaths);

    let workingTimer: ReturnType<typeof setTimeout> | undefined;
    if (this.config.bridge.workingNoticeMs > 0) {
      workingTimer = setTimeout(() => {
        void adapter.send({
          chatType: event.chatType,
          peerId: event.peerId,
          replyToMessageId: event.messageId,
          forceText: true,
          text: "Working on it...",
        });
      }, this.config.bridge.workingNoticeMs);
    }

    let turnState: { state: string; timedOut: boolean };
    try {
      turnState = await this.ownerClient.waitForTurn(threadId, {
        timeoutMs: this.config.openmaus.turnTimeoutMs,
      });
    } finally {
      if (workingTimer) clearTimeout(workingTimer);
    }

    const result = await this.ownerClient.readLatestTurnResult(threadId, receipt.messageId);
    const openBase = (this.config.openmaus.openUrlBase ?? this.config.openmaus.baseUrl).replace(/\/+$/, "");
    const threadUrl = `${openBase}/?thread=${encodeURIComponent(threadId)}&bot=${encodeURIComponent(bot.id)}`;

    if (turnState.state === "needs-input" || result.needsInput) {
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: `This task needs your approval or input in OpenMausBot:\n${threadUrl}`,
      });
      return;
    }

    if (turnState.timedOut) {
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: `Still running in OpenMausBot. Check progress here:\n${threadUrl}`,
      });
      return;
    }

    const reply = stripEchoedBoundaries(result.reply);
    if (!reply) return;

    this.logger.info("Delivering owner reply", {
      session: hashId(sessionKey),
      text: textMeta(reply),
    });
    await adapter.send({
      chatType: event.chatType,
      peerId: event.peerId,
      replyToMessageId: event.messageId,
      text: reply,
    });
  }

  private async runSandboxTurn(
    adapter: ChannelAdapter,
    sessionKey: string,
    event: InboundEvent,
    text: string,
  ): Promise<void> {
    const bot = await this.resolveBoundBot(sessionKey, "sandbox");
    const keys = this.config.openmaus.botApiKeys;
    const apiKey =
      keys[bot.id] ??
      (bot.name ? keys[bot.name] : undefined) ??
      keys[this.config.openmaus.defaultBot];

    // Security invariant: never fall back to the owner session when a sandbox Bot API key is missing.
    if (!apiKey) {
      this.logger.warn("Sandbox Bot API key not configured; refusing untrusted message", {
        session: hashId(sessionKey),
        botId: bot.id,
      });
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: "Bot API key is not configured for sandboxed chats.",
      });
      return;
    }

    const existing = this.sessions.get(sessionKey);
    const wrappedText = wrapUntrustedInbound(text || "(non-text message)");
    const res = await this.sandboxClient.sendAndWait({
      botId: bot.id,
      apiKey,
      message: wrappedText,
      ...(existing?.threadId ? { threadId: existing.threadId } : {}),
      timeoutMs: this.config.openmaus.turnTimeoutMs,
    });

    this.sessions.set(sessionKey, {
      botId: bot.id,
      ...(bot.name ? { botName: bot.name } : {}),
      threadId: res.threadId,
      trustLevel: "sandbox",
      updatedAt: Date.now(),
    });

    if (res.status === "needs_approval") {
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: "This sandboxed request is waiting for approval in OpenMausBot.",
      });
      return;
    }

    if (res.status === "timeout") {
      await adapter.send({
        chatType: event.chatType,
        peerId: event.peerId,
        replyToMessageId: event.messageId,
        forceText: true,
        text: "The bot is still working on this request.",
      });
      return;
    }

    const reply = stripEchoedBoundaries(res.reply ?? "");
    if (!reply) return;

    this.logger.info("Delivering sandbox reply", {
      session: hashId(sessionKey),
      text: textMeta(reply),
    });
    await adapter.send({
      chatType: event.chatType,
      peerId: event.peerId,
      replyToMessageId: event.messageId,
      text: reply,
    });
  }
}
