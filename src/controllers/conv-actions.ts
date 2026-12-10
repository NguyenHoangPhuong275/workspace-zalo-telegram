import { bridgeCall, telegramApi } from "../api";
import {
  accountById,
  activeConversation,
  activeTelegramAccountId,
  conversationById,
  scheduleRender,
  setAccountsLocal,
  setConversationsLocal,
  showToast,
  state,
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
import { parseTelegramDeepLink } from "../utils";
import {
  jumpToMessage,
  scrollMessagesToBottom,
  setPendingPrependAnchorHeight,
  syncSearchBarChrome,
} from "./dom-helpers";
import { markConvColumnEnter, markInfoDrawerEnter, markStageSwitch } from "./motion";

let selectConvSeq = 0;
let chatSearchTimer: number | null = null;
let inChatSearchTimer: number | null = null;

export async function loadInitialState() {
  try {
    const res = await bridgeCall<BridgeStateResponse>("get_state");
    setAccountsLocal(res.accounts || []);
    setConversationsLocal(res.conversations || []);
    state.librariesByAccount = res.libraries || {};
    state.foldersByAccount = res.folders || {};
    state.pinnedByConv = res.pinnedMessages || {};
    state.quickReplies = res.quickReplies || [];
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
    showToast(`Lỗi tải dữ liệu bridge: ${String(err)}`);
  }
}

export function fetchChatInfoForConv(conv: Conversation) {
  state.loadingChatInfo = true;
  scheduleRender({ infoDrawer: true });
  if (conv.platform === "telegram") {
    telegramApi.fetchChatInfo(conv.accountId, conv.peerId).catch(() => {
      state.loadingChatInfo = false;
      scheduleRender({ infoDrawer: true });
    });
  } else {
    bridgeCall<ChatInfoData>("zalo_fetch_chat_info", { convId: conv.id }).catch(() => {
      state.loadingChatInfo = false;
      scheduleRender({ infoDrawer: true });
    });
  }
}

export async function selectConversation(convId: string) {
  const prevConvId = state.selectedConvId;
  const reqSeq = ++selectConvSeq;
  if (prevConvId !== convId) {
    markStageSwitch();
  }

  state.selectedConvId = convId;
  state.editingTags = false;
  state.mediaDrawerOpen = false;
  state.botMenuOpen = false;
  state.quickReplyOpen = false;
  state.contextMenu = null;
  state.inChatSearchOpen = false;
  state.inChatSearchQuery = "";
  state.inChatSearchResults = [];
  state.inChatSearchIndex = 0;
  state.expandedReactionMsgId = null;
  state.pendingInlineBtnKey = null;
  state.showScrollFab = false;
  state.loadingMessages = true;
  scheduleRender({
    convList: true,
    chatHeader: true,
    chatMessages: true,
    composer: true,
    mediaDrawer: true,
    infoDrawer: true,
    contextMenu: true,
    scrollToBottom: true,
  });

  try {
    const res = await bridgeCall<{ convId: string; messages: ChatMessage[] }>("get_messages", {
      convId,
      refresh: true,
      limit: 50,
    });
    state.messagesByConv[convId] = res.messages || [];
    if (reqSeq !== selectConvSeq || state.selectedConvId !== convId) return;

    const conv = conversationById(convId);
    if (conv?.platform === "telegram") {
      telegramApi.fetchHistory(conv.accountId, conv.peerId, 50).catch(() => {});
      if (conv.isBot && !conv.botInfo) {
        telegramApi.fetchBotInfo(conv.accountId, conv.peerId).catch(() => {});
      }
    }
    if (conv && state.infoDrawerOpen) {
      fetchChatInfoForConv(conv);
    }
    if (conv && conv.unreadCount > 0) {
      const readRes = await bridgeCall<{ conversation: Conversation | null }>("mark_read", { convId });
      if (readRes.conversation) upsertConversationLocal(readRes.conversation);
      if (conv.platform === "telegram") {
        telegramApi.markRead(conv.accountId, conv.peerId).catch(() => {});
      }
      scheduleRender({ header: true, convList: true });
    }
  } catch (err) {
    if (reqSeq === selectConvSeq) {
      showToast(`Không tải được lịch sử tin nhắn: ${String(err)}`);
    }
  } finally {
    if (reqSeq === selectConvSeq && state.selectedConvId === convId) {
      state.loadingMessages = false;
      scheduleRender({ chatMessages: true, composer: true, scrollToBottom: true });
    }
  }
}

export function loadOlderHistoryForActiveConv() {
  const conv = activeConversation();
  if (!conv || conv.platform !== "telegram") return;
  if (state.loadingOlderByConv[conv.id] || state.hasMoreOlderByConv[conv.id] === false) return;
  const msgs = state.messagesByConv[conv.id] || [];
  let oldestNum = Infinity;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const n = Number(m.id);
    if (Number.isFinite(n) && n > 0 && !m.id.includes(".") && n < oldestNum) oldestNum = n;
  }
  if (!Number.isFinite(oldestNum)) return;
  const scroller = document.getElementById("messages-scroll");
  setPendingPrependAnchorHeight(scroller ? scroller.scrollHeight : null);
  state.loadingOlderByConv[conv.id] = true;
  scheduleRender({ chatMessages: true });
  telegramApi.fetchOlderHistory(conv.accountId, conv.peerId, String(oldestNum), 40).catch(() => {
    state.loadingOlderByConv[conv.id] = false;
    setPendingPrependAnchorHeight(null);
    scheduleRender({ chatMessages: true });
  });
}

export function runInChatSearch(query: string) {
  const conv = activeConversation();
  if (!conv) return;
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
  if (localHits.length > 0) jumpToMessage(localHits[0].id);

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
  if (inChatSearchTimer !== null) window.clearTimeout(inChatSearchTimer);
  inChatSearchTimer = window.setTimeout(() => {
    inChatSearchTimer = null;
    runInChatSearch(state.inChatSearchQuery);
  }, 280);
}

export function handleGlobalSearchInput(value: string) {
  state.searchQuery = value;
  const q = value.trim();
  syncSearchBarChrome(value.length > 0);
  if (state.sidebarCollapsed && value.length > 0) {
    markConvColumnEnter();
    state.sidebarCollapsed = false;
    scheduleRender({ header: true });
  }
  if (chatSearchTimer !== null) {
    window.clearTimeout(chatSearchTimer);
    chatSearchTimer = null;
  }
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
      telegramApi.searchChats(tgAccId, state.searchQuery.trim()).catch(() => {
        state.remoteSearchLoading = false;
        scheduleRender({ convList: true });
      });
    }, 340);
  }
  scheduleRender({ convList: true });
}

export function clearGlobalSearch() {
  state.searchQuery = "";
  state.remoteSearchResults = [];
  state.remoteSearchLoading = false;
  if (chatSearchTimer !== null) {
    window.clearTimeout(chatSearchTimer);
    chatSearchTimer = null;
  }
  const si = document.getElementById("search-input") as HTMLInputElement | null;
  if (si) {
    si.value = "";
    si.focus();
  }
  syncSearchBarChrome(false);
  scheduleRender({ convList: true });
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
    state.newChatModal.error = String(err);
  } finally {
    state.newChatModal.busy = false;
    scheduleRender({ modal: true, convList: true });
  }
}

export async function handleConvAction(action: string, target: HTMLElement): Promise<boolean> {
  switch (action) {
    case "clear-search":
      clearGlobalSearch();
      return true;
    case "set-subfilter":
      state.subFilter = (target.dataset.filter as ConvSubFilter) || "all";
      state.convRenderLimit = 120;
      scheduleRender({ convHeader: true, convList: true });
      return true;
    case "select-conv":
      if (target.dataset.convId) await selectConversation(target.dataset.convId);
      return true;
    case "open-search-result": {
      const accountId = target.dataset.accountId || "";
      const peerId = target.dataset.peerId || "";
      const match = state.remoteSearchResults.find(
        (r) => r.accountId === accountId && r.peerId === peerId
      );
      if (!match) return true;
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
        showToast(`Không mở được hội thoại: ${String(err)}`);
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
      requestAnimationFrame(() => document.getElementById("tag-input")?.focus());
      return true;
    case "cancel-tags":
      state.editingTags = false;
      scheduleRender({ chatHeader: true });
      return true;
    case "save-tags": {
      if (!state.selectedConvId) return true;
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
      return true;
    }
    case "select-folder":
      state.selectedFolderKey = target.dataset.folderKey || "all";
      state.convRenderLimit = 120;
      scheduleRender({ convHeader: true, convList: true });
      return true;
    case "open-new-chat":
      state.newChatModal = {
        open: true,
        platform: state.railView === "zalo" ? "zalo" : "telegram",
        query: "",
        busy: false,
        error: null,
      };
      scheduleRender({ modal: true });
      requestAnimationFrame(() => document.getElementById("new-chat-query-input")?.focus());
      return true;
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
        state.inChatSearchQuery = "";
        state.inChatSearchResults = [];
        state.inChatSearchIndex = 0;
        state.inChatSearchLoading = false;
      }
      scheduleRender({ chatHeader: true });
      if (state.inChatSearchOpen) {
        requestAnimationFrame(() => document.getElementById("inchat-search-input")?.focus());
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
      if (opening) markInfoDrawerEnter();
      const conv = activeConversation();
      if (opening && conv) {
        if (conv.threadType === "group" || conv.threadType === "channel") {
          state.infoDrawerTab = "members";
        } else if (state.infoDrawerTab === "members") {
          state.infoDrawerTab = "media";
        }
        fetchChatInfoForConv(conv);
      }
      scheduleRender({ chatHeader: true, infoDrawer: true });
      return true;
    }
    case "set-info-tab":
      state.infoDrawerTab = (target.dataset.tab as InfoDrawerTab) || "media";
      scheduleRender({ infoDrawer: true });
      return true;
    case "open-pinned-tab": {
      if (!state.infoDrawerOpen) markInfoDrawerEnter();
      state.infoDrawerOpen = true;
      state.infoDrawerTab = "pinned";
      const conv = activeConversation();
      if (conv && !state.chatInfoByConv[conv.id]) fetchChatInfoForConv(conv);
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
      }
      return true;
    }
    case "load-older-history":
      loadOlderHistoryForActiveConv();
      return true;
    case "conv-toggle-pin": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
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
        showToast(`Thao tác ghim thất bại: ${String(err)}`);
      }
      return true;
    }
    case "conv-toggle-mute": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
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
        showToast(`Thay đổi thông báo thất bại: ${String(err)}`);
      }
      return true;
    }
    case "conv-toggle-unread": {
      state.contextMenu = null;
      const cid = target.dataset.convId || "";
      const conv = conversationById(cid);
      if (!conv) return true;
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
        showToast(`Cập nhật trạng thái đọc thất bại: ${String(err)}`);
      }
      return true;
    }
    case "conv-toggle-archive": {
      state.contextMenu = null;
      const cid = target.dataset.convId || state.selectedConvId || "";
      const conv = conversationById(cid);
      if (!conv || conv.platform !== "telegram") return true;
      scheduleRender({ contextMenu: true });
      telegramApi.toggleChatArchived(conv.accountId, conv.peerId, !conv.isArchived).catch((err) => {
        showToast(`Không thể lưu trữ hội thoại: ${String(err)}`);
      });
      return true;
    }
    case "conv-open-info": {
      state.contextMenu = null;
      const cid = target.dataset.convId || "";
      if (cid && cid !== state.selectedConvId) await selectConversation(cid);
      if (!state.infoDrawerOpen) markInfoDrawerEnter();
      state.infoDrawerOpen = true;
      const conv = activeConversation();
      if (conv) {
        state.infoDrawerTab = conv.threadType === "user" ? "media" : "members";
        fetchChatInfoForConv(conv);
      }
      scheduleRender({ contextMenu: true, chatHeader: true, infoDrawer: true });
      return true;
    }
    default:
      return false;
  }
}
