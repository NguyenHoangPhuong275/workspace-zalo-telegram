import { bridgeCall, desktopApi, telegramApi } from "../api";
import {
  accountById,
  activeConversation,
  activeTelegramAccountId,
  conversationById,
  filteredConversations,
  scheduleRender,
  setAccountsLocal,
  setConversationsLocal,
  showToast,
  state,
  upsertAccountLocal,
  upsertConversationLocal,
} from "../state";
import type {
  BridgeStateResponse,
  ChatInfoData,
  ChatMessage,
  ConvSubFilter,
  Conversation,
  InfoDrawerTab,
  Platform,
} from "../types";
import { cleanErrorMessage, isBenignError, parseTelegramDeepLink } from "../utils";
import {
  focusElementNoScroll,
  jumpToMessage,
  patchActiveConversationSelection,
  pruneExpiredTyping,
  resetScrollStickiness,
  scrollMessagesToBottom,
  setPrependAnchorHeight,
  syncScrollFabInPlace,
  syncSearchBarChrome,
  syncSidebarCollapsedInPlace,
} from "./dom";
import { cancelMediaSearchTimers } from "./media";
import { clearPendingInlineButton, resetTypingThrottle } from "./messages";
import { markConversationListSwitch, markStageSwitch, triggerTransientClass } from "./motion";

let selectConvSeq = 0;
let chatSearchTimer: number | null = null;
let remoteSearchGuardTimer: number | null = null;
let inChatSearchTimer: number | null = null;
const pendingConvOps = new Set<string>();
const lastHistoryFetchAt = new Map<string, number>();

export function recordHistoryFetched(convId: string) {
  if (convId) lastHistoryFetchAt.set(convId, Date.now());
}

export function wasRecentlyHistoryFetched(convId: string, windowMs = 5000): boolean {
  const ts = lastHistoryFetchAt.get(convId);
  return ts !== undefined && Date.now() - ts < windowMs;
}

export function clearRemoteSearchGuard() {
  if (remoteSearchGuardTimer !== null) {
    window.clearTimeout(remoteSearchGuardTimer);
    remoteSearchGuardTimer = null;
  }
}

export function cancelInChatSearchTimer() {
  if (inChatSearchTimer !== null) {
    window.clearTimeout(inChatSearchTimer);
    inChatSearchTimer = null;
  }
}

const LAST_CONV_STORAGE_KEY = "ztchat_last_conv_id";

function loadSavedLastConvId(): string | null {
  try {
    const val = localStorage.getItem(LAST_CONV_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function saveLastConvId(convId: string) {
  if (!convId) return;
  try {
    localStorage.setItem(LAST_CONV_STORAGE_KEY, convId);
  } catch {}
}

export function pickInitialConversationId(): string | null {
  const savedId = loadSavedLastConvId();
  if (savedId && conversationById(savedId)) {
    return savedId;
  }
  const visible = filteredConversations();
  const pool = visible.length > 0 ? visible : state.conversations;
  if (pool.length === 0) return null;
  const preferred =
    pool.find((c) => !c.isArchived && c.lastMessageAt > 0) ||
    pool.find((c) => !c.isArchived) ||
    pool[0];
  return preferred?.id || null;
}

export function markConversationReadNow(conv: Conversation) {
  const unread = conv.unreadCount || 0;
  if (unread <= 0) return;
  upsertConversationLocal({ ...conv, unreadCount: 0 });
  const acc = accountById(conv.accountId);
  if (acc && acc.unreadTotal > 0) {
    upsertAccountLocal({ ...acc, unreadTotal: Math.max(0, acc.unreadTotal - unread) });
  }
  bridgeCall<{ conversation: Conversation | null }>("mark_read", { convId: conv.id })
    .then((readRes) => {
      if (readRes?.conversation) {
        upsertConversationLocal(readRes.conversation);
        scheduleRender({ header: true, convList: true });
      }
    })
    .catch(() => {});
  if (conv.platform === "telegram") {
    telegramApi.markRead(conv.accountId, conv.peerId).catch(() => {});
  }
}

export async function loadInitialState() {
  try {
    const res = await bridgeCall<BridgeStateResponse>("get_state");
    setAccountsLocal(res.accounts || []);
    setConversationsLocal(res.conversations || []);
    state.librariesByAccount = res.libraries || {};
    state.foldersByAccount = res.folders || {};
    state.pinnedByConv = res.pinnedMessages || {};
    state.quickReplies = res.quickReplies || [];
    state.initialLoaded = true;

    const autoConvId =
      !state.selectedConvId || !conversationById(state.selectedConvId)
        ? pickInitialConversationId()
        : null;
    if (autoConvId) {
      const selPromise = selectConversation(autoConvId, { silentMarkRead: true });
      scheduleRender({ header: true, convHeader: true, convList: true });
      await selPromise;
    } else {
      scheduleRender({
        header: true,
        convHeader: true,
        convList: true,
        chatHeader: true,
        chatMessages: true,
        composer: true,
        mediaDrawer: true,
        infoDrawer: true,
      });
    }
    const webAccounts = state.accounts.filter((a) => a.mode === "webview").map((a) => a.id);
    if (webAccounts.length > 0) {
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          for (const id of webAccounts) {
            telegramApi.ensureWebview(id).catch(() => {});
          }
        }, 100);
      });
    }
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Lỗi tải dữ liệu: ${cleanErrorMessage(err)}`);
    }
  }
}

export function fetchChatInfo(conv: Conversation) {
  const targetConvId = conv.id;
  state.loadingChatInfo = true;
  scheduleRender({ infoDrawer: true });
  const clearLoading = () => {
    if (state.selectedConvId === targetConvId) {
      state.loadingChatInfo = false;
      scheduleRender({ infoDrawer: true });
    }
  };
  if (conv.platform === "telegram") {
    telegramApi.fetchChatInfo(conv.accountId, conv.peerId).catch(clearLoading);
  } else {
    bridgeCall<ChatInfoData>("zalo_fetch_chat_info", { convId: conv.id }).catch(clearLoading);
  }
}

export async function selectConversation(
  convId: string,
  options?: { silentMarkRead?: boolean }
) {
  const prevConvId = state.selectedConvId;
  const isSwitch = prevConvId !== convId;
  const reqSeq = ++selectConvSeq;
  const silentMarkRead = Boolean(options?.silentMarkRead);
  if (!silentMarkRead) {
    saveLastConvId(convId);
  }
  if (isSwitch) {
    markStageSwitch();
    setPrependAnchorHeight(null);
    resetTypingThrottle();
  }

  cancelInChatSearchTimer();
  clearPendingInlineButton();
  if (state.mediaDrawerOpen) cancelMediaSearchTimers();
  pruneExpiredTyping(convId);

  const hadNone = !(state.messagesByConv[convId]?.length);
  const initialConv = conversationById(convId);
  if (initialConv?.platform === "zalo" && state.mediaDrawerTab === "gif") {
    state.mediaDrawerTab = "emoji";
  }
  state.selectedConvId = convId;
  desktopApi.updateActiveUiState(convId).catch(() => {});
  state.editingTags = false;
  state.mediaDrawerOpen = false;
  state.botMenuOpen = false;
  state.slashMenuIndex = 0;
  state.slashMenuDismissedDraft = null;
  state.quickReplyOpen = false;
  state.quickReplyAdding = false;
  state.contextMenu = null;
  state.inChatSearchOpen = false;
  state.inChatSearchQuery = "";
  state.inChatSearchResults = [];
  state.inChatSearchIndex = 0;
  state.inChatSearchLoading = false;
  state.expandedReactionMsgId = null;
  state.showScrollFab = false;
  state.scrollFabUnreadCount = 0;
  resetScrollStickiness(true);
  syncScrollFabInPlace(false);
  state.loadingMessages = true;

  // Optimistically clear unread badge on explicit conversation selection
  const initialUnread = initialConv?.unreadCount || 0;
  const shouldClearUnread = !silentMarkRead && Boolean(initialConv && initialUnread > 0);
  if (shouldClearUnread && initialConv) {
    markConversationReadNow(initialConv);
  }

  const patchedInPlace = !shouldClearUnread && patchActiveConversationSelection(convId);

  scheduleRender({
    header: shouldClearUnread,
    convList: !patchedInPlace,
    chatHeader: true,
    chatMessages: true,
    composer: true,
    slashPopup: true,
    mediaDrawer: true,
    infoDrawer: true,
    contextMenu: true,
    scrollToBottom: isSwitch || hadNone,
  });

  try {
    const res = await bridgeCall<{ convId: string; messages: ChatMessage[] }>("get_messages", {
      convId,
      refresh: true,
      limit: 50,
    });
    const incoming = res.messages || [];
    if (incoming.length > 0 || !(state.messagesByConv[convId]?.length)) {
      state.messagesByConv[convId] = incoming;
    }
    if (reqSeq !== selectConvSeq || state.selectedConvId !== convId) return;

    const conv = conversationById(convId);
    if (conv?.platform === "telegram") {
      recordHistoryFetched(conv.id);
      telegramApi.fetchHistory(conv.accountId, conv.peerId, 50).catch(() => {});
      if (conv.isBot && !conv.botInfo) {
        telegramApi.fetchBotInfo(conv.accountId, conv.peerId).catch(() => {});
      }
    }
    if (conv && state.infoDrawerOpen) {
      fetchChatInfo(conv);
    }
    if (!silentMarkRead && conv && conv.unreadCount > 0) {
      markConversationReadNow(conv);
    }
  } catch (err) {
    if (reqSeq === selectConvSeq && !isBenignError(err)) {
      showToast(`Không tải được lịch sử tin nhắn: ${cleanErrorMessage(err)}`);
    }
  } finally {
    if (reqSeq === selectConvSeq && state.selectedConvId === convId) {
      state.loadingMessages = false;
      scheduleRender({
        chatMessages: true,
        composer: true,
        scrollToBottom: isSwitch || hadNone,
      });
    }
  }
}

export function loadOlderHistory() {
  const conv = activeConversation();
  if (!conv || conv.platform !== "telegram") return;
  const targetConvId = conv.id;
  if (state.loadingOlderByConv[targetConvId] || state.hasMoreOlderByConv[targetConvId] === false) return;
  const msgs = state.messagesByConv[targetConvId] || [];
  let oldestNum = Infinity;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const n = Number(m.id);
    if (Number.isFinite(n) && n > 0 && !m.id.includes(".") && n < oldestNum) oldestNum = n;
  }
  if (!Number.isFinite(oldestNum)) return;
  const scroller = document.getElementById("messages-scroll");
  state.stickToBottom = false;
  setPrependAnchorHeight(scroller ? scroller.scrollHeight : null);
  state.loadingOlderByConv[targetConvId] = true;
  scheduleRender({ chatMessages: true });
  telegramApi.fetchOlderHistory(conv.accountId, conv.peerId, String(oldestNum), 40).catch(() => {
    state.loadingOlderByConv[targetConvId] = false;
    if (state.selectedConvId === targetConvId) {
      setPrependAnchorHeight(null);
      scheduleRender({ chatMessages: true });
    }
  });
}

export function runInChatSearch(query: string) {
  const conv = activeConversation();
  if (!conv || !state.inChatSearchOpen) return;
  const q = query.trim();
  if (!q) {
    state.inChatSearchResults = [];
    state.inChatSearchIndex = 0;
    state.inChatSearchLoading = false;
    scheduleRender({ chatHeader: true });
    return;
  }
  const lower = q.toLowerCase();
  const localHits = (state.messagesByConv[conv.id] || [])
    .filter((m) => (m.text || "").toLowerCase().includes(lower))
    .reverse();
  state.inChatSearchResults = localHits;
  state.inChatSearchIndex = 0;
  if (localHits.length > 0) jumpToMessage(localHits[0].id, true);

  if (conv.platform === "telegram" && q.length >= 2) {
    state.inChatSearchLoading = true;
    scheduleRender({ chatHeader: true });
    telegramApi.searchMessagesInChat(conv.accountId, conv.peerId, q, "text").catch(() => {
      state.inChatSearchLoading = false;
      scheduleRender({ chatHeader: true });
    });
  } else {
    state.inChatSearchLoading = false;
    scheduleRender({ chatHeader: true });
  }
}

export function scheduleInChatSearch(query: string) {
  state.inChatSearchQuery = query;
  cancelInChatSearchTimer();
  inChatSearchTimer = window.setTimeout(() => {
    inChatSearchTimer = null;
    if (state.inChatSearchOpen) {
      runInChatSearch(state.inChatSearchQuery);
    }
  }, 280);
}

export function handleGlobalSearchInput(value: string) {
  state.searchQuery = value;
  const q = value.trim();
  syncSearchBarChrome(value.length > 0);
  if (state.sidebarCollapsed && value.length > 0) {
    state.sidebarCollapsed = false;
    syncSidebarCollapsedInPlace(false, true);
  }
  if (chatSearchTimer !== null) {
    window.clearTimeout(chatSearchTimer);
    chatSearchTimer = null;
  }
  clearRemoteSearchGuard();
  if (q.length < 2) {
    state.remoteSearchResults = [];
    state.remoteSearchLoading = false;
    scheduleRender({ convList: true });
    return;
  }
  const tgAccId =
    (state.selectedAccountId &&
      accountById(state.selectedAccountId)?.platform === "telegram" &&
      state.selectedAccountId) ||
    activeTelegramAccountId();
  if (tgAccId && state.railView !== "zalo") {
    state.remoteSearchLoading = true;
    chatSearchTimer = window.setTimeout(() => {
      chatSearchTimer = null;
      const latestQ = state.searchQuery.trim();
      if (latestQ.length < 2 || state.railView === "zalo") {
        state.remoteSearchLoading = false;
        scheduleRender({ convList: true });
        return;
      }
      clearRemoteSearchGuard();
      remoteSearchGuardTimer = window.setTimeout(() => {
        remoteSearchGuardTimer = null;
        if (state.remoteSearchLoading) {
          state.remoteSearchLoading = false;
          scheduleRender({ convList: true });
        }
      }, 8000);
      telegramApi.searchChats(tgAccId, latestQ).catch(() => {
        clearRemoteSearchGuard();
        state.remoteSearchLoading = false;
        scheduleRender({ convList: true });
      });
    }, 340);
  }
  scheduleRender({ convList: true });
}

export function clearGlobalSearch(keepFocus = false) {
  state.searchQuery = "";
  state.remoteSearchResults = [];
  state.remoteSearchLoading = false;
  if (chatSearchTimer !== null) {
    window.clearTimeout(chatSearchTimer);
    chatSearchTimer = null;
  }
  clearRemoteSearchGuard();
  const si = document.getElementById("search-input") as HTMLInputElement | null;
  if (si) {
    si.value = "";
    if (keepFocus) si.focus({ preventScroll: true });
    else if (document.activeElement === si) si.blur();
  }
  syncSearchBarChrome(false);
  scheduleRender({ convList: true });
}

export async function saveActiveTags() {
  const convId = state.selectedConvId;
  if (!convId) return;
  const opKey = `save-tags:${convId}`;
  if (pendingConvOps.has(opKey)) return;
  pendingConvOps.add(opKey);
  const tags = state.tagDraft
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  try {
    const res = await bridgeCall<{ conversation: Conversation }>("set_conversation_tags", {
      convId,
      tags,
    });
    if (res.conversation) upsertConversationLocal(res.conversation);
    state.editingTags = false;
    scheduleRender({ convList: true, chatHeader: true });
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Lỗi lưu thẻ: ${cleanErrorMessage(err)}`);
    }
  } finally {
    pendingConvOps.delete(opKey);
  }
}

export async function handleSubmitNewChat() {
  const nm = state.newChatModal;
  const raw = nm.query.trim();
  if (!raw || nm.busy) return;
  state.newChatModal.busy = true;
  state.newChatModal.error = null;
  scheduleRender({ modal: true });
  try {
    if (nm.platform === "telegram") {
      const tgAccId = activeTelegramAccountId();
      if (!tgAccId) throw new Error("Chưa có tài khoản Telegram kết nối.");
      const deep = parseTelegramDeepLink(raw);
      const handle = deep ? deep.username : raw.replace(/^@+/, "");
      if (!handle) throw new Error("Vui lòng nhập @username hợp lệ.");
      await telegramApi.resolveUsername(tgAccId, handle, deep?.startParam || "");
      state.newChatModal.open = false;
      state.newChatModal.query = "";
      showToast(`Đang mở @${handle}...`);
    } else {
      const zaloAcc =
        (state.selectedAccountId && accountById(state.selectedAccountId)?.platform === "zalo"
          ? accountById(state.selectedAccountId)
          : state.accounts.find((a) => a.platform === "zalo")) || null;
      if (!zaloAcc) throw new Error("Chưa có tài khoản Zalo kết nối.");
      const res = await bridgeCall<{ conversation: Conversation }>("zalo_find_user", {
        accountId: zaloAcc.id,
        phone: raw,
      });
      if (res.conversation) {
        upsertConversationLocal(res.conversation);
        state.newChatModal.open = false;
        state.newChatModal.query = "";
        await selectConversation(res.conversation.id);
      }
    }
  } catch (err) {
    if (!isBenignError(err)) {
      state.newChatModal.error = cleanErrorMessage(err, "Không tìm thấy người dùng.");
    }
  } finally {
    state.newChatModal.busy = false;
    scheduleRender({ modal: true, convList: true });
  }
}

export async function handleConversationAction(action: string, target: HTMLElement): Promise<boolean> {
  switch (action) {
    case "clear-search":
      clearGlobalSearch(false);
      return true;
    case "set-subfilter": {
      const nextFilter = (target.dataset.filter as ConvSubFilter) || "all";
      if (state.subFilter !== nextFilter) markConversationListSwitch();
      state.subFilter = nextFilter;
      state.convRenderLimit = 120;
      scheduleRender({ convHeader: true, convList: true });
      return true;
    }
    case "select-conv":
      if (target.dataset.convId) await selectConversation(target.dataset.convId);
      return true;
    case "open-search-result": {
      const accountId = target.dataset.accountId || "";
      const peerId = target.dataset.peerId || "";
      const opKey = `open-search:${accountId}:${peerId}`;
      if (pendingConvOps.has(opKey)) return true;
      const match = state.remoteSearchResults.find(
        (r) => r.accountId === accountId && r.peerId === peerId
      );
      if (!match) return true;
      pendingConvOps.add(opKey);
      try {
        const res = await bridgeCall<{ conversation: Conversation }>("upsert_conversation", {
          accountId: match.accountId,
          platform: "telegram",
          peerId: match.peerId,
          threadType: match.threadType,
          title: match.title,
          username: match.username,
          isBot: match.isBot,
          avatar: match.avatar,
          canSend: match.canSend,
          membersCount: match.membersCount,
          isVerified: match.isVerified,
        });
        if (res.conversation) {
          upsertConversationLocal(res.conversation);
          await selectConversation(res.conversation.id);
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Không mở được hội thoại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        pendingConvOps.delete(opKey);
      }
      return true;
    }
    case "refresh-messages":
      if (state.selectedConvId) await selectConversation(state.selectedConvId);
      return true;
    case "scroll-bottom":
      scrollMessagesToBottom(true);
      return true;
    case "edit-tags":
      state.editingTags = true;
      state.tagDraft = (activeConversation()?.tags || []).join(", ");
      scheduleRender({ chatHeader: true });
      requestAnimationFrame(() => {
        if (state.editingTags) focusElementNoScroll("tag-input");
      });
      return true;
    case "cancel-tags":
      state.editingTags = false;
      scheduleRender({ chatHeader: true });
      return true;
    case "save-tags":
      await saveActiveTags();
      return true;
    case "select-folder": {
      const nextKey = target.dataset.folderKey || "all";
      if (state.selectedFolderKey !== nextKey) markConversationListSwitch();
      state.selectedFolderKey = nextKey;
      state.convRenderLimit = 120;
      scheduleRender({ convHeader: true, convList: true });
      return true;
    }
    case "open-new-chat": {
      const hadHeaderMenus = state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen;
      const hadCtx = Boolean(state.contextMenu);
      state.accountMenuOpen = false;
      state.soundMenuOpen = false;
      state.themeMenuOpen = false;
      state.contextMenu = null;
      state.newChatModal = {
        open: true,
        platform: state.railView === "zalo" ? "zalo" : "telegram",
        query: "",
        busy: false,
        error: null,
      };
      scheduleRender({ modal: true, header: hadHeaderMenus, contextMenu: hadCtx });
      requestAnimationFrame(() => {
        if (state.newChatModal.open) focusElementNoScroll("new-chat-query-input");
      });
      return true;
    }
    case "close-new-chat":
      state.newChatModal.open = false;
      scheduleRender({ modal: true });
      return true;
    case "set-new-chat-platform":
      state.newChatModal.platform = (target.dataset.platform as Platform) || "telegram";
      state.newChatModal.error = null;
      scheduleRender({ modal: true });
      return true;
    case "submit-new-chat":
      await handleSubmitNewChat();
      return true;
    case "toggle-inchat-search":
      state.inChatSearchOpen = !state.inChatSearchOpen;
      if (!state.inChatSearchOpen) {
        cancelInChatSearchTimer();
        state.inChatSearchQuery = "";
        state.inChatSearchResults = [];
        state.inChatSearchIndex = 0;
        state.inChatSearchLoading = false;
      }
      scheduleRender({ chatHeader: true });
      if (state.inChatSearchOpen) {
        requestAnimationFrame(() => {
          if (state.inChatSearchOpen) focusElementNoScroll("inchat-search-input");
        });
      }
      return true;
    case "inchat-search-prev": {
      const list = state.inChatSearchResults;
      if (list.length === 0) return true;
      state.inChatSearchIndex = (state.inChatSearchIndex - 1 + list.length) % list.length;
      jumpToMessage(list[state.inChatSearchIndex].id);
      scheduleRender({ chatHeader: true });
      return true;
    }
    case "inchat-search-next": {
      const list = state.inChatSearchResults;
      if (list.length === 0) return true;
      state.inChatSearchIndex = (state.inChatSearchIndex + 1) % list.length;
      jumpToMessage(list[state.inChatSearchIndex].id);
      scheduleRender({ chatHeader: true });
      return true;
    }
    case "toggle-info-drawer": {
      const opening = !state.infoDrawerOpen;
      state.infoDrawerOpen = opening;
      const conv = activeConversation();
      if (opening && conv) {
        if (conv.threadType === "group" || conv.threadType === "channel") {
          state.infoDrawerTab = "members";
        } else if (state.infoDrawerTab === "members") {
          state.infoDrawerTab = "media";
        }
        fetchChatInfo(conv);
      }
      scheduleRender({ chatHeader: true, infoDrawer: true });
      return true;
    }
    case "set-info-tab":
      state.infoDrawerTab = (target.dataset.tab as InfoDrawerTab) || "media";
      scheduleRender({ infoDrawer: true });
      return true;
    case "open-pinned-tab": {
      state.infoDrawerOpen = true;
      state.infoDrawerTab = "pinned";
      const conv = activeConversation();
      if (conv && !state.chatInfoByConv[conv.id]) fetchChatInfo(conv);
      scheduleRender({ chatHeader: true, infoDrawer: true });
      return true;
    }
    case "cycle-pinned-msg": {
      const conv = activeConversation();
      if (!conv) return true;
      const pinned = state.pinnedByConv[conv.id] || [];
      if (pinned.length === 0) return true;
      const curIdx = Math.min(state.pinnedIndexByConv[conv.id] || 0, pinned.length - 1);
      jumpToMessage(pinned[curIdx].id);
      if (pinned.length > 1) {
        state.pinnedIndexByConv[conv.id] = (curIdx + 1) % pinned.length;
        scheduleRender({ chatHeader: true });
        requestAnimationFrame(() => {
          triggerTransientClass(document.getElementById("pinned-bar-text"), "pinned-text-swap", 240);
        });
      }
      return true;
    }
    case "load-older-history":
      loadOlderHistory();
      return true;
    case "conv-toggle-pin": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
      const opKey = `pin:${conv.id}`;
      if (pendingConvOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingConvOps.add(opKey);
      const nextPin = !conv.pinned;
      scheduleRender({ contextMenu: true });
      try {
        if (conv.platform === "telegram") {
          await telegramApi.toggleChatPinned(conv.accountId, conv.peerId, nextPin);
        } else {
          await bridgeCall("zalo_toggle_pin", { convId: conv.id, pinned: nextPin });
          showToast(nextPin ? "Đã ghim hội thoại Zalo." : "Đã bỏ ghim hội thoại Zalo.");
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Thao tác ghim thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        window.setTimeout(() => pendingConvOps.delete(opKey), 300);
      }
      return true;
    }
    case "conv-toggle-mute": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
      const opKey = `mute:${conv.id}`;
      if (pendingConvOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingConvOps.add(opKey);
      const nextMute = !conv.isMuted;
      scheduleRender({ contextMenu: true });
      try {
        if (conv.platform === "telegram") {
          await telegramApi.setChatMuted(conv.accountId, conv.peerId, nextMute);
        } else {
          await bridgeCall("zalo_set_mute", { convId: conv.id, mute: nextMute });
          showToast(nextMute ? "Đã tắt thông báo Zalo." : "Đã bật thông báo Zalo.");
        }
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Thay đổi thông báo thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        window.setTimeout(() => pendingConvOps.delete(opKey), 300);
      }
      return true;
    }
    case "conv-toggle-unread": {
      state.contextMenu = null;
      const cid = target.dataset.convId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
      const opKey = `unread:${conv.id}`;
      if (pendingConvOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingConvOps.add(opKey);
      const nextUnread = conv.unreadCount === 0;
      scheduleRender({ contextMenu: true });
      try {
        if (conv.platform === "telegram") {
          await telegramApi.markChatUnread(conv.accountId, conv.peerId, nextUnread);
        } else {
          await bridgeCall("zalo_mark_unread", { convId: conv.id, unread: nextUnread });
        }
        showToast(nextUnread ? "Đã đánh dấu chưa đọc." : "Đã đánh dấu đã đọc.");
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Cập nhật trạng thái đọc thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        window.setTimeout(() => pendingConvOps.delete(opKey), 300);
      }
      return true;
    }
    case "conv-toggle-archive": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv || conv.platform !== "telegram") return true;
      const opKey = `archive:${conv.id}`;
      if (pendingConvOps.has(opKey)) {
        scheduleRender({ contextMenu: true });
        return true;
      }
      pendingConvOps.add(opKey);
      scheduleRender({ contextMenu: true });
      telegramApi
        .toggleChatArchived(conv.accountId, conv.peerId, !conv.isArchived)
        .catch((err) => {
          if (!isBenignError(err)) {
            showToast(`Không thể lưu trữ hội thoại: ${cleanErrorMessage(err)}`);
          }
        })
        .finally(() => {
          window.setTimeout(() => pendingConvOps.delete(opKey), 300);
        });
      return true;
    }
    case "conv-open-info": {
      state.contextMenu = null;
      const cid = target.dataset.convId || "";
      if (cid && cid !== state.selectedConvId) await selectConversation(cid);
      state.infoDrawerOpen = true;
      const conv = activeConversation();
      if (conv) {
        state.infoDrawerTab = conv.threadType === "user" ? "media" : "members";
        fetchChatInfo(conv);
      }
      scheduleRender({ contextMenu: true, chatHeader: true, infoDrawer: true });
      return true;
    }
    default:
      return false;
  }
}
