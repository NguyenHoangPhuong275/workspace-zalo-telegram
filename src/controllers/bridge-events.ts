import { bridgeCall, telegramApi } from "../api";
import { patchLibraryMediaUrlInPlace } from "../render/media-drawer";
import { soundEngine } from "../sound";
import {
  accountById,
  activeConversation,
  appendMessageLocal,
  scheduleRender,
  setAccountsLocal,
  setConversationsLocal,
  showToast,
  state,
  upsertAccountLocal,
  upsertConversationLocal,
} from "../state";
import type {
  AuthFlowPayload,
  BridgePushEvent,
  ChatInfoData,
  ChatMessage,
  Conversation,
  PinnedMessageItem,
  PublicAccount,
  QuickReplyItem,
  TelegramFolder,
  TelegramGifItem,
  TelegramLibraryState,
  TelegramSearchResult,
  TypingEventPayload,
} from "../types";
import { isTempLocalId } from "../utils";
import { selectConversation } from "./conv-actions";
import {
  applyTypingEvent,
  clearTypingForConv,
  clearTypingForMissingConvs,
  jumpToMessage,
} from "./dom-helpers";
import { handleLightboxFullMediaReady } from "./lightbox";
import { clearAccountMediaTracking } from "./media";
import { handleTelegramLinkOrUrl } from "./message-actions";
import { markMessageEnter } from "./motion";

let convListThrottleTimer: number | null = null;
let lastActiveConvFingerprint = "";
const refreshedOnSyncAccounts = new Set<string>();

function activeConvFingerprint(conv: Conversation | undefined): string {
  if (!conv) return "";
  return [
    conv.id,
    conv.title,
    conv.username || "",
    conv.avatar,
    conv.canSend === false ? "0" : "1",
    conv.isVerified ? "1" : "0",
    conv.isBot ? "1" : "0",
    conv.isMuted ? "1" : "0",
    conv.isOnline ? "1" : "0",
    conv.pinned ? "1" : "0",
    conv.isArchived ? "1" : "0",
    conv.membersCount || 0,
    (conv.tags || []).join(","),
    conv.botInfo ? `${conv.botInfo.commands.length}:${conv.botInfo.menuButton?.type || ""}` : "",
    conv.activeReplyKeyboard
      ? `${conv.activeReplyKeyboard.sourceMsgId}:${conv.activeReplyKeyboard.rows?.length || 0}`
      : "",
  ].join("|");
}

function scheduleThrottledConvListRender() {
  if (convListThrottleTimer !== null) return;
  convListThrottleTimer = window.setTimeout(() => {
    convListThrottleTimer = null;
    scheduleRender({ header: true, convHeader: true, convList: true });
  }, 160);
}

function pruneOrphanedConvCaches(validConvIds: Set<string>) {
  clearTypingForMissingConvs(validConvIds);
  for (const cid of Object.keys(state.messagesByConv)) {
    if (!validConvIds.has(cid)) delete state.messagesByConv[cid];
  }
  for (const cid of Object.keys(state.chatInfoByConv)) {
    if (!validConvIds.has(cid)) delete state.chatInfoByConv[cid];
  }
  for (const cid of Object.keys(state.pinnedByConv)) {
    if (!validConvIds.has(cid)) delete state.pinnedByConv[cid];
  }
  for (const cid of Object.keys(state.pinnedIndexByConv)) {
    if (!validConvIds.has(cid)) delete state.pinnedIndexByConv[cid];
  }
}

export function handleBridgePush(push: BridgePushEvent) {
  switch (push.event) {
    case "auth_flow": {
      const payload = push.payload as AuthFlowPayload;
      if (!state.modal.open) break;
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
          scheduleRender({ header: true, modal: true });
          showToast(
            `Đã kết nối ${payload.account.platform === "zalo" ? "Zalo" : "Telegram"}: ${payload.account.displayName}`
          );
        } else {
          scheduleRender({ modal: true });
        }
      }
      break;
    }
    case "account_updated": {
      const acc = push.payload as PublicAccount;
      if (!acc?.id) break;
      const statusChanged = accountById(acc.id)?.status !== acc.status;
      upsertAccountLocal(acc);
      const affectsActive = activeConversation()?.accountId === acc.id;
      scheduleRender({
        header: true,
        chatHeader: affectsActive,
        composer: affectsActive && statusChanged,
      });
      break;
    }
    case "account_removed": {
      const p = push.payload as {
        accountId: string;
        accounts: PublicAccount[];
        conversations: Conversation[];
      };
      setAccountsLocal(p.accounts || []);
      setConversationsLocal(p.conversations || []);
      delete state.librariesByAccount[p.accountId];
      delete state.foldersByAccount[p.accountId];
      refreshedOnSyncAccounts.delete(p.accountId);
      clearAccountMediaTracking(p.accountId);
      if (state.selectedAccountId === p.accountId) state.selectedAccountId = null;

      const validIds = new Set(state.conversations.map((c) => c.id));
      pruneOrphanedConvCaches(validIds);

      telegramApi.closeWebview(p.accountId).catch(() => {});
      let chatCleared = false;
      if (state.selectedConvId && !validIds.has(state.selectedConvId)) {
        state.selectedConvId = null;
        chatCleared = true;
      }
      scheduleRender({
        header: true,
        convHeader: true,
        convList: true,
        chatHeader: chatCleared,
        chatMessages: chatCleared,
        composer: chatCleared,
        mediaDrawer: chatCleared,
        infoDrawer: chatCleared,
      });
      break;
    }
    case "conversations_updated": {
      const p = push.payload as { conversations: Conversation[] };
      if (!Array.isArray(p.conversations)) break;
      setConversationsLocal(p.conversations);
      const activeConv = activeConversation();
      if (activeConv?.platform === "telegram" && !refreshedOnSyncAccounts.has(activeConv.accountId)) {
        refreshedOnSyncAccounts.add(activeConv.accountId);
        telegramApi.fetchHistory(activeConv.accountId, activeConv.peerId, 50).catch(() => {});
        if (activeConv.isBot && !activeConv.botInfo) {
          telegramApi.fetchBotInfo(activeConv.accountId, activeConv.peerId).catch(() => {});
        }
      }
      const nextFp = activeConvFingerprint(activeConv);
      if (nextFp !== lastActiveConvFingerprint) {
        lastActiveConvFingerprint = nextFp;
        scheduleRender({ chatHeader: true, composer: true });
      }
      scheduleThrottledConvListRender();
      break;
    }
    case "messages_updated": {
      const p = push.payload as {
        convId: string;
        messages: ChatMessage[];
        olderLoaded?: boolean;
        hasMoreOlder?: boolean;
      };
      if (!p?.convId || !Array.isArray(p.messages)) break;
      const hadNone = !(state.messagesByConv[p.convId]?.length);
      state.messagesByConv[p.convId] = p.messages;
      if (p.olderLoaded) {
        state.loadingOlderByConv[p.convId] = false;
        if (p.hasMoreOlder === false) state.hasMoreOlderByConv[p.convId] = false;
      }
      if (state.selectedConvId === p.convId) {
        state.loadingMessages = false;
        state.pendingInlineBtnKey = null;
        scheduleRender({
          chatMessages: true,
          composer: true,
          scrollToBottom: !p.olderLoaded && (hadNone || !state.showScrollFab),
        });
      }
      break;
    }
    case "folders_updated": {
      const p = push.payload as { accountId: string; folders: TelegramFolder[] };
      if (p?.accountId && Array.isArray(p.folders)) {
        state.foldersByAccount[p.accountId] = p.folders;
        scheduleRender({ convHeader: true });
      }
      break;
    }
    case "pinned_messages_updated": {
      const p = push.payload as { convId: string; pinned: PinnedMessageItem[] };
      if (p?.convId) {
        state.pinnedByConv[p.convId] = Array.isArray(p.pinned) ? p.pinned : [];
        if (state.selectedConvId === p.convId) {
          scheduleRender({ chatHeader: true, infoDrawer: state.infoDrawerOpen });
        }
      }
      break;
    }
    case "quick_replies_updated": {
      const p = push.payload as { quickReplies: QuickReplyItem[] };
      if (Array.isArray(p?.quickReplies)) {
        state.quickReplies = p.quickReplies;
        if (state.quickReplyOpen) scheduleRender({ composer: true });
      }
      break;
    }
    case "chat_info_ready": {
      const p = push.payload as ChatInfoData;
      if (p?.convId) {
        state.chatInfoByConv[p.convId] = p;
        if (state.selectedConvId === p.convId) {
          state.loadingChatInfo = false;
          scheduleRender({ infoDrawer: true });
        }
      }
      break;
    }
    case "chat_search_messages_results": {
      const p = push.payload as { convId: string; query: string; messages: ChatMessage[] };
      if (!p || p.convId !== state.selectedConvId) break;
      if (p.query.trim().toLowerCase() !== state.inChatSearchQuery.trim().toLowerCase()) break;
      state.inChatSearchLoading = false;
      const mergedMap = new Map<string, ChatMessage>();
      for (const m of p.messages || []) mergedMap.set(m.id, m);
      for (const m of state.inChatSearchResults) {
        if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
      }
      state.inChatSearchResults = Array.from(mergedMap.values()).sort((a, b) => b.timestamp - a.timestamp);
      state.inChatSearchIndex = 0;
      if (state.inChatSearchResults.length > 0) jumpToMessage(state.inChatSearchResults[0].id);
      scheduleRender({ chatHeader: true });
      break;
    }
    case "full_media_ready": {
      const p = push.payload as { convId: string; msgId: string; fullMediaUrl: string };
      if (!p?.convId || !p.msgId || !p.fullMediaUrl) break;
      const list = state.messagesByConv[p.convId];
      if (Array.isArray(list)) {
        const target = list.find((m) => m.id === p.msgId);
        if (target) target.fullMediaUrl = p.fullMediaUrl;
      }
      handleLightboxFullMediaReady(p.convId, p.msgId, p.fullMediaUrl);
      break;
    }
    case "action_feedback": {
      const p = push.payload as { ok?: boolean; message?: string };
      if (p?.ok === false) soundEngine.play("alert");
      if (p?.message) showToast(p.message);
      break;
    }
    case "callback_answer": {
      const p = push.payload as {
        convId?: string;
        message?: string;
        alert?: boolean;
        url?: string;
        error?: string;
      };
      state.pendingInlineBtnKey = null;
      scheduleRender({ chatMessages: true });
      if (p?.error) {
        soundEngine.play("alert");
        showToast(p.error);
      } else if (p?.alert && p.message) {
        soundEngine.play("alert");
        const conv = activeConversation();
        state.botAlert = { title: conv?.title || "Thông báo từ Bot", message: p.message };
        scheduleRender({ modal: true });
      } else if (p?.message) {
        showToast(p.message);
      }
      if (p?.url) {
        handleTelegramLinkOrUrl(p.url);
      }
      break;
    }
    case "username_resolved": {
      const p = push.payload as {
        accountId: string;
        conversation: Conversation;
        startParam?: string;
      };
      if (p?.conversation) {
        upsertConversationLocal(p.conversation);
        selectConversation(p.conversation.id).then(() => {
          if (p.conversation.isBot && p.startParam) {
            telegramApi.startBot(p.conversation.accountId, p.conversation.peerId, p.startParam).catch(() => {});
          }
        });
      }
      break;
    }
    case "library_updated": {
      const p = push.payload as { accountId: string; library: TelegramLibraryState };
      if (!p?.accountId || !p.library) break;
      state.librariesByAccount[p.accountId] = p.library;
      if (
        state.activeStickerTab === "favorites" &&
        p.library.favoriteStickers.length === 0 &&
        p.library.recentStickers.length > 0
      ) {
        state.activeStickerTab = "recent";
      }
      if (state.mediaDrawerOpen) scheduleRender({ mediaDrawer: true });
      break;
    }
    case "library_media_ready": {
      const p = push.payload as {
        accountId: string;
        targetKind: string;
        itemId: string;
        mediaUrl: string;
      };
      if (p?.accountId && p.targetKind && p.itemId && p.mediaUrl) {
        patchLibraryMediaUrlInPlace(p.accountId, p.targetKind, p.itemId, p.mediaUrl);
      }
      break;
    }
    case "gif_search_results": {
      const p = push.payload as { accountId: string; query: string; gifs: TelegramGifItem[] };
      if (!p) break;
      const cache = state.librariesByAccount[p.accountId]?.mediaUrlByKey || {};
      state.gifSearchResults = (p.gifs || []).map((g) => ({
        ...g,
        mediaUrl: g.mediaUrl || cache[`gif:${g.id}`] || "",
      }));
      state.gifSearchLoading = false;
      if (state.mediaDrawerOpen && state.mediaDrawerTab === "gif") {
        scheduleRender({ mediaDrawer: true });
      }
      break;
    }
    case "chat_search_results": {
      const p = push.payload as {
        accountId: string;
        query: string;
        results: Omit<TelegramSearchResult, "accountId">[];
      };
      if (!p) break;
      if (p.query.trim().toLowerCase() !== state.searchQuery.trim().toLowerCase()) break;
      state.remoteSearchResults = (p.results || []).map((r) => ({
        ...r,
        accountId: p.accountId,
      }));
      state.remoteSearchLoading = false;
      scheduleRender({ convList: true });
      break;
    }
    case "typing": {
      applyTypingEvent(push.payload as TypingEventPayload);
      break;
    }
    case "telegram_qr_authenticated":
      showToast("Đã đăng nhập Telegram! Đang đồng bộ danh sách hội thoại...");
      break;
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
      const existedBefore = Boolean(
        p.message && (state.messagesByConv[p.message.convId] || []).some((m) => m.id === p.message.id)
      );
      if (p.message) {
        appendMessageLocal(p.message, p.replaceLocalId);
        if (!p.message.isSelf && state.typingByConv[p.message.convId]) {
          clearTypingForConv(p.message.convId);
        }
      }
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          bridgeCall("mark_read", { convId: p.conversation.id }).catch(() => {});
          if (p.conversation.platform === "telegram") {
            telegramApi.markRead(p.conversation.accountId, p.conversation.peerId).catch(() => {});
          }
          p.conversation.unreadCount = 0;
        }
        upsertConversationLocal(p.conversation);
      }
      const isActiveConv = Boolean(p.message && state.selectedConvId === p.message.convId);
      const isFreshIncoming = Boolean(
        p.message &&
          !p.message.isSelf &&
          !existedBefore &&
          !p.message.isEdited &&
          !isTempLocalId(p.message.id) &&
          Date.now() - p.message.timestamp < 90_000
      );
      if (isActiveConv && p.message && !existedBefore && !p.message.isEdited) {
        markMessageEnter(p.message.id);
      }
      if (isFreshIncoming) {
        if (isActiveConv && document.hasFocus()) {
          soundEngine.play("incoming_active");
        } else if (p.conversation && !p.conversation.isMuted && !p.conversation.isArchived) {
          soundEngine.play(p.conversation.platform === "zalo" ? "incoming_zalo" : "incoming_tg");
        }
      }
      const hasKbChange = Boolean(
        p.message &&
          ((p.message.keyboardButtons && p.message.keyboardButtons.length > 0) ||
            p.message.shouldHideKeyboardButtons)
      );
      if (isActiveConv && p.message?.keyboardButtons?.length) {
        state.replyKeyboardCollapsedByConv[p.message.convId] = false;
      }
      scheduleRender({
        header: true,
        convList: true,
        chatMessages: isActiveConv,
        composer: isActiveConv && hasKbChange,
        scrollToBottom: isActiveConv && Boolean(p.message?.isSelf),
      });
      break;
    }
  }
}
