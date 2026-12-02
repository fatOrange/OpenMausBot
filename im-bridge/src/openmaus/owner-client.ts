import { randomUUID } from "node:crypto";

export interface OpenMausBotSummary {
  id: string;
  name: string;
  threadId?: string;
}

export interface OpenMausTurnResult {
  reply: string;
  needsInput: boolean;
  cardType?: string;
}

export class OpenMausHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const FINAL_JOB_STATES = new Set(["needs-input", "completed", "failed", "stalled", "idle"]);

/** Authenticated client for OpenMausBot's paired chat API (Owner DM channel only). */
export class OwnerOpenMausClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly requestTimeoutMs: number;

  constructor(opts: { baseUrl: string; token?: string; requestTimeoutMs?: number }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token?.trim() || undefined;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  async health(): Promise<{ app: string }> {
    const data = await this.fetchJson("/api/health");
    if (data?.app !== "openmausbot") {
      throw new Error(`Endpoint ${this.baseUrl} is not an OpenMausBot server.`);
    }
    return { app: "openmausbot" };
  }

  async listBots(): Promise<OpenMausBotSummary[]> {
    const data = await this.fetchJson("/api/bots?messages=0");
    const list = (Array.isArray(data?.bots) ? data.bots : []) as unknown[];
    return list
      .filter((b: unknown): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
      .map((b: Record<string, unknown>) => ({
        id: String(b.id ?? ""),
        name: String(b.name ?? ""),
        ...(typeof b.threadId === "string" ? { threadId: b.threadId } : {}),
      }))
      .filter((b: OpenMausBotSummary) => b.id.length > 0);
  }

  async resolveBot(idOrName: string): Promise<OpenMausBotSummary | null> {
    const target = idOrName.trim();
    if (!target) return null;
    const bots = await this.listBots();
    const byId = bots.find((b) => b.id === target);
    if (byId) return byId;
    const lower = target.toLowerCase();
    return bots.find((b) => b.name.toLowerCase() === lower) ?? null;
  }

  async createThread(botId: string, title?: string): Promise<string> {
    const body = title ? { title, select: false } : { select: false };
    const data = await this.fetchJson(`/api/bots/${encodeURIComponent(botId)}/tasks`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const threadId = data?.task?.threadId;
    if (typeof threadId !== "string" || !threadId) {
      throw new Error("OpenMausBot did not return task.threadId when creating a thread.");
    }
    return threadId;
  }

  async uploadImage(bytes: Buffer, mime: string, uploadId = randomUUID()): Promise<string> {
    const headers = this.buildHeaders(mime);
    const res = await fetch(`${this.baseUrl}/api/attachments?uploadId=${encodeURIComponent(uploadId)}`, {
      method: "POST",
      headers,
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new OpenMausHttpError(res.status, `Attachment upload failed (${res.status}): ${errText || res.statusText}`);
    }
    const data = (await res.json()) as { path?: unknown };
    if (typeof data?.path !== "string" || !data.path) {
      throw new Error("Attachment upload response did not include path.");
    }
    return data.path;
  }

  async sendMessage(
    botId: string,
    threadId: string,
    text: string,
    imagePaths: readonly string[] = [],
    sendId = `omb_${randomUUID().replace(/-/g, "")}`,
  ): Promise<{ messageId?: string; queued?: boolean }> {
    const attachmentLines = imagePaths.map((p) => `<attached-image path="${p}" />`);
    const combinedText = [...attachmentLines, text.trim()].filter(Boolean).join("\n");
    const data = await this.fetchJson(`/api/bots/${encodeURIComponent(botId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: combinedText, threadId, sendId }),
    });
    return {
      ...(typeof data?.message?.id === "string" ? { messageId: data.message.id } : {}),
      ...(data?.queued === true ? { queued: true } : {}),
    };
  }

  async waitForTurn(
    threadId: string,
    opts: { timeoutMs: number; signal?: AbortSignal; onProgress?: (state: string) => void },
  ): Promise<{ state: string; timedOut: boolean }> {
    const deadline = Date.now() + opts.timeoutMs;
    const holdMs = Math.max(500, Math.min(20_000, this.requestTimeoutMs - 5_000));
    let since: number | undefined;
    let version: string | undefined;
    let initialVersion: string | undefined;

    for (;;) {
      const remaining = deadline - Date.now();
      const wait = version === undefined ? 0 : Math.max(0, Math.min(holdMs, remaining));
      const params = new URLSearchParams({ scope: "turn" });
      if (since !== undefined) params.set("since", String(since));
      if (wait > 0) params.set("wait", String(wait));
      if (version !== undefined) params.set("version", version);

      const job = (await this.fetchJson(
        `/api/threads/${encodeURIComponent(threadId)}/job?${params.toString()}`,
        opts.signal ? { signal: opts.signal } : {},
      )) as Record<string, unknown>;

      if (typeof job.since === "number") since = job.since;
      const nextVersion = typeof job.version === "string" ? job.version : String(job.version ?? "");
      const state = typeof job.state === "string" ? job.state : "unknown";
      if (initialVersion === undefined) initialVersion = nextVersion;
      if (nextVersion !== version) {
        opts.onProgress?.(state);
      }
      version = nextVersion;

      if (FINAL_JOB_STATES.has(state) && (version !== initialVersion || state !== "idle")) {
        return { state, timedOut: false };
      }
      if (Date.now() >= deadline) {
        return { state, timedOut: true };
      }
    }
  }

  async readLatestTurnResult(threadId: string, afterMessageId?: string): Promise<OpenMausTurnResult> {
    const page = (await this.fetchJson(
      `/api/threads/${encodeURIComponent(threadId)}/messages?limit=30`,
    )) as { messages?: unknown[] };
    const messages = Array.isArray(page.messages)
      ? page.messages.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
      : [];

    let startIndex = -1;
    if (afterMessageId) {
      startIndex = messages.findIndex((m) => m.id === afterMessageId);
    }
    if (startIndex < 0) {
      startIndex = messages.findLastIndex((m) => m.role === "user");
    }

    const tail = startIndex >= 0 ? messages.slice(startIndex + 1) : messages;
    const replyParts: string[] = [];
    let needsInput = false;
    let cardType: string | undefined;

    for (const msg of tail) {
      if (msg.role === "user") break;
      if (msg.role === "bot" && msg.kind === "text" && typeof msg.text === "string" && msg.text.trim()) {
        replyParts.push(msg.text.trim());
      }
      const card = msg.card as Record<string, unknown> | undefined;
      if (card && card.requestId !== undefined && !card.answered && !card.dismissed) {
        needsInput = true;
        if (typeof card.kind === "string") cardType = card.kind;
      }
    }

    return {
      reply: replyParts.join("\n\n"),
      needsInput,
      ...(cardType ? { cardType } : {}),
    };
  }

  async interrupt(botId: string, threadId: string): Promise<boolean> {
    const res = await this.fetchJson(`/api/bots/${encodeURIComponent(botId)}/interrupt`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    });
    return res?.ok === true;
  }

  private buildHeaders(contentType = "application/json"): Headers {
    const headers = new Headers();
    headers.set("Content-Type", contentType);
    headers.set("Origin", this.baseUrl);
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    return headers;
  }

  private async fetchJson(path: string, options: RequestInit = {}): Promise<any> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers = this.buildHeaders();
    const res = await fetch(`${this.baseUrl}${path}`, { ...options, headers, signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new OpenMausHttpError(res.status, `OpenMausBot API error (${res.status}): ${errText || res.statusText}`);
    }
    return res.json();
  }
}
