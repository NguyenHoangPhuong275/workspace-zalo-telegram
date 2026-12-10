import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import {
  EMOJI_CATEGORIES,
  FALLBACK_TELEGRAM_REACTIONS,
  QUICK_REACTIONS,
  canonicalReactionEmoji,
  displayReactionEmoji,
  peerPalette,
} from "./emoji";
import { ICONS } from "./icons";
import type {
  AuthFlowPayload,
  BridgePushEvent,
  BridgeStateResponse,
  ChatMessage,
  Conversation,
  Platform,
  PublicAccount,
  ReplyPreview,
  RuntimeStats,
  StagedAttachment,
  TelegramGifItem,
  TelegramLibraryState,
  TelegramStickerItem,
  TypingEventPayload,
} from "./types";

type RailView = "all" | "zalo" | "telegram" | "unread";
type ConvSubFilter = "all" | "unread" | "user" | "group";
type MediaDrawerTab = "emoji" | "sticker" | "gif";

interface RenderFlags {
  rail?: boolean;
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

const ALL_REGIONS: RenderFlags = {
  rail: true,
  convHeader: true,
  convList: true,
  chatHeader: true,
  chatMessages: true,
  composer: true,
  mediaDrawer: true,
  modal: true,
  lightbox: true,
  toast: true,
};

interface AddModalState {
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

interface AppState {
  accounts: PublicAccount[];
  conversations: Conversation[];
  messagesByConv: Record<string, ChatMessage[]>;
  librariesByAccount: Record<string, TelegramLibraryState>;
  runtimeStats: RuntimeStats | null;
  railView: RailView;
  selectedAccountId: string | null;
  subFilter: ConvSubFilter;
  searchQuery: string;
  selectedConvId: string | null;
  loadingMessages: boolean;
  sendingMessage: boolean;
  uploadingFile: boolean;
  draftByConv: Record<string, string>;
  replyByConv: Record<string, ReplyPreview | null>;
  attachmentByConv: Record<string, StagedAttachment | null>;
  typingByConv: Record<string, { senderName: string; expiresAt: number }>;
  mediaDrawerOpen: boolean;
  mediaDrawerTab: MediaDrawerTab;
  emojiCategory: string;
  activeStickerTab: string; // "favorites" | "recent" | setId
  gifSearchQuery: string;
  gifSearchResults: TelegramGifItem[];
  gifSearchLoading: boolean;
  expandedReactionMsgId: string | null;
  lightboxUrl: string | null;
  showScrollFab: boolean;
  editingTags: boolean;
  tagDraft: string;
  toast: string | null;
  modal: AddModalState;
}

const state: AppState = {
  accounts: [],
  conversations: [],
  messagesByConv: {},
  librariesByAccount: {},
  runtimeStats: null,
  railView: "all",
  selectedAccountId: null,
  subFilter: "all",
  searchQuery: "",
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
  lightboxUrl: null,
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

let toastTimer: number | null = null;
let gifSearchTimer: number | null = null;
const typingTimers = new Map<string, number>();
const refreshedOnSyncAccounts = new Set<string>();
const requestedLibAccounts = new Set<string>();
const requestedStickerSets = new Set<string>();

const pendingFlags: RenderFlags = {};
let rafHandle: number | null = null;
const lastRegionHtml: Record<string, string> = {};

function scheduleRender(flags: RenderFlags) {
  if (flags.rail) pendingFlags.rail = true;
  if (flags.convHeader) pendingFlags.convHeader = true;
  if (flags.convList) pendingFlags.convList = true;
  if (flags.chatHeader) pendingFlags.chatHeader = true;
  if (flags.chatMessages) pendingFlags.chatMessages = true;
  if (flags.composer) pendingFlags.composer = true;
  if (flags.mediaDrawer) pendingFlags.mediaDrawer = true;
  if (flags.modal) pendingFlags.modal = true;
  if (flags.lightbox) pendingFlags.lightbox = true;
  if (flags.toast) pendingFlags.toast = true;
  if (flags.scrollToBottom) pendingFlags.scrollToBottom = true;

  if (rafHandle !== null) return;
  rafHandle = requestAnimationFrame(() => {
    rafHandle = null;
    const batch: RenderFlags = { ...pendingFlags };
    pendingFlags.rail = false;
    pendingFlags.convHeader = false;
    pendingFlags.convList = false;
    pendingFlags.chatHeader = false;
    pendingFlags.chatMessages = false;
    pendingFlags.composer = false;
    pendingFlags.mediaDrawer = false;
    pendingFlags.modal = false;
    pendingFlags.lightbox = false;
    pendingFlags.toast = false;
    pendingFlags.scrollToBottom = false;
    flushRender(batch);
  });
}

function showToast(msg: string) {
  state.toast = msg;
  scheduleRender({ toast: true });
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    scheduleRender({ toast: true });
  }, 3200);
}

async function bridgeCall<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return await invoke<T>("bridge_call", { method, params });
}

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function linkifyMessageText(raw: string): string {
  const urlRe = /(https?:\/\/[^\s<>"']+)/gi;
  let out = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(raw)) !== null) {
    out += escapeHtml(raw.slice(lastIndex, match.index));
    const url = match[1];
    out += `<a class="msg-link" data-action="open-url" data-url="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
    lastIndex = match.index + url.length;
  }
  out += escapeHtml(raw.slice(lastIndex));
  return out;
}

function initials(name: string): string {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatBadge(n: number): string {
  const val = Math.max(0, Math.floor(Number(n) || 0));
  if (val > 99) return "99+";
  return String(val);
}

function formatMembers(n: number): string {
  return Number(n).toLocaleString("vi-VN");
}

function formatShortTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return "Hôm qua";
  }
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
}

function formatDateHeading(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Hôm nay";
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Hôm qua";
  return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function accountById(id: string): PublicAccount | undefined {
  return state.accounts.find((a) => a.id === id);
}

function activeTelegramAccountId(): string | null {
  const conv = state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;
  if (conv?.platform === "telegram") return conv.accountId;
  const firstTg = state.accounts.find((a) => a.platform === "telegram");
  return firstTg?.id || null;
}

function getLibraryForAccount(accountId: string | null): TelegramLibraryState | null {
  if (!accountId) return null;
  return state.librariesByAccount[accountId] || null;
}

function ensureLibraryRequested(accountId: string | null, force = false) {
  if (!accountId) return;
  if (!force && requestedLibAccounts.has(accountId)) return;
  requestedLibAccounts.add(accountId);
  invoke("telegram_load_library", { accountId }).catch(() => {});
}

function statusLabel(status: string): string {
  switch (status) {
    case "online":
      return "Trực tuyến";
    case "connecting":
      return "Đang kết nối...";
    case "reconnecting":
      return "Đang nối lại...";
    case "error":
      return "Lỗi kết nối";
    default:
      return "Ngoại tuyến";
  }
}

function isVideoUrl(url: string | null): boolean {
  return Boolean(url && /\.(mp4|webm)(\?|$)/i.test(url));
}

function isAudioUrl(url: string | null): boolean {
  return Boolean(url && /\.(ogg|oga|mp3|m4a)(\?|$)/i.test(url));
}

function isImageMedia(msg: ChatMessage): boolean {
  if (!msg.mediaUrl) return false;
  if (isVideoUrl(msg.mediaUrl) || isAudioUrl(msg.mediaUrl)) return false;
  if (msg.mediaType === "Ảnh" || msg.mediaType === "Sticker") return true;
  return /\.(png|jpe?g|webp|gif)(\?|$)/i.test(msg.mediaUrl);
}

function isTempLocalId(id: string): boolean {
  const s = String(id || "");
  return s.includes(".") || s.startsWith("local_");
}

function filteredConversations(): Conversation[] {
  const q = state.searchQuery.trim().toLowerCase();
  return state.conversations.filter((c) => {
    if (state.selectedAccountId && c.accountId !== state.selectedAccountId) return false;
    if (state.railView === "zalo" && c.platform !== "zalo") return false;
    if (state.railView === "telegram" && c.platform !== "telegram") return false;
    if (state.railView === "unread" && c.unreadCount <= 0) return false;

    if (state.subFilter === "unread" && c.unreadCount <= 0) return false;
    if (state.subFilter === "user" && c.threadType !== "user") return false;
    if (state.subFilter === "group" && c.threadType === "user") return false;

    if (q) {
      const acc = accountById(c.accountId);
      const hay = [c.title, c.lastMessageText, c.lastMessageSender, acc?.label || "", ...(c.tags || [])]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function upsertAccountLocal(acc: PublicAccount) {
  const idx = state.accounts.findIndex((a) => a.id === acc.id);
  if (idx === -1) state.accounts.push(acc);
  else state.accounts[idx] = acc;
}

function upsertConversationLocal(conv: Conversation) {
  const idx = state.conversations.findIndex((c) => c.id === conv.id);
  if (idx === -1) state.conversations.push(conv);
  else state.conversations[idx] = conv;
  state.conversations.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
  });
}

function appendMessageLocal(msg: ChatMessage, replaceLocalId?: string | null) {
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

async function loadInitialState() {
  try {
    const res = await bridgeCall<BridgeStateResponse>("get_state");
    state.accounts = res.accounts || [];
    state.conversations = res.conversations || [];
    state.librariesByAccount = res.libraries || {};
    scheduleRender({
      rail: true,
      convHeader: true,
      convList: true,
      chatHeader: true,
      chatMessages: true,
      composer: true,
      mediaDrawer: true,
    });
    const webAccounts = state.accounts.filter((a) => a.mode === "webview").map((a) => a.id);
    if (webAccounts.length > 0) {
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          for (const id of webAccounts) {
            invoke("ensure_account_webview", { accountId: id }).catch(() => {});
          }
        }, 100);
      });
    }
  } catch (err) {
    showToast(`Lỗi tải dữ liệu bridge: ${String(err)}`);
  }
}

async function pollRuntimeStats() {
  try {
    state.runtimeStats = await invoke<RuntimeStats>("get_runtime_stats");
    const el = document.getElementById("telemetry-box");
    if (el && state.runtimeStats) {
      el.innerHTML = renderTelemetryInner(state.runtimeStats);
    }
  } catch {}
}

async function selectConversation(convId: string) {
  state.selectedConvId = convId;
  state.editingTags = false;
  state.mediaDrawerOpen = false;
  state.expandedReactionMsgId = null;
  state.showScrollFab = false;
  state.loadingMessages = true;
  scheduleRender({
    convList: true,
    chatHeader: true,
    chatMessages: true,
    composer: true,
    mediaDrawer: true,
    scrollToBottom: true,
  });

  try {
    const res = await bridgeCall<{ convId: string; messages: ChatMessage[] }>("get_messages", {
      convId,
      refresh: true,
      limit: 50,
    });
    state.messagesByConv[convId] = res.messages || [];
    const conv = state.conversations.find((c) => c.id === convId);
    if (conv?.platform === "telegram") {
      invoke("telegram_fetch_history", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        limit: 50,
      }).catch(() => {});
    }
    if (conv && conv.unreadCount > 0) {
      const readRes = await bridgeCall<{ conversation: Conversation | null }>("mark_read", { convId });
      if (readRes.conversation) upsertConversationLocal(readRes.conversation);
      if (conv.platform === "telegram") {
        invoke("telegram_mark_read", {
          accountId: conv.accountId,
          peerId: conv.peerId,
        }).catch(() => {});
      }
      scheduleRender({ rail: true, convList: true });
    }
  } catch (err) {
    showToast(`Không tải được lịch sử tin nhắn: ${String(err)}`);
  } finally {
    state.loadingMessages = false;
    scheduleRender({ chatMessages: true, scrollToBottom: true });
  }
}

function scrollMessagesToBottom(smooth = false) {
  requestAnimationFrame(() => {
    const scroller = document.getElementById("messages-scroll");
    if (!scroller) return;
    if (smooth) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    state.showScrollFab = false;
    const fab = document.getElementById("scroll-bottom-fab");
    if (fab) fab.classList.remove("visible");
  });
}

async function stageFileForActiveConv(file: File) {
  const convId = state.selectedConvId;
  if (!convId || !file) return;
  if (file.size > 16 * 1024 * 1024) {
    showToast("Tệp vượt quá giới hạn 16 MB.");
    return;
  }
  state.uploadingFile = true;
  scheduleRender({ composer: true });
  try {
    const buf = await file.arrayBuffer();
    const bytes = Array.from(new Uint8Array(buf));
    const safeName = file.name || `image_${Date.now()}.png`;
    const staged = await invoke<{ mediaKey: string; filePath: string; previewUrl: string }>("stage_upload_file", {
      filename: safeName,
      bytes,
    });
    const mimeType = file.type || "application/octet-stream";
    state.attachmentByConv[convId] = {
      mediaKey: staged.mediaKey,
      filePath: staged.filePath,
      previewUrl: staged.previewUrl,
      filename: safeName,
      mimeType,
      isImage: /^image\//i.test(mimeType) || /\.(png|jpe?g|webp|gif)$/i.test(safeName),
    };
  } catch (err) {
    showToast(`Không đính kèm được tệp: ${String(err)}`);
  } finally {
    state.uploadingFile = false;
    scheduleRender({ composer: true });
  }
}

async function sendCurrentMessage() {
  const convId = state.selectedConvId;
  if (!convId || state.sendingMessage) return;
  const text = (state.draftByConv[convId] || "").trim();
  const attachment = state.attachmentByConv[convId] || null;
  const reply = state.replyByConv[convId] || null;
  if (!text && !attachment) return;

  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;

  const hadChrome = Boolean(reply || attachment);
  const hadDrawer = state.mediaDrawerOpen;
  state.sendingMessage = true;
  state.mediaDrawerOpen = false;
  state.draftByConv[convId] = "";
  state.replyByConv[convId] = null;
  state.attachmentByConv[convId] = null;

  const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  if (ta) {
    ta.value = "";
    syncComposerControls(ta);
  }
  if (hadChrome) scheduleRender({ composer: true });
  if (hadDrawer) scheduleRender({ mediaDrawer: true });

  try {
    if (conv.platform === "telegram") {
      await invoke("telegram_send_message", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        text,
        replyToId: reply?.id || null,
        mediaKey: attachment?.mediaKey || null,
        filename: attachment?.filename || null,
        mimeType: attachment?.mimeType || null,
      });
    } else {
      const res = await bridgeCall<{ message: ChatMessage; conversation: Conversation; replaceLocalId?: string }>(
        "send_message",
        {
          convId,
          text,
          replyToId: reply?.id || null,
          filePath: attachment?.filePath || null,
          filename: attachment?.filename || null,
          previewUrl: attachment?.previewUrl || null,
        }
      );
      if (res.message) appendMessageLocal(res.message, res.replaceLocalId);
      if (res.conversation) upsertConversationLocal(res.conversation);
      scheduleRender({ convList: true, chatMessages: true, scrollToBottom: true });
    }
  } catch (err) {
    state.draftByConv[convId] = text;
    if (reply) state.replyByConv[convId] = reply;
    if (attachment) state.attachmentByConv[convId] = attachment;
    scheduleRender({ composer: true });
    showToast(`Gửi tin thất bại: ${String(err)}`);
  } finally {
    state.sendingMessage = false;
    const taAfter = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (taAfter) syncComposerControls(taAfter);
    scheduleRender({ scrollToBottom: true });
  }
}

async function handleSendSticker(stickerId: string) {
  const convId = state.selectedConvId;
  if (!convId || !stickerId) return;
  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;
  if (conv.platform !== "telegram") {
    showToast("Nhãn dán Telegram chỉ gửi trực tiếp trong hội thoại Telegram.");
    return;
  }
  const reply = state.replyByConv[convId] || null;
  state.replyByConv[convId] = null;
  state.mediaDrawerOpen = false;
  scheduleRender({ mediaDrawer: true, composer: Boolean(reply) });
  try {
    await invoke("telegram_send_sticker", {
      accountId: conv.accountId,
      peerId: conv.peerId,
      stickerId,
      replyToId: reply?.id || null,
    });
  } catch (err) {
    showToast(`Gửi nhãn dán thất bại: ${String(err)}`);
  }
}

async function handleSendGif(gifId: string) {
  const convId = state.selectedConvId;
  if (!convId || !gifId) return;
  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;
  if (conv.platform !== "telegram") {
    showToast("GIF Telegram chỉ gửi trực tiếp trong hội thoại Telegram.");
    return;
  }
  const reply = state.replyByConv[convId] || null;
  state.replyByConv[convId] = null;
  state.mediaDrawerOpen = false;
  scheduleRender({ mediaDrawer: true, composer: Boolean(reply) });
  try {
    await invoke("telegram_send_gif", {
      accountId: conv.accountId,
      peerId: conv.peerId,
      gifId,
      replyToId: reply?.id || null,
    });
  } catch (err) {
    showToast(`Gửi GIF thất bại: ${String(err)}`);
  }
}

async function handleToggleReaction(msgId: string, cliMsgId: string, emoji: string, currentlySelf: boolean) {
  const convId = state.selectedConvId;
  if (!convId || !msgId || !emoji) return;
  if (isTempLocalId(msgId)) {
    showToast("Tin nhắn đang được gửi, thử lại sau giây lát.");
    return;
  }
  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;

  if (state.expandedReactionMsgId) {
    state.expandedReactionMsgId = null;
    scheduleRender({ chatMessages: true });
  }

  const canon = canonicalReactionEmoji(emoji);
  try {
    if (conv.platform === "telegram") {
      await bridgeCall("send_reaction", {
        convId,
        msgId,
        emoji: canon,
        remove: currentlySelf,
      });
      invoke("telegram_send_reaction", {
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: msgId,
        emoji: canon,
        remove: currentlySelf,
      }).catch((err) => showToast(`Không thả được cảm xúc: ${String(err)}`));
    } else {
      await bridgeCall("send_reaction", {
        convId,
        msgId,
        cliMsgId,
        emoji: canon,
        remove: currentlySelf,
      });
    }
  } catch (err) {
    showToast(`Thả cảm xúc thất bại: ${String(err)}`);
  }
}

function openMediaDrawer(tab: MediaDrawerTab) {
  if (state.mediaDrawerOpen && state.mediaDrawerTab === tab) {
    state.mediaDrawerOpen = false;
    scheduleRender({ mediaDrawer: true, composer: true });
    return;
  }
  state.mediaDrawerOpen = true;
  state.mediaDrawerTab = tab;
  const tgAccId = activeTelegramAccountId();
  if (tgAccId) {
    ensureLibraryRequested(tgAccId, false);
    const lib = getLibraryForAccount(tgAccId);
    if (tab === "sticker" && lib) {
      if (state.activeStickerTab === "favorites" && lib.favoriteStickers.length === 0) {
        if (lib.recentStickers.length > 0) {
          state.activeStickerTab = "recent";
        } else if (lib.stickerSets.length > 0) {
          const firstSet = lib.stickerSets[0];
          state.activeStickerTab = firstSet.id;
          if (!requestedStickerSets.has(firstSet.id)) {
            requestedStickerSets.add(firstSet.id);
            invoke("telegram_load_sticker_set", {
              accountId: tgAccId,
              setId: firstSet.id,
              accessHash: firstSet.accessHash,
            }).catch(() => {});
          }
        }
      }
    }
    if (tab === "gif" && (!lib || lib.savedGifs.length === 0) && state.gifSearchResults.length === 0 && !state.gifSearchLoading) {
      triggerGifSearch(state.gifSearchQuery || "funny");
    }
  }
  scheduleRender({ mediaDrawer: true, composer: true });
}

function triggerGifSearch(query: string) {
  const tgAccId = activeTelegramAccountId();
  if (!tgAccId) return;
  state.gifSearchLoading = true;
  scheduleRender({ mediaDrawer: true });
  invoke("telegram_search_gifs", { accountId: tgAccId, query }).catch(() => {
    state.gifSearchLoading = false;
    scheduleRender({ mediaDrawer: true });
  });
}

function insertEmojiIntoDraft(emoji: string) {
  const convId = state.selectedConvId;
  if (!convId) return;
  const input = document.getElementById("composer-input") as HTMLTextAreaElement | null;
  const current = state.draftByConv[convId] || "";
  if (input) {
    const start = input.selectionStart ?? current.length;
    const end = input.selectionEnd ?? current.length;
    const next = current.slice(0, start) + emoji + current.slice(end);
    state.draftByConv[convId] = next;
    input.value = next;
    const cursor = start + emoji.length;
    input.focus();
    try {
      input.setSelectionRange(cursor, cursor);
    } catch {}
    syncComposerControls(input);
  } else {
    state.draftByConv[convId] = current + emoji;
    scheduleRender({ composer: true });
  }
}

function syncComposerControls(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(120, Math.max(34, textarea.scrollHeight))}px`;
  const convId = state.selectedConvId;
  const hasAtt = Boolean(convId && state.attachmentByConv[convId]);
  const sendBtn = document.getElementById("btn-send-msg") as HTMLButtonElement | null;
  if (sendBtn) {
    sendBtn.disabled = state.sendingMessage || (!textarea.value.trim() && !hasAtt);
  }
}

function openAddModal(platform: Platform = "zalo") {
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  scheduleRender({ modal: true });
}

async function cancelActiveModalFlow() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    const flowId = state.modal.flow.flowId;
    try {
      const res = await bridgeCall<{ closeWebviewId?: string }>("auth_cancel", { flowId });
      if (res?.closeWebviewId) {
        invoke("close_account_webview", { accountId: res.closeWebviewId }).catch(() => {});
      }
    } catch {}
  }
}

async function closeAddModal() {
  await cancelActiveModalFlow();
  state.modal.open = false;
  state.modal.flow = null;
  state.modal.busy = false;
  state.modal.error = null;
  scheduleRender({ modal: true });
}

async function startTelegramQr() {
  await cancelActiveModalFlow();
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = {
    flowId: "",
    platform: "telegram",
    state: "starting",
    message: "Đang yêu cầu mã QR từ máy chủ Telegram...",
  };
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ flowId: string; accountId: string }>("telegram_start_qr", {
      label: state.modal.label,
    });
    if (state.modal.flow) {
      state.modal.flow.flowId = res.flowId;
    }
    await invoke("ensure_account_webview", { accountId: res.accountId });
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

async function startZaloQr() {
  state.modal.busy = true;
  state.modal.error = null;
  state.modal.flow = { flowId: "", platform: "zalo", state: "starting", message: "Đang yêu cầu mã QR từ Zalo..." };
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ flowId: string }>("zalo_start_qr", { label: state.modal.label });
    if (state.modal.flow && !state.modal.flow.flowId) {
      state.modal.flow.flowId = res.flowId;
    }
  } catch (err) {
    state.modal.error = String(err);
    state.modal.flow = null;
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

async function submitZaloCredentials() {
  state.modal.busy = true;
  state.modal.error = null;
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ account: PublicAccount }>("zalo_login_credentials", {
      label: state.modal.label,
      cookie: state.modal.zaloCookie,
      imei: state.modal.zaloImei,
    });
    if (res.account) upsertAccountLocal(res.account);
    state.modal.open = false;
    state.modal.zaloCookie = "";
    state.modal.zaloImei = "";
    scheduleRender({ rail: true, modal: true });
    showToast(`Đã thêm tài khoản Zalo: ${res.account?.displayName || ""}`);
  } catch (err) {
    state.modal.error = String(err);
    scheduleRender({ modal: true });
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

function patchLibraryMediaUrlInPlace(accountId: string, targetKind: string, itemId: string, mediaUrl: string) {
  const lib = state.librariesByAccount[accountId];
  if (lib) {
    if (targetKind === "gif") {
      for (const g of lib.savedGifs || []) if (g.id === itemId) g.mediaUrl = mediaUrl;
    } else if (targetKind === "sticker") {
      for (const st of lib.favoriteStickers || []) if (st.id === itemId) st.mediaUrl = mediaUrl;
      for (const st of lib.recentStickers || []) if (st.id === itemId) st.mediaUrl = mediaUrl;
      for (const list of Object.values(lib.stickersBySet || {})) {
        for (const st of list) if (st.id === itemId) st.mediaUrl = mediaUrl;
      }
    } else if (targetKind === "set") {
      for (const s of lib.stickerSets || []) if (s.id === itemId) s.thumbUrl = mediaUrl;
    }
  }
  if (targetKind === "gif") {
    for (const g of state.gifSearchResults) if (g.id === itemId) g.mediaUrl = mediaUrl;
  }

  // Patch ONLY the single matching slot in the open drawer so playing GIFs/videos never restart!
  if (!state.mediaDrawerOpen) return;
  const slots = document.querySelectorAll<HTMLElement>(`[data-lib-slot="${CSS.escape(`${targetKind}:${itemId}`)}"]`);
  slots.forEach((slot) => {
    if (targetKind === "gif" || isVideoUrl(mediaUrl)) {
      slot.innerHTML = `<video src="${escapeHtml(mediaUrl)}" autoplay loop muted playsinline></video>`;
    } else if (targetKind === "set") {
      slot.innerHTML = `<img class="pack-tab-img" src="${escapeHtml(mediaUrl)}" alt="" />`;
    } else {
      slot.innerHTML = `<img src="${escapeHtml(mediaUrl)}" alt="" decoding="async" />`;
    }
  });
}

function handleBridgePush(push: BridgePushEvent) {
  switch (push.event) {
    case "auth_flow": {
      const payload = push.payload as AuthFlowPayload;
      if (state.modal.open) {
        if (!state.modal.flow?.flowId || state.modal.flow.flowId === payload.flowId) {
          state.modal.flow = payload;
          if (payload.state === "error") {
            state.modal.error = payload.error || payload.message || "Lỗi xác thực.";
          }
          if (payload.state === "success" && payload.account) {
            upsertAccountLocal(payload.account);
            state.modal.open = false;
            state.modal.flow = null;
            state.modal.label = "";
            scheduleRender({ rail: true, modal: true });
            showToast(
              `Đã kết nối ${payload.account.platform === "zalo" ? "Zalo" : "Telegram"}: ${payload.account.displayName}`
            );
          } else {
            scheduleRender({ modal: true });
          }
        }
      }
      break;
    }
    case "account_updated": {
      const acc = push.payload as PublicAccount;
      if (acc?.id) {
        const prev = accountById(acc.id);
        const statusChanged = prev?.status !== acc.status;
        upsertAccountLocal(acc);
        const activeConv = state.selectedConvId
          ? state.conversations.find((c) => c.id === state.selectedConvId)
          : null;
        const affectsActive = Boolean(activeConv && activeConv.accountId === acc.id);
        scheduleRender({
          rail: true,
          chatHeader: affectsActive,
          composer: affectsActive && statusChanged,
        });
      }
      break;
    }
    case "account_removed": {
      const p = push.payload as { accountId: string; accounts: PublicAccount[]; conversations: Conversation[] };
      state.accounts = p.accounts || [];
      state.conversations = p.conversations || [];
      delete state.librariesByAccount[p.accountId];
      if (state.selectedAccountId === p.accountId) state.selectedAccountId = null;
      invoke("close_account_webview", { accountId: p.accountId }).catch(() => {});
      let chatCleared = false;
      if (state.selectedConvId && !state.conversations.some((c) => c.id === state.selectedConvId)) {
        state.selectedConvId = null;
        chatCleared = true;
      }
      scheduleRender({
        rail: true,
        convHeader: true,
        convList: true,
        chatHeader: chatCleared,
        chatMessages: chatCleared,
        composer: chatCleared,
        mediaDrawer: chatCleared,
      });
      break;
    }
    case "conversations_updated": {
      const p = push.payload as { conversations: Conversation[] };
      if (Array.isArray(p.conversations)) {
        state.conversations = p.conversations;
        if (state.selectedConvId) {
          const activeConv = state.conversations.find((c) => c.id === state.selectedConvId);
          if (activeConv?.platform === "telegram" && !refreshedOnSyncAccounts.has(activeConv.accountId)) {
            refreshedOnSyncAccounts.add(activeConv.accountId);
            invoke("telegram_fetch_history", {
              accountId: activeConv.accountId,
              peerId: activeConv.peerId,
              limit: 50,
            }).catch(() => {});
          }
        }
        scheduleRender({ rail: true, convHeader: true, convList: true, chatHeader: true });
      }
      break;
    }
    case "messages_updated": {
      const p = push.payload as { convId: string; messages: ChatMessage[] };
      if (p?.convId && Array.isArray(p.messages)) {
        const hadNone = !(state.messagesByConv[p.convId]?.length);
        state.messagesByConv[p.convId] = p.messages;
        if (state.selectedConvId === p.convId) {
          state.loadingMessages = false;
          scheduleRender({ chatMessages: true, scrollToBottom: hadNone });
        }
      }
      break;
    }
    case "library_updated": {
      const p = push.payload as { accountId: string; library: TelegramLibraryState };
      if (p?.accountId && p.library) {
        state.librariesByAccount[p.accountId] = p.library;
        if (
          state.activeStickerTab === "favorites" &&
          p.library.favoriteStickers.length === 0 &&
          p.library.recentStickers.length > 0
        ) {
          state.activeStickerTab = "recent";
        }
        if (state.mediaDrawerOpen) {
          scheduleRender({ mediaDrawer: true });
        }
      }
      break;
    }
    case "library_media_ready": {
      const p = push.payload as { accountId: string; targetKind: string; itemId: string; mediaUrl: string };
      if (p?.accountId && p.targetKind && p.itemId && p.mediaUrl) {
        patchLibraryMediaUrlInPlace(p.accountId, p.targetKind, p.itemId, p.mediaUrl);
      }
      break;
    }
    case "gif_search_results": {
      const p = push.payload as { accountId: string; query: string; gifs: TelegramGifItem[] };
      if (p) {
        const lib = state.librariesByAccount[p.accountId];
        const cache = lib?.mediaUrlByKey || {};
        state.gifSearchResults = (p.gifs || []).map((g) => ({
          ...g,
          mediaUrl: g.mediaUrl || cache[`gif:${g.id}`] || "",
        }));
        state.gifSearchLoading = false;
        if (state.mediaDrawerOpen && state.mediaDrawerTab === "gif") {
          scheduleRender({ mediaDrawer: true });
        }
      }
      break;
    }
    case "typing": {
      const p = push.payload as TypingEventPayload;
      if (!p?.convId) break;
      const prevTimer = typingTimers.get(p.convId);
      if (prevTimer) window.clearTimeout(prevTimer);
      if (p.active) {
        state.typingByConv[p.convId] = {
          senderName: p.senderName || "",
          expiresAt: Date.now() + 5000,
        };
        const t = window.setTimeout(() => {
          delete state.typingByConv[p.convId];
          typingTimers.delete(p.convId);
          scheduleRender({ convList: true, chatHeader: state.selectedConvId === p.convId });
        }, 5000);
        typingTimers.set(p.convId, t);
      } else {
        delete state.typingByConv[p.convId];
        typingTimers.delete(p.convId);
      }
      scheduleRender({ convList: true, chatHeader: state.selectedConvId === p.convId });
      break;
    }
    case "telegram_qr_authenticated": {
      showToast("Đã đăng nhập Telegram! Đang đồng bộ danh sách hội thoại...");
      break;
    }
    case "send_failed": {
      const p = push.payload as { error?: string };
      showToast(`Không gửi được tin: ${p?.error || "Lỗi gửi tin Telegram"}`);
      break;
    }
    case "reaction_failed": {
      const p = push.payload as { error?: string };
      showToast(`Không thả được cảm xúc: ${p?.error || "Cảm xúc không hợp lệ cho hội thoại này"}`);
      break;
    }
    case "message_new": {
      const p = push.payload as {
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string | null;
      };
      if (p.message) {
        appendMessageLocal(p.message, p.replaceLocalId);
        if (state.typingByConv[p.message.convId]) {
          delete state.typingByConv[p.message.convId];
        }
      }
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          bridgeCall("mark_read", { convId: p.conversation.id }).catch(() => {});
          if (p.conversation.platform === "telegram") {
            invoke("telegram_mark_read", {
              accountId: p.conversation.accountId,
              peerId: p.conversation.peerId,
            }).catch(() => {});
          }
          p.conversation.unreadCount = 0;
        }
        upsertConversationLocal(p.conversation);
      }
      const isActiveConv = Boolean(p.message && state.selectedConvId === p.message.convId);
      scheduleRender({
        rail: true,
        convList: true,
        chatMessages: isActiveConv,
        scrollToBottom: isActiveConv && Boolean(p.message?.isSelf),
      });
      break;
    }
  }
}

function renderTelemetryInner(stats: RuntimeStats | null): string {
  if (!stats) {
    return `<span class="telemetry-main">RAM: đang đo...</span><span class="telemetry-sub">App + WebView2 + Sidecar</span>`;
  }
  return `
    <span class="telemetry-main">RAM: ${stats.totalPrivateMb.toFixed(1)} MB Priv</span>
    <span class="telemetry-sub">${stats.totalWorkingSetMb.toFixed(1)} MB WS · ${stats.processCount} tiến trình</span>
  `;
}

function renderAvatar(
  title: string,
  avatarUrl: string,
  platform: Platform | null,
  options: { size?: "sm" | "md" | "lg" | "default"; seed?: string; isOnline?: boolean; showBadge?: boolean } = {}
): string {
  const { size = "default", seed = title, isOnline = false, showBadge = true } = options;
  const pal = peerPalette(seed);
  const sizeClass = size === "default" ? "" : ` size-${size}`;
  const badgeSvg = platform === "zalo" ? ICONS.zaloMark : ICONS.telegramMark;
  const imgTag = avatarUrl
    ? `<img src="${escapeHtml(avatarUrl)}" alt="" decoding="async" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;" onerror="this.remove()" />`
    : "";
  return `
    <div class="avatar${sizeClass}">
      <div class="avatar-inner" style="position:relative;background:${pal.bg}">
        <span class="avatar-initials">${escapeHtml(initials(title))}</span>
        ${imgTag}
      </div>
      ${isOnline ? `<span class="online-ring"></span>` : ""}
      ${showBadge && platform ? `<span class="channel-stamp ${platform}">${badgeSvg}</span>` : ""}
    </div>
  `;
}

function renderRailBodyHtml(): string {
  const activeConvs = state.conversations.filter((c) => !c.isMuted);
  const convUnread = activeConvs.reduce((s, c) => s + (c.unreadCount || 0), 0);
  const webviewOnlyUnread = state.accounts
    .filter((a) => a.mode === "webview" && (a.conversationCount || 0) === 0)
    .reduce((s, a) => s + (a.unreadTotal || 0), 0);
  const totalUnread = convUnread + webviewOnlyUnread;
  const zaloUnread = activeConvs
    .filter((c) => c.platform === "zalo")
    .reduce((s, c) => s + (c.unreadCount || 0), 0);
  const tgUnread =
    activeConvs
      .filter((c) => c.platform === "telegram")
      .reduce((s, c) => s + (c.unreadCount || 0), 0) + webviewOnlyUnread;
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;

  const accountCards =
    state.accounts.length === 0
      ? `
        <div class="rail-empty-box">
          <div class="rail-empty-text">Chưa có tài khoản Zalo hoặc Telegram nào được kết nối.</div>
          <div class="rail-empty-btns">
            <button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Zalo</span></button>
            <button class="btn-secondary" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Telegram</span></button>
          </div>
        </div>
      `
      : state.accounts
          .map((acc) => {
            const isActive = state.selectedAccountId === acc.id;
            return `
              <div class="account-card ${isActive ? "active" : ""}" data-action="select-account" data-account-id="${escapeHtml(acc.id)}">
                ${renderAvatar(acc.label, acc.avatar, acc.platform, { seed: acc.id, isOnline: acc.status === "online" })}
                <div class="account-meta">
                  <div class="account-name-row">
                    <span class="account-name" title="${escapeHtml(acc.displayName)}">${escapeHtml(acc.label)}</span>
                  </div>
                  <div class="account-sub" title="${escapeHtml(acc.error || statusLabel(acc.status))}">
                    ${escapeHtml(acc.error ? "Lỗi phiên" : statusLabel(acc.status))} · ${acc.conversationCount} chat
                  </div>
                </div>
                <div class="account-actions">
                  ${acc.unreadTotal > 0 ? `<span class="count-badge unread">${formatBadge(acc.unreadTotal)}</span>` : ""}
                  <button class="icon-btn" title="${acc.status === "online" ? "Đồng bộ lại" : "Kết nối lại"}" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">${ICONS.refresh}</button>
                  <button class="icon-btn danger" title="Gỡ tài khoản" data-action="remove-account" data-account-id="${escapeHtml(acc.id)}">${ICONS.close}</button>
                </div>
              </div>
            `;
          })
          .join("");

  return `
    <div class="rail-header">
      <div class="brand-cluster">
        <div class="brand-mark">ZT</div>
        <div>
          <div class="brand-title">Chat Hub</div>
          <div class="brand-sub">
            <span class="dot ${onlineCount > 0 ? "online" : "offline"}"></span>
            <span>${onlineCount}/${state.accounts.length} trực tuyến</span>
          </div>
        </div>
      </div>
    </div>

    <div class="rail-cta-wrap">
      <button class="btn-primary" id="btn-add-account" data-action="open-add" data-platform="zalo">
        ${ICONS.plus}
        <span>Thêm tài khoản</span>
      </button>
    </div>

    <div class="rail-section-label"><span>Hộp thư chung</span></div>
    <nav class="nav-list">
      <button class="nav-item ${!state.selectedAccountId && state.railView === "all" ? "active" : ""}" data-action="set-rail-view" data-view="all">
        <span class="nav-item-left"><span class="platform-pill all">${ICONS.inbox}</span><span>Tất cả hội thoại</span></span>
        ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : `<span class="count-badge">${formatBadge(state.conversations.length)}</span>`}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "zalo" ? "active" : ""}" data-action="set-rail-view" data-view="zalo">
        <span class="nav-item-left"><span class="platform-pill zalo">${ICONS.zaloMark}</span><span>Zalo</span></span>
        ${zaloUnread > 0 ? `<span class="count-badge unread">${formatBadge(zaloUnread)}</span>` : ""}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "telegram" ? "active" : ""}" data-action="set-rail-view" data-view="telegram">
        <span class="nav-item-left"><span class="platform-pill telegram">${ICONS.telegramMark}</span><span>Telegram</span></span>
        ${tgUnread > 0 ? `<span class="count-badge unread">${formatBadge(tgUnread)}</span>` : ""}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "unread" ? "active" : ""}" data-action="set-rail-view" data-view="unread">
        <span class="nav-item-left"><span class="platform-pill all">${ICONS.unread}</span><span>Chưa đọc</span></span>
        ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : ""}
      </button>
    </nav>

    <div class="rail-section-label">
      <span>Tài khoản (${state.accounts.length})</span>
    </div>
    <div class="accounts-scroll">
      ${accountCards}
    </div>
  `;
}

function renderFilterPillsHtml(): string {
  return `
    <button class="filter-pill ${state.subFilter === "all" ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
    <button class="filter-pill ${state.subFilter === "unread" ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
    <button class="filter-pill ${state.subFilter === "user" ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
    <button class="filter-pill ${state.subFilter === "group" ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
  `;
}

function renderConversationListHtml(list: Conversation[]): string {
  if (list.length === 0) {
    return `
      <div class="empty-pane">
        <div class="empty-desc">
          ${
            state.accounts.length === 0
              ? "Thêm tài khoản Zalo hoặc Telegram để đồng bộ danh sách hội thoại vào đây."
              : "Không có cuộc trò chuyện nào khớp bộ lọc hiện tại."
          }
        </div>
        ${
          state.accounts.length === 0
            ? `<button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm tài khoản ngay</span></button>`
            : ""
        }
      </div>
    `;
  }

  return list
    .map((c) => {
      const acc = accountById(c.accountId);
      const isActive = state.selectedConvId === c.id;
      const typing = state.typingByConv[c.id];
      const tagsHtml = (c.tags || [])
        .map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`)
        .join("");

      const previewInner = typing
        ? `<span class="conv-typing-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
        : c.lastMessageSender && c.threadType !== "user"
          ? `<span class="conv-preview-sender">${escapeHtml(c.lastMessageSender)}: </span>${escapeHtml(c.lastMessageText || "Chưa có tin nhắn")}`
          : escapeHtml(c.lastMessageText || "Chưa có tin nhắn");

      const badgeHtml =
        c.unreadCount > 0
          ? `<span class="count-badge ${c.isMuted ? "muted" : "unread"}">${formatBadge(c.unreadCount)}</span>`
          : c.pinned
            ? `<span class="conv-pin-icon" title="Đã ghim">${ICONS.pin}</span>`
            : "";

      return `
        <button class="conv-item ${isActive ? "active" : ""}" data-action="select-conv" data-conv-id="${escapeHtml(c.id)}">
          ${renderAvatar(c.title, c.avatar, c.platform, { size: "lg", seed: c.peerId, isOnline: Boolean(c.isOnline) })}
          <div class="conv-body">
            <div class="conv-top-row">
              <span class="conv-title-wrap">
                <span class="conv-title">${escapeHtml(c.title)}</span>
                ${c.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
                ${c.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
              </span>
              <span class="conv-time">${escapeHtml(formatShortTime(c.lastMessageAt))}</span>
            </div>
            <div class="conv-preview-row">
              <span class="conv-preview">${previewInner}</span>
              ${badgeHtml}
            </div>
            ${
              tagsHtml || state.accounts.length > 1
                ? `<div class="conv-meta-row"><span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>${tagsHtml}</div>`
                : ""
            }
          </div>
        </button>
      `;
    })
    .join("");
}

function renderMessageTicks(status: string): string {
  if (status === "seen") {
    return `<span class="tick seen" title="Đã xem">${ICONS.doubleCheck}</span>`;
  }
  if (status === "delivered") {
    return `<span class="tick" title="Đã nhận">${ICONS.doubleCheck}</span>`;
  }
  return `<span class="tick" title="Đang gửi">${ICONS.check}</span>`;
}

function getAllReactionsForConv(conv: Conversation): string[] {
  if (conv.platform === "telegram") {
    const lib = getLibraryForAccount(conv.accountId);
    if (lib && lib.availableReactions.length > 0) {
      const free = lib.availableReactions.filter((r) => !r.isPremium).map((r) => r.emoji);
      if (free.length > 0) return free;
    }
    return FALLBACK_TELEGRAM_REACTIONS;
  }
  return ["❤", "👍", "🤣", "😮", "😢", "😠", "🔥", "😘", "👌", "🥰"];
}

function renderChatHeaderHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const typing = state.typingByConv[conv.id];
  const tagEditorHtml = state.editingTags
    ? `
      <input
        id="tag-input"
        class="field-input"
        style="width: 185px; height: 30px; font-size: 12px;"
        placeholder="VD: VIP, Cần xử lý"
        value="${escapeHtml(state.tagDraft)}"
      />
      <button class="btn-secondary" data-action="save-tags">Lưu thẻ</button>
      <button class="btn-secondary" data-action="cancel-tags">Hủy</button>
    `
    : `<button class="btn-secondary" data-action="edit-tags">${ICONS.tag}<span>Gắn thẻ</span></button>`;

  const subStatusHtml = typing
    ? `<span class="online-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
    : conv.isOnline
      ? `<span class="online-text">Đang hoạt động</span>`
      : conv.membersCount && conv.membersCount > 0
        ? `<span>${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}</span>`
        : `<span>${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>`;

  return `
    <div class="chat-header-left">
      ${renderAvatar(conv.title, conv.avatar, conv.platform, { size: "md", seed: conv.peerId, isOnline: Boolean(conv.isOnline) })}
      <div style="min-width:0">
        <div class="chat-header-title-row">
          <span class="chat-header-title">${escapeHtml(conv.title)}</span>
          ${conv.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
          ${conv.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
        </div>
        <div class="chat-header-sub">
          ${subStatusHtml}
          <span>·</span>
          <span>${conv.platform === "zalo" ? "Zalo" : "Telegram"} (${escapeHtml(acc?.label || conv.accountId)})</span>
          ${(conv.tags || []).map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`).join("")}
        </div>
      </div>
    </div>
    <div class="chat-header-actions">
      ${tagEditorHtml}
      <button class="icon-btn" data-action="refresh-messages" title="Tải lại tin nhắn">${ICONS.refresh}</button>
    </div>
  `;
}

function renderMessagesHtml(conv: Conversation | undefined): string {
  if (!conv) {
    return `
      <div class="empty-pane">
        <div class="empty-card">
          <div class="empty-title">Quản lý chat hợp nhất Zalo &amp; Telegram</div>
          <div class="empty-desc">
            Chọn một cuộc trò chuyện ở cột bên trái để bắt đầu nhắn tin, gửi ảnh, nhãn dán, GIF động, thả cảm xúc và trả lời trực tiếp trên cả Zalo lẫn Telegram.
          </div>
          <div class="empty-actions">
            <button class="btn-primary accent-zalo" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm Zalo (QR)</span></button>
            <button class="btn-primary accent-telegram" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Thêm Telegram (QR)</span></button>
          </div>
        </div>
      </div>
    `;
  }

  const msgs = state.messagesByConv[conv.id] || [];
  const isGroupLike = conv.threadType !== "user";
  const allReactions = getAllReactionsForConv(conv);

  if (state.loadingMessages && msgs.length === 0) {
    return `<div class="empty-pane"><div class="empty-desc">Đang tải lịch sử tin nhắn...</div></div>`;
  }
  if (msgs.length === 0) {
    return `<div class="empty-pane"><div class="empty-desc">Chưa có tin nhắn cục bộ cho hội thoại này. Nhắn tin bên dưới hoặc chờ tin mới realtime.</div></div>`;
  }

  let lastDateLabel = "";
  return msgs
    .map((m, idx) => {
      const prev = idx > 0 ? msgs[idx - 1] : null;
      const next = idx + 1 < msgs.length ? msgs[idx + 1] : null;

      const dateHeading = formatDateHeading(m.timestamp);
      const isNewDay = dateHeading !== lastDateLabel;
      const divider = isNewDay
        ? ((lastDateLabel = dateHeading), `<div class="date-divider">${escapeHtml(dateHeading)}</div>`)
        : "";

      const samePrev =
        !isNewDay &&
        prev &&
        prev.isSelf === m.isSelf &&
        prev.senderId === m.senderId &&
        m.timestamp - prev.timestamp < 4 * 60 * 1000;

      const nextDateHeading = next ? formatDateHeading(next.timestamp) : "";
      const sameNext =
        next &&
        nextDateHeading === dateHeading &&
        next.isSelf === m.isSelf &&
        next.senderId === m.senderId &&
        next.timestamp - m.timestamp < 4 * 60 * 1000;

      const isGroupStart = !samePrev;
      const isGroupEnd = !sameNext;

      const timeStr = new Date(m.timestamp).toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });

      const showSenderName = !m.isSelf && isGroupLike && isGroupStart && m.senderName;
      const senderPal = peerPalette(m.senderId || m.senderName);
      const avatarSlot =
        !m.isSelf && isGroupLike
          ? `<div class="msg-avatar-slot">${
              isGroupEnd
                ? renderAvatar(m.senderName || conv.title, m.senderAvatar || "", null, {
                    size: "sm",
                    seed: m.senderId || m.senderName,
                    showBadge: false,
                  })
                : ""
            }</div>`
          : "";

      const quoteHtml =
        m.replyTo && (m.replyTo.text || m.replyTo.id)
          ? `<div class="msg-quote" data-action="jump-msg" data-msg-id="${escapeHtml(m.replyTo.id)}"><span class="msg-quote-sender">${escapeHtml(m.replyTo.senderName || "Tin nhắn trước")}</span><span class="msg-quote-text">${escapeHtml(m.replyTo.text || "Xem tin nhắn gốc")}</span></div>`
          : "";

      const url = m.mediaUrl || "";
      const isSticker = m.mediaType === "Sticker" && Boolean(url);
      const isGif = m.mediaType === "GIF" && isVideoUrl(url);
      const isVideoClip = m.mediaType === "Video" && isVideoUrl(url);
      const isAudio = isAudioUrl(url);
      const isPhoto = !isSticker && !isGif && !isVideoClip && !isAudio && isImageMedia(m);

      let mediaHtml = "";
      if (isSticker) {
        if (isVideoUrl(url)) {
          mediaHtml = `<video class="msg-sticker-video" src="${escapeHtml(url)}" autoplay loop muted playsinline></video>`;
        } else {
          mediaHtml = `<img class="msg-sticker-img" src="${escapeHtml(url)}" alt="Sticker" decoding="async" data-action="open-lightbox" data-url="${escapeHtml(url)}" />`;
        }
      } else if (isGif) {
        mediaHtml = `<div class="msg-gif-wrap"><video class="msg-gif" src="${escapeHtml(url)}" autoplay loop muted playsinline></video><span class="gif-badge">GIF</span></div>`;
      } else if (isVideoClip) {
        mediaHtml = `<div class="msg-gif-wrap"><video class="msg-video" src="${escapeHtml(url)}" controls preload="metadata"></video></div>`;
      } else if (isAudio) {
        mediaHtml = `<div class="msg-audio-wrap">${ICONS.mic}<audio class="msg-audio" src="${escapeHtml(url)}" controls preload="metadata"></audio></div>`;
      } else if (isPhoto) {
        mediaHtml = `<div class="msg-photo-wrap"><img class="msg-photo" src="${escapeHtml(url)}" alt="Ảnh" decoding="async" data-action="open-lightbox" data-url="${escapeHtml(url)}" onerror="this.parentElement.remove()" /></div>`;
      } else if (url) {
        mediaHtml = `<a class="msg-file-chip" data-action="open-url" data-url="${escapeHtml(url)}">${ICONS.file}<span>Mở ${escapeHtml(m.mediaType || "đính kèm")}</span></a>`;
      }

      const hidePlaceholderText =
        (isPhoto && m.text === "[Ảnh]") ||
        (isGif && m.text === "[GIF]") ||
        (isVideoClip && m.text === "[Video]") ||
        (isAudio && (m.text === "[Tin nhắn thoại]" || m.text === "[Âm thanh]")) ||
        (isSticker && (m.text === "[Sticker]" || m.text.endsWith("[Sticker]")));
      const bodyText = hidePlaceholderText ? "" : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");

      const reactions = m.reactions || [];
      const reactionsHtml =
        reactions.length > 0
          ? `<div class="msg-reactions">${reactions
              .map(
                (r) =>
                  `<button class="reaction-pill ${r.isSelf ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canonicalReactionEmoji(r.emoji))}" data-is-self="${r.isSelf ? "1" : "0"}"><span>${escapeHtml(displayReactionEmoji(r.emoji))}</span><span>${r.count}</span></button>`
              )
              .join("")}</div>`
          : "";

      const selfEmojis = new Set(reactions.filter((r) => r.isSelf).map((r) => canonicalReactionEmoji(r.emoji)));
      const moreOpen = state.expandedReactionMsgId === m.id;
      const morePopover = moreOpen
        ? `<div class="reaction-more-popover" id="reaction-more-popover">${allReactions
            .map((em) => {
              const canon = canonicalReactionEmoji(em);
              const active = selfEmojis.has(canon);
              return `<button class="reaction-more-cell ${active ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canon)}" data-is-self="${active ? "1" : "0"}">${displayReactionEmoji(em)}</button>`;
            })
            .join("")}</div>`
        : "";

      const hoverBar = `<div class="msg-hover-bar">${QUICK_REACTIONS.map((em) => {
        const canon = canonicalReactionEmoji(em);
        return `<button class="hover-react-btn" title="Thả ${em}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canon)}" data-is-self="${selfEmojis.has(canon) ? "1" : "0"}">${em}</button>`;
      }).join("")}<button class="hover-act-btn" title="Tất cả cảm xúc" data-action="toggle-more-reactions" data-msg-id="${escapeHtml(m.id)}">${ICONS.plus}</button><span class="hover-bar-sep"></span><button class="hover-act-btn" title="Trả lời" data-action="start-reply" data-msg-id="${escapeHtml(m.id)}" data-sender="${escapeHtml(m.isSelf ? "Bạn" : m.senderName || conv.title)}" data-text="${escapeHtml((m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120))}">${ICONS.reply}</button><button class="hover-act-btn" title="Sao chép" data-action="copy-msg" data-text="${escapeHtml(m.text || "")}">${ICONS.copy}</button></div>`;

      return `${divider}<div id="msg-row-${escapeHtml(m.id)}" class="msg-group-row ${m.isSelf ? "outgoing" : "incoming"} ${conv.platform} ${isGroupStart ? "group-start" : ""} ${isGroupEnd ? "group-end" : ""}" style="${moreOpen ? "z-index:35;" : ""}">${avatarSlot}<div class="msg-bubble-col">${morePopover}${hoverBar}<div class="msg-bubble ${isSticker ? "is-sticker" : ""}">${showSenderName ? `<div class="msg-sender-name" style="color:${senderPal.text}">${escapeHtml(m.senderName)}</div>` : ""}${quoteHtml}${mediaHtml}${bodyText ? `<span class="msg-text-body">${linkifyMessageText(bodyText)}</span>` : ""}<span class="msg-inline-meta"><span>${timeStr}</span>${m.isSelf ? renderMessageTicks(m.status) : ""}</span>${reactionsHtml}</div></div></div>`;
    })
    .join("");
}

function renderStickerTileInner(st: TelegramStickerItem): string {
  if (st.mediaUrl) {
    if (isVideoUrl(st.mediaUrl)) {
      return `<video src="${escapeHtml(st.mediaUrl)}" autoplay loop muted playsinline></video>`;
    }
    return `<img src="${escapeHtml(st.mediaUrl)}" alt="${escapeHtml(st.emoji)}" decoding="async" />`;
  }
  if (st.thumbDataUri) {
    return `<img src="${escapeHtml(st.thumbDataUri)}" alt="${escapeHtml(st.emoji)}" style="opacity:0.45;" />`;
  }
  return `<span class="sticker-placeholder">${escapeHtml(st.emoji || "✨")}</span>`;
}

function renderGifTileInner(g: TelegramGifItem): string {
  if (g.mediaUrl) {
    return `<video src="${escapeHtml(g.mediaUrl)}" autoplay loop muted playsinline></video>`;
  }
  if (g.thumbDataUri) {
    return `<img src="${escapeHtml(g.thumbDataUri)}" alt="GIF" />`;
  }
  return `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--ink-tertiary);font-size:11px;">Đang tải GIF...</div>`;
}

function renderMediaDrawerHtml(): string {
  if (!state.mediaDrawerOpen) return "";
  const conv = state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;
  if (!conv) return "";

  const tgAccId = activeTelegramAccountId();
  const lib = getLibraryForAccount(tgAccId);
  const tab = state.mediaDrawerTab;

  let subBar = "";
  let bodyContent = "";

  if (tab === "emoji") {
    const activeCat = EMOJI_CATEGORIES.find((c) => c.id === state.emojiCategory) || EMOJI_CATEGORIES[0];
    subBar = `
      <div class="emoji-tabs">
        ${EMOJI_CATEGORIES.map(
          (cat) => `
            <button
              class="emoji-tab ${cat.id === activeCat.id ? "active" : ""}"
              title="${escapeHtml(cat.label)}"
              data-action="select-emoji-cat"
              data-cat="${escapeHtml(cat.id)}"
            >${cat.icon}</button>
          `
        ).join("")}
      </div>
    `;
    bodyContent = `
      <div class="emoji-cat-title"><span>${escapeHtml(activeCat.label)}</span></div>
      <div class="emoji-grid">
        ${activeCat.items
          .map(
            (em) => `<button class="emoji-cell" data-action="insert-emoji" data-emoji="${escapeHtml(em)}">${em}</button>`
          )
          .join("")}
      </div>
    `;
  } else if (tab === "sticker") {
    const sets = lib?.stickerSets || [];
    const activeTab = state.activeStickerTab;

    subBar = `
      <div class="emoji-tabs">
        <button class="emoji-tab ${activeTab === "favorites" ? "active" : ""}" title="Yêu thích" data-action="select-sticker-tab" data-tab="favorites">${ICONS.star}</button>
        <button class="emoji-tab ${activeTab === "recent" ? "active" : ""}" title="Gần đây" data-action="select-sticker-tab" data-tab="recent">${ICONS.clock}</button>
        ${sets
          .map(
            (s) => `
              <button
                class="emoji-tab ${activeTab === s.id ? "active" : ""}"
                title="${escapeHtml(s.title)} (${s.count})"
                data-action="select-sticker-tab"
                data-tab="${escapeHtml(s.id)}"
                data-access-hash="${escapeHtml(s.accessHash)}"
                data-lib-slot="set:${escapeHtml(s.id)}"
              >
                ${
                  s.thumbUrl
                    ? `<img class="pack-tab-img" src="${escapeHtml(s.thumbUrl)}" alt="" />`
                    : s.thumbDataUri
                      ? `<img class="pack-tab-img" src="${escapeHtml(s.thumbDataUri)}" alt="" style="opacity:0.75;" />`
                      : `<span style="font-size:11px;font-weight:700;">${escapeHtml(initials(s.title))}</span>`
                }
              </button>
            `
          )
          .join("")}
      </div>
    `;

    let title = "Nhãn dán yêu thích";
    let items: TelegramStickerItem[] = [];
    if (activeTab === "favorites") {
      title = `Yêu thích (${lib?.favoriteStickers?.length || 0})`;
      items = lib?.favoriteStickers || [];
    } else if (activeTab === "recent") {
      title = `Dùng gần đây (${lib?.recentStickers?.length || 0})`;
      items = lib?.recentStickers || [];
    } else {
      const meta = sets.find((s) => s.id === activeTab);
      title = meta ? `${meta.title} (${meta.count})` : "Bộ nhãn dán";
      items = lib?.stickersBySet?.[activeTab] || [];
    }

    if (!tgAccId) {
      bodyContent = `<div class="drawer-empty">Kết nối tài khoản Telegram để đồng bộ toàn bộ bộ nhãn dán.</div>`;
    } else if (items.length === 0) {
      bodyContent = `<div class="drawer-empty">${
        lib
          ? activeTab === "favorites" || activeTab === "recent"
            ? "Chưa có nhãn dán ở mục này. Chọn một bộ nhãn dán ở thanh phía trên."
            : "Đang tải nhãn dán từ máy chủ Telegram..."
          : "Đang đồng bộ thư viện nhãn dán Telegram..."
      }</div>`;
    } else {
      bodyContent = `
        <div class="emoji-cat-title"><span>${escapeHtml(title)}</span></div>
        <div class="sticker-grid">
          ${items
            .map(
              (st) => `
                <button
                  class="sticker-tile"
                  title="${escapeHtml(st.emoji || "Gửi nhãn dán")}"
                  data-action="send-sticker"
                  data-sticker-id="${escapeHtml(st.id)}"
                  data-lib-slot="sticker:${escapeHtml(st.id)}"
                >${renderStickerTileInner(st)}</button>
              `
            )
            .join("")}
        </div>
      `;
    }
  } else {
    // GIF tab
    subBar = `
      <div class="media-drawer-search">
        <input
          id="gif-search-input"
          class="media-search-input"
          type="text"
          placeholder="Tìm GIF trực tiếp trên Telegram (@gif)..."
          value="${escapeHtml(state.gifSearchQuery)}"
        />
      </div>
    `;

    const hasQuery = Boolean(state.gifSearchQuery.trim());
    const gifs = hasQuery ? state.gifSearchResults : (lib?.savedGifs?.length ? lib.savedGifs : state.gifSearchResults);
    const label = hasQuery
      ? `Kết quả tìm kiếm "${state.gifSearchQuery.trim()}" (${gifs.length})`
      : lib?.savedGifs?.length
        ? `GIF đã lưu của bạn (${lib.savedGifs.length})`
        : `GIF thịnh hành (${gifs.length})`;

    if (!tgAccId) {
      bodyContent = `<div class="drawer-empty">Kết nối tài khoản Telegram để dùng thư viện GIF.</div>`;
    } else if (state.gifSearchLoading && gifs.length === 0) {
      bodyContent = `<div class="drawer-empty">Đang tìm GIF từ máy chủ Telegram...</div>`;
    } else if (gifs.length === 0) {
      bodyContent = `<div class="drawer-empty">Chưa có GIF nào. Nhập từ khóa phía trên để tìm GIF trên Telegram.</div>`;
    } else {
      bodyContent = `
        <div class="emoji-cat-title"><span>${escapeHtml(label)}</span></div>
        <div class="gif-grid">
          ${gifs
            .map(
              (g) => `
                <button class="gif-tile" title="Bấm để gửi GIF" data-action="send-gif" data-gif-id="${escapeHtml(g.id)}">
                  <div style="width:100%;height:100%;" data-lib-slot="gif:${escapeHtml(g.id)}">${renderGifTileInner(g)}</div>
                  <span class="gif-badge">GIF</span>
                </button>
              `
            )
            .join("")}
        </div>
      `;
    }
  }

  return `
    <div class="media-drawer" id="media-drawer">
      <div class="media-drawer-top">
        <div class="media-mode-tabs">
          <button class="media-mode-tab ${tab === "emoji" ? "active" : ""}" data-action="switch-drawer-tab" data-tab="emoji">${ICONS.smile}<span>Emoji</span></button>
          <button class="media-mode-tab ${tab === "sticker" ? "active" : ""}" data-action="switch-drawer-tab" data-tab="sticker">${ICONS.sticker}<span>Sticker</span></button>
          <button class="media-mode-tab ${tab === "gif" ? "active" : ""}" data-action="switch-drawer-tab" data-tab="gif">${ICONS.gif}<span>GIF</span></button>
        </div>
        ${
          tgAccId && tab !== "emoji"
            ? `<button class="icon-btn" title="Đồng bộ lại thư viện Telegram" data-action="reload-library">${ICONS.refresh}</button>`
            : ""
        }
      </div>
      ${subBar}
      <div class="media-drawer-body">
        ${bodyContent}
      </div>
    </div>
  `;
}

function renderComposerHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const draft = state.draftByConv[conv.id] || "";
  const reply = state.replyByConv[conv.id] || null;
  const attachment = state.attachmentByConv[conv.id] || null;
  const isOffline = !acc || acc.status !== "online";

  if (conv.canSend === false) {
    return `
      <div class="notice-box" style="display:flex;align-items:center;gap:8px;justify-content:center;">
        ${ICONS.megaphone}
        <span>Kênh thông báo chỉ đọc trên Telegram — tài khoản của bạn không có quyền đăng bài vào kênh này.</span>
      </div>
    `;
  }

  return `
    ${
      isOffline && acc
        ? `
          <div class="composer-offline-bar">
            <span>Tài khoản ${escapeHtml(acc.label)} đang ngoại tuyến</span>
            <button class="link-btn" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">Kết nối lại</button>
          </div>
        `
        : ""
    }
    ${
      reply
        ? `
          <div class="reply-strip">
            <div class="reply-strip-info">
              <div class="reply-strip-label">Đang trả lời ${escapeHtml(reply.senderName || "tin nhắn")}</div>
              <div class="reply-strip-text">${escapeHtml(reply.text || "")}</div>
            </div>
            <button class="icon-btn" title="Hủy trả lời" data-action="cancel-reply">${ICONS.close}</button>
          </div>
        `
        : ""
    }
    ${
      attachment
        ? `
          <div class="attachment-strip">
            ${
              attachment.isImage
                ? `<img class="attachment-thumb" src="${escapeHtml(attachment.previewUrl)}" alt="" />`
                : `<span class="icon-btn">${ICONS.file}</span>`
            }
            <div class="reply-strip-info">
              <div class="reply-strip-label">${attachment.isImage ? "Ảnh đính kèm" : "Tệp đính kèm"}</div>
              <div class="reply-strip-text">${escapeHtml(attachment.filename)}</div>
            </div>
            <button class="icon-btn" title="Gỡ đính kèm" data-action="clear-attachment">${ICONS.close}</button>
          </div>
        `
        : ""
    }
    <input id="composer-file-input" type="file" hidden />
    <div class="composer-bar">
      <button
        class="composer-tool-btn"
        title="Đính kèm ảnh hoặc tệp (hoặc dán ảnh Ctrl+V)"
        data-action="pick-file"
        ${state.uploadingFile || state.sendingMessage ? "disabled" : ""}
      >
        ${ICONS.paperclip}
      </button>
      <textarea
        id="composer-input"
        class="composer-textarea"
        rows="1"
        placeholder="${state.uploadingFile ? "Đang chuẩn bị tệp đính kèm..." : `Nhắn tin tới ${escapeHtml(conv.title)}...`}"
        ${state.sendingMessage ? "disabled" : ""}
      >${escapeHtml(draft)}</textarea>
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "emoji" ? "active" : ""}"
        title="Biểu tượng cảm xúc (Emoji)"
        data-action="open-drawer"
        data-tab="emoji"
      >
        ${ICONS.smile}
      </button>
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "sticker" ? "active" : ""}"
        title="Kho nhãn dán Telegram (Sticker)"
        data-action="open-drawer"
        data-tab="sticker"
      >
        ${ICONS.sticker}
      </button>
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "gif" ? "active" : ""}"
        title="Kho GIF Telegram"
        data-action="open-drawer"
        data-tab="gif"
      >
        ${ICONS.gif}
      </button>
      <button
        class="btn-send-circle ${conv.platform}"
        id="btn-send-msg"
        title="Gửi tin nhắn (Enter)"
        data-action="send-msg"
        ${state.sendingMessage || (!draft.trim() && !attachment) ? "disabled" : ""}
      >
        ${ICONS.send}
      </button>
    </div>
  `;
}

function renderModalHtml(): string {
  if (!state.modal.open) return "";
  const m = state.modal;
  const flow = m.flow;

  let bodyInner = "";
  if (m.platform === "zalo") {
    const qrContent =
      m.zaloMethod === "qr"
        ? `
          ${
            flow
              ? `
                <div class="qr-stage">
                  ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Zalo QR" /></div>` : ""}
                  <div class="empty-desc">${escapeHtml(flow.message || "Đang xử lý...")}</div>
                  ${
                    flow.state === "qr_expired" || flow.state === "qr_declined" || flow.state === "error"
                      ? `<button class="btn-primary accent-zalo" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                      : ""
                  }
                </div>
              `
              : `
                <button class="btn-primary accent-zalo" id="btn-zalo-gen-qr" data-action="zalo-start-qr" ${m.busy ? "disabled" : ""}>
                  ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Zalo"}
                </button>
              `
          }
          <div class="notice-box warn">
            Lưu ý kỹ thuật: Kết nối Zalo cá nhân qua giao thức không chính thức (<code>zca-js</code>). Nên kiểm thử trước với tài khoản phụ.
          </div>
        `
        : `
          <div class="field-group">
            <label class="field-label">Cookie JSON (mảng cookie từ phiên Zalo Web)</label>
            <textarea id="input-zalo-cookie" class="field-textarea" placeholder='[{"name":"zpw_sek","value":"...","domain":".zalo.me"}]'>${escapeHtml(m.zaloCookie)}</textarea>
          </div>
          <div class="field-group">
            <label class="field-label">IMEI</label>
            <input id="input-zalo-imei" class="field-input" type="text" placeholder="Nhập chuỗi IMEI phiên Zalo" value="${escapeHtml(m.zaloImei)}" />
          </div>
          <button class="btn-primary accent-zalo" data-action="zalo-submit-creds" ${m.busy ? "disabled" : ""}>
            ${m.busy ? "Đang kết nối..." : "Kết nối tài khoản Zalo"}
          </button>
        `;

    bodyInner = `
      <div class="method-tabs">
        <button class="method-tab ${m.zaloMethod === "qr" ? "active" : ""}" data-action="set-zalo-method" data-method="qr">Quét mã QR</button>
        <button class="method-tab ${m.zaloMethod === "credentials" ? "active" : ""}" data-action="set-zalo-method" data-method="credentials">Cookie + IMEI</button>
      </div>
      ${qrContent}
    `;
  } else {
    bodyInner = `
      ${
        flow
          ? `
            <div class="qr-stage">
              ${flow.qrImage ? `<div class="qr-frame"><img src="${escapeHtml(flow.qrImage)}" alt="Telegram QR" /></div>` : ""}
              <div class="empty-desc">${escapeHtml(flow.message || "Đang tạo mã QR Telegram...")}</div>
              ${
                flow.state === "error"
                  ? `<button class="btn-primary accent-telegram" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>Tạo lại mã QR</button>`
                  : ""
              }
            </div>
          `
          : `
            <button class="btn-primary accent-telegram" id="btn-tg-direct-qr" data-action="tg-start-qr" ${m.busy ? "disabled" : ""}>
              ${m.busy ? "Đang tạo mã QR..." : "Tạo mã QR đăng nhập Telegram"}
            </button>
          `
      }
      <div class="notice-box">
        Mở Telegram trên điện thoại (Cài đặt &gt; Thiết bị &gt; Liên kết thiết bị) để quét mã QR. Toàn bộ hội thoại, ảnh đại diện, thư viện nhãn dán/GIF, cảm xúc và tin nhắn realtime sẽ tự đồng bộ vào giao diện chung.
      </div>
    `;
  }

  return `
    <div class="modal-scrim" id="modal-scrim">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="Thêm tài khoản">
        <div class="modal-header">
          <span class="modal-title">Thêm tài khoản kết nối</span>
          <button class="icon-btn" data-action="close-modal" title="Đóng">${ICONS.close}</button>
        </div>
        <div class="modal-body">
          <div class="platform-selector">
            <button class="platform-tab zalo ${m.platform === "zalo" ? "active" : ""}" data-action="set-modal-platform" data-platform="zalo">
              <span class="platform-pill zalo">${ICONS.zaloMark}</span>
              <div>
                <div class="platform-tab-title">Zalo</div>
                <div class="platform-tab-sub">QR / Cookie IMEI</div>
              </div>
            </button>
            <button class="platform-tab telegram ${m.platform === "telegram" ? "active" : ""}" data-action="set-modal-platform" data-platform="telegram">
              <span class="platform-pill telegram">${ICONS.telegramMark}</span>
              <div>
                <div class="platform-tab-title">Telegram</div>
                <div class="platform-tab-sub">Quét mã QR</div>
              </div>
            </button>
          </div>

          <div class="field-group">
            <label class="field-label">Tên gợi nhớ tài khoản (tuỳ chọn)</label>
            <input id="input-account-label" class="field-input" type="text" placeholder="VD: ${m.platform === "zalo" ? "Zalo Công việc" : "Telegram Cá nhân"}" value="${escapeHtml(m.label)}" />
          </div>

          ${bodyInner}
          ${m.error ? `<div class="notice-box error">${escapeHtml(m.error)}</div>` : ""}
        </div>
      </div>
    </div>
  `;
}

function renderLightboxHtml(): string {
  if (!state.lightboxUrl) return "";
  return `
    <div class="lightbox-scrim" id="lightbox-scrim">
      <div class="lightbox-inner">
        <img class="lightbox-img" src="${escapeHtml(state.lightboxUrl)}" alt="Xem ảnh" />
        <div class="lightbox-bar">
          <button class="btn-secondary" data-action="close-lightbox">${ICONS.close}<span>Đóng (Esc)</span></button>
        </div>
      </div>
    </div>
  `;
}

function setRegionHtml(key: string, el: HTMLElement | null, html: string): boolean {
  if (!el) return false;
  if (lastRegionHtml[key] === html) return false;
  lastRegionHtml[key] = html;
  el.innerHTML = html;
  return true;
}

function mountAppShell() {
  const root = document.getElementById("app");
  if (!root) return;
  root.innerHTML = `
    <div class="hub-layout">
      <aside class="account-rail">
        <div id="region-rail-body" style="display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;"></div>
        <div class="telemetry-footer">
          <div class="telemetry-metrics" id="telemetry-box">${renderTelemetryInner(state.runtimeStats)}</div>
          <button class="icon-btn" title="Mở DevTools" data-action="open-devtools">${ICONS.devtools}</button>
        </div>
      </aside>
      <section class="conv-column">
        <div class="conv-header">
          <div class="conv-header-top">
            <span class="conv-heading" id="conv-heading">Tất cả hội thoại</span>
            <span class="conv-count-label" id="conv-count-label">0</span>
          </div>
          <div class="search-wrap">
            <span class="search-icon">${ICONS.search}</span>
            <input
              id="search-input"
              class="search-input"
              type="text"
              placeholder="Tìm hội thoại, tin nhắn, thẻ... (Ctrl+K)"
            />
          </div>
          <div class="filter-pills" id="region-filter-pills"></div>
        </div>
        <div class="conv-list" id="conv-list"></div>
      </section>
      <main class="chat-pane">
        <header class="chat-header" id="region-chat-header" style="display:none;"></header>
        <div class="chat-stage">
          <div class="messages-scroll" id="messages-scroll"></div>
          <button id="scroll-bottom-fab" class="scroll-bottom-fab" title="Xuống tin mới nhất" data-action="scroll-bottom">${ICONS.arrowDown}</button>
        </div>
        <footer class="composer-wrap" id="region-composer-wrap" style="display:none;">
          <div id="region-media-drawer"></div>
          <div id="region-composer" style="display:flex;flex-direction:column;gap:6px;"></div>
        </footer>
      </main>
    </div>
    <div id="region-modal"></div>
    <div id="region-lightbox"></div>
    <div id="region-toast"></div>
  `;

  const scroller = document.getElementById("messages-scroll");
  if (scroller) {
    scroller.addEventListener("scroll", () => {
      const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const shouldShow = dist > 220;
      if (shouldShow !== state.showScrollFab) {
        state.showScrollFab = shouldShow;
        const fab = document.getElementById("scroll-bottom-fab");
        if (fab) fab.classList.toggle("visible", shouldShow);
      }
    });
  }
}

function flushRender(flags: RenderFlags) {
  const activeConv = state.selectedConvId
    ? state.conversations.find((c) => c.id === state.selectedConvId)
    : undefined;

  if (flags.rail) {
    setRegionHtml("rail", document.getElementById("region-rail-body"), renderRailBodyHtml());
  }

  let filtered: Conversation[] | null = null;
  if (flags.convHeader || flags.convList) {
    filtered = filteredConversations();
  }

  if (flags.convHeader && filtered) {
    const activeAcc = state.selectedAccountId ? accountById(state.selectedAccountId) : null;
    const heading = activeAcc
      ? activeAcc.label
      : state.railView === "zalo"
        ? "Hội thoại Zalo"
        : state.railView === "telegram"
          ? "Hội thoại Telegram"
          : state.railView === "unread"
            ? "Tin chưa đọc"
            : "Tất cả hội thoại";
    const hEl = document.getElementById("conv-heading");
    if (hEl && hEl.textContent !== heading) hEl.textContent = heading;
    const cEl = document.getElementById("conv-count-label");
    if (cEl && cEl.textContent !== String(filtered.length)) cEl.textContent = String(filtered.length);
    setRegionHtml("filterPills", document.getElementById("region-filter-pills"), renderFilterPillsHtml());
  }

  if (flags.convList && filtered) {
    const convListEl = document.getElementById("conv-list");
    if (convListEl) {
      const prevTop = convListEl.scrollTop;
      const cEl = document.getElementById("conv-count-label");
      if (cEl && cEl.textContent !== String(filtered.length)) cEl.textContent = String(filtered.length);
      if (setRegionHtml("convList", convListEl, renderConversationListHtml(filtered))) {
        convListEl.scrollTop = prevTop;
      }
    }
  }

  if (flags.chatHeader) {
    const headerEl = document.getElementById("region-chat-header");
    if (headerEl) {
      if (activeConv) {
        headerEl.style.display = "flex";
        setRegionHtml("chatHeader", headerEl, renderChatHeaderHtml(activeConv));
      } else {
        headerEl.style.display = "none";
        lastRegionHtml["chatHeader"] = "";
        headerEl.innerHTML = "";
      }
    }
  }

  if (flags.chatMessages) {
    const msgEl = document.getElementById("messages-scroll");
    if (msgEl) {
      const prevScrollTop = msgEl.scrollTop;
      const wasNearBottom = msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight < 100;
      const changed = setRegionHtml("chatMessages", msgEl, renderMessagesHtml(activeConv));
      if (changed) {
        if (flags.scrollToBottom || wasNearBottom) {
          msgEl.scrollTop = msgEl.scrollHeight;
          state.showScrollFab = false;
          document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
        } else {
          msgEl.scrollTop = prevScrollTop;
        }
      } else if (flags.scrollToBottom) {
        msgEl.scrollTop = msgEl.scrollHeight;
        state.showScrollFab = false;
        document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
      }
    }
  } else if (flags.scrollToBottom) {
    scrollMessagesToBottom(false);
  }

  const wrapEl = document.getElementById("region-composer-wrap");
  if (wrapEl) {
    wrapEl.style.display = activeConv ? "flex" : "none";
  }

  if (flags.composer) {
    const compEl = document.getElementById("region-composer");
    if (compEl) {
      if (activeConv) {
        const activeId = document.activeElement?.id || "";
        const selStart =
          activeId === "composer-input"
            ? (document.activeElement as HTMLTextAreaElement).selectionStart
            : null;
        if (setRegionHtml("composer", compEl, renderComposerHtml(activeConv))) {
          const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
          if (ta) {
            syncComposerControls(ta);
            if (activeId === "composer-input") {
              ta.focus();
              if (selStart !== null) {
                try {
                  ta.setSelectionRange(selStart, selStart);
                } catch {}
              }
            }
          }
        }
      } else {
        lastRegionHtml["composer"] = "";
        compEl.innerHTML = "";
      }
    }
  }

  if (flags.mediaDrawer) {
    const drawerEl = document.getElementById("region-media-drawer");
    if (drawerEl) {
      const activeId = document.activeElement?.id || "";
      const selStart =
        activeId === "gif-search-input"
          ? (document.activeElement as HTMLInputElement).selectionStart
          : null;
      if (setRegionHtml("mediaDrawer", drawerEl, renderMediaDrawerHtml()) && activeId === "gif-search-input") {
        const restored = document.getElementById("gif-search-input") as HTMLInputElement | null;
        if (restored) {
          restored.focus();
          if (selStart !== null) {
            try {
              restored.setSelectionRange(selStart, selStart);
            } catch {}
          }
        }
      }
    }
  }

  if (flags.modal) {
    const activeId = document.activeElement?.id || "";
    const selStart =
      document.activeElement && "selectionStart" in document.activeElement
        ? (document.activeElement as HTMLInputElement).selectionStart
        : null;
    if (setRegionHtml("modal", document.getElementById("region-modal"), renderModalHtml()) && activeId) {
      const restored = document.getElementById(activeId) as HTMLInputElement | HTMLTextAreaElement | null;
      if (restored) {
        restored.focus();
        if (selStart !== null && typeof restored.setSelectionRange === "function") {
          try {
            restored.setSelectionRange(selStart, selStart);
          } catch {}
        }
      }
    }
  }

  if (flags.lightbox) {
    setRegionHtml("lightbox", document.getElementById("region-lightbox"), renderLightboxHtml());
  }

  if (flags.toast) {
    setRegionHtml(
      "toast",
      document.getElementById("region-toast"),
      state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ""
    );
  }
}

function bindEvents() {
  document.addEventListener("click", async (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const target = rawTarget?.closest<HTMLElement>("[data-action]");

    if (
      state.mediaDrawerOpen &&
      !rawTarget?.closest("#media-drawer") &&
      !rawTarget?.closest('[data-action="open-drawer"]')
    ) {
      state.mediaDrawerOpen = false;
      scheduleRender({ mediaDrawer: true, composer: true });
    }

    if (
      state.expandedReactionMsgId &&
      !rawTarget?.closest("#reaction-more-popover") &&
      !rawTarget?.closest('[data-action="toggle-more-reactions"]')
    ) {
      state.expandedReactionMsgId = null;
      scheduleRender({ chatMessages: true });
    }

    if (!target) {
      if (rawTarget?.id === "modal-scrim") {
        await closeAddModal();
      } else if (rawTarget?.id === "lightbox-scrim") {
        state.lightboxUrl = null;
        scheduleRender({ lightbox: true });
      }
      return;
    }

    const action = target.dataset.action;
    switch (action) {
      case "open-add":
        openAddModal((target.dataset.platform as Platform) || "zalo");
        break;
      case "close-modal":
        await closeAddModal();
        break;
      case "set-modal-platform": {
        const nextPlatform = target.dataset.platform as Platform;
        await cancelActiveModalFlow();
        state.modal.platform = nextPlatform;
        state.modal.flow = null;
        state.modal.error = null;
        scheduleRender({ modal: true });
        break;
      }
      case "set-zalo-method":
        state.modal.zaloMethod = target.dataset.method as "qr" | "credentials";
        state.modal.error = null;
        scheduleRender({ modal: true });
        break;
      case "tg-start-qr":
        await startTelegramQr();
        break;
      case "zalo-start-qr":
        await startZaloQr();
        break;
      case "zalo-submit-creds":
        await submitZaloCredentials();
        break;
      case "set-rail-view": {
        const view = (target.dataset.view as RailView) || "all";
        state.selectedAccountId = null;
        state.railView = view;
        scheduleRender({ rail: true, convHeader: true, convList: true });
        break;
      }
      case "select-account": {
        const id = target.dataset.accountId || null;
        state.selectedAccountId = state.selectedAccountId === id ? null : id;
        scheduleRender({ rail: true, convHeader: true, convList: true });
        break;
      }
      case "sync-or-reconnect": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        const acc = accountById(accountId);
        if (acc?.mode === "webview") {
          invoke("telegram_sync_account", { accountId }).catch(() => {});
          showToast(`Đang đồng bộ hội thoại ${acc.label}...`);
          break;
        }
        try {
          if (acc?.status === "online") {
            showToast(`Đang đồng bộ ${acc.label}...`);
            await bridgeCall("account_sync", { accountId });
            showToast(`Đã đồng bộ ${acc.label}.`);
          } else {
            showToast(`Đang kết nối lại ${acc?.label || accountId}...`);
            await bridgeCall("account_reconnect", { accountId });
          }
        } catch (err) {
          showToast(`Thất bại: ${String(err)}`);
        }
        break;
      }
      case "remove-account": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        try {
          await bridgeCall("account_remove", { accountId });
          showToast("Đã gỡ tài khoản.");
        } catch (err) {
          showToast(`Không thể gỡ tài khoản: ${String(err)}`);
        }
        break;
      }
      case "set-subfilter":
        state.subFilter = (target.dataset.filter as ConvSubFilter) || "all";
        scheduleRender({ convHeader: true, convList: true });
        break;
      case "select-conv": {
        const convId = target.dataset.convId;
        if (convId) await selectConversation(convId);
        break;
      }
      case "refresh-messages":
        if (state.selectedConvId) await selectConversation(state.selectedConvId);
        break;
      case "send-msg":
        await sendCurrentMessage();
        break;
      case "toggle-reaction": {
        ev.stopPropagation();
        const msgId = target.dataset.msgId || "";
        const cliMsgId = target.dataset.cliMsgId || "";
        const emoji = target.dataset.emoji || "";
        const isSelf = target.dataset.isSelf === "1";
        await handleToggleReaction(msgId, cliMsgId, emoji, isSelf);
        break;
      }
      case "toggle-more-reactions": {
        ev.stopPropagation();
        const msgId = target.dataset.msgId || "";
        state.expandedReactionMsgId = state.expandedReactionMsgId === msgId ? null : msgId;
        const tgAccId = activeTelegramAccountId();
        if (tgAccId) ensureLibraryRequested(tgAccId, false);
        scheduleRender({ chatMessages: true });
        break;
      }
      case "start-reply": {
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = {
          id: target.dataset.msgId || "",
          senderName: target.dataset.sender || "",
          text: target.dataset.text || "",
        };
        scheduleRender({ composer: true });
        requestAnimationFrame(() => document.getElementById("composer-input")?.focus());
        break;
      }
      case "cancel-reply": {
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = null;
        scheduleRender({ composer: true });
        break;
      }
      case "copy-msg": {
        const text = target.dataset.text || "";
        if (text) {
          navigator.clipboard?.writeText(text).then(
            () => showToast("Đã sao chép tin nhắn."),
            () => showToast("Không thể sao chép.")
          );
        }
        break;
      }
      case "jump-msg": {
        const msgId = target.dataset.msgId;
        if (!msgId) break;
        const row = document.getElementById(`msg-row-${msgId}`);
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.remove("msg-highlight");
          void row.offsetWidth;
          row.classList.add("msg-highlight");
        }
        break;
      }
      case "open-drawer": {
        const tab = (target.dataset.tab as MediaDrawerTab) || "emoji";
        openMediaDrawer(tab);
        break;
      }
      case "switch-drawer-tab": {
        const tab = (target.dataset.tab as MediaDrawerTab) || "emoji";
        state.mediaDrawerTab = tab;
        const tgAccId = activeTelegramAccountId();
        if (tgAccId && tab !== "emoji") ensureLibraryRequested(tgAccId, false);
        if (tab === "gif") {
          const lib = getLibraryForAccount(tgAccId);
          if ((!lib || lib.savedGifs.length === 0) && state.gifSearchResults.length === 0) {
            triggerGifSearch(state.gifSearchQuery || "funny");
          }
        }
        scheduleRender({ mediaDrawer: true, composer: true });
        break;
      }
      case "reload-library": {
        const tgAccId = activeTelegramAccountId();
        if (tgAccId) {
          ensureLibraryRequested(tgAccId, true);
          showToast("Đang đồng bộ lại thư viện Sticker, GIF & Cảm xúc từ Telegram...");
        }
        break;
      }
      case "select-emoji-cat": {
        state.emojiCategory = target.dataset.cat || EMOJI_CATEGORIES[0].id;
        scheduleRender({ mediaDrawer: true });
        break;
      }
      case "select-sticker-tab": {
        const tab = target.dataset.tab || "favorites";
        const accessHash = target.dataset.accessHash || "";
        state.activeStickerTab = tab;
        const tgAccId = activeTelegramAccountId();
        if (tgAccId && tab !== "favorites" && tab !== "recent") {
          const lib = getLibraryForAccount(tgAccId);
          const alreadyLoaded = Boolean(lib?.stickersBySet?.[tab]?.length);
          if (!alreadyLoaded || !requestedStickerSets.has(tab)) {
            requestedStickerSets.add(tab);
            invoke("telegram_load_sticker_set", {
              accountId: tgAccId,
              setId: tab,
              accessHash,
            }).catch(() => {});
          }
        }
        scheduleRender({ mediaDrawer: true });
        break;
      }
      case "insert-emoji": {
        const em = target.dataset.emoji || "";
        if (em) insertEmojiIntoDraft(em);
        break;
      }
      case "send-sticker": {
        const sid = target.dataset.stickerId || "";
        if (sid) await handleSendSticker(sid);
        break;
      }
      case "send-gif": {
        const gid = target.dataset.gifId || "";
        if (gid) await handleSendGif(gid);
        break;
      }
      case "pick-file": {
        const fileInput = document.getElementById("composer-file-input") as HTMLInputElement | null;
        if (fileInput) {
          fileInput.value = "";
          fileInput.click();
        }
        break;
      }
      case "clear-attachment": {
        if (state.selectedConvId) {
          state.attachmentByConv[state.selectedConvId] = null;
          scheduleRender({ composer: true });
        }
        break;
      }
      case "open-lightbox": {
        const url = target.dataset.url;
        if (url) {
          state.lightboxUrl = url;
          scheduleRender({ lightbox: true });
        }
        break;
      }
      case "close-lightbox": {
        state.lightboxUrl = null;
        scheduleRender({ lightbox: true });
        break;
      }
      case "scroll-bottom":
        scrollMessagesToBottom(true);
        break;
      case "edit-tags": {
        const conv = state.conversations.find((c) => c.id === state.selectedConvId);
        state.editingTags = true;
        state.tagDraft = (conv?.tags || []).join(", ");
        scheduleRender({ chatHeader: true });
        requestAnimationFrame(() => document.getElementById("tag-input")?.focus());
        break;
      }
      case "cancel-tags":
        state.editingTags = false;
        scheduleRender({ chatHeader: true });
        break;
      case "save-tags": {
        if (!state.selectedConvId) break;
        const tags = state.tagDraft
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        try {
          const res = await bridgeCall<{ conversation: Conversation }>("set_conversation_tags", {
            convId: state.selectedConvId,
            tags,
          });
          if (res.conversation) upsertConversationLocal(res.conversation);
          state.editingTags = false;
          scheduleRender({ convList: true, chatHeader: true });
        } catch (err) {
          showToast(`Lỗi lưu thẻ: ${String(err)}`);
        }
        break;
      }
      case "open-url": {
        ev.preventDefault();
        const url = target.dataset.url;
        if (url) {
          invoke("open_external_url", { url }).catch((err) => showToast(`Không mở được link: ${String(err)}`));
        }
        break;
      }
      case "open-devtools":
        invoke("open_devtools").catch(() => {});
        break;
    }
  });

  document.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "composer-file-input" && input.files && input.files[0]) {
      await stageFileForActiveConv(input.files[0]);
    }
  });

  document.addEventListener("paste", async (ev) => {
    const el = ev.target as HTMLElement | null;
    if (el?.id !== "composer-input") return;
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "file") {
        const file = items[i].getAsFile();
        if (file) {
          ev.preventDefault();
          await stageFileForActiveConv(file);
          break;
        }
      }
    }
  });

  document.addEventListener("input", (ev) => {
    const el = ev.target as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) return;
    switch (el.id) {
      case "search-input":
        state.searchQuery = el.value;
        scheduleRender({ convList: true });
        break;
      case "gif-search-input":
        state.gifSearchQuery = el.value;
        if (gifSearchTimer) window.clearTimeout(gifSearchTimer);
        gifSearchTimer = window.setTimeout(() => {
          const q = state.gifSearchQuery.trim();
          if (q) triggerGifSearch(q);
          else {
            state.gifSearchLoading = false;
            scheduleRender({ mediaDrawer: true });
          }
        }, 380);
        break;
      case "composer-input":
        if (state.selectedConvId) {
          state.draftByConv[state.selectedConvId] = el.value;
          syncComposerControls(el as HTMLTextAreaElement);
        }
        break;
      case "tag-input":
        state.tagDraft = el.value;
        break;
      case "input-account-label":
        state.modal.label = el.value;
        break;
      case "input-zalo-cookie":
        state.modal.zaloCookie = el.value;
        break;
      case "input-zalo-imei":
        state.modal.zaloImei = el.value;
        break;
    }
  });

  document.addEventListener("keydown", async (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      document.getElementById("search-input")?.focus();
      return;
    }
    if (ev.key === "Escape") {
      if (state.lightboxUrl) {
        ev.preventDefault();
        state.lightboxUrl = null;
        scheduleRender({ lightbox: true });
        return;
      }
      if (state.expandedReactionMsgId) {
        ev.preventDefault();
        state.expandedReactionMsgId = null;
        scheduleRender({ chatMessages: true });
        return;
      }
      if (state.mediaDrawerOpen) {
        ev.preventDefault();
        state.mediaDrawerOpen = false;
        scheduleRender({ mediaDrawer: true, composer: true });
        return;
      }
      if (state.modal.open) {
        ev.preventDefault();
        await closeAddModal();
        return;
      }
    }
    const el = ev.target as HTMLElement | null;
    if (el?.id === "composer-input" && ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      await sendCurrentMessage();
    }
  });
}

async function boot() {
  mountAppShell();
  flushRender(ALL_REGIONS);
  bindEvents();

  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgePush(ev.payload);
  });
  await listen<{ accountId: string; status?: string; unreadCount?: number }>("webview:event", (ev) => {
    const p = ev.payload;
    if (!p?.accountId) return;
    bridgeCall("account_update_webview_meta", {
      accountId: p.accountId,
      status: p.status,
      unreadCount: p.unreadCount,
    }).catch(() => {});
  });
  await loadInitialState();
  await pollRuntimeStats();
  window.setInterval(pollRuntimeStats, 3000);

  try {
    const e2e = await invoke<string | null>("get_e2e_action");
    if (e2e === "open_tg_modal") {
      openAddModal("telegram");
    } else if (e2e === "open_tg_direct_qr") {
      openAddModal("telegram");
      await startTelegramQr();
    } else if (e2e === "select_first_tg_conv" || e2e === "open_tg_sticker_drawer" || e2e === "open_tg_gif_drawer") {
      state.railView = "telegram";
      scheduleRender({ rail: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Rex") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        if (e2e === "open_tg_sticker_drawer") {
          window.setTimeout(() => openMediaDrawer("sticker"), 5500);
        } else if (e2e === "open_tg_gif_drawer") {
          window.setTimeout(() => {
            openMediaDrawer("gif");
            triggerGifSearch("cat");
          }, 5500);
        }
      }
    } else if (e2e === "select_first_zalo_conv") {
      state.railView = "zalo";
      scheduleRender({ rail: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "zalo" && c.lastMessageAt > 0) ||
        state.conversations.find((c) => c.platform === "zalo");
      if (target) await selectConversation(target.id);
    }
  } catch {}
}

boot();
