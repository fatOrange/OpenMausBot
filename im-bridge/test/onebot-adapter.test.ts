import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { OneBotAdapter } from "../src/adapters/onebot/adapter.ts";
import { parseBridgeConfig } from "../src/core/config.ts";
import type { InboundEvent } from "../src/core/types.ts";

const adapters: OneBotAdapter[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  while (sockets.length > 0) {
    sockets.pop()!.close();
  }
  while (adapters.length > 0) {
    await adapters.pop()!.stop();
  }
});

describe("OneBotAdapter", () => {
  it("refuses non-loopback Reverse WS bind without accessToken", () => {
    expect(() =>
      parseBridgeConfig({
        openmaus: { defaultBot: "MausBot" },
        onebot: { enabled: true, mode: "reverse_ws", host: "0.0.0.0", port: 8643 },
      }),
    ).toThrow(/non-loopback/i);
  });

  it("rejects unauthorized Reverse WS clients, handles echo RPC, reconnect buffering, SnowLuma forward hydration, and two-tier replies", async () => {
    const cfg = parseBridgeConfig({
      openmaus: { defaultBot: "MausBot" },
      onebot: {
        enabled: true,
        mode: "reverse_ws",
        host: "127.0.0.1",
        port: 0,
        path: "/onebot/v11/ws",
        accessToken: "secret-token",
        reconnectSendWaitMs: 2_000,
        textImageThreshold: 20,
      },
    });
    const adapter = new OneBotAdapter(cfg.onebot);
    adapters.push(adapter);

    const receivedEvents: InboundEvent[] = [];
    adapter.onMessage((ev) => {
      receivedEvents.push(ev);
    });
    await adapter.start();

    const port = adapter.boundPort()!;
    const wsUrl = `ws://127.0.0.1:${port}/onebot/v11/ws`;

    // Wrong token should fail handshake.
    await expect(
      new Promise<void>((resolve, reject) => {
        const bad = new WebSocket(wsUrl, { headers: { Authorization: "Bearer wrong" } });
        bad.once("open", () => {
          bad.close();
          reject(new Error("Expected 401 rejection"));
        });
        bad.once("unexpected-response", (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        bad.once("error", () => resolve());
      }),
    ).resolves.toBeUndefined();

    const sentActions: Array<{ action: string; params: Record<string, unknown>; echo: string }> = [];
    const connectClient = () =>
      new Promise<WebSocket>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { Authorization: "Bearer secret-token" } });
        sockets.push(ws);
        ws.on("message", (raw) => {
          const frame = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo: string };
          sentActions.push(frame);
          if (frame.action === "get_version_info") {
            ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { app_name: "SnowLuma" }, echo: frame.echo }));
          } else if (frame.action === "get_forward_msg") {
            ws.send(
              JSON.stringify({
                status: "ok",
                retcode: 0,
                data: { messages: [{ sender: { nickname: "Bob" }, message: [{ type: "text", data: { text: "forwarded line" } }] }] },
                echo: frame.echo,
              }),
            );
          } else {
            ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: "555" }, echo: frame.echo }));
          }
        });
        ws.once("open", () => resolve(ws));
      });

    const client = await connectClient();
    await new Promise((r) => setTimeout(r, 80));
    expect(adapter.dialect).toBe("SnowLuma");

    // Inbound SnowLuma forward message with res_id.
    client.send(
      JSON.stringify({
        post_type: "message",
        message_type: "private",
        self_id: 10000,
        user_id: 20002,
        message_id: -42,
        message: [
          { type: "text", data: { text: "look:" } },
          { type: "forward", data: { res_id: "res-1" } },
        ],
      }),
    );

    await new Promise((r) => setTimeout(r, 80));
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]!.messageId).toBe("-42");
    expect(receivedEvents[0]!.text).toContain("[Forwarded]\nBob: forwarded line");

    // Short reply -> plain text.
    await adapter.send({ chatType: "dm", peerId: "20002", text: "short ok" });
    const textCall = sentActions.find((a) => a.action === "send_private_msg");
    expect((textCall!.params.message as Array<{ type: string }>)[0]!.type).toBe("text");

    // Long reply -> rendered PNG image segment.
    await adapter.send({
      chatType: "dm",
      peerId: "20002",
      text: "This is a much longer reply exceeding twenty characters so it renders as an image.",
    });
    const imgCall = sentActions.filter((a) => a.action === "send_private_msg")[1]!;
    expect((imgCall.params.message as Array<{ type: string; data: { file: string } }>)[0]!.type).toBe("image");
    expect((imgCall.params.message as Array<{ type: string; data: { file: string } }>)[0]!.data.file).toMatch(/^base64:\/\//);

    // Reconnect buffering: close socket, start send(), reconnect within window, verify delivery.
    client.close();
    await new Promise((r) => setTimeout(r, 30));
    const bufferedSend = adapter.send({ chatType: "dm", peerId: "20002", text: "after reconnect", forceText: true });
    await connectClient();
    const res = await bufferedSend;
    expect(res.success).toBe(true);
  });
});
