# OpenMausBot IM Bridge (QQ OneBot 11 + WeChat iLink)

Standalone TypeScript bridge connecting **QQ (via SnowLuma, NapCat, Lagrange, or LLOneBot)** and **WeChat (via Tencent iLink Bot API)** to **OpenMausBot** using a Hermes-inspired architecture.

## Quick Start

1. Copy the example config:
   ```sh
   cp im-bridge/config.example.yaml im-bridge/config.yaml
   ```
2. Pair a chat-scoped token file for Owner DMs (note: **do not** pass `--` with `pnpm`):
   - Generate a pairing code on the server (or in OpenMausBot **Settings → Devices**):
     ```sh
     pnpm pair --client
     ```
   - Exchange the code for a token file:
     ```sh
     pnpm omb connect http://127.0.0.1:8799 --code <CODE> --out ~/.openmausbot-bridge-token
     ```
     *(If running against a local `openmausbot serve`, you can omit `--code`.)*
   - Set `openmaus.tokenFile: "~/.openmausbot-bridge-token"` in `im-bridge/config.yaml` (or `OPENMAUSBOT_TOKEN_FILE`).
3. Enable **Bot API** in OpenMausBot Bot Settings for any bot you want to expose in QQ groups, and put its `bak_...` key under `openmaus.botApiKeys` in `im-bridge/config.yaml`.
4. Start the bridge:
   ```sh
   pnpm im-bridge --config im-bridge/config.yaml
   ```
5. Point SnowLuma or NapCat's **Reverse WebSocket** to `ws://127.0.0.1:8643/onebot/v11/ws` with the matching `accessToken`.

## WeChat (iLink) Setup

1. Run the interactive QR login wizard (saves credentials under `bridge.dataDir/weixin/accounts/` with `0600` permissions):
   ```sh
   pnpm im-bridge:weixin-login --config im-bridge/config.yaml
   ```
2. Paste the printed `ilink:` block into `im-bridge/config.yaml` (`enabled: true`, `accountId`, and your `ilink_user_id` under `adminUsers`).
3. Start or restart `pnpm im-bridge --config im-bridge/config.yaml`. No public IP or port forwarding is required because iLink uses outbound HTTPS long-polling.

### Proactive WeChat Sending (CLI & Opt-in MCP Server)

Like Hermes, proactive WeChat sending restores saved credentials and `context_token`s from `bridge.dataDir/weixin/accounts/` and falls back once without `context_token` if the session expired:

- **CLI one-shot send**:
  ```sh
  pnpm im-bridge:weixin-send --config im-bridge/config.yaml "任务已完成"
  ```
- **Opt-in MCP Server for OpenMausBot** (**Plugins → MCP servers → Add server**):
  ```json
  {
    "mcpServers": {
      "weixin": {
        "command": "node",
        "args": [
          "--experimental-strip-types",
          "/path/to/OpenMausBot/im-bridge/src/mcp/weixin-mcp-server.ts",
          "--config",
          "/path/to/OpenMausBot/im-bridge/config.yaml"
        ]
      }
    }
  }
  ```
  It exposes `weixin_list_peers` and `weixin_send_message` (fail-closed to `ilink.adminUsers` / `ilink.allowFrom` + saved owner `userId`, with minute/day rate limits).

## Cross-Network Deployment

- **Same machine / VPS**: keep `host: "127.0.0.1"` (no public ports exposed).
- **Split networks (e.g. home residential IP for QQ + remote OpenMausBot)**: join both machines to **Tailscale** and bind `im-bridge` to the Tailscale IP (`100.x.y.z`) with a strong `accessToken`, or expose `wss://` via **Cloudflare Tunnel**.

## Control Commands

Control commands bypass message debouncing and active queues:
- `/new` — start a fresh OpenMausBot thread
- `/stop` — interrupt the active turn (Owner DMs only)
- `/bot <nameOrId>` — switch the bound bot (Owner DMs only)
- `/status` — show bound bot, trust level, and thread status
