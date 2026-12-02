import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AccessPolicy } from "../src/core/access-policy.ts";
import { parseBridgeConfig } from "../src/core/config.ts";
import { SlidingWindowRateLimiter } from "../src/core/rate-limit.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AccessPolicy", () => {
  it("fails closed for open DM without allowAllUsers", () => {
    const policy = new AccessPolicy({
      dmPolicy: "open",
      allowAllUsers: false,
      allowFrom: [],
      adminUsers: ["10001"],
      groupPolicy: "disabled",
      groupAllowFrom: [],
    });
    expect(policy.isDmAllowed("20002")).toBe(false);
  });

  it("grants owner trust only to adminUsers in DM, never in groups", () => {
    const policy = new AccessPolicy({
      dmPolicy: "allowlist",
      allowAllUsers: false,
      allowFrom: ["20002"],
      adminUsers: ["10001"],
      groupPolicy: "allowlist",
      groupAllowFrom: ["88888"],
    });
    expect(policy.isDmAllowed("10001")).toBe(true);
    expect(policy.isDmAllowed("20002")).toBe(true);
    expect(policy.isDmAllowed("30003")).toBe(false);
    expect(policy.trustLevelFor("dm", "10001")).toBe("owner");
    expect(policy.trustLevelFor("dm", "20002")).toBe("sandbox");
    expect(policy.trustLevelFor("group", "10001")).toBe("sandbox");
    expect(policy.isGroupAllowed("88888")).toBe(true);
    expect(policy.isGroupAllowed("99999")).toBe(false);
  });
});

describe("SlidingWindowRateLimiter", () => {
  it("enforces limits and recovers after window elapses", () => {
    const limiter = new SlidingWindowRateLimiter(2, 1_000);
    expect(limiter.allow("chat1", 100)).toBe(true);
    expect(limiter.allow("chat1", 200)).toBe(true);
    expect(limiter.allow("chat1", 300)).toBe(false);
    expect(limiter.allow("chat1", 1_150)).toBe(true);
  });
});

describe("parseBridgeConfig tokenFile", () => {
  it("loads trimmed token from tokenFile when inline token is omitted", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-cfg-"));
    tempDirs.push(dir);
    const tokenPath = join(dir, "token.txt");
    writeFileSync(tokenPath, "  paired-secret-token\n", "utf8");

    const cfg = parseBridgeConfig({
      openmaus: { defaultBot: "MausBot", tokenFile: tokenPath, botApiKeys: null },
    });
    expect(cfg.openmaus.token).toBe("paired-secret-token");
    expect(cfg.openmaus.botApiKeys).toEqual({});
  });
});
