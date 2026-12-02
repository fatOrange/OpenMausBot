import { Resvg } from "@resvg/resvg-js";

export interface RenderTextCardOptions {
  width?: number;
  maxImageBytes?: number;
  maxLines?: number;
}

function charUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  // CJK Unified Ideographs, Hiragana/Katakana, Hangul, Fullwidth forms
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xac00 && code <= 0xd7af)
  ) {
    return 2;
  }
  return 1;
}

function wrapLine(line: string, maxUnits: number): string[] {
  if (!line) return [""];
  const out: string[] = [];
  let current = "";
  let units = 0;

  for (const ch of line) {
    const w = charUnits(ch);
    if (units + w > maxUnits && current.length > 0) {
      out.push(current);
      current = ch;
      units = w;
    } else {
      current += ch;
      units += w;
    }
  }
  if (current) out.push(current);
  return out;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Renders long QQ replies onto an 800px white card with system CJK fonts; returns null if over maxImageBytes. */
export function renderTextCardPng(text: string, opts: RenderTextCardOptions = {}): Buffer | null {
  const width = opts.width ?? 800;
  const maxImageBytes = opts.maxImageBytes ?? 2 * 1024 * 1024;
  const maxLines = opts.maxLines ?? 160;
  const paddingX = 36;
  const paddingY = 32;
  const fontSize = 20;
  const lineHeight = 30;
  const maxUnits = Math.floor((width - paddingX * 2) / 11);

  const wrapped: string[] = [];
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    wrapped.push(...wrapLine(rawLine, maxUnits));
    if (wrapped.length >= maxLines) break;
  }
  if (wrapped.length > maxLines) {
    wrapped.length = maxLines;
    wrapped[maxLines - 1] = `${wrapped[maxLines - 1] ?? ""} …`;
  }
  if (wrapped.length === 0) return null;

  const height = paddingY * 2 + wrapped.length * lineHeight;
  const fontFamily = "PingFang SC, Hiragino Sans GB, Noto Sans CJK SC, Microsoft YaHei, WenQuanYi Micro Hei, sans-serif";

  const tspans = wrapped
    .map((line, i) => {
      const y = paddingY + fontSize + i * lineHeight;
      const content = line.length > 0 ? escapeXml(line) : " ";
      return `<text x="${paddingX}" y="${y}" font-family="${fontFamily}" font-size="${fontSize}" fill="#111827" xml:space="preserve">${content}</text>`;
    })
    .join("\n");

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#ffffff" rx="12" ry="12"/>`,
    tspans,
    `</svg>`,
  ].join("\n");

  try {
    const resvg = new Resvg(svg, {
      fitTo: { mode: "width", value: width },
      font: { loadSystemFonts: true },
    });
    const png = Buffer.from(resvg.render().asPng());
    if (png.byteLength > maxImageBytes) return null;
    return png;
  } catch {
    return null;
  }
}
