export interface OneBotSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface ParsedOneBotMessage {
  text: string;
  mentionedBot: boolean;
  replyToMessageId?: string;
  images: Array<{ url?: string; file?: string }>;
  records: Array<{ url?: string; file?: string }>;
  files: Array<{ url?: string; file?: string; name?: string }>;
  forwardIds: string[];
  inlineForwardText: string[];
}

function unescapeCqValue(raw: string): string {
  return raw
    .replace(/&#44;/g, ",")
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&amp;/g, "&");
}

function unescapeCqText(raw: string): string {
  return raw
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&amp;/g, "&");
}

/** Parses a CQ-code string into OneBot 11 segment objects. */
export function parseCqCodeString(input: string): OneBotSegment[] {
  const segments: OneBotSegment[] = [];
  const cqRe = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^,\]]+=[^,\]]*)*)\]/g;
  let lastIndex = 0;

  for (const match of input.matchAll(cqRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      const plain = unescapeCqText(input.slice(lastIndex, idx));
      if (plain) segments.push({ type: "text", data: { text: plain } });
    }
    const type = match[1]!;
    const rawParams = match[2] ?? "";
    const data: Record<string, unknown> = {};
    for (const pair of rawParams.split(",")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const key = pair.slice(0, eq).trim();
      const value = unescapeCqValue(pair.slice(eq + 1));
      if (key) data[key] = value;
    }
    segments.push({ type, data });
    lastIndex = idx + match[0].length;
  }

  if (lastIndex < input.length) {
    const tail = unescapeCqText(input.slice(lastIndex));
    if (tail) segments.push({ type: "text", data: { text: tail } });
  }
  return segments;
}

/** Flattens QQ json/xml card segments into a concise readable summary. */
export function flattenCardSegment(type: "json" | "xml", rawData: string): string {
  if (type === "json") {
    try {
      const obj = JSON.parse(rawData) as Record<string, unknown>;
      const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
      const meta = (obj.meta && typeof obj.meta === "object" ? obj.meta : {}) as Record<string, unknown>;
      const firstMetaKey = Object.keys(meta)[0];
      const detail = firstMetaKey && typeof meta[firstMetaKey] === "object"
        ? (meta[firstMetaKey] as Record<string, unknown>)
        : undefined;
      const title = typeof detail?.title === "string" ? detail.title : "";
      const desc = typeof detail?.desc === "string" ? detail.desc : "";
      const jumpUrl = typeof detail?.jumpUrl === "string" ? detail.jumpUrl : typeof detail?.qqdocurl === "string" ? detail.qqdocurl : "";
      const parts = [prompt, title, desc, jumpUrl].map((v) => v.trim()).filter(Boolean);
      return parts.length > 0 ? `[QQ Card] ${parts.join(" | ")}` : "[QQ Card]";
    } catch {
      return "[QQ Card]";
    }
  }
  const titleMatch = rawData.match(/<title>([^<]+)<\/title>/i);
  const summaryMatch = rawData.match(/<summary>([^<]+)<\/summary>/i);
  const parts = [titleMatch?.[1], summaryMatch?.[1]].map((v) => v?.trim()).filter(Boolean);
  return parts.length > 0 ? `[QQ XML Card] ${parts.join(" | ")}` : "[QQ XML Card]";
}

export function normalizeOneBotSegments(rawMessage: unknown): OneBotSegment[] {
  if (Array.isArray(rawMessage)) {
    return rawMessage
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        type: String(item.type ?? ""),
        data: item.data && typeof item.data === "object" ? (item.data as Record<string, unknown>) : {},
      }))
      .filter((seg) => seg.type.length > 0);
  }
  if (typeof rawMessage === "string") {
    return parseCqCodeString(rawMessage);
  }
  return [];
}

/** Extracts normalized text, mention state, media references, and forward IDs from OneBot 11 messages. */
export function parseOneBotMessage(rawMessage: unknown, selfId?: string | number): ParsedOneBotMessage {
  const segments = normalizeOneBotSegments(rawMessage);
  const selfStr = selfId !== undefined ? String(selfId) : undefined;
  const textParts: string[] = [];
  const images: ParsedOneBotMessage["images"] = [];
  const records: ParsedOneBotMessage["records"] = [];
  const files: ParsedOneBotMessage["files"] = [];
  const forwardIds: string[] = [];
  const inlineForwardText: string[] = [];
  let mentionedBot = false;
  let replyToMessageId: string | undefined;

  for (const seg of segments) {
    switch (seg.type) {
      case "text": {
        if (typeof seg.data.text === "string") {
          textParts.push(seg.data.text);
        }
        break;
      }
      case "at": {
        const qq = seg.data.qq !== undefined ? String(seg.data.qq) : "";
        if (selfStr && qq === selfStr) {
          mentionedBot = true;
        } else if (qq && qq !== "all") {
          textParts.push(`@${qq}`);
        }
        break;
      }
      case "reply": {
        if (seg.data.id !== undefined) {
          replyToMessageId = String(seg.data.id);
        }
        break;
      }
      case "image": {
        const url = typeof seg.data.url === "string" ? seg.data.url : undefined;
        const file = typeof seg.data.file === "string" ? seg.data.file : undefined;
        if (url || file) images.push({ url, file });
        break;
      }
      case "record": {
        const url = typeof seg.data.url === "string" ? seg.data.url : undefined;
        const file = typeof seg.data.file === "string" ? seg.data.file : undefined;
        if (url || file) records.push({ url, file });
        break;
      }
      case "file": {
        const url = typeof seg.data.url === "string" ? seg.data.url : undefined;
        const file = typeof seg.data.file === "string" ? seg.data.file : undefined;
        const name = typeof seg.data.name === "string" ? seg.data.name : undefined;
        if (url || file || name) files.push({ url, file, name });
        break;
      }
      case "forward": {
        if (Array.isArray(seg.data.content)) {
          const nested = seg.data.content
            .map((node) => {
              if (!node || typeof node !== "object") return "";
              const n = node as Record<string, unknown>;
              const data = (n.data && typeof n.data === "object" ? n.data : n) as Record<string, unknown>;
              const sender = (data.sender && typeof data.sender === "object"
                ? (data.sender as Record<string, unknown>).nickname
                : undefined) ?? "user";
              const parsed = parseOneBotMessage(data.content ?? data.message, selfId);
              return parsed.text ? `${String(sender)}: ${parsed.text}` : "";
            })
            .filter(Boolean);
          if (nested.length > 0) {
            inlineForwardText.push(nested.join("\n"));
          }
        } else {
          const resId = seg.data.id ?? seg.data.res_id;
          if (resId !== undefined) forwardIds.push(String(resId));
        }
        break;
      }
      case "json":
      case "xml": {
        const raw = typeof seg.data.data === "string" ? seg.data.data : "";
        textParts.push(flattenCardSegment(seg.type, raw));
        break;
      }
      case "face": {
        if (seg.data.id !== undefined) {
          textParts.push(`[face:${String(seg.data.id)}]`);
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    text: textParts.join("").trim(),
    mentionedBot,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    images,
    records,
    files,
    forwardIds,
    inlineForwardText,
  };
}
