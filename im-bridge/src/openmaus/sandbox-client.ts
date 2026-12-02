import { OpenMausHttpError } from "./owner-client.ts";

export interface SandboxCallResult {
  status: "replied" | "needs_approval" | "timeout";
  threadId: string;
  reply?: string;
}

/** Confined Bot API client for untrusted sources (group chats and non-admin DMs). */
export class SandboxOpenMausClient {
  private readonly hooksBaseUrl: string;
  private readonly pollIntervalMs: number;

  constructor(opts: { hooksBaseUrl: string; pollIntervalMs?: number }) {
    this.hooksBaseUrl = opts.hooksBaseUrl.replace(/\/+$/, "");
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_500;
  }

  async sendAndWait(opts: {
    botId: string;
    apiKey: string;
    message: string;
    threadId?: string;
    timeoutMs?: number;
    waitSeconds?: number;
  }): Promise<SandboxCallResult> {
    const endpoint = `${this.hooksBaseUrl}/hooks/api/bots/${encodeURIComponent(opts.botId)}/messages`;
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const waitSeconds = opts.waitSeconds ?? 50;
    const deadline = Date.now() + timeoutMs;

    const initial = await this.postMessage(endpoint, opts.apiKey, {
      message: opts.message,
      ...(opts.threadId ? { thread: opts.threadId } : {}),
      wait: waitSeconds,
    });

    if (initial.kind === "reply") {
      return { status: "replied", threadId: initial.thread, reply: initial.reply };
    }
    if (initial.kind === "needs_approval") {
      return { status: "needs_approval", threadId: initial.thread };
    }

    const threadId = initial.thread;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const polled = await this.pollThread(endpoint, opts.apiKey, threadId);
      if (polled.kind === "reply") {
        return { status: "replied", threadId: polled.thread, reply: polled.reply };
      }
      if (polled.kind === "needs_approval") {
        return { status: "needs_approval", threadId: polled.thread };
      }
    }
    return { status: "timeout", threadId };
  }

  private async postMessage(
    endpoint: string,
    apiKey: string,
    body: { message: string; thread?: string; wait: number },
  ): Promise<
    | { kind: "reply"; thread: string; reply: string }
    | { kind: "working"; thread: string }
    | { kind: "needs_approval"; thread: string }
  > {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout((body.wait + 15) * 1000),
    });
    return this.parseAnswer(res);
  }

  private async pollThread(
    endpoint: string,
    apiKey: string,
    threadId: string,
  ): Promise<
    | { kind: "reply"; thread: string; reply: string }
    | { kind: "working"; thread: string }
    | { kind: "needs_approval"; thread: string }
  > {
    const res = await fetch(`${endpoint}?thread=${encodeURIComponent(threadId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    return this.parseAnswer(res);
  }

  private async parseAnswer(
    res: Response,
  ): Promise<
    | { kind: "reply"; thread: string; reply: string }
    | { kind: "working"; thread: string }
    | { kind: "needs_approval"; thread: string }
  > {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 200 && typeof data.reply === "string" && typeof data.thread === "string") {
      return { kind: "reply", thread: data.thread, reply: data.reply };
    }
    if (res.status === 202 && typeof data.thread === "string") {
      if (data.status === "needs_approval") {
        return { kind: "needs_approval", thread: data.thread };
      }
      return { kind: "working", thread: data.thread };
    }
    const errMsg = typeof data.error === "string" ? data.error : res.statusText;
    throw new OpenMausHttpError(res.status, `Bot API error (${res.status}): ${errMsg}`);
  }
}
