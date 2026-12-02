import { describe, expect, it } from "vitest";
import { flattenCardSegment, parseCqCodeString, parseOneBotMessage } from "../src/adapters/onebot/segments.ts";

describe("OneBot segments", () => {
  it("parses segment arrays with @bot, reply, and images", () => {
    const parsed = parseOneBotMessage(
      [
        { type: "reply", data: { id: "1001" } },
        { type: "at", data: { qq: "999999" } },
        { type: "text", data: { text: " check this" } },
        { type: "image", data: { url: "https://example.com/a.png" } },
      ],
      "999999",
    );
    expect(parsed.mentionedBot).toBe(true);
    expect(parsed.replyToMessageId).toBe("1001");
    expect(parsed.text).toBe("check this");
    expect(parsed.images).toEqual([{ url: "https://example.com/a.png", file: undefined }]);
  });

  it("parses CQ-code fallback strings and unescapes entities", () => {
    const segs = parseCqCodeString("[CQ:at,qq=12345] hello &#91;world&#93; &amp; [CQ:face,id=14]");
    expect(segs).toEqual([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " hello [world] & " } },
      { type: "face", data: { id: "14" } },
    ]);
  });

  it("flattens json and xml QQ cards", () => {
    const jsonCard = flattenCardSegment(
      "json",
      JSON.stringify({
        prompt: "[Share]",
        meta: { news: { title: "OpenMausBot", desc: "Local-first agents", jumpUrl: "https://openmausbot.com" } },
      }),
    );
    expect(jsonCard).toContain("OpenMausBot");
    expect(jsonCard).toContain("https://openmausbot.com");

    const xmlCard = flattenCardSegment("xml", "<msg><title>Alert</title><summary>Check log</summary></msg>");
    expect(xmlCard).toBe("[QQ XML Card] Alert | Check log");
  });

  it("extracts inline forward content and SnowLuma res_id", () => {
    const inline = parseOneBotMessage([
      {
        type: "forward",
        data: {
          content: [{ sender: { nickname: "Alice" }, message: [{ type: "text", data: { text: "hi" } }] }],
        },
      },
    ]);
    expect(inline.inlineForwardText).toEqual(["Alice: hi"]);

    const resOnly = parseOneBotMessage([{ type: "forward", data: { res_id: "fwd_123" } }]);
    expect(resOnly.forwardIds).toEqual(["fwd_123"]);
  });
});
