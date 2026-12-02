import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import WebSocket from "ws";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../../scripts/control-omb.ts";
import { OneBotAdapter } from "../src/adapters/onebot/adapter.ts";
import { parseBridgeConfig } from "../src/core/config.ts";
import { BridgeRouter } from "../src/core/router.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { OwnerOpenMausClient } from "../src/openmaus/owner-client.ts";
import { SandboxOpenMausClient } from "../src/openmaus/sandbox-client.ts";

let fixture: VerificationServer | undefined;
let adapter: OneBotAdapter | undefined;
let router: BridgeRouter | undefined;
let mockQqSocket: WebSocket | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  mockQqSocket?.close();
  mockQqSocket = undefined;
  router?.stop();
  router = undefined;
  await adapter?.stop();
  adapter = undefined;
  await fixture?.close();
  fixture = undefined;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

it("routes Owner QQ DMs through paired chat API and QQ group @mentions through Bot API sandbox", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" });
  const { url } = fixture.info;
  const port = Number(new URL(url).port);
  const hooksUrl = `http://127.0.0.1:${port + 1}`;

  const created = (await runControlOmb(["new-bot", "--name", "Scout", "--url", url])) as { bot: { id: string; name: string } };
  const botId = created.bot.id;

  // Enable Bot API on Scout to obtain a real sandbox key.
  const apiOnRes = await fetch(`${url}/api/bots/${botId}/bot-api`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ enabled: true }),
  });
  expect(apiOnRes.status).toBe(200);
  const apiOn = (await apiOnRes.json()) as { key: string };
  expect(apiOn.key).toMatch(/^bak_/);

  tempDir = mkdtempSync(join(tmpdir(), "omb-im-e2e-"));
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
    onebot: {
      enabled: true,
      mode: "reverse_ws",
      host: "127.0.0.1",
      port: 0,
      path: "/onebot/v11/ws",
      accessToken: "e2e-secret",
      dmPolicy: "allowlist",
      adminUsers: ["10001"],
      groupPolicy: "allowlist",
      groupAllowFrom: ["88888"],
      requireMention: true,
      textImageThreshold: 0,
    },
  });

  const sessions = new SessionStore(tempDir);
  const ownerClient = new OwnerOpenMausClient({ baseUrl: url });
  const sandboxClient = new SandboxOpenMausClient({ hooksBaseUrl: hooksUrl, pollIntervalMs: 250 });
  adapter = new OneBotAdapter(cfg.onebot, { dataDir: tempDir });
  router = new BridgeRouter({ config: cfg, adapter, sessions, ownerClient, sandboxClient });
  router.attach();
  await adapter.start();

  const onebotPort = adapter.boundPort()!;
  const outboundCalls: Array<{ action: string; params: Record<string, unknown> }> = [];

  mockQqSocket = await new Promise<WebSocket>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${onebotPort}/onebot/v11/ws`, {
      headers: { Authorization: "Bearer e2e-secret" },
    });
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo: string };
      if (frame.action === "get_version_info") {
        ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { app_name: "NapCat.Onebot" }, echo: frame.echo }));
        return;
      }
      outboundCalls.push({ action: frame.action, params: frame.params });
      ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: String(outboundCalls.length) }, echo: frame.echo }));
    });
    ws.once("open", () => resolve(ws));
  });

  const waitForOutbound = async (expectedCount: number) => {
    const deadline = Date.now() + 20_000;
    while (outboundCalls.length < expectedCount && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(outboundCalls.length).toBeGreaterThanOrEqual(expectedCount);
  };

  // 1. Unauthorized DM is dropped fail-closed.
  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "private",
      self_id: 99999,
      user_id: 77777,
      message_id: "m-unauth",
      message: [{ type: "text", data: { text: "hi" } }],
    }),
  );
  await new Promise((r) => setTimeout(r, 150));
  expect(outboundCalls).toHaveLength(0);

  // 2. Owner DM -> routed through Owner paired API and returns fake claude reply.
  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "private",
      self_id: 99999,
      user_id: 10001,
      message_id: "m-owner-1",
      message: [{ type: "text", data: { text: "hello owner" } }],
    }),
  );
  await waitForOutbound(1);
  expect(outboundCalls[0]!.action).toBe("send_private_msg");
  const ownerReplyText = (outboundCalls[0]!.params.message as Array<{ type: string; data: { text?: string } }>)
    .find((s) => s.type === "text")?.data.text;
  expect(ownerReplyText).toContain("hello from fake claude");

  const ownerThread1 = sessions.get("onebot:dm:10001")?.threadId;
  expect(ownerThread1).toBeTruthy();

  // 3. /status & /new bypass debounce and clear thread.
  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "private",
      self_id: 99999,
      user_id: 10001,
      message_id: "m-status",
      message: [{ type: "text", data: { text: "/status" } }],
    }),
  );
  await waitForOutbound(2);
  const statusText = (outboundCalls[1]!.params.message as Array<{ type: string; data: { text?: string } }>)
    .find((s) => s.type === "text")?.data.text;
  expect(statusText).toContain("Trust: owner");

  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "private",
      self_id: 99999,
      user_id: 10001,
      message_id: "m-new",
      message: [{ type: "text", data: { text: "/new" } }],
    }),
  );
  await waitForOutbound(3);
  expect(sessions.get("onebot:dm:10001")?.threadId).toBeUndefined();

  // 4. Group message without @bot is ignored; group @bot routes through Bot API sandbox.
  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "group",
      self_id: 99999,
      group_id: 88888,
      user_id: 20002,
      message_id: "m-grp-ignored",
      message: [{ type: "text", data: { text: "random chatter" } }],
    }),
  );
  await new Promise((r) => setTimeout(r, 150));
  expect(outboundCalls).toHaveLength(3);

  mockQqSocket.send(
    JSON.stringify({
      post_type: "message",
      message_type: "group",
      self_id: 99999,
      group_id: 88888,
      user_id: 20002,
      message_id: "m-grp-1",
      message: [
        { type: "at", data: { qq: "99999" } },
        { type: "text", data: { text: " help group" } },
      ],
    }),
  );
  await waitForOutbound(4);
  expect(outboundCalls[3]!.action).toBe("send_group_msg");
  const groupReplyText = (outboundCalls[3]!.params.message as Array<{ type: string; data: { text?: string } }>)
    .find((s) => s.type === "text")?.data.text;
  expect(groupReplyText).toContain("hello from fake claude");

  // Verify the group thread in OpenMausBot store was created via Bot API (via: "api"), not Owner.
  const groupSession = sessions.get("onebot:group:88888");
  expect(groupSession?.trustLevel).toBe("sandbox");
  expect(groupSession?.threadId).toBeTruthy();
  const threadMsgsRes = await fetch(`${url}/api/threads/${groupSession!.threadId}/messages`);
  const threadMsgs = (await threadMsgsRes.json()) as { messages: Array<{ role: string; via?: string }> };
  expect(threadMsgs.messages.some((m) => m.role === "user" && m.via === "api")).toBe(true);
});
