export type Platform = "zalo" | "telegram";
export type AccountStatus = "online" | "connecting" | "reconnecting" | "offline" | "error";
export type ThreadType = "user" | "group" | "channel";

export type AccountMode = "protocol" | "webview";

export interface PublicAccount {
  id: string;
  platform: Platform;
  mode?: AccountMode;
  label: string;
  displayName: string;
  externalUserId: string;
  phone: string;
  avatar: string;
  status: AccountStatus;
  error: string | null;
  createdAt: number;
  lastSyncAt: number | null;
  unreadTotal: number;
  conversationCount: number;
}

export interface Conversation {
  id: string;
  accountId: string;
  platform: Platform;
  peerId: string;
  threadType: ThreadType;
  title: string;
  avatar: string;
  lastMessageText: string;
  lastMessageAt: number;
  lastMessageSender: string;
  unreadCount: number;
  pinned: boolean;
  tags: string[];
}

export interface ChatMessage {
  id: string;
  convId: string;
  accountId: string;
  platform: Platform;
  peerId: string;
  senderId: string;
  senderName: string;
  isSelf: boolean;
  text: string;
  mediaType: string | null;
  mediaUrl: string | null;
  timestamp: number;
  replyToId: string | null;
  status: string;
}

export interface TelegramConfigPublic {
  configured: boolean;
  apiId: number | null;
  apiHashPreview: string;
}

export interface BridgeStateResponse {
  accounts: PublicAccount[];
  conversations: Conversation[];
  telegramConfig: TelegramConfigPublic;
}

export interface AuthFlowPayload {
  flowId: string;
  platform: Platform;
  state:
    | "starting"
    | "qr_ready"
    | "qr_scanned"
    | "qr_expired"
    | "qr_declined"
    | "need_code"
    | "need_password"
    | "authenticating"
    | "success"
    | "cancelled"
    | "error";
  qrImage?: string;
  expiresAt?: number;
  scannedUser?: { displayName: string; avatar: string };
  isCodeViaApp?: boolean;
  passwordHint?: string;
  account?: PublicAccount;
  error?: string;
  message?: string;
}

export interface BridgePushEvent {
  event: string;
  payload: unknown;
}

export interface RuntimeStats {
  mainPid: number;
  processCount: number;
  totalPrivateBytes: number;
  totalWorkingSetBytes: number;
  totalPrivateMb: number;
  totalWorkingSetMb: number;
  processes: Array<{
    pid: number;
    parentPid: number;
    name: string;
    privateBytes: number;
    workingSetBytes: number;
  }>;
  diagnostics: string[];
}
