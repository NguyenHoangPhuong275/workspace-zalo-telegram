import { EMOJI_CATEGORIES } from "./emoji";
import { isTempLocalId } from "./utils";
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
  TypingEntry,
  ZaloStickerItem,
} from "./types";

const THEME_STORAGE_KEY = "zt_hub_theme";

function loadSavedTheme(): AppTheme {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "obsidian" || raw === "midnight" || raw === "daylight") return raw;
  } catch {}
  return "obsidian";
}

export function applyAppTheme(theme: AppTheme, persist = true) {
  state.theme = theme;
  document.documentElement.setAttribute("data-theme", theme);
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
  sidebarCollapsed: boolean;
  subFilter: ConvSubFilter;
  searchQuery: string;
  convRenderLimit: number;
  remoteSearchResults: TelegramSearchResult[];
  remoteSearchLoading: boolean;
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
  replyKeyboardCollapsedByConv: Record<string, boolean>;
  botAlert: { title: string; message: string } | null;
  lightbox: LightboxState;
  showScrollFab: boolean;
  editingTags: boolean;
  tagDraft: string;
  toast: string | null;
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
  sidebarCollapsed: false,
  subFilter: "all",
  searchQuery: "",
  convRenderLimit: 120,
  remoteSearchResults: [],
  remoteSearchLoading: false,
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
  editingTags: false,
  tagDraft: "",
  toast: null,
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

const pendingFlags: RenderFlags = {};
let rafHandle: number | null = null;
let flushCallback: ((flags: RenderFlags) => void) | null = null;
let toastTimer: number | null = null;
const lastRegionHtml: Record<string, string> = {};

export function setRenderFlusher(fn: (flags: RenderFlags) => void) {
  flushCallback = fn;
}

export function scheduleRender(flags: RenderFlags) {
  for (const [key, val] of Object.entries(flags) as [keyof RenderFlags, boolean | undefined][]) {
    if (val) pendingFlags[key] = true;
  }
  if (rafHandle !== null) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = null;
    const batch: RenderFlags = { ...pendingFlags };
    for (const key of Object.keys(pendingFlags) as (keyof RenderFlags)[]) {
      pendingFlags[key] = false;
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

export function clearRegionHtml(key: string, el: HTMLElement | null) {
  lastRegionHtml[key] = "";
  if (el) el.innerHTML = "";
}

export function showToast(msg: string) {
  state.toast = msg;
  scheduleRender({ toast: true });
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    scheduleRender({ toast: true });
  }, 3200);
}

export function accountById(id: string): PublicAccount | undefined {
  return state.accounts.find((a) => a.id === id);
}

export function activeConversation(): Conversation | undefined {
  return state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;
}

export function activeTelegramAccountId(): string | null {
  const conv = activeConversation();
  if (conv?.platform === "telegram") return conv.accountId;
  return state.accounts.find((a) => a.platform === "telegram")?.id || null;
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
  const active = entries.filter((e) => e.expiresAt > now);
  if (active.length === 0) return "";
  const verb = formatTypingAction(active[0].actionType);
  if (!isGroup) {
    return `${verb}...`;
  }
  const names = active.map((e) => e.senderName || "Ai đó");
  if (names.length === 1) return `${names[0]} ${verb}...`;
  if (names.length === 2) return `${names[0]} và ${names[1]} ${verb}...`;
  return `${names[0]}, ${names[1]} và ${names.length - 2} người khác ${verb}...`;
}

export function getLibraryForAccount(accountId: string | null): TelegramLibraryState | null {
  return accountId ? state.librariesByAccount[accountId] || null : null;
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

export function filteredConversations(): Conversation[] {
  const rawQ = state.searchQuery.trim().toLowerCase();
  const cleanQ = rawQ.replace(/^@+/, "");
  let activeFolder: { accountId: string; folder: TelegramFolder } | null = null;
  if (state.selectedFolderKey.startsWith("folder:")) {
    const parts = state.selectedFolderKey.split(":");
    const fAccId = parts[1];
    const fId = Number(parts[2]);
    const found = (state.foldersByAccount[fAccId] || []).find((f) => f.id === fId);
    if (found) activeFolder = { accountId: fAccId, folder: found };
  }

  return state.conversations.filter((c) => {
    if (state.selectedAccountId && c.accountId !== state.selectedAccountId) return false;
    if (state.railView === "zalo" && c.platform !== "zalo") return false;
    if (state.railView === "telegram" && c.platform !== "telegram") return false;
    if (state.railView === "unread" && c.unreadCount <= 0) return false;

    if (!rawQ) {
      if (state.selectedFolderKey === "archived") {
        if (!c.isArchived) return false;
      } else if (activeFolder) {
        if (!matchesTelegramFolder(c, activeFolder.accountId, activeFolder.folder)) return false;
      }
    }

    if (state.subFilter === "unread" && c.unreadCount <= 0) return false;
    if (state.subFilter === "user" && c.threadType !== "user") return false;
    if (state.subFilter === "group" && c.threadType === "user") return false;

    if (rawQ) {
      const acc = accountById(c.accountId);
      const hay = [
        c.title,
        c.username || "",
        c.username ? `@${c.username}` : "",
        c.lastMessageText,
        c.lastMessageSender,
        acc?.label || "",
        ...(c.tags || []),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(rawQ) && (!cleanQ || !hay.includes(cleanQ))) return false;
    }
    return true;
  });
}

export function upsertAccountLocal(acc: PublicAccount) {
  const idx = state.accounts.findIndex((a) => a.id === acc.id);
  if (idx === -1) state.accounts.push(acc);
  else state.accounts[idx] = acc;
}

export function upsertConversationLocal(conv: Conversation) {
  const idx = state.conversations.findIndex((c) => c.id === conv.id);
  if (idx === -1) state.conversations.push(conv);
  else state.conversations[idx] = conv;
  state.conversations.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
  });
}

export function appendMessageLocal(msg: ChatMessage, replaceLocalId?: string | null) {
  const list = state.messagesByConv[msg.convId] || [];

  if (replaceLocalId && String(replaceLocalId) !== String(msg.id)) {
    const rIdx = list.findIndex((m) => String(m.id) === String(replaceLocalId));
    if (rIdx !== -1) list.splice(rIdx, 1);
  }

  if (msg.isSelf && !isTempLocalId(msg.id)) {
    const dupIdx = list.findIndex(
      (m) =>
        m.isSelf &&
        String(m.id) !== String(msg.id) &&
        ((msg.cliMsgId && m.cliMsgId && String(m.cliMsgId) === String(msg.cliMsgId)) ||
          (isTempLocalId(m.id) &&
            String(m.text || "").trim() === String(msg.text || "").trim() &&
            Math.abs((m.timestamp || 0) - (msg.timestamp || 0)) < 25000))
    );
    if (dupIdx !== -1) list.splice(dupIdx, 1);
  }

  const idx = list.findIndex((m) => String(m.id) === String(msg.id));
  if (idx === -1) {
    list.push(msg);
    list.sort((a, b) => a.timestamp - b.timestamp);
  } else {
    list[idx] = msg;
  }
  state.messagesByConv[msg.convId] = list;
}
