import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { isBlockedMediaIp, parseCidr, safeFetchMedia, sniffMediaMagic } from "../src/adapters/onebot/ssrf.ts";

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("SSRF & Media Sniffing", () => {
  it("blocks private, loopback, CGNAT, and NAT64 IPs unless allowed by allowCidrs", () => {
    expect(isBlockedMediaIp("127.0.0.1")).toBe(true);
    expect(isBlockedMediaIp("10.0.0.5")).toBe(true);
    expect(isBlockedMediaIp("100.64.0.1")).toBe(true);
    expect(isBlockedMediaIp("192.168.1.10")).toBe(true);
    expect(isBlockedMediaIp("::1")).toBe(true);
    expect(isBlockedMediaIp("64:ff9b::1")).toBe(true);
    expect(isBlockedMediaIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedMediaIp("93.184.216.34")).toBe(false);

    const allow = [parseCidr("100.64.0.0/10"), parseCidr("127.0.0.0/8")];
    expect(isBlockedMediaIp("100.64.0.1", allow)).toBe(false);
    expect(isBlockedMediaIp("127.0.0.1", allow)).toBe(false);
  });

  it("blocks redirects to private IPs", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(302, { Location: "http://127.0.0.1:9999/secret.png" });
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    await expect(
      safeFetchMedia(`http://public.example.test:${port}/img.png`, {
        lookupFn: async (host) =>
          host === "public.example.test" ? [{ address: "127.0.0.1" }] : [{ address: "127.0.0.1" }],
      }),
    ).rejects.toThrow(/Blocked SSRF/);
  });

  it("sniffs PNG, JPEG, GIF, WEBP, and SILK magic bytes", () => {
    expect(sniffMediaMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))).toMatchObject({
      kind: "image",
      mime: "image/png",
      ext: ".png",
    });
    expect(sniffMediaMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toMatchObject({
      kind: "image",
      mime: "image/jpeg",
      ext: ".jpg",
    });
    expect(sniffMediaMagic(Buffer.from("GIF89a..."))).toMatchObject({
      kind: "image",
      mime: "image/gif",
      ext: ".gif",
    });
    expect(sniffMediaMagic(Buffer.from("RIFF1234WEBP"))).toMatchObject({
      kind: "image",
      mime: "image/webp",
      ext: ".webp",
    });
    expect(sniffMediaMagic(Buffer.concat([Buffer.from([0x02]), Buffer.from("#!SILK_V3")]))).toMatchObject({
      kind: "audio",
      mime: "audio/silk",
      ext: ".silk",
    });
  });
});
