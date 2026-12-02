import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OneBotWriteGate } from "../src/adapters/onebot/write-gate.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("OneBotWriteGate", () => {
  it("enforces minute/day caps, non-admin target locks, homeChannel exception, and JSONL audit", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-write-gate-"));
    tempDirs.push(dir);
    const auditFile = join(dir, "audit.jsonl");

    const gate = new OneBotWriteGate({
      maxPerMinute: 2,
      maxPerDay: 3,
      homeChannel: { chatType: "dm", peerId: "10001" },
      auditFile,
    });

    // Non-admin cannot send to an arbitrary group.
    expect(
      gate.checkAndRecord(
        {
          action: "send_group_msg",
          targetChatType: "group",
          targetPeerId: "999",
          sessionChatType: "group",
          sessionPeerId: "888",
          isAdminSession: false,
        },
        1_000,
      ).allowed,
    ).toBe(false);

    // Non-admin can send to its own session or homeChannel.
    expect(
      gate.checkAndRecord(
        {
          action: "send_group_msg",
          targetChatType: "group",
          targetPeerId: "888",
          sessionChatType: "group",
          sessionPeerId: "888",
          isAdminSession: false,
        },
        2_000,
      ).allowed,
    ).toBe(true);

    expect(
      gate.checkAndRecord(
        {
          action: "send_private_msg",
          targetChatType: "dm",
          targetPeerId: "10001",
          sessionChatType: "group",
          sessionPeerId: "888",
          isAdminSession: false,
        },
        3_000,
      ).allowed,
    ).toBe(true);

    // 3rd call in the same minute hits per-minute cap.
    expect(
      gate.checkAndRecord(
        {
          action: "send_private_msg",
          targetChatType: "dm",
          targetPeerId: "10001",
          sessionChatType: "dm",
          sessionPeerId: "10001",
          isAdminSession: true,
        },
        4_000,
      ).allowed,
    ).toBe(false);

    // Next minute allows 1 more, then hits per-day cap (3).
    expect(
      gate.checkAndRecord(
        {
          action: "send_private_msg",
          targetChatType: "dm",
          targetPeerId: "20002",
          sessionChatType: "dm",
          sessionPeerId: "10001",
          isAdminSession: true,
        },
        70_000,
      ).allowed,
    ).toBe(true);

    expect(
      gate.checkAndRecord(
        {
          action: "send_private_msg",
          targetChatType: "dm",
          targetPeerId: "20002",
          sessionChatType: "dm",
          sessionPeerId: "10001",
          isAdminSession: true,
        },
        71_000,
      ).allowed,
    ).toBe(false);

    const stats = gate.stats(71_000);
    expect(stats.sentLastDay).toBe(3);
    expect(stats.deniedCount).toBe(3);

    const lines = readFileSync(auditFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]).not.toContain("999");
  });
});
