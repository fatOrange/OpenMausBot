import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ILinkAdapter } from "../src/adapters/ilink/adapter.ts";
import { aes128EcbEncrypt } from "../src/adapters/ilink/crypto.ts";
import { loadSyncBuf } from "../src/adapters/ilink/storage.ts";
import { parseBridgeConfig } from "../src/core/config.ts";
import type { InboundEvent } from "../src/core/types.ts";

const servers: Server[] = [];
const adapters: ILinkAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (adapters.length > 0) {
    await adapters.pop()!.stop();
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ILinkAdapter", () => {
  it("polls getupdates, decrypts AES-128-ECB images, deduplicates, caches typing_ticket, and handles context_token fallbacks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-ilink-adapter-"));
    tempDirs.push(dir);

    const aesKey = Buffer.from("0123456789abcdef", "utf8");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const encryptedPng = aes128EcbEncrypt(pngBytes, aesKey);

    let pollBatchSent = false;
    const sendCalls: Array<Record<string, unknown>> = [];
    const typingCalls: Array<Record<string, unknown>> = [];
    let sendMode: "ok" | "stale_once" | "stale_forever" | "rate_limit" = "stale_once";

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/c2c/download") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(encryptedPng);
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;

      if (url.pathname === "/ilink/bot/getupdates") {
        if (!pollBatchSent) {
          pollBatchSent = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ret: 0,
              get_updates_buf: "buf_v2",
              msgs: [
                {
                  message_id: "wx-msg-1",
                  from_user_id: "wx_user_1",
                  context_token: "ctx_abc",
                  item_list: [
                    { type: 1, text_item: { text: "hello ilink" } },
                    {
                      type: 2,
                      image_item: {
                        aeskey: aesKey.toString("hex"),
                        media: { encrypt_query_param: "enc_png_1" },
                      },
                    },
                  ],
                },
                // Duplicate content under a different message_id should be dropped.
                {
                  message_id: "wx-msg-dup",
                  from_user_id: "wx_user_1",
                  context_token: "ctx_abc",
                  item_list: [{ type: 1, text_item: { text: "hello ilink" } }],
                },
              ],
            }),
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "buf_v2" }));
        return;
      }

      if (url.pathname === "/ilink/bot/getconfig") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: 0, typing_ticket: "ticket_xyz" }));
        return;
      }

      if (url.pathname === "/ilink/bot/sendtyping") {
        typingCalls.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      if (url.pathname === "/ilink/bot/sendmessage") {
        const msg = (body.msg ?? {}) as Record<string, unknown>;
        sendCalls.push(msg);

        if (sendMode === "stale_once") {
          if (msg.context_token) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ret: -14, errmsg: "session expired" }));
            return;
          }
          sendMode = "ok";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ret: 0 }));
          return;
        }
        if (sendMode === "stale_forever") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ret: -2, errmsg: "prepare failed" }));
          return;
        }
        if (sendMode === "rate_limit") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ret: -2, errmsg: "freq limit" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }

      res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const cfg = parseBridgeConfig({
      openmaus: { defaultBot: "Scout" },
      bridge: { dataDir: dir },
      onebot: { enabled: false },
      ilink: {
        enabled: true,
        accountId: "bot_ilink_1",
        token: "tok_ilink_1",
        baseUrl: `http://127.0.0.1:${port}`,
        cdnBaseUrl: `http://127.0.0.1:${port}/c2c`,
        typingEnabled: true,
      },
    });

    const adapter = new ILinkAdapter(cfg.ilink, {
      dataDir: dir,
      longPollTimeoutMs: 2_000,
      sendChunkRetries: 1,
      sendChunkRetryDelayMs: 20,
      circuitBreakerThreshold: 2,
    });
    adapters.push(adapter);

    const events: InboundEvent[] = [];
    adapter.onMessage((ev) => {
      events.push(ev);
    });
    await adapter.start();

    const deadline = Date.now() + 5_000;
    while (events.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(events).toHaveLength(1);
    expect(events[0]!.text).toBe("hello ilink");
    expect(events[0]!.attachments).toHaveLength(1);
    expect(events[0]!.attachments[0]!.mime).toBe("image/png");
    expect(readFileSync(events[0]!.attachments[0]!.localPath!).equals(pngBytes)).toBe(true);

    // Wait briefly for sync_buf persistence.
    await new Promise((r) => setTimeout(r, 60));
    expect(loadSyncBuf(dir, "bot_ilink_1")).toBe("buf_v2");

    // Typing ticket should work.
    await adapter.sendTyping("dm", "wx_user_1");
    expect(typingCalls.length).toBeGreaterThanOrEqual(1);
    expect(typingCalls[0]!.typing_ticket).toBe("ticket_xyz");

    // Send echoes context_token, hits -14, clears token and retries once without context_token.
    const r1 = await adapter.send({ chatType: "dm", peerId: "wx_user_1", text: "reply 1" });
    expect(r1.success).toBe(true);
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[0]!.context_token).toBe("ctx_abc");
    expect(sendCalls[1]!.context_token).toBeUndefined();

    // Persistent stale -2 fails fast without infinite retry.
    sendMode = "stale_forever";
    const r2 = await adapter.send({ chatType: "dm", peerId: "wx_user_1", text: "reply 2" });
    expect(r2.success).toBe(false);
    expect(r2.error).toContain("session not ready");

    // Real rate limit (-2) triggers circuit breaker on 2nd failure.
    sendMode = "rate_limit";
    const r3 = await adapter.send({ chatType: "dm", peerId: "wx_user_1", text: "reply 3" });
    expect(r3.success).toBe(false);
    expect(r3.error).toContain("circuit");
  });
});
