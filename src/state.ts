import { desktopApi } from "./api";
import { EMOJI_CATEGORIES } from "./emoji";
import { isTemporaryMessageId } from "./utils";
import type {
  AddModalState,
  AppTheme,
  ChatInfoData,
  ChatMessage,
  ContextMenuState,
  ConvSubFilter,
  Conversation,
  ForwardModalState,
  InfoDrawerTab,
  LightboxState,
  MediaDrawerTab,
  NewChatModalState,
  PinnedMessageItem,
  PublicAccount,
  QuickReplyItem,
  RailView,
  RenderFlags,
  ReplyPreview,
  StagedAttachment,
  TelegramFolder,
  TelegramGifItem,
  TelegramLibraryState,
  TelegramSearchResult,
  ToastKind,
  TypingEntry,
  ZaloStickerItem,
} from "./types";

const THEME_STORAGE_KEY = "ztchat_theme";
const LEGACY_THEME_STORAGE_KEY = "zt_hub_theme";
let themeAnimTimer: number | null = null;

function loadSavedTheme(): AppTheme {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY) || localStorage.getItem(LEGACY_THEME_STORAGE_KEY);
    if (raw === "obsidian" || raw === "midnight" || raw === "daylight") return raw;
  } catch {}
  return "obsidian";
}

export function applyAppTheme(theme: AppTheme, persist = true, animate = false) {
  const prev = state.theme;
  state.theme = theme;
  if (animate && prev !== theme) {
    document.documentElement.classList.add("theme-transitioning");
    if (themeAnimTimer !== null) window.clearTimeout(themeAnimTimer);
    themeAnimTimer = window.setTimeout(() => {
      themeAnimTimer = null;
      document.documentElement.classList.remove("theme-transitioning");
    }, 280);
  }
  document.documentElement.setAttribute("data-theme", theme);
  desktopApi.updateSettings({ theme }).catch(() => {});
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {}
  }
}

export const ALL_REGIONS: RenderFlags = {
  header: true,
  convHeader: true,
  convList: true,
  chatHeader: true,
  chatMessages: true,
  composer: true,
  slashPopup: true,
  mediaDrawer: true,
  infoDrawer: true,
  contextMenu: true,
  modal: true,
  lightbox: true,
  toast: true,
};

export interface AppState {
  accounts: PublicAccount[];
  conversations: Conversation[];
  messagesByConv: Record<string, ChatMessage[]>;
  librariesByAccount: Record<string, TelegramLibraryState>;
  foldersByAccount: Record<string, TelegramFolder[]>;
  selectedFolderKey: string; // "all" | "archived" | "folder:<accountId>:<id>"
  pinnedByConv: Record<string, PinnedMessageItem[]>;
  pinnedIndexByConv: Record<string, number>;
  quickReplies: QuickReplyItem[];
  quickReplyOpen: boolean;
  quickReplyAdding: boolean;
  quickReplyFilter: string;
  editingMsgByConv: Record<string, { id: string; text: string } | null>;
  inChatSearchOpen: boolean;
  inChatSearchQuery: string;
  inChatSearchResults: ChatMessage[];
  inChatSearchIndex: number;
  inChatSearchLoading: boolean;
  loadingOlderByConv: Record<string, boolean>;
  hasMoreOlderByConv: Record<string, boolean>;
  infoDrawerOpen: boolean;
  infoDrawerTab: InfoDrawerTab;
  chatInfoByConv: Record<string, ChatInfoData>;
  loadingChatInfo: boolean;
  contextMenu: ContextMenuState | null;
  forwardModal: ForwardModalState;
  newChatModal: NewChatModalState;
  zaloStickers: ZaloStickerItem[];
  zaloStickerQuery: string;
  zaloStickerLoading: boolean;
  dragOverChat: boolean;
  railView: RailView;
  selectedAccountId: string | null;
  accountMenuOpen: boolean;
  soundMenuOpen: boolean;
  themeMenuOpen: boolean;
  theme: AppTheme;
  closeToTray: boolean;
  desktopNotifications: boolean;
  bgSuspendedDom: boolean;
  isMaximized: boolean;
  sidebarCollapsed: boolean;
  subFilter: ConvSubFilter;
  searchQuery: string;
  convRenderLimit: number;
  remoteSearchResults: TelegramSearchResult[];
  remoteSearchLoading: boolean;
  initialLoaded: boolean;
  selectedConvId: string | null;
  loadingMessages: boolean;
  sendingMessage: boolean;
  uploadingFile: boolean;
  draftByConv: Record<string, string>;
  replyByConv: Record<string, ReplyPreview | null>;
  attachmentByConv: Record<string, StagedAttachment | null>;
  typingByConv: Record<string, TypingEntry[]>;
  mediaDrawerOpen: boolean;
  mediaDrawerTab: MediaDrawerTab;
  emojiCategory: string;
  activeStickerTab: string;
  gifSearchQuery: string;
  gifSearchResults: TelegramGifItem[];
  gifSearchLoading: boolean;
  expandedReactionMsgId: string | null;
  pendingInlineBtnKey: string | null;
  botMenuOpen: boolean;
  slashMenuIndex: number;
  slashMenuDismissedDraft: string | null;
  replyKeyboardCollapsedByConv: Record<string, boolean>;
  botAlert: { title: string; message: string } | null;
  lightbox: LightboxState;
  showScrollFab: boolean;
  scrollFabUnreadCount: number;
  stickToBottom: boolean;
  editingTags: boolean;
  tagDraft: string;
  toast: string | null;
  toastKind: ToastKind;
  toastLeaving: boolean;
  toastSeq: number;
  modal: AddModalState;
}

export const state: AppState = {
  accounts: [],
  conversations: [],
  messagesByConv: {},
  librariesByAccount: {},
  foldersByAccount: {},
  selectedFolderKey: "all",
  pinnedByConv: {},
  pinnedIndexByConv: {},
  quickReplies: [],
  quickReplyOpen: false,
  quickReplyAdding: false,
  quickReplyFilter: "",
  editingMsgByConv: {},
  inChatSearchOpen: false,
  inChatSearchQuery: "",
  inChatSearchResults: [],
  inChatSearchIndex: 0,
  inChatSearchLoading: false,
  loadingOlderByConv: {},
  hasMoreOlderByConv: {},
  infoDrawerOpen: false,
  infoDrawerTab: "media",
  chatInfoByConv: {},
  loadingChatInfo: false,
  contextMenu: null,
  forwardModal: {
    open: false,
    sourceConvId: "",
    msgId: "",
    text: "",
    search: "",
    selectedConvIds: [],
    sending: false,
  },
  newChatModal: {
    open: false,
    platform: "telegram",
    query: "",
    busy: false,
    error: null,
  },
  zaloStickers: [],
  zaloStickerQuery: "",
  zaloStickerLoading: false,
  dragOverChat: false,
  railView: "all",
  selectedAccountId: null,
  accountMenuOpen: false,
  soundMenuOpen: false,
  themeMenuOpen: false,
  theme: loadSavedTheme(),
  closeToTray: true,
  desktopNotifications: true,
  bgSuspendedDom: false,
  isMaximized: false,
  sidebarCollapsed: false,
  subFilter: "all",
  searchQuery: "",
  convRenderLimit: 120,
  remoteSearchResults: [],
  remoteSearchLoading: false,
  initialLoaded: false,
  selectedConvId: null,
  loadingMessages: false,
  sendingMessage: false,
  uploadingFile: false,
  draftByConv: {},
  replyByConv: {},
  attachmentByConv: {},
  typingByConv: {},
  mediaDrawerOpen: false,
  mediaDrawerTab: "emoji",
  emojiCategory: EMOJI_CATEGORIES[0].id,
  activeStickerTab: "favorites",
  gifSearchQuery: "",
  gifSearchResults: [],
  gifSearchLoading: false,
  expandedReactionMsgId: null,
  pendingInlineBtnKey: null,
  botMenuOpen: false,
  slashMenuIndex: 0,
  slashMenuDismissedDraft: null,
  replyKeyboardCollapsedByConv: {},
  botAlert: null,
  lightbox: {
    open: false,
    items: [],
    index: 0,
    zoom: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    loadingHd: false,
    naturalWidth: 0,
    naturalHeight: 0,
  },
  showScrollFab: false,
  scrollFabUnreadCount: 0,
  stickToBottom: true,
  editingTags: false,
  tagDraft: "",
  toast: null,
  toastKind: "default",
  toastLeaving: false,
  toastSeq: 0,
  modal: {
    open: false,
    platform: "zalo",
    zaloMethod: "qr",
    label: "",
    zaloCookie: "",
    zaloImei: "",
    flow: null,
    busy: false,
    error: null,
  },
};

// Synchronized O(1) lookup indices for accounts & conversations
let accountIndex = new Map<string, PublicAccount>();
let indexedAccountsRef: PublicAccount[] | null = null;
let indexedAccountsLen = -1;

let convIndex = new Map<string, Conversation>();
let indexedConvsRef: Conversation[] | null = null;
let indexedConvsLen = -1;

function ensureAccountIndex(): Map<string, PublicAccount> {
  if (indexedAccountsRef !== state.accounts || indexedAccountsLen !== state.accounts.length) {
    accountIndex = new Map();
    for (let i = 0; i < state.accounts.length; i++) {
      accountIndex.set(state.accounts[i].id, state.accounts[i]);
    }
    indexedAccountsRef = state.accounts;
    indexedAccountsLen = state.accounts.length;
  }
  return accountIndex;
}

function ensureConversationIndex(): Map<string, Conversation> {
  if (indexedConvsRef !== state.conversations || indexedConvsLen !== state.conversations.length) {
    convIndex = new Map();
    for (let i = 0; i < state.conversations.length; i++) {
      convIndex.set(state.conversations[i].id, state.conversations[i]);
    }
    indexedConvsRef = state.conversations;
    indexedConvsLen = state.conversations.length;
  }
  return convIndex;
}

function compareConversations(a: Conversation, b: Conversation): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
}

const pendingFlags: RenderFlags = {};
let rafHandle: number | null = null;
let flushCallback: ((flags: RenderFlags) => void) | null = null;
let toastTimer: number | null = null;
let toastExitTimer: number | null = null;
const lastRegionHtml: Record<string, string> = {};

export function setRenderFlusher(fn: (flags: RenderFlags) => void) {
  flushCallback = fn;
}

export function scheduleRender(flags: RenderFlags) {
  for (const key in flags) {
    const k = key as keyof RenderFlags;
    if (flags[k]) pendingFlags[k] = true;
  }
  if (rafHandle !== null) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = null;
    const batch: RenderFlags = {};
    for (const key in pendingFlags) {
      const k = key as keyof RenderFlags;
      if (pendingFlags[k]) {
        batch[k] = true;
        pendingFlags[k] = false;
      }
    }
    flushCallback?.(batch);
  });
}

export function setRegionHtml(key: string, el: HTMLElement | null, html: string): boolean {
  if (!el) return false;
  if (lastRegionHtml[key] === html) return false;
  lastRegionHtml[key] = html;
  el.innerHTML = html;
  return true;
}

export function syncRegionHtmlCache(key: string, html: string) {
  lastRegionHtml[key] = html;
}

export function clearRegionHtml(key: string, el: HTMLElement | null) {
  lastRegionHtml[key] = "";
  if (el) el.innerHTML = "";
}

function clearToastTimers() {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastExitTimer !== null) {
    window.clearTimeout(toastExitTimer);
    toastExitTimer = null;
  }
}

export function dismissToast() {
  clearToastTimers();
  if (!state.toast || state.toastLeaving) return;
  state.toastLeaving = true;
  scheduleRender({ toast: true });
  toastExitTimer = window.setTimeout(() => {
    toastExitTimer = null;
    state.toast = null;
    state.toastLeaving = false;
    scheduleRender({ toast: true });
  }, 190);
}

export function showToast(msg: string, opts?: { kind?: ToastKind; durationMs?: number }) {
  clearToastTimers();
  state.toast = msg;
  state.toastKind = opts?.kind || "default";
  state.toastLeaving = false;
  state.toastSeq += 1;
  scheduleRender({ toast: true });
  const dur = opts?.durationMs ?? (state.toastKind === "bot" ? 1800 : 1500);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    dismissToast();
  }, dur);
}

export function accountById(id: string): PublicAccount | undefined {
  return ensureAccountIndex().get(id);
}

export function conversationById(id: string): Conversation | undefined {
  return ensureConversationIndex().get(id);
}

export function activeConversation(): Conversation | undefined {
  return state.selectedConvId ? conversationById(state.selectedConvId) : undefined;
}

export function activeTelegramAccountId(): string | null {
  const conv = activeConversation();
  if (conv?.platform === "telegram") return conv.accountId;
  for (let i = 0; i < state.accounts.length; i++) {
    if (state.accounts[i].platform === "telegram") return state.accounts[i].id;
  }
  return null;
}

export function formatTypingAction(actionType: string): string {
  switch (actionType) {
    case "uploadPhoto":
      return "đang gửi ảnh";
    case "uploadVideo":
    case "recordVideo":
      return "đang gửi video";
    case "recordAudio":
    case "uploadAudio":
      return "đang ghi âm";
    case "uploadFile":
      return "đang gửi tệp";
    case "chooseSticker":
      return "đang chọn nhãn dán";
    default:
      return "đang soạn tin";
  }
}

export function formatTypingText(entries: TypingEntry[] | undefined, isGroup: boolean): string {
  if (!entries || entries.length === 0) return "";
  const now = Date.now();
  let firstActive: TypingEntry | null = null;
  let activeCount = 0;
  let secondName = "";
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.expiresAt > now) {
      activeCount++;
      if (activeCount === 1) firstActive = e;
      else if (activeCount === 2) secondName = e.senderName || "Ai đó";
    }
  }
  if (!firstActive) return "";
  const verb = formatTypingAction(firstActive.actionType);
  if (!isGroup) {
    return `${verb}...`;
  }
  const firstName = firstActive.senderName || "Ai đó";
  if (activeCount === 1) return `${firstName} ${verb}...`;
  if (activeCount === 2) return `${firstName} và ${secondName} ${verb}...`;
  return `${firstName}, ${secondName} và ${activeCount - 2} người khác ${verb}...`;
}

export function getLibraryForAccount(accountId: string | null): TelegramLibraryState | null {
  return accountId ? state.librariesByAccount[accountId] || null : null;
}

interface FolderMatcherSets {
  excluded: Set<string>;
  included: Set<string>;
  pinned: Set<string>;
}

function matchesTelegramFolderWithSets(
  c: Conversation,
  accountId: string,
  folder: TelegramFolder,
  sets: FolderMatcherSets
): boolean {
  if (c.platform !== "telegram" || c.accountId !== accountId) return false;
  if (sets.excluded.has(c.peerId)) return false;
  if (sets.included.has(c.peerId) || sets.pinned.has(c.peerId)) return true;
  if (folder.excludeArchived && c.isArchived) return false;
  if (folder.excludeMuted && c.isMuted) return false;
  if (folder.excludeRead && c.unreadCount <= 0) return false;
  if (folder.bots && c.isBot) return true;
  if (folder.groups && c.threadType === "group") return true;
  if (folder.channels && c.threadType === "channel") return true;
  if ((folder.contacts || folder.nonContacts) && c.threadType === "user" && !c.isBot) return true;
  return false;
}

export function matchesTelegramFolder(c: Conversation, accountId: string, folder: TelegramFolder): boolean {
  if (c.platform !== "telegram" || c.accountId !== accountId) return false;
  if (folder.excludedChatIds.includes(c.peerId)) return false;
  if (folder.includedChatIds.includes(c.peerId) || folder.pinnedChatIds.includes(c.peerId)) return true;
  if (folder.excludeArchived && c.isArchived) return false;
  if (folder.excludeMuted && c.isMuted) return false;
  if (folder.excludeRead && c.unreadCount <= 0) return false;
  if (folder.bots && c.isBot) return true;
  if (folder.groups && c.threadType === "group") return true;
  if (folder.channels && c.threadType === "channel") return true;
  if ((folder.contacts || folder.nonContacts) && c.threadType === "user" && !c.isBot) return true;
  return false;
}

function conversationMatchesQuery(c: Conversation, rawQ: string, cleanQ: string): boolean {
  const hasDistinctClean = Boolean(cleanQ && cleanQ !== rawQ);
  const check = (value: string | undefined): boolean => {
    if (!value) return false;
    const lower = value.toLowerCase();
    return lower.includes(rawQ) || (hasDistinctClean && lower.includes(cleanQ));
  };
  if (check(c.title)) return true;
  if (c.username) {
    const uLower = c.username.toLowerCase();
    if (uLower.includes(rawQ) || (hasDistinctClean && uLower.includes(cleanQ)) || `@${uLower}`.includes(rawQ)) {
      return true;
    }
  }
  if (check(c.lastMessageText)) return true;
  if (check(c.lastMessageSender)) return true;
  const acc = accountById(c.accountId);
  if (check(acc?.label)) return true;
  if (
    (acc?.externalUserId && c.peerId === acc.externalUserId) ||
    (acc?.cloudPeerId && c.peerId === acc.cloudPeerId)
  ) {
    const aliases =
      c.platform === "telegram"
        ? "saved messages tin nhắn đã lưu save document"
        : "cloud của tôi my documents my document my cloud truyền file";
    if (aliases.includes(rawQ) || (hasDistinctClean && aliases.includes(cleanQ))) {
      return true;
    }
  }
  if (c.tags && c.tags.length > 0) {
    for (let i = 0; i < c.tags.length; i++) {
      if (check(c.tags[i])) return true;
    }
  }
  return false;
}

export function filteredConversations(): Conversation[] {
  const rawQ = state.searchQuery.trim().toLowerCase();
  const cleanQ = rawQ.replace(/^@+/, "");
  let activeFolder: { accountId: string; folder: TelegramFolder; sets: FolderMatcherSets } | null = null;
  if (!rawQ && state.selectedFolderKey.startsWith("folder:")) {
    const parts = state.selectedFolderKey.split(":");
    const fAccId = parts[1];
    const fId = Number(parts[2]);
    const found = (state.foldersByAccount[fAccId] || []).find((f) => f.id === fId);
    if (found) {
      activeFolder = {
        accountId: fAccId,
        folder: found,
        sets: {
          excluded: new Set(found.excludedChatIds),
          included: new Set(found.includedChatIds),
          pinned: new Set(found.pinnedChatIds),
        },
      };
    }
  }

  const out: Conversation[] = [];
  const list = state.conversations;
  const selAccId = state.selectedAccountId;
  const railView = state.railView;
  const subFilter = state.subFilter;
  const isArchivedView = !rawQ && state.selectedFolderKey === "archived";

  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (selAccId && c.accountId !== selAccId) continue;
    if (railView === "zalo" && c.platform !== "zalo") continue;
    if (railView === "telegram" && c.platform !== "telegram") continue;
    if (railView === "unread" && c.unreadCount <= 0) continue;

    if (isArchivedView) {
      if (!c.isArchived) continue;
    } else if (activeFolder) {
      if (!matchesTelegramFolderWithSets(c, activeFolder.accountId, activeFolder.folder, activeFolder.sets)) {
        continue;
      }
    }

    if (subFilter === "unread" && c.unreadCount <= 0) continue;
    if (subFilter === "user" && c.threadType !== "user") continue;
    if (subFilter === "group" && c.threadType === "user") continue;

    if (rawQ && !conversationMatchesQuery(c, rawQ, cleanQ)) continue;
    out.push(c);
  }
  return out;
}

export function setAccountsLocal(accounts: PublicAccount[]) {
  state.accounts = accounts;
  indexedAccountsRef = null;
  ensureAccountIndex();
}

export function setConversationsLocal(conversations: Conversation[]) {
  // Ensure sorted invariant in O(N) when already sorted, else sort once
  let sorted = true;
  for (let i = 1; i < conversations.length; i++) {
    if (compareConversations(conversations[i - 1], conversations[i]) > 0) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    conversations.sort(compareConversations);
  }
  state.conversations = conversations;
  indexedConvsRef = null;
  ensureConversationIndex();
}

export function upsertAccountLocal(acc: PublicAccount) {
  const map = ensureAccountIndex();
  const existed = map.has(acc.id);
  map.set(acc.id, acc);
  if (existed) {
    const idx = state.accounts.findIndex((a) => a.id === acc.id);
    if (idx !== -1) state.accounts[idx] = acc;
    else state.accounts.push(acc);
  } else {
    state.accounts.push(acc);
  }
  indexedAccountsRef = state.accounts;
  indexedAccountsLen = state.accounts.length;
}

export function upsertConversationLocal(conv: Conversation) {
  const list = state.conversations;
  const map = ensureConversationIndex();
  const existed = map.has(conv.id);
  map.set(conv.id, conv);

  if (existed) {
    const idx = list.findIndex((c) => c.id === conv.id);
    if (idx !== -1) {
      list[idx] = conv;
      const okPrev = idx === 0 || compareConversations(list[idx - 1], conv) <= 0;
      const okNext = idx === list.length - 1 || compareConversations(conv, list[idx + 1]) <= 0;
      if (okPrev && okNext) return;
      list.splice(idx, 1);
    }
  }

  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareConversations(list[mid], conv) <= 0) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, conv);
  indexedConvsRef = list;
  indexedConvsLen = list.length;
}

export interface AppendMessageResult {
  replacedId: string | null;
  isNew: boolean;
  insertedAtEnd: boolean;
}

function statusRank(status: string | undefined): number {
  switch (status) {
    case "sending":
      return 1;
    case "sent":
      return 2;
    case "delivered":
      return 3;
    case "read":
    case "seen":
      return 4;
    default:
      return 0;
  }
}

export function pickMonotonicStatus(
  prevStatus: string | undefined,
  nextStatus: string | undefined,
  isSelf: boolean,
  platform?: string
): string {
  if (!isSelf) return nextStatus || prevStatus || "delivered";
  if (!prevStatus) return nextStatus || "sent";
  if (!nextStatus) return prevStatus;
  if (platform === "telegram" && prevStatus === "delivered" && nextStatus === "sent") {
    return "sent";
  }
  return statusRank(nextStatus) >= statusRank(prevStatus) ? nextStatus : prevStatus;
}

export function normalizeIncomingMessage(raw: ChatMessage, prev?: ChatMessage): ChatMessage {
  const inlineButtons =
    raw.inlineButtons !== undefined
      ? raw.inlineButtons
      : raw.inlineKeyboard !== undefined
        ? raw.inlineKeyboard
        : prev?.inlineButtons;
  const isEdited = Boolean(raw.isEdited || raw.edited || prev?.isEdited);
  const recalled = Boolean(raw.recalled || raw.status === "recalled" || prev?.recalled);
  if (recalled) {
    return {
      ...(prev || ({} as ChatMessage)),
      ...raw,
      id: String(raw.id),
      recalled: true,
      text: raw.text || "Tin nhắn đã được thu hồi",
      mediaType: null,
      mediaUrl: null,
      fullMediaUrl: null,
      inlineButtons: [],
      reactions: [],
    };
  }
  const isSelf = raw.isSelf !== undefined ? Boolean(raw.isSelf) : Boolean(prev?.isSelf);
  const platform = raw.platform || prev?.platform;
  const nextMediaType = raw.mediaType != null ? raw.mediaType : (prev?.mediaType ?? null);
  const nextMediaUrl = raw.mediaUrl != null ? raw.mediaUrl : (prev?.mediaUrl ?? null);
  const mediaUrlSwapped = Boolean(prev?.mediaUrl && raw.mediaUrl && raw.mediaUrl !== prev.mediaUrl);
  const nextFullMediaUrl =
    raw.fullMediaUrl != null
      ? raw.fullMediaUrl
      : mediaUrlSwapped
        ? null
        : (prev?.fullMediaUrl ?? null);

  return {
    ...(prev || ({} as ChatMessage)),
    ...raw,
    id: String(raw.id),
    isSelf,
    isEdited,
    status: pickMonotonicStatus(prev?.status, raw.status, isSelf, platform),
    mediaType: nextMediaType,
    mediaUrl: nextMediaUrl,
    fullMediaUrl: nextFullMediaUrl,
    replyTo: raw.replyTo != null ? raw.replyTo : (prev?.replyTo ?? null),
    replyToId: raw.replyToId != null ? raw.replyToId : (prev?.replyToId ?? null),
    reactions: raw.reactions != null ? raw.reactions : prev?.reactions,
    inlineButtons,
  };
}

export function appendMessageLocal(
  rawMsg: ChatMessage,
  replaceLocalId?: string | null
): AppendMessageResult {
  const list = state.messagesByConv[rawMsg.convId] || [];
  const msgIdStr = String(rawMsg.id);
  let replacedId: string | null = null;
  let replacedPrev: ChatMessage | undefined;

  if (replaceLocalId && String(replaceLocalId) !== msgIdStr) {
    const replaceStr = String(replaceLocalId);
    const rIdx = list.findIndex((m) => String(m.id) === replaceStr);
    if (rIdx !== -1) {
      replacedId = replaceStr;
      replacedPrev = list[rIdx];
      list.splice(rIdx, 1);
    }
  }

  if (rawMsg.isSelf && !isTemporaryMessageId(rawMsg.id)) {
    const msgTextTrim = String(rawMsg.text || "").trim();
    const dupIdx = list.findIndex(
      (m) =>
        m.isSelf &&
        String(m.id) !== msgIdStr &&
        ((rawMsg.cliMsgId && m.cliMsgId && String(m.cliMsgId) === String(rawMsg.cliMsgId)) ||
          (isTemporaryMessageId(m.id) &&
            String(m.text || "").trim() === msgTextTrim &&
            Math.abs((m.timestamp || 0) - (rawMsg.timestamp || 0)) < 25000))
    );
    if (dupIdx !== -1) {
      if (!replacedId) replacedId = String(list[dupIdx].id);
      if (!replacedPrev) replacedPrev = list[dupIdx];
      list.splice(dupIdx, 1);
    }
  }

  const idx = list.findIndex((m) => String(m.id) === msgIdStr);
  const msg = normalizeIncomingMessage(rawMsg, idx !== -1 ? list[idx] : replacedPrev);

  let isNew = false;
  let insertedAtEnd = false;
  if (idx === -1) {
    isNew = !replacedId;
    const len = list.length;
    if (len === 0 || msg.timestamp >= list[len - 1].timestamp) {
      list.push(msg);
      insertedAtEnd = true;
    } else {
      let insertAt = len;
      while (insertAt > 0 && list[insertAt - 1].timestamp > msg.timestamp) {
        insertAt--;
      }
      list.splice(insertAt, 0, msg);
      insertedAtEnd = insertAt === list.length - 1;
    }
  } else {
    list[idx] = msg;
  }
  state.messagesByConv[msg.convId] = list;
  return { replacedId, isNew, insertedAtEnd };
}

const MAX_INACTIVE_BG_MESSAGES = 30;

/**
 * Releases heavy non-active JS message arrays and transient drawer buffers when
 * ZTChat enters background/tray mode; sidecar still retains full history for instant reload.
 */
export function compactFrontendMemory(trayHidden: boolean) {
  state.mediaDrawerOpen = false;
  state.botMenuOpen = false;
  state.quickReplyOpen = false;
  state.quickReplyAdding = false;
  state.contextMenu = null;
  state.expandedReactionMsgId = null;
  state.gifSearchQuery = "";
  state.gifSearchResults = [];
  state.gifSearchLoading = false;
  state.zaloStickerQuery = "";
  state.zaloStickers = [];
  state.chatInfoByConv = state.selectedConvId && state.chatInfoByConv[state.selectedConvId]
    ? { [state.selectedConvId]: state.chatInfoByConv[state.selectedConvId] }
    : {};

  for (const cid of Object.keys(state.messagesByConv)) {
    const arr = state.messagesByConv[cid];
    if (!Array.isArray(arr)) continue;
    const cap = cid === state.selectedConvId ? (trayHidden ? 80 : 120) : MAX_INACTIVE_BG_MESSAGES;
    if (arr.length > cap) {
      state.messagesByConv[cid] = arr.slice(arr.length - cap);
    }
  }
}
