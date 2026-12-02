/** Supported IM platform identifiers. */
export type PlatformKind = "onebot" | "ilink";

/** Normalized chat surface kind. */
export type ChatType = "dm" | "group";

/** OpenMausBot routing trust tier: owner uses paired chat API; sandbox uses confined Bot API. */
export type TrustLevel = "owner" | "sandbox";

/** Media attachment normalized from an inbound platform message. */
export interface InboundAttachment {
  kind: "image" | "audio" | "file";
  mime: string;
  localPath?: string;
  url?: string;
  filename?: string;
}

/** Normalized inbound message emitted by any platform adapter. */
export interface InboundEvent {
  platform: PlatformKind;
  chatType: ChatType;
  peerId: string;
  senderId: string;
  senderName?: string;
  messageId: string;
  replyToMessageId?: string;
  text: string;
  mentionedBot: boolean;
  attachments: InboundAttachment[];
  replyContext?: Record<string, string>;
  receivedAt: number;
}

/** Normalized outbound reply handed to a platform adapter. */
export interface OutboundPayload {
  chatType: ChatType;
  peerId: string;
  text: string;
  replyToMessageId?: string;
  forceText?: boolean;
  replyContext?: Record<string, string>;
}

/** Result returned by an adapter after attempting delivery. */
export interface SendResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

/** Contract implemented by every IM platform adapter (OneBot, iLink, etc.). */
export interface ChannelAdapter {
  readonly platform: PlatformKind;
  onMessage(handler: (event: InboundEvent) => Promise<void> | void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(payload: OutboundPayload): Promise<SendResult>;
  sendTyping?(chatType: ChatType, peerId: string, replyContext?: Record<string, string>): Promise<void>;
}
