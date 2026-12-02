import qrcodeTerminal from "qrcode-terminal";
import { EP_GET_BOT_QR, EP_GET_QR_STATUS, ILINK_BASE_URL, ilinkGet } from "./protocol.ts";
import { saveWeixinAccount, type WeixinAccountCredentials } from "./storage.ts";

export interface WeixinQrLoginOptions {
  dataDir: string;
  baseUrl?: string;
  botType?: string;
  timeoutMs?: number;
}

function renderQr(qrcodeValue: string, qrcodeUrl: string): void {
  if (qrcodeUrl) {
    process.stdout.write(`\nQR URL: ${qrcodeUrl}\n`);
  }
  const target = qrcodeUrl || qrcodeValue;
  if (!target) return;
  qrcodeTerminal.generate(target, { small: true }, (ascii) => {
    process.stdout.write(`${ascii}\n`);
  });
}

/** Interactive WeChat QR login over Tencent iLink; saves credentials atomically (0600) on confirmation. */
export async function runWeixinQrLogin(opts: WeixinQrLoginOptions): Promise<WeixinAccountCredentials> {
  const initialBaseUrl = (opts.baseUrl ?? ILINK_BASE_URL).replace(/\/+$/, "");
  const botType = opts.botType ?? "3";
  const timeoutMs = opts.timeoutMs ?? 480_000;

  const fetchQr = async (base: string) => {
    const resp = await ilinkGet(base, `${EP_GET_BOT_QR}?bot_type=${encodeURIComponent(botType)}`, 35_000);
    return {
      qrcode: String(resp.qrcode ?? ""),
      qrcodeUrl: String(resp.qrcode_img_content ?? ""),
    };
  };

  let { qrcode, qrcodeUrl } = await fetchQr(initialBaseUrl);
  if (!qrcode) {
    throw new Error("iLink did not return a qrcode token.");
  }

  process.stdout.write("请使用微信扫描下方二维码登录：\n");
  renderQr(qrcode, qrcodeUrl);

  const deadline = Date.now() + timeoutMs;
  let currentBase = initialBaseUrl;
  let refreshCount = 0;

  while (Date.now() < deadline) {
    let statusResp: Record<string, unknown>;
    try {
      statusResp = await ilinkGet(
        currentBase,
        `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}`,
        35_000,
      );
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
      continue;
    }

    const status = String(statusResp.status ?? "wait");
    if (status === "wait") {
      process.stdout.write(".");
    } else if (status === "scaned") {
      process.stdout.write("\n已扫码，请在微信上点击确认...\n");
    } else if (status === "scaned_but_redirect" && typeof statusResp.redirect_host === "string" && statusResp.redirect_host) {
      currentBase = `https://${statusResp.redirect_host}`;
    } else if (status === "expired") {
      refreshCount += 1;
      if (refreshCount > 3) {
        throw new Error("WeChat QR code expired too many times.");
      }
      process.stdout.write(`\n二维码已过期，正在刷新 (${refreshCount}/3)...\n`);
      ({ qrcode, qrcodeUrl } = await fetchQr(initialBaseUrl));
      renderQr(qrcode, qrcodeUrl);
    } else if (status === "confirmed") {
      const accountId = String(statusResp.ilink_bot_id ?? "").trim();
      const token = String(statusResp.bot_token ?? "").trim();
      const baseUrl = String(statusResp.baseurl ?? initialBaseUrl).trim() || initialBaseUrl;
      const userId = String(statusResp.ilink_user_id ?? "").trim();
      if (!accountId || !token) {
        throw new Error("iLink QR confirmed but returned incomplete credentials.");
      }
      const saved = saveWeixinAccount(opts.dataDir, {
        accountId,
        token,
        baseUrl,
        ...(userId ? { userId } : {}),
      });
      process.stdout.write(`\n微信登录成功！accountId=${saved.accountId}${userId ? ` userId=${userId}` : ""}\n`);
      return saved;
    }

    await new Promise((r) => setTimeout(r, 1_000));
  }

  throw new Error("WeChat QR login timed out.");
}
