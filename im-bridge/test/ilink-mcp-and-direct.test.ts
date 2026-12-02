import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listWeixinPeers, sendWeixinDirect } from "../src/adapters/ilink/direct.ts";
import { ContextTokenStore, saveWeixinAccount } from "../src/adapters/ilink/storage.ts";
import { createWeixinMcpHandler, resolveWeixinMcpConfig } from "../src/mcp/weixin-mcp-server.ts";

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("sendWeixinDirect & WeChat MCP Server", () => {
  it("restores context_token, falls back once on -14, fails fast on persistent -2, and enforces MCP allowlist/rate-limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-wx-mcp-"));
    tempDirs.push(dir);

    let mode: "ok" | "stale_once" | "stale_forever" = "stale_once";
    const sentPayloads: Array<Record<string, unknown>> = [];

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;

      if (url.pathname === "/ilink/bot/sendmessage") {
        const msg = (body.msg ?? {}) as Record<string, unknown>;
        sentPayloads.push(msg);
        if (mode === "stale_once" && msg.context_token) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ret: -14, errmsg: "expired" }));
          return;
        }
        if (mode === "stale_forever") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ret: -2, errmsg: "prepare failed" }));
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
    const baseUrl = `http://127.0.0.1:${port}`;

    saveWeixinAccount(dir, {
      accountId: "bot@im.wechat",
      token: "tok_direct",
      baseUrl,
      userId: "wx_owner_1",
    });
    const tokenStore = new ContextTokenStore(dir);
    await tokenStore.set("bot@im.wechat", "wx_owner_1", "ctx_cached_1");

    // 1. -14 stale session evicts token and succeeds on single tokenless fallback.
    const r1 = await sendWeixinDirect({ dataDir: dir, text: "hello direct" });
    expect(r1.success).toBe(true);
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0]!.context_token).toBe("ctx_cached_1");
    expect(sentPayloads[1]!.context_token).toBeUndefined();

    const reloaded = new ContextTokenStore(dir);
    reloaded.restore("bot@im.wechat");
    expect(reloaded.get("bot@im.wechat", "wx_owner_1")).toBeUndefined();

    // 2. Persistent -2 prepare failed returns actionable error.
    mode = "stale_forever";
    const r2 = await sendWeixinDirect({ dataDir: dir, text: "hello again" });
    expect(r2.success).toBe(false);
    expect(r2.error).toContain("session not ready");

    // 3. MCP handler: initialize, tools/list, weixin_list_peers, allowlist & rate limit.
    mode = "ok";
    await tokenStore.set("bot@im.wechat", "wx_owner_1", "ctx_cached_2");
    const handler = createWeixinMcpHandler({
      dataDir: dir,
      accountId: "bot@im.wechat",
      baseUrl,
      allowedTargets: ["wx_owner_1"],
      defaultTarget: "wx_owner_1",
      maxPerMinute: 1,
      maxPerDay: 10,
    });

    const initResp = JSON.parse(
      (await handler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
        }),
      ))!,
    ) as { result: { serverInfo: { name: string } } };
    expect(initResp.result.serverInfo.name).toBe("openmausbot-weixin-mcp");

    const listResp = JSON.parse(
      (await handler(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })))!,
    ) as { result: { tools: Array<{ name: string }> } };
    expect(listResp.result.tools.map((t) => t.name)).toEqual(["weixin_list_peers", "weixin_send_message"]);

    const peersResp = JSON.parse(
      (await handler(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "weixin_list_peers", arguments: {} } })))!,
    ) as { result: { structuredContent: { activePeers: string[]; defaultTarget: string } } };
    expect(peersResp.result.structuredContent.defaultTarget).toBe("wx_owner_1");
    expect(peersResp.result.structuredContent.activePeers).toEqual(["wx_owner_1"]);

    // Unauthorized recipient is refused fail-closed.
    const deniedResp = JSON.parse(
      (await handler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "weixin_send_message", arguments: { to_user_id: "wx_stranger", text: "hi" } },
        }),
      ))!,
    ) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(deniedResp.result.isError).toBe(true);
    expect(deniedResp.result.content[0]!.text).toContain("not in the WeChat allowlist");

    // Default recipient succeeds once, then hits per-minute rate limit.
    const okResp = JSON.parse(
      (await handler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "weixin_send_message", arguments: { text: "proactive ping" } },
        }),
      ))!,
    ) as { result: { structuredContent: { success: boolean; contextTokenUsed: boolean } } };
    expect(okResp.result.structuredContent.success).toBe(true);
    expect(okResp.result.structuredContent.contextTokenUsed).toBe(true);

    const rateLimitedResp = JSON.parse(
      (await handler(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "weixin_send_message", arguments: { text: "second ping" } },
        }),
      ))!,
    ) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(rateLimitedResp.result.isError).toBe(true);
    expect(rateLimitedResp.result.content[0]!.text).toContain("rate limit");
  });

  it("serves clean JSON-RPC over stdio child process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-wx-stdio-"));
    tempDirs.push(dir);

    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "im-bridge/src/mcp/weixin-mcp-server.ts"],
      {
        cwd: process.cwd(),
        env: { ...process.env, WEIXIN_DATA_DIR: dir, IM_BRIDGE_CONFIG: join(dir, "missing.yaml") },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutLines: string[] = [];
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      stdoutLines.push(...parts.filter(Boolean));
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } },
      })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    child.stdin.end();

    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    expect(stdoutLines).toHaveLength(2);
    expect((JSON.parse(stdoutLines[0]!) as { id: number }).id).toBe(1);
    expect((JSON.parse(stdoutLines[1]!) as { result: { tools: unknown[] } }).result.tools).toHaveLength(2);
  });

  it("resolves relative bridge.dataDir against config.yaml project root regardless of process.cwd()", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-wx-cwd-"));
    tempDirs.push(root);
    const configDir = join(root, "im-bridge");
    const dataDir = join(root, ".im-bridge-data");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "config.yaml");
    writeFileSync(
      configPath,
      ['bridge:', '  dataDir: "./.im-bridge-data"', 'ilink:', '  enabled: true', '  adminUsers:', '    - "wx_owner_cwd"'].join("\n"),
      "utf8",
    );
    saveWeixinAccount(dataDir, {
      accountId: "bot_cwd@im.bot",
      token: "tok_cwd",
      baseUrl: "https://ilinkai.weixin.qq.com",
      userId: "wx_owner_cwd",
    });

    const cfg = resolveWeixinMcpConfig(["--config", configPath], {});
    expect(cfg.dataDir).toBe(dataDir);
    expect(cfg.accountId).toBe("bot_cwd@im.bot");
    expect(listWeixinPeers({ dataDir: cfg.dataDir, accountId: cfg.accountId })?.accountId).toBe("bot_cwd@im.bot");
  });
});
