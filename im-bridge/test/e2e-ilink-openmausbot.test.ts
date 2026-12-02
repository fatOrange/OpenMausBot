import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";
import { ILinkAdapter } from "../src/adapters/ilink/adapter.ts";
import { parseBridgeConfig } from "../src/core/config.ts";
import { BridgeRouter } from "../src/core/router.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { OwnerOpenMausClient } from "../src/openmaus/owner-client.ts";
import { SandboxOpenMausClient } from "../src/openmaus/sandbox-client.ts";

let fixture: VerificationServer | undefined;
let ilinkServer: Server | undefined;
let adapter: ILinkAdapter | undefined;
let router: BridgeRouter | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  router?.stop();
  router = undefined;
  await adapter?.stop();
  adapter = undefined;
  if (ilinkServer) {
    const s = ilinkServer;
    ilinkServer = undefined;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  await fixture?.close();
  fixture = undefined;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

it("routes Owner WeChat DMs through paired chat API and non-admin WeChat DMs through Bot API sandbox", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" });
  const { url } = fixture.info;
  const port = Number(new URL(url).port);
  const hooksUrl = `http://127.0.0.1:${port + 1}`;

  const created = (await runControlOmb(["new-bot", "--name", "Scout", "--url", url])) as { bot: { id: string; name: string } };
  const botId = created.bot.id;

  const apiOnRes = await fetch(`${url}/api/bots/${botId}/bot-api`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ enabled: true }),
  });
  expect(apiOnRes.status).toBe(200);
  const apiOn = (await apiOnRes.json()) as { key: string };

  const inboundQueue: Array<Record<string, unknown>> = [
    // 1. Unauthorized DM -> dropped
    {
      message_id: "wx-unauth",
      from_user_id: "wx_stranger",
      context_token: "ctx_stranger",
      item_list: [{ type: 1, text_item: { text: "hi" } }],
    },
    // 2. Owner DM -> Owner paired chat API
    {
      message_id: "wx-owner-1",
      from_user_id: "wx_owner",
      context_token: "ctx_owner_1",
      item_list: [{ type: 1, text_item: { text: "hello from wechat owner" } }],
    },
  ];
  const sentToWechat: Array<Record<string, unknown>> = [];

  ilinkServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;

    if (reqUrl.pathname === "/ilink/bot/getupdates") {
      if (inboundQueue.length > 0) {
        const batch = inboundQueue.splice(0, inboundQueue.length);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: 0, msgs: batch, get_updates_buf: "b1" }));
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "b1" }));
      return;
    }

    if (reqUrl.pathname === "/ilink/bot/getconfig") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ret: 0, typing_ticket: "tk_1" }));
      return;
    }

    if (reqUrl.pathname === "/ilink/bot/sendtyping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ret: 0 }));
      return;
    }

    if (reqUrl.pathname === "/ilink/bot/sendmessage") {
      sentToWechat.push((body.msg ?? {}) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ret: 0 }));
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => ilinkServer!.listen(0, "127.0.0.1", resolve));
  const ilinkPort = (ilinkServer.address() as { port: number }).port;

  tempDir = mkdtempSync(join(tmpdir(), "omb-ilink-e2e-"));
  const cfg = parseBridgeConfig({
    openmaus: {
      baseUrl: url,
      hooksBaseUrl: hooksUrl,
      defaultBot: "Scout",
      botApiKeys: { [botId]: apiOn.key },
      turnTimeoutMs: 30_000,
    },
    bridge: {
      dataDir: tempDir,
      debounceMs: 0,
      workingNoticeMs: 0,
    },
    onebot: { enabled: false },
    ilink: {
      enabled: true,
      accountId: "bot_wx_1",
      token: "tok_wx_1",
      baseUrl: `http://127.0.0.1:${ilinkPort}`,
      cdnBaseUrl: `http://127.0.0.1:${ilinkPort}/c2c`,
      dmPolicy: "allowlist",
      adminUsers: ["wx_owner"],
      allowFrom: ["wx_guest"],
    },
  });

  const sessions = new SessionStore(tempDir);
  const ownerClient = new OwnerOpenMausClient({ baseUrl: url });
  const sandboxClient = new SandboxOpenMausClient({ hooksBaseUrl: hooksUrl, pollIntervalMs: 250 });
  adapter = new ILinkAdapter(cfg.ilink, { dataDir: tempDir, longPollTimeoutMs: 2_000 });
  router = new BridgeRouter({ config: cfg, adapters: [adapter], sessions, ownerClient, sandboxClient });
  router.attach();
  await adapter.start();

  const waitForSent = async (count: number) => {
    const deadline = Date.now() + 20_000;
    while (sentToWechat.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(sentToWechat.length).toBeGreaterThanOrEqual(count);
  };

  // Wait for Owner DM reply (with echoed context_token).
  await waitForSent(1);
  expect(sentToWechat[0]!.to_user_id).toBe("wx_owner");
  expect(sentToWechat[0]!.context_token).toBe("ctx_owner_1");
  const ownerReply = ((sentToWechat[0]!.item_list as Array<{ text_item?: { text?: string } }>)[0]?.text_item?.text) ?? "";
  expect(ownerReply).toContain("hello from fake claude");
  expect(sessions.get("ilink:dm:wx_owner")?.trustLevel).toBe("owner");

  // Push /status and non-admin allowlisted DM (sandboxed via Bot API).
  inboundQueue.push(
    {
      message_id: "wx-owner-status",
      from_user_id: "wx_owner",
      context_token: "ctx_owner_2",
      item_list: [{ type: 1, text_item: { text: "/status" } }],
    },
    {
      message_id: "wx-guest-1",
      from_user_id: "wx_guest",
      context_token: "ctx_guest_1",
      item_list: [{ type: 1, text_item: { text: "hello guest" } }],
    },
  );

  await waitForSent(3);
  const statusMsg = sentToWechat.find((m) => m.to_user_id === "wx_owner" && m.context_token === "ctx_owner_2");
  const statusItems = (statusMsg?.item_list ?? []) as Array<{ text_item?: { text?: string } }>;
  expect(statusItems[0]?.text_item?.text ?? "").toContain("Trust: owner");

  const guestMsg = sentToWechat.find((m) => m.to_user_id === "wx_guest");
  expect(guestMsg?.context_token).toBe("ctx_guest_1");
  const guestItems = (guestMsg?.item_list ?? []) as Array<{ text_item?: { text?: string } }>;
  expect(guestItems[0]?.text_item?.text ?? "").toContain("hello from fake claude");

  const guestSession = sessions.get("ilink:dm:wx_guest");
  expect(guestSession?.trustLevel).toBe("sandbox");
  expect(guestSession?.threadId).toBeTruthy();

  const threadRes = await fetch(`${url}/api/threads/${guestSession!.threadId}/messages`);
  const threadData = (await threadRes.json()) as { messages: Array<{ role: string; via?: string }> };
  expect(threadData.messages.some((m) => m.role === "user" && m.via === "api")).toBe(true);
});
