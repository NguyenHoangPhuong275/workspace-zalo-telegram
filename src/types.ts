export type Platform = "zalo" | "telegram";
export type AccountStatus = "online" | "connecting" | "reconnecting" | "offline" | "error";
export type ThreadType = "user" | "group" | "channel";
export type AccountMode = "protocol" | "webview";

export type RailView = "all" | "zalo" | "telegram" | "unread";
export type ConvSubFilter = "all" | "unread" | "user" | "group";
export type MediaDrawerTab = "emoji" | "sticker" | "gif";

export interface RenderFlags {
  header?: boolean;
  convHeader?: boolean;
  convList?: boolean;
  chatHeader?: boolean;
  chatMessages?: boolean;
  composer?: boolean;
  mediaDrawer?: boolean;
  modal?: boolean;
  lightbox?: boolean;
  toast?: boolean;
  scrollToBottom?: boolean;
}

export interface AddModalState {
  open: boolean;
  platform: Platform;
  zaloMethod: "qr" | "credentials";
  label: string;
  zaloCookie: string;
  zaloImei: string;
  flow: AuthFlowPayload | null;
  busy: boolean;
  error: string | null;
}

export interface MessageEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  language?: string;
  userId?: string;
}

export interface InlineButtonItem {
  text: string;
  type: string;
  style?: "primary" | "destructive" | "success" | string;
  data?: string;
  url?: string;
  copyText?: string;
  query?: string;
  isSamePeer?: boolean;
  userId?: string;
}

export interface KeyboardButtonItem {
  text: string;
  type: string;
  style?: "primary" | "destructive" | "success" | string;
  url?: string;
}

export interface BotCommandItem {
  command: string;
  description: string;
}

export interface BotMenuButtonInfo {
  type: "webApp" | "commands" | string;
  text: string;
  url: string;
}

export interface BotInfo {
  description: string;
  commands: BotCommandItem[];
  menuButton?: BotMenuButtonInfo;
}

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

export interface ActiveReplyKeyboard {
  rows: KeyboardButtonItem[][];
  placeholder: string;
  singleUse: boolean;
  sourceMsgId: string;
}

export interface Conversation {
  id: string;
  accountId: string;
  platform: Platform;
  peerId: string;
  threadType: ThreadType;
  title: string;
  username?: string;
  isBot?: boolean;
  isArchived?: boolean;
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
  botInfo?: BotInfo | null;
  activeReplyKeyboard?: ActiveReplyKeyboard | null;
  tags: string[];
}

export interface TelegramSearchResult {
  accountId: string;
  peerId: string;
  threadType: ThreadType;
  title: string;
  username: string;
  isBot: boolean;
  avatar: string;
  canSend: boolean;
  membersCount: number;
  isVerified: boolean;
  isGlobal: boolean;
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
  isEdited?: boolean;
  text: string;
  entities?: MessageEntity[];
  mediaType: string | null;
  mediaUrl: string | null;
  inlineButtons?: InlineButtonItem[][];
  keyboardButtons?: KeyboardButtonItem[][];
  keyboardPlaceholder?: string;
  isKeyboardSingleUse?: boolean;
  shouldHideKeyboardButtons?: boolean;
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
