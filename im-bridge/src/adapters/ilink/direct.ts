import { randomUUID } from "node:crypto";
import { stripEchoedBoundaries } from "../../core/formatter.ts";
import {
  EP_SEND_MESSAGE,
  ILINK_BASE_URL,
  ilinkPost,
  isSessionExpired,
  isStaleSessionRet,
  MSG_STATE_FINISH,
  MSG_TYPE_BOT,
  splitWeixinText,
} from "./protocol.ts";
import {
  ContextTokenStore,
  findLatestWeixinAccount,
  loadWeixinAccount,
  type WeixinAccountCredentials,
} from "./storage.ts";

export interface WeixinPeerSummary {
  accountId: string;
  baseUrl: string;
  ownerUserId?: string;
  activePeers: string[];
}

export interface SendWeixinDirectOptions {
  dataDir: string;
  accountId?: string;
  token?: string;
  baseUrl?: string;
  toUserId?: string;
  text: string;
  maxChunkChars?: number;
  sendChunkDelayMs?: number;
  apiTimeoutMs?: number;
}

export interface SendWeixinDirectResult {
  success: boolean;
  accountId?: string;
  toUserId?: string;
  chunksSent?: number;
  messageId?: string;
  contextTokenUsed?: boolean;
  error?: string;
}

function resolveSavedAccount(dataDir: string, accountId?: string): WeixinAccountCredentials | null {
  return accountId ? loadWeixinAccount(dataDir, accountId) : findLatestWeixinAccount(dataDir);
}

/** Lists the configured WeChat iLink account and peers that have a cached context_token on disk. */
export function listWeixinPeers(opts: { dataDir: string; accountId?: string }): WeixinPeerSummary | null {
  const saved = resolveSavedAccount(opts.dataDir, opts.accountId);
  if (!saved) return null;
  const store = new ContextTokenStore(opts.dataDir);
  store.restore(saved.accountId);
  return {
    accountId: saved.accountId,
    baseUrl: saved.baseUrl,
    ...(saved.userId ? { ownerUserId: saved.userId } : {}),
    activePeers: store.listPeers(saved.accountId),
  };
}

/** One-shot WeChat sender for MCP/CLI/cron: restores credentials & context_token from disk with tokenless fallback. */
export async function sendWeixinDirect(opts: SendWeixinDirectOptions): Promise<SendWeixinDirectResult> {
  const saved = resolveSavedAccount(opts.dataDir, opts.accountId);
  const accountId = opts.accountId?.trim() || saved?.accountId || "";
  const token = opts.token?.trim() || saved?.token || "";
  const baseUrl = (opts.baseUrl?.trim() || saved?.baseUrl || ILINK_BASE_URL).replace(/\/+$/, "");
  const toUserId = opts.toUserId?.trim() || saved?.userId || "";

  if (!accountId || !token) {
    return {
      success: false,
      error: "WeChat iLink credentials missing. Run `pnpm im-bridge:weixin-login` first.",
    };
  }
  if (!toUserId) {
    return {
      success: false,
      error: "Missing recipient toUserId (and no owner userId found in saved account).",
    };
  }

  const cleaned = stripEchoedBoundaries(opts.text);
  const chunks = splitWeixinText(cleaned, opts.maxChunkChars ?? 2_000);
  if (chunks.length === 0) {
    return { success: false, error: "Message text is empty." };
  }

  const tokenStore = new ContextTokenStore(opts.dataDir);
  tokenStore.restore(accountId);
  const apiTimeoutMs = opts.apiTimeoutMs ?? 15_000;
  const delayMs = opts.sendChunkDelayMs ?? 300;

  let lastClientId: string | undefined;
  let usedContextToken = false;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const clientId = `omb-wx-direct-${randomUUID().replace(/-/g, "")}`;
    let contextToken = tokenStore.get(accountId, toUserId);
    let retriedWithoutToken = false;

    for (;;) {
      const msgPayload: Record<string, unknown> = {
        from_user_id: "",
        to_user_id: toUserId,
        client_id: clientId,
        message_type: MSG_TYPE_BOT,
        message_state: MSG_STATE_FINISH,
        item_list: [{ type: 1, text_item: { text: chunk } }],
        ...(contextToken ? { context_token: contextToken } : {}),
      };

      const resp = await ilinkPost(baseUrl, EP_SEND_MESSAGE, { msg: msgPayload }, token, apiTimeoutMs);
      const ret = resp.ret ?? 0;
      const errcode = resp.errcode ?? 0;
      const errmsg = typeof resp.errmsg === "string" ? resp.errmsg : typeof resp.msg === "string" ? resp.msg : "";

      if (ret === 0 && errcode === 0) {
        if (contextToken) usedContextToken = true;
        lastClientId = clientId;
        break;
      }

      if (isSessionExpired(resp, ret, errcode) && contextToken && !retriedWithoutToken) {
        contextToken = undefined;
        retriedWithoutToken = true;
        await tokenStore.delete(accountId, toUserId);
        continue;
      }

      if (isStaleSessionRet(ret, errcode, errmsg)) {
        return {
          success: false,
          accountId,
          toUserId,
          error: "iLink session not ready: the user must send a message to the bot on WeChat first.",
        };
      }

      return {
        success: false,
        accountId,
        toUserId,
        error: `iLink sendmessage failed (ret=${String(ret)} errcode=${String(errcode)} errmsg=${errmsg})`,
      };
    }

    if (i < chunks.length - 1 && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  return {
    success: true,
    accountId,
    toUserId,
    chunksSent: chunks.length,
    ...(lastClientId ? { messageId: lastClientId } : {}),
    contextTokenUsed: usedContextToken,
  };
}
