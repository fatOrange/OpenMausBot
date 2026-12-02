const BOUNDARY_TAG_RE = /<\/?user_message>/gi;

/** Strips Markdown syntax for QQ plain text while preserving underscores inside identifiers (e.g. foo_bar_baz). */
export function stripMarkdownForQQ(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^```([^\n`]*)\s*$/);
    if (fenceMatch) {
      inFence = !inFence;
      if (inFence && fenceMatch[1]?.trim()) {
        out.push(`[${fenceMatch[1].trim()}]`);
      }
      continue;
    }

    if (inFence) {
      out.push(rawLine);
      continue;
    }

    let line = rawLine;
    line = line.replace(/^#{1,6}\s+/, "");
    line = line.replace(/^>\s?/, "");
    line = line.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, url: string) => (alt ? `${alt}: ${url}` : url));
    line = line.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
    line = line.replace(/`([^`]+)`/g, "$1");
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    line = line.replace(/\*([^*\n]+)\*/g, "$1");
    line = line.replace(/~~([^~]+)~~/g, "$1");
    line = line.replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, "$1$2");
    line = line.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
    out.push(line);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Wraps untrusted inbound text in prompt-injection boundary tags. */
export function wrapUntrustedInbound(text: string): string {
  const sanitized = text.replace(BOUNDARY_TAG_RE, "");
  return `<user_message>\n${sanitized}\n</user_message>`;
}

/** Removes any <user_message> boundary tags echoed back by a model. */
export function stripEchoedBoundaries(text: string): string {
  return text.replace(BOUNDARY_TAG_RE, "").trim();
}
