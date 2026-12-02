import type { ChatType, TrustLevel } from "./types.ts";

export interface AccessPolicyConfig {
  dmPolicy: "allowlist" | "open" | "disabled";
  allowAllUsers: boolean;
  allowFrom: readonly string[];
  adminUsers: readonly string[];
  groupPolicy: "allowlist" | "open" | "disabled";
  groupAllowFrom: readonly string[];
}

/** Fail-closed DM/group intake policy modeled after Hermes OwnAccessPolicyMixin. */
export class AccessPolicy {
  private readonly dmPolicy: AccessPolicyConfig["dmPolicy"];
  private readonly allowAllUsers: boolean;
  private readonly allowFrom: Set<string>;
  private readonly adminUsers: Set<string>;
  private readonly groupPolicy: AccessPolicyConfig["groupPolicy"];
  private readonly groupAllowFrom: Set<string>;

  constructor(config: AccessPolicyConfig) {
    this.dmPolicy = config.dmPolicy;
    this.allowAllUsers = config.allowAllUsers;
    this.allowFrom = new Set(config.allowFrom.map((v) => v.trim()).filter(Boolean));
    this.adminUsers = new Set(config.adminUsers.map((v) => v.trim()).filter(Boolean));
    this.groupPolicy = config.groupPolicy;
    this.groupAllowFrom = new Set(config.groupAllowFrom.map((v) => v.trim()).filter(Boolean));
  }

  isDmAllowed(senderId: string): boolean {
    const id = senderId.trim();
    if (!id) return false;
    if (this.dmPolicy === "disabled") return false;
    if (this.dmPolicy === "allowlist") {
      return this.allowFrom.has(id) || this.adminUsers.has(id);
    }
    return this.dmPolicy === "open" && this.allowAllUsers;
  }

  isGroupAllowed(groupId: string): boolean {
    const id = groupId.trim();
    if (!id) return false;
    if (this.groupPolicy === "disabled") return false;
    if (this.groupPolicy === "allowlist") {
      return this.groupAllowFrom.has(id);
    }
    return this.groupPolicy === "open";
  }

  /** Security invariant: only private DMs from configured adminUsers receive owner trust. */
  isAdminDm(chatType: ChatType, senderId: string): boolean {
    return chatType === "dm" && this.adminUsers.has(senderId.trim());
  }

  trustLevelFor(chatType: ChatType, senderId: string): TrustLevel {
    return this.isAdminDm(chatType, senderId) ? "owner" : "sandbox";
  }
}
