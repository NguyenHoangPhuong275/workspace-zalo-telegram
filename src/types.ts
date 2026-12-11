export type Platform = "zalo" | "telegram";
export type AccountStatus = "online" | "connecting" | "reconnecting" | "offline" | "error";
export type ThreadType = "user" | "group" | "channel";
export type AccountMode = "protocol" | "webview";

export type RailView = "all" | "zalo" | "telegram" | "unread";
export type ConvSubFilter = "all" | "unread" | "user" | "group";
export type MediaDrawerTab = "emoji" | "sticker" | "gif";
export type InfoDrawerTab = "members" | "media" | "files" | "links" | "pinned";
export type AppTheme = "obsidian" | "midnight" | "daylight";
export type ToastKind = "default" | "bot";

export interface RenderFlags {
  header?: boolean;
  convHeader?: boolean;
  convList?: boolean;
  chatHeader?: boolean;
  chatMessages?: boolean;
  composer?: boolean;
  slashPopup?: boolean;
  mediaDrawer?: boolean;
  infoDrawer?: boolean;
  contextMenu?: boolean;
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
  color?: string;
  data?: string;
  url?: string;
  copyText?: string;
  query?: string;
  isSamePeer?: boolean;
  buttonId?: string;
  userId?: string;
}

export interface KeyboardButtonItem {
  text: string;
  type: string;
  style?: "primary" | "destructive" | "success" | string;
  color?: string;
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

export interface TelegramFolder {
  id: number;
  title: string;
  emoticon: string;
  includedChatIds: string[];
  excludedChatIds: string[];
  pinnedChatIds: string[];
  contacts: boolean;
  nonContacts: boolean;
  groups: boolean;
  channels: boolean;
  bots: boolean;
  excludeMuted: boolean;
  excludeRead: boolean;
  excludeArchived: boolean;
}

export interface PinnedMessageItem {
  id: string;
  senderName: string;
  text: string;
  timestamp: number;
}

export interface QuickReplyItem {
  id: string;
  shortcut: string;
  title: string;
  text: string;
  source: string;
  updatedAt?: number;
}

export interface ChatMemberItem {
  id: string;
  name: string;
  username: string;
  avatar: string;
  role: string;
  isBot: boolean;
}

export interface ChatInfoData {
  convId: string;
  accountId: string;
  peerId: string;
  about: string;
  membersCount: number;
  inviteLink: string;
  members: ChatMemberItem[];
  sharedMedia: ChatMessage[];
  sharedFiles: ChatMessage[];
  sharedLinks: ChatMessage[];
}

export interface ContextMenuState {
  kind: "message" | "conversation";
  x: number;
  y: number;
  convId: string;
  msgId?: string;
}

export interface ForwardModalState {
  open: boolean;
  sourceConvId: string;
  msgId: string;
  text: string;
  search: string;
  selectedConvIds: string[];
  sending: boolean;
}

export interface NewChatModalState {
  open: boolean;
  platform: Platform;
  query: string;
  busy: boolean;
  error: string | null;
}

export interface ZaloStickerItem {
  id: number;
  cateId: number;
  type: number;
  url: string;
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
  cloudPeerId?: string;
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
  oneTime?: boolean;
  selective?: boolean;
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
  edited?: boolean;
  recalled?: boolean;
  text: string;
  entities?: MessageEntity[];
  mediaType: string | null;
  mediaUrl: string | null;
  fullMediaUrl?: string | null;
  inlineButtons?: InlineButtonItem[][];
  inlineKeyboard?: InlineButtonItem[][];
  keyboardButtons?: KeyboardButtonItem[][];
  keyboardPlaceholder?: string;
  isKeyboardSingleUse?: boolean;
  isKeyboardSelective?: boolean;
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
  senderId?: string;
  senderName: string;
  actionType?: string;
  active: boolean;
}

export interface TypingEntry {
  senderId: string;
  senderName: string;
  actionType: string;
  expiresAt: number;
}

export interface LightboxItem {
  convId: string;
  msgId: string;
  url: string;
  fullUrl: string;
  senderName: string;
  caption: string;
  timestamp: number;
  platform: Platform;
  accountId: string;
  peerId: string;
}

export interface LightboxState {
  open: boolean;
  items: LightboxItem[];
  index: number;
  zoom: number;
  rotation: number;
  panX: number;
  panY: number;
  loadingHd: boolean;
  naturalWidth: number;
  naturalHeight: number;
}

export interface BridgeStateResponse {
  accounts: PublicAccount[];
  conversations: Conversation[];
  libraries?: Record<string, TelegramLibraryState>;
  folders?: Record<string, TelegramFolder[]>;
  pinnedMessages?: Record<string, PinnedMessageItem[]>;
  quickReplies?: QuickReplyItem[];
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
