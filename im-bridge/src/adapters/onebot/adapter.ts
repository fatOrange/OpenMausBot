import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";

import type { OneBotConfig } from "../../core/config.ts";
import { stripEchoedBoundaries, stripMarkdownForQQ } from "../../core/formatter.ts";
import { createLogger, hashId, textMeta, type BridgeLogger } from "../../core/logger.ts";
import type { ChannelAdapter, InboundAttachment, InboundEvent, OutboundPayload, SendResult } from "../../core/types.ts";
import { parseOneBotMessage, type OneBotSegment } from "./segments.ts";
import { parseCidr, safeFetchMedia, type CidrRule } from "./ssrf.ts";
import { renderTextCardPng } from "./text-image.ts";

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function safeTokenMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  if (req.url) {
    try {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const token = parsed.searchParams.get("access_token");
      if (token) return token;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** OneBot 11 adapter supporting Reverse WS, Forward WS, echo RPC with reconnect buffering, and two-tier text/image replies. */
export class OneBotAdapter implements ChannelAdapter {
  readonly platform = "onebot" as const;

  private readonly config: OneBotConfig;
  private readonly logger: BridgeLogger;
  private readonly allowCidrs: CidrRule[];
  private readonly mediaDir: string;
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly reconnectWaiters: Array<(ok: boolean) => void> = [];

  private messageHandler?: (event: InboundEvent) => Promise<void> | void;
  private httpServer?: Server;
  private wss?: WebSocketServer;
  private activeSocket?: WebSocket;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private stopping = false;
  private appName = "unknown";
  private lastHeartbeatAt = 0;

  constructor(config: OneBotConfig, opts: { logger?: BridgeLogger; dataDir?: string } = {}) {
    this.config = config;
    this.logger = opts.logger ?? createLogger("onebot");
    this.allowCidrs = config.allowCidrs.map(parseCidr);
    this.mediaDir = config.mediaDir ?? join(opts.dataDir ?? "./.im-bridge-data", "media", "onebot");
  }

  onMessage(handler: (event: InboundEvent) => Promise<void> | void): void {
    this.messageHandler = handler;
  }

  get dialect(): string {
    return this.appName;
  }

  get heartbeatAgeMs(): number {
    return this.lastHeartbeatAt > 0 ? Date.now() - this.lastHeartbeatAt : -1;
  }

  boundPort(): number | undefined {
    const addr = this.httpServer?.address();
    return addr && typeof addr === "object" ? addr.port : undefined;
  }

  async start(): Promise<void> {
    this.stopping = false;
    if (this.config.mode === "reverse_ws") {
      if (!LOOPBACK_HOSTS.has(this.config.host.trim().toLowerCase()) && !this.config.accessToken?.trim()) {
        throw new Error(`Refusing non-loopback OneBot Reverse WS bind (${this.config.host}) without accessToken.`);
      }
      await this.startReverseWs();
    } else {
      await this.connectForwardWs();
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.flushReconnectWaiters(false);
    for (const [echo, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(new Error("OneBot adapter stopped"));
      this.pendingRpc.delete(echo);
    }
    if (this.activeSocket) {
      this.activeSocket.close();
      this.activeSocket = undefined;
    }
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = undefined;
    }
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = undefined;
    }
  }

  async send(payload: OutboundPayload): Promise<SendResult> {
    const cleaned = stripEchoedBoundaries(stripMarkdownForQQ(payload.text));
    if (!cleaned) {
      return { success: true };
    }

    const segments: OneBotSegment[] = [];
    if (payload.replyToMessageId) {
      segments.push({ type: "reply", data: { id: payload.replyToMessageId } });
    }

    const shouldRenderImage =
      !payload.forceText &&
      this.config.textImageThreshold > 0 &&
      cleaned.length > this.config.textImageThreshold;

    if (shouldRenderImage) {
      const png = renderTextCardPng(cleaned, { maxImageBytes: this.config.maxImageBytes });
      if (png) {
        segments.push({
          type: "image",
          data: { file: `base64://${png.toString("base64")}` },
        });
      } else {
        segments.push({ type: "text", data: { text: cleaned } });
      }
    } else {
      segments.push({ type: "text", data: { text: cleaned } });
    }

    const action = payload.chatType === "group" ? "send_group_msg" : "send_private_msg";
    const params =
      payload.chatType === "group"
        ? { group_id: Number.isNaN(Number(payload.peerId)) ? payload.peerId : Number(payload.peerId), message: segments }
        : { user_id: Number.isNaN(Number(payload.peerId)) ? payload.peerId : Number(payload.peerId), message: segments };

    try {
      const res = (await this.callAction(action, params)) as Record<string, unknown> | undefined;
      const messageId = res?.message_id !== undefined ? String(res.message_id) : undefined;
      return { success: true, ...(messageId ? { messageId } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("OneBot send failed", {
        chatType: payload.chatType,
        peer: hashId(payload.peerId),
        error: message,
      });
      return { success: false, error: message };
    }
  }

  async callAction(action: string, params: Record<string, unknown> = {}, timeoutMs = this.config.rpcTimeoutMs): Promise<unknown> {
    let socket = this.activeSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      const ready = await this.waitForReconnect(this.config.reconnectSendWaitMs);
      if (!ready) {
        throw new Error(`OneBot WebSocket is not connected (action=${action})`);
      }
      socket = this.activeSocket;
    }
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error(`OneBot WebSocket is not connected (action=${action})`);
    }

    const echo = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(echo);
        reject(new Error(`OneBot RPC timeout (${action}, ${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingRpc.set(echo, { resolve, reject, timer });
      socket.send(JSON.stringify({ action, params, echo }), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRpc.delete(echo);
          reject(err);
        }
      });
    });
  }

  private async startReverseWs(): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ noServer: true });
    const expectedPath = this.config.path.startsWith("/") ? this.config.path : `/${this.config.path}`;

    server.on("upgrade", (req, socket, head) => {
      const urlPath = req.url ? new URL(req.url, "http://127.0.0.1").pathname : "/";
      if (urlPath !== expectedPath) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      if (this.config.accessToken) {
        const provided = extractBearerToken(req);
        if (!safeTokenMatch(provided, this.config.accessToken)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachSocket(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.config.port, this.config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.httpServer = server;
    this.wss = wss;
    this.logger.info("OneBot Reverse WS listening", {
      host: this.config.host,
      port: this.boundPort() ?? this.config.port,
      path: expectedPath,
    });
  }

  private async connectForwardWs(): Promise<void> {
    const target = this.config.forwardUrl;
    if (!target) throw new Error("onebot.forwardUrl is required for forward_ws mode.");

    const headers: Record<string, string> = {};
    if (this.config.accessToken) {
      headers.Authorization = `Bearer ${this.config.accessToken}`;
    }

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(target, { headers });
      let settled = false;
      ws.once("open", () => {
        this.reconnectAttempts = 0;
        this.attachSocket(ws);
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      ws.once("error", (err) => {
        this.logger.warn("OneBot Forward WS connect error", { error: err.message });
        if (!settled) {
          settled = true;
          resolve();
        }
        this.scheduleForwardReconnect();
      });
    });
  }

  private scheduleForwardReconnect(): void {
    if (this.stopping || this.config.mode !== "forward_ws" || this.reconnectTimer) return;
    const base = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5));
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectForwardWs();
    }, base + jitter);
  }

  private attachSocket(ws: WebSocket): void {
    if (this.activeSocket && this.activeSocket !== ws) {
      this.activeSocket.close();
    }
    this.activeSocket = ws;
    this.flushReconnectWaiters(true);
    this.logger.info("OneBot WebSocket connected");

    ws.on("message", (raw) => {
      void this.handleRawFrame(raw.toString());
    });

    ws.on("close", () => {
      if (this.activeSocket === ws) {
        this.activeSocket = undefined;
      }
      this.logger.warn("OneBot WebSocket disconnected");
      if (this.config.mode === "forward_ws") {
        this.scheduleForwardReconnect();
      }
    });

    ws.on("error", (err) => {
      this.logger.warn("OneBot WebSocket error", { error: err.message });
    });

    void this.detectDialect();
  }

  private async detectDialect(): Promise<void> {
    try {
      const info = (await this.callAction("get_version_info", {}, 5_000)) as Record<string, unknown> | undefined;
      if (info && typeof info.app_name === "string" && info.app_name.trim()) {
        this.appName = info.app_name.trim();
        this.logger.info("OneBot implementation detected", { appName: this.appName });
      }
    } catch {
      // Optional capability probe.
    }
  }

  private waitForReconnect(timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.reconnectWaiters.indexOf(onReady);
        if (idx >= 0) this.reconnectWaiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
      const onReady = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      this.reconnectWaiters.push(onReady);
    });
  }

  private flushReconnectWaiters(ok: boolean): void {
    while (this.reconnectWaiters.length > 0) {
      const waiter = this.reconnectWaiters.shift();
      waiter?.(ok);
    }
  }

  private async handleRawFrame(raw: string): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof frame.echo === "string" && this.pendingRpc.has(frame.echo)) {
      const pending = this.pendingRpc.get(frame.echo)!;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(frame.echo);
      if (frame.status === "failed" || (typeof frame.retcode === "number" && frame.retcode !== 0)) {
        const msg = typeof frame.message === "string" && frame.message ? frame.message : `retcode=${String(frame.retcode ?? "unknown")}`;
        pending.reject(new Error(`OneBot action failed: ${msg}`));
      } else {
        pending.resolve(frame.data);
      }
      return;
    }

    if (frame.post_type === "meta_event") {
      if (frame.meta_event_type === "heartbeat") {
        this.lastHeartbeatAt = Date.now();
      }
      return;
    }

    if (frame.post_type !== "message") return;
    await this.handleMessageFrame(frame);
  }

  private async handleMessageFrame(frame: Record<string, unknown>): Promise<void> {
    const selfId = frame.self_id !== undefined ? String(frame.self_id) : undefined;
    const senderId = frame.user_id !== undefined ? String(frame.user_id) : "";
    if (!senderId || (selfId && senderId === selfId)) return;

    const messageType = frame.message_type === "group" ? "group" : "dm";
    const peerId = messageType === "group" ? String(frame.group_id ?? "") : senderId;
    if (!peerId) return;

    const messageId = frame.message_id !== undefined ? String(frame.message_id) : randomUUID();
    const parsed = parseOneBotMessage(frame.message, selfId);

    // SnowLuma reports forward nodes via res_id rather than inline content; hydrate asynchronously.
    const hydratedForwards = [...parsed.inlineForwardText];
    for (const resId of parsed.forwardIds) {
      try {
        const res = (await this.callAction("get_forward_msg", { id: resId, message_id: resId }, 8_000)) as
          | { messages?: unknown[]; message?: unknown[] }
          | undefined;
        const nodes = Array.isArray(res?.messages) ? res.messages : Array.isArray(res?.message) ? res.message : [];
        const lines = nodes
          .map((n) => {
            if (!n || typeof n !== "object") return "";
            const node = n as Record<string, unknown>;
            const sender = (node.sender && typeof node.sender === "object"
              ? (node.sender as Record<string, unknown>).nickname
              : undefined) ?? "user";
            const inner = parseOneBotMessage(node.content ?? node.message, selfId);
            return inner.text ? `${String(sender)}: ${inner.text}` : "";
          })
          .filter(Boolean);
        if (lines.length > 0) hydratedForwards.push(lines.join("\n"));
      } catch {
        // Non-fatal: continue without forward expansion.
      }
    }

    const attachments: InboundAttachment[] = [];
    for (const img of parsed.images) {
      if (!img.url) continue;
      try {
        const downloaded = await safeFetchMedia(img.url, {
          allowCidrs: this.allowCidrs,
          maxBytes: this.config.maxDownloadBytes,
        });
        if (downloaded.sniffed.kind === "image") {
          mkdirSync(this.mediaDir, { recursive: true });
          const filePath = join(this.mediaDir, `${randomUUID()}${downloaded.sniffed.ext}`);
          writeFileSync(filePath, downloaded.bytes);
          attachments.push({
            kind: "image",
            mime: downloaded.sniffed.mime,
            localPath: filePath,
            url: img.url,
          });
        }
      } catch (err) {
        this.logger.warn("OneBot image download skipped", {
          peer: hashId(peerId),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const combinedText = [parsed.text, ...hydratedForwards.map((block) => `[Forwarded]\n${block}`)]
      .filter(Boolean)
      .join("\n\n")
      .trim();

    const senderObj = frame.sender && typeof frame.sender === "object" ? (frame.sender as Record<string, unknown>) : undefined;
    const senderName =
      (typeof senderObj?.card === "string" && senderObj.card.trim()) ||
      (typeof senderObj?.nickname === "string" && senderObj.nickname.trim()) ||
      undefined;

    const event: InboundEvent = {
      platform: "onebot",
      chatType: messageType,
      peerId,
      senderId,
      ...(senderName ? { senderName } : {}),
      messageId,
      ...(parsed.replyToMessageId ? { replyToMessageId: parsed.replyToMessageId } : {}),
      text: combinedText,
      mentionedBot: parsed.mentionedBot,
      attachments,
      receivedAt: Date.now(),
    };

    this.logger.info("OneBot inbound message", {
      chatType: event.chatType,
      peer: hashId(event.peerId),
      sender: hashId(event.senderId),
      text: textMeta(event.text),
      images: event.attachments.length,
    });

    await this.messageHandler?.(event);
  }
}
