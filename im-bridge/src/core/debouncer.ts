import type { InboundAttachment, InboundEvent } from "./types.ts";

export type ControlCommand =
  | { kind: "stop" }
  | { kind: "new" }
  | { kind: "status" }
  | { kind: "bot"; target: string };

/** Recognizes slash control commands that must bypass debounce and busy queues. */
export function parseControlCommand(text: string): ControlCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const [rawCmd, ...rest] = trimmed.split(/\s+/);
  const cmd = rawCmd?.toLowerCase();
  if (cmd === "/stop") return { kind: "stop" };
  if (cmd === "/new") return { kind: "new" };
  if (cmd === "/status") return { kind: "status" };
  if (cmd === "/bot") {
    const target = rest.join(" ").trim();
    if (!target) return null;
    return { kind: "bot", target };
  }
  return null;
}

export interface DebouncedBatch {
  sessionKey: string;
  latestEvent: InboundEvent;
  combinedText: string;
  attachments: InboundAttachment[];
}

interface PendingBuffer {
  events: InboundEvent[];
  timer: ReturnType<typeof setTimeout>;
}

/** Coalesces rapid consecutive normal messages per session key before dispatching to OpenMausBot. */
export class SessionDebouncer {
  private readonly debounceMs: number;
  private readonly onFlush: (batch: DebouncedBatch) => Promise<void> | void;
  private readonly buffers = new Map<string, PendingBuffer>();

  constructor(debounceMs: number, onFlush: (batch: DebouncedBatch) => Promise<void> | void) {
    this.debounceMs = debounceMs;
    this.onFlush = onFlush;
  }

  enqueue(sessionKey: string, event: InboundEvent): void {
    if (this.debounceMs <= 0) {
      void this.onFlush({
        sessionKey,
        latestEvent: event,
        combinedText: event.text,
        attachments: [...event.attachments],
      });
      return;
    }

    const existing = this.buffers.get(sessionKey);
    if (existing) {
      clearTimeout(existing.timer);
      existing.events.push(event);
    } else {
      this.buffers.set(sessionKey, {
        events: [event],
        timer: setTimeout(() => {}, 0),
      });
    }

    const entry = this.buffers.get(sessionKey)!;
    entry.timer = setTimeout(() => {
      this.buffers.delete(sessionKey);
      const latestEvent = entry.events[entry.events.length - 1]!;
      const combinedText = entry.events
        .map((item) => item.text.trim())
        .filter(Boolean)
        .join("\n");
      const attachments = entry.events.flatMap((item) => item.attachments);
      void this.onFlush({ sessionKey, latestEvent, combinedText, attachments });
    }, this.debounceMs);
  }

  cancel(sessionKey: string): void {
    const existing = this.buffers.get(sessionKey);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.buffers.delete(sessionKey);
  }

  clearAll(): void {
    for (const entry of this.buffers.values()) {
      clearTimeout(entry.timer);
    }
    this.buffers.clear();
  }
}
