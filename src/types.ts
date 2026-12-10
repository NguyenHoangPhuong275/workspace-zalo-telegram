export type Platform = "zalo" | "telegram";
export type AccountStatus = "online" | "connecting" | "reconnecting" | "offline" | "error";
export type ThreadType = "user" | "group" | "channel";
export type AccountMode = "protocol" | "webview";

export interface MessageReaction {
  emoji: string;
  count: number;
  isSelf: boolean;
}

export interface ReplyPreview {
  id: string;
  senderName: string;
  text: string;
}

export interface StagedAttachment {
  mediaKey: string;
  filePath: string;
  previewUrl: string;
  filename: string;
  mimeType: string;
  isImage: boolean;
}

export interface AvailableReactionItem {
  emoji: string;
  title: string;
  isPremium: boolean;
}

export interface TelegramStickerItem {
  id: string;
  emoji: string;
  isVideo: boolean;
  isLottie: boolean;
  width: number;
  height: number;
  thumbDataUri: string;
  mediaUrl: string;
}

export interface TelegramGifItem {
  id: string;
  width: number;
  height: number;
  duration: number;
  thumbDataUri: string;
  mediaUrl: string;
}

export interface TelegramStickerSetMeta {
  id: string;
  accessHash: string;
  title: string;
  shortName: string;
  count: number;
  thumbDataUri: string;
  thumbUrl: string;
}

export interface TelegramLibraryState {
  availableReactions: AvailableReactionItem[];
  savedGifs: TelegramGifItem[];
  favoriteStickers: TelegramStickerItem[];
  recentStickers: TelegramStickerItem[];
  stickerSets: TelegramStickerSetMeta[];
  stickersBySet: Record<string, TelegramStickerItem[]>;
  mediaUrlByKey?: Record<string, string>;
}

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
  canSend?: boolean;
  isMuted?: boolean;
  isOnline?: boolean;
  membersCount?: number;
  isVerified?: boolean;
  tags: string[];
}

export interface ChatMessage {
  id: string;
  cliMsgId?: string;
  convId: string;
  accountId: string;
  platform: Platform;
  peerId: string;
  senderId: string;
  senderName: string;
  senderAvatar?: string;
  isSelf: boolean;
  text: string;
  mediaType: string | null;
  mediaUrl: string | null;
  timestamp: number;
  replyToId: string | null;
  replyTo?: ReplyPreview | null;
  reactions?: MessageReaction[];
  status: string;
}

export interface TypingEventPayload {
  convId: string;
  accountId: string;
  peerId: string;
  senderName: string;
  active: boolean;
}

export interface BridgeStateResponse {
  accounts: PublicAccount[];
  conversations: Conversation[];
  libraries?: Record<string, TelegramLibraryState>;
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
    | "authenticating"
    | "success"
    | "cancelled"
    | "error";
  qrImage?: string;
  expiresAt?: number;
  scannedUser?: { displayName: string; avatar: string };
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
