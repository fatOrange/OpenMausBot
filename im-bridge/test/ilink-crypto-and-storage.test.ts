import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aes128EcbDecrypt, aes128EcbEncrypt, assertWeixinCdnUrl, parseAesKey } from "../src/adapters/ilink/crypto.ts";
import { extractIlinkText, ITEM_IMAGE, ITEM_TEXT, ITEM_VOICE, splitWeixinText } from "../src/adapters/ilink/protocol.ts";
import { ContextTokenStore, findLatestWeixinAccount, loadSyncBuf, saveSyncBuf, saveWeixinAccount } from "../src/adapters/ilink/storage.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("iLink crypto, storage, and text helpers", () => {
  it("encrypts and decrypts AES-128-ECB and parses both raw and hex-encoded base64 keys", () => {
    const key = Buffer.from("0123456789abcdef", "utf8");
    const b64Raw = key.toString("base64");
    const b64Hex = Buffer.from(key.toString("hex"), "ascii").toString("base64");

    expect(parseAesKey(b64Raw).equals(key)).toBe(true);
    expect(parseAesKey(b64Hex).equals(key)).toBe(true);

    const plaintext = Buffer.from("hello wechat ilink aes-128-ecb!", "utf8");
    const ciphertext = aes128EcbEncrypt(plaintext, key);
    expect(aes128EcbDecrypt(ciphertext, key).equals(plaintext)).toBe(true);
  });

  it("enforces Weixin CDN allowlist to block SSRF", () => {
    expect(() => assertWeixinCdnUrl("https://novac2c.cdn.weixin.qq.com/c2c/download?x=1")).not.toThrow();
    expect(() => assertWeixinCdnUrl("http://127.0.0.1:8080/secret")).toThrow(/SSRF/i);
    expect(() => assertWeixinCdnUrl("file:///etc/passwd")).toThrow(/Disallowed/i);
  });

  it("persists account credentials, sync_buf, and context_tokens across reloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-ilink-store-"));
    tempDirs.push(dir);

    saveWeixinAccount(dir, {
      accountId: "bot@im.wechat",
      token: "tok_abc",
      baseUrl: "https://ilinkai.weixin.qq.com",
      userId: "wx_owner_1",
    });
    expect(findLatestWeixinAccount(dir)).toMatchObject({
      accountId: "bot@im.wechat",
      token: "tok_abc",
      userId: "wx_owner_1",
    });

    saveSyncBuf(dir, "bot@im.wechat", "cursor_42");
    expect(loadSyncBuf(dir, "bot@im.wechat")).toBe("cursor_42");

    const store1 = new ContextTokenStore(dir);
    await store1.set("bot@im.wechat", "peer_1", "ctx_111");

    const store2 = new ContextTokenStore(dir);
    expect(store2.restore("bot@im.wechat")).toBe(1);
    expect(store2.get("bot@im.wechat", "peer_1")).toBe("ctx_111");
  });

  it("extracts quoted text, voice fallback, and splits long replies cleanly", () => {
    expect(
      extractIlinkText([
        {
          type: ITEM_TEXT,
          text_item: { text: "reply here" },
          ref_msg: { title: "photo.png", message_item: { type: ITEM_IMAGE } },
        },
      ]),
    ).toBe("[引用媒体: photo.png]\nreply here");

    expect(
      extractIlinkText([{ type: ITEM_VOICE, voice_item: { text: "hello voice" } }]),
    ).toBe("[Voice transcription provided by Weixin]\nhello voice");

    const chunks = splitWeixinText("Paragraph one.\n\nParagraph two is slightly longer.\n\nParagraph three.", 25);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c.length <= 25)).toBe(true);
  });
});
