import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ILinkConfig } from "../../core/config.ts";
import { MessageDeduplicator } from "../../core/dedup.ts";
import { stripEchoedBoundaries } from "../../core/formatter.ts";
import { createLogger, hashId, textMeta, type BridgeLogger } from "../../core/logger.ts";
import type { ChannelAdapter, ChatType, InboundAttachment, InboundEvent, OutboundPayload, SendResult } from "../../core/types.ts";
import { sniffMediaMagic } from "../onebot/ssrf.ts";
import {
  downloadAndDecryptWeixinMedia,
  EP_GET_CONFIG,
  EP_GET_UPDATES,
  EP_SEND_MESSAGE,
  EP_SEND_TYPING,
  extractIlinkText,
  ilinkPost,
  isSessionExpired,
  isStaleSessionRet,
  ITEM_IMAGE,
  MSG_STATE_FINISH,
  MSG_TYPE_BOT,
  RATE_LIMIT_ERRCODE,
  splitWeixinText,
  TYPING_START,
} from "./protocol.ts";
import {
  ContextTokenStore,
  findLatestWeixinAccount,
  loadSyncBuf,
  loadWeixinAccount,
  saveSyncBuf,
  TypingTicketCache,
} from "./storage.ts";

export interface ILinkAdapterOptions {
  dataDir?: string;
  logger?: BridgeLogger;
  longPollTimeoutMs?: number;
  apiTimeoutMs?: number;
  retryDelayMs?: number;
  backoffDelayMs?: number;
  sessionExpiredPauseMs?: number;
  sendChunkRetries?: number;
  sendChunkRetryDelayMs?: number;
  circuitBreakerWindowMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function guessChatType(message: Record<string, unknown>, accountId: string): { chatType: ChatType; peerId: string } {
  const roomId = String(message.room_id ?? message.chat_room_id ?? "").trim();
  const toUserId = String(message.to_user_id ?? "").trim();
  const fromUserId = String(message.from_user_id ?? "").trim();
  if (roomId || (toUserId && accountId && toUserId !== accountId && message.msg_type === 1)) {
    return { chatType: "group", peerId: roomId || toUserId || fromUserId };
  }
  return { chatType: "dm", peerId: fromUserId };
}

/** WeChat personal-account adapter over Tencent's iLink Bot API (getupdates long-poll + context_token + AES-128-ECB CDN). */
export class ILinkAdapter implements ChannelAdapter {
  readonly platform = "ilink" as const;

  private readonly config: ILinkConfig;
  private readonly dataDir: string;
  private readonly mediaDir: string;
  private readonly logger: BridgeLogger;
  private readonly tokenStore: ContextTokenStore;
  private readonly typingCache = new TypingTicketCache();
  private readonly dedup = new MessageDeduplicator(300_000, 5_000);

  private readonly longPollTimeoutMs: number;
  private readonly apiTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly backoffDelayMs: number;
  private readonly sessionExpiredPauseMs: number;
  private readonly sendChunkRetries: number;
  private readonly sendChunkRetryDelayMs: number;
  private readonly circuitBreakerWindowMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;

  private accountId = "";
  private token = "";
  private baseUrl = "";
  private running = false;
  private abortController?: AbortController;
  private pollPromise?: Promise<void>;
  private sendChain: Promise<void> = Promise.resolve();
  private messageHandler?: (event: InboundEvent) => Promise<void> | void;
  private rateLimitEvents: number[] = [];
  private rateLimitCircuitUntil = 0;

  constructor(config: ILinkConfig, opts: ILinkAdapterOptions = {}) {
    this.config = config;
    this.dataDir = opts.dataDir ?? "./.im-bridge-data";
    this.mediaDir = config.mediaDir ?? join(this.dataDir, "media", "ilink");
    this.logger = opts.logger ?? createLogger("ilink");
    this.tokenStore = new ContextTokenStore(this.dataDir);

    this.longPollTimeoutMs = opts.longPollTimeoutMs ?? 35_000;
    this.apiTimeoutMs = opts.apiTimeoutMs ?? 15_000;
    this.retryDelayMs = opts.retryDelayMs ?? 2_000;
    this.backoffDelayMs = opts.backoffDelayMs ?? 30_000;
    this.sessionExpiredPauseMs = opts.sessionExpiredPauseMs ?? 600_000;
    this.sendChunkRetries = opts.sendChunkRetries ?? 2;
    this.sendChunkRetryDelayMs = opts.sendChunkRetryDelayMs ?? 1_500;
    this.circuitBreakerWindowMs = opts.circuitBreakerWindowMs ?? 60_000;
    this.circuitBreakerThreshold = opts.circuitBreakerThreshold ?? 3;
    this.circuitBreakerCooldownMs = opts.circuitBreakerCooldownMs ?? 60_000;
  }

  onMessage(handler: (event: InboundEvent) => Promise<void> | void): void {
    this.messageHandler = handler;
  }

  async start(): Promise<void> {
    this.resolveCredentials();
    const restored = this.tokenStore.restore(this.accountId);
    if (restored > 0) {
      this.logger.info("Restored iLink context tokens", { count: restored, account: hashId(this.accountId) });
    }
    this.running = true;
    this.abortController = new AbortController();
    this.pollPromise = this.pollLoop();
    this.logger.info("iLink adapter started", { account: hashId(this.accountId), baseUrl: this.baseUrl });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
    await this.pollPromise?.catch(() => {});
    this.pollPromise = undefined;
    this.abortController = undefined;
    this.logger.info("iLink adapter stopped");
  }

  async send(payload: OutboundPayload): Promise<SendResult> {
    if (!this.running || !this.token) {
      return { success: false, error: "iLink adapter is not connected." };
    }
    const cleaned = stripEchoedBoundaries(payload.text);
    const chunks = splitWeixinText(cleaned, this.config.maxChunkChars);
    if (chunks.length === 0) {
      return { success: true };
    }

    let lastClientId: string | undefined;
    try {
      await this.enqueueSend(async () => {
        for (let i = 0; i < chunks.length; i++) {
          const clientId = `omb-wx-${randomUUID().replace(/-/g, "")}`;
          await this.sendTextChunk(payload.peerId, chunks[i]!, clientId);
          lastClientId = clientId;
          if (i < chunks.length - 1 && this.config.sendChunkDelayMs > 0) {
            await sleepWithSignal(this.config.sendChunkDelayMs, this.abortController?.signal);
          }
        }
      });
      return { success: true, ...(lastClientId ? { messageId: lastClientId } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("iLink send failed", { peer: hashId(payload.peerId), error: message });
      return { success: false, error: message };
    }
  }

  async sendTyping(_chatType: ChatType, peerId: string): Promise<void> {
    if (!this.config.typingEnabled || !this.running || !this.token) return;
    let ticket = this.typingCache.get(peerId);
    if (!ticket) {
      ticket = await this.fetchTypingTicket(peerId, this.tokenStore.get(this.accountId, peerId));
    }
    if (!ticket) return;
    await ilinkPost(
      this.baseUrl,
      EP_SEND_TYPING,
      { ilink_user_id: peerId, typing_ticket: ticket, status: TYPING_START },
      this.token,
      this.apiTimeoutMs,
      this.abortController?.signal,
    ).catch((err) => {
      this.logger.debug("iLink sendtyping failed", {
        peer: hashId(peerId),
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private resolveCredentials(): void {
    const saved = this.config.accountId
      ? loadWeixinAccount(this.dataDir, this.config.accountId)
      : findLatestWeixinAccount(this.dataDir);

    this.accountId = this.config.accountId?.trim() || saved?.accountId || "";
    this.token = this.config.token?.trim() || saved?.token || "";
    this.baseUrl = (this.config.baseUrl || saved?.baseUrl || "https://ilinkai.weixin.qq.com").replace(/\/+$/, "");

    if (!this.accountId || !this.token) {
      throw new Error(
        "WeChat iLink credentials missing. Run `pnpm im-bridge:weixin-login` first or set ilink.accountId / ilink.token.",
      );
    }
  }

  private enqueueSend(task: () => Promise<void>): Promise<void> {
    const next = this.sendChain.catch(() => {}).then(task);
    this.sendChain = next;
    return next;
  }

  private async pollLoop(): Promise<void> {
    let syncBuf = loadSyncBuf(this.dataDir, this.accountId);
    let timeoutMs = this.longPollTimeoutMs;
    let consecutiveFailures = 0;
    const maxFailures = 3;

    while (this.running && !this.abortController?.signal.aborted) {
      try {
        const resp = await ilinkPost(
          this.baseUrl,
          EP_GET_UPDATES,
          { get_updates_buf: syncBuf },
          this.token,
          timeoutMs,
          this.abortController?.signal,
        );

        const suggested = resp.longpolling_timeout_ms;
        if (typeof suggested === "number" && suggested > 0) {
          timeoutMs = suggested;
        }

        const ret = resp.ret ?? 0;
        const errcode = resp.errcode ?? 0;
        if (ret !== 0 || errcode !== 0) {
          if (isSessionExpired(resp, ret, errcode)) {
            this.logger.error("iLink session expired; pausing poll loop", { account: hashId(this.accountId) });
            await sleepWithSignal(this.sessionExpiredPauseMs, this.abortController?.signal);
            consecutiveFailures = 0;
            continue;
          }
          consecutiveFailures += 1;
          this.logger.warn("iLink getupdates returned error", {
            ret,
            errcode,
            streak: consecutiveFailures,
          });
          const delay = consecutiveFailures >= maxFailures ? this.backoffDelayMs : this.retryDelayMs;
          if (consecutiveFailures >= maxFailures) consecutiveFailures = 0;
          await sleepWithSignal(delay, this.abortController?.signal);
          continue;
        }

        consecutiveFailures = 0;
        const msgs = Array.isArray(resp.msgs) ? resp.msgs : [];
        // Dispatch inbound messages before persisting the advanced sync cursor so a crash never skips undelivered turns.
        for (const msg of msgs) {
          if (msg && typeof msg === "object") {
            await this.handleInboundMessage(msg as Record<string, unknown>).catch((err) => {
              this.logger.error("iLink inbound handler error", {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }

        const nextBuf = typeof resp.get_updates_buf === "string" ? resp.get_updates_buf : "";
        if (nextBuf && nextBuf !== syncBuf) {
          syncBuf = nextBuf;
          saveSyncBuf(this.dataDir, this.accountId, syncBuf);
        }
      } catch (error) {
        if (this.abortController?.signal.aborted || !this.running) break;
        const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        if (isTimeout) continue;

        consecutiveFailures += 1;
        this.logger.warn("iLink poll error", {
          streak: consecutiveFailures,
          error: error instanceof Error ? error.message : String(error),
        });
        const delay = consecutiveFailures >= maxFailures ? this.backoffDelayMs : this.retryDelayMs;
        if (consecutiveFailures >= maxFailures) consecutiveFailures = 0;
        await sleepWithSignal(delay, this.abortController?.signal);
      }
    }
  }

  private async handleInboundMessage(message: Record<string, unknown>): Promise<void> {
    const senderId = String(message.from_user_id ?? "").trim();
    const messageId = String(message.message_id ?? "").trim() || randomUUID();
    if (!senderId || senderId === this.accountId) return;
    if (this.dedup.seen(`id:${messageId}`)) return;

    const itemList = Array.isArray(message.item_list)
      ? message.item_list.filter((i): i is Record<string, unknown> => Boolean(i && typeof i === "object"))
      : [];
    const text = extractIlinkText(itemList);

    if (text) {
      const digest = createHash("md5").update(text).digest("hex");
      if (this.dedup.seen(`content:${senderId}:${digest}`)) return;
    }

    const { chatType, peerId } = guessChatType(message, this.accountId);
    const contextToken = typeof message.context_token === "string" ? message.context_token.trim() : "";
    if (contextToken) {
      await this.tokenStore.set(this.accountId, peerId, contextToken);
    }

    if (this.config.typingEnabled && !this.typingCache.get(peerId)) {
      void this.fetchTypingTicket(peerId, contextToken || undefined).catch(() => {});
    }

    const attachments: InboundAttachment[] = [];
    for (const item of itemList) {
      if (item.type === ITEM_IMAGE) {
        const att = await this.downloadImageItem(item);
        if (att) attachments.push(att);
      }
    }

    if (!text.trim() && attachments.length === 0) return;

    const event: InboundEvent = {
      platform: "ilink",
      chatType,
      peerId,
      senderId,
      senderName: senderId,
      messageId,
      text,
      mentionedBot: chatType === "dm",
      attachments,
      ...(contextToken ? { replyContext: { contextToken } } : {}),
      receivedAt: Date.now(),
    };

    this.logger.info("iLink inbound message", {
      chatType: event.chatType,
      peer: hashId(event.peerId),
      text: textMeta(event.text),
      images: event.attachments.length,
    });

    await this.messageHandler?.(event);
  }

  private async downloadImageItem(item: Record<string, unknown>): Promise<InboundAttachment | null> {
    const payload = (item.image_item && typeof item.image_item === "object"
      ? item.image_item
      : {}) as Record<string, unknown>;
    const media = (payload.media && typeof payload.media === "object"
      ? payload.media
      : {}) as Record<string, unknown>;

    let aesKeyB64 = typeof media.aes_key === "string" ? media.aes_key : undefined;
    if (typeof payload.aeskey === "string" && /^[0-9a-fA-F]{32}$/.test(payload.aeskey)) {
      aesKeyB64 = Buffer.from(payload.aeskey, "hex").toString("base64");
    }

    const encryptedQueryParam = typeof media.encrypt_query_param === "string" ? media.encrypt_query_param : undefined;
    const fullUrl = typeof media.full_url === "string" ? media.full_url : undefined;
    if (!encryptedQueryParam && !fullUrl) return null;

    try {
      const bytes = await downloadAndDecryptWeixinMedia({
        cdnBaseUrl: this.config.cdnBaseUrl,
        ...(encryptedQueryParam ? { encryptedQueryParam } : {}),
        ...(fullUrl ? { fullUrl } : {}),
        ...(aesKeyB64 ? { aesKeyB64 } : {}),
        maxBytes: this.config.maxDownloadBytes,
        extraAllowedHosts: [new URL(this.config.cdnBaseUrl).hostname],
      });
      const sniffed = sniffMediaMagic(bytes);
      if (sniffed.kind !== "image") return null;
      mkdirSync(this.mediaDir, { recursive: true });
      const filePath = join(this.mediaDir, `${randomUUID()}${sniffed.ext}`);
      writeFileSync(filePath, bytes);
      return { kind: "image", mime: sniffed.mime, localPath: filePath };
    } catch (error) {
      this.logger.warn("iLink image download failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private async fetchTypingTicket(userId: string, contextToken?: string): Promise<string | undefined> {
    try {
      const resp = await ilinkPost(
        this.baseUrl,
        EP_GET_CONFIG,
        { ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}) },
        this.token,
        10_000,
        this.abortController?.signal,
      );
      const ticket = typeof resp.typing_ticket === "string" ? resp.typing_ticket.trim() : "";
      if (ticket) {
        this.typingCache.set(userId, ticket);
        return ticket;
      }
    } catch {
      // Typing ticket is optional.
    }
    return undefined;
  }

  private recordRateLimitEvent(now = Date.now()): boolean {
    const cutoff = now - this.circuitBreakerWindowMs;
    this.rateLimitEvents = this.rateLimitEvents.filter((t) => t > cutoff);
    this.rateLimitEvents.push(now);
    if (this.rateLimitEvents.length >= this.circuitBreakerThreshold) {
      this.rateLimitCircuitUntil = now + this.circuitBreakerCooldownMs;
      return true;
    }
    return false;
  }

  private async sendTextChunk(chatId: string, chunk: string, clientId: string): Promise<void> {
    const now = Date.now();
    if (now < this.rateLimitCircuitUntil) {
      const remaining = ((this.rateLimitCircuitUntil - now) / 1000).toFixed(1);
      throw new Error(`iLink sendmessage rate-limit circuit open (${remaining}s remaining).`);
    }

    let contextToken = this.tokenStore.get(this.accountId, chatId);
    let retriedWithoutToken = false;
    let attempt = 0;

    for (;;) {
      try {
        const msgPayload: Record<string, unknown> = {
          from_user_id: "",
          to_user_id: chatId,
          client_id: clientId,
          message_type: MSG_TYPE_BOT,
          message_state: MSG_STATE_FINISH,
          item_list: [{ type: 1, text_item: { text: chunk } }],
          ...(contextToken ? { context_token: contextToken } : {}),
        };
        const resp = await ilinkPost(
          this.baseUrl,
          EP_SEND_MESSAGE,
          { msg: msgPayload },
          this.token,
          this.apiTimeoutMs,
          this.abortController?.signal,
        );

        const ret = resp.ret ?? 0;
        const errcode = resp.errcode ?? 0;
        const errmsg = typeof resp.errmsg === "string" ? resp.errmsg : typeof resp.msg === "string" ? resp.msg : "";

        if (ret === 0 && errcode === 0) {
          this.rateLimitEvents = [];
          this.rateLimitCircuitUntil = 0;
          return;
        }

        if (isSessionExpired(resp, ret, errcode) && contextToken && !retriedWithoutToken) {
          contextToken = undefined;
          retriedWithoutToken = true;
          await this.tokenStore.delete(this.accountId, chatId);
          this.logger.warn("iLink session expired; retrying without context_token", { peer: hashId(chatId) });
          continue;
        }

        if (isStaleSessionRet(ret, errcode, errmsg)) {
          throw new Error(
            `iLink sendmessage session not ready (ret=${String(ret)} errcode=${String(errcode)} errmsg=${errmsg}); user must message the bot first.`,
          );
        }

        if (ret !== RATE_LIMIT_ERRCODE && errcode !== RATE_LIMIT_ERRCODE) {
          throw new Error(`iLink sendmessage error: ret=${String(ret)} errcode=${String(errcode)} errmsg=${errmsg}`);
        }

        if (this.recordRateLimitEvent()) {
          throw new Error(`iLink sendmessage rate-limit circuit triggered (ret=${String(ret)} errcode=${String(errcode)})`);
        }

        if (attempt >= this.sendChunkRetries) {
          throw new Error(`iLink sendmessage rate limited after ${attempt + 1} attempts`);
        }
        attempt += 1;
        await sleepWithSignal(this.sendChunkRetryDelayMs * 3, this.abortController?.signal);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes("session not ready") || msg.includes("circuit")) {
          throw error;
        }
        if (attempt >= this.sendChunkRetries) {
          throw error;
        }
        attempt += 1;
        await sleepWithSignal(this.sendChunkRetryDelayMs * attempt, this.abortController?.signal);
      }
    }
  }
}
