import { bridgeCall, telegramApi } from "../api";
import { registerMessageIdRename } from "../render/chat";
import { patchLibraryMediaUrlInPlace } from "../render/media-drawer";
import { soundEngine } from "../sound";
import {
  accountById,
  activeConversation,
  appendMessageLocal,
  conversationById,
  normalizeIncomingMessage,
  pickMonotonicStatus,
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
import { cleanErrorMessage, isBenignError, isTemporaryMessageId } from "../utils";
import {
  clearRemoteSearchGuard,
  markConversationReadNow,
  pickInitialConversationId,
  recordHistoryFetched,
  selectConversation,
  wasRecentlyHistoryFetched,
} from "./conversations";
import {
  applyTypingEvent,
  clearTypingForConversation,
  pruneMissingConversationTyping,
  jumpToMessage,
} from "./dom";
import { closeLightbox, onLightboxFullMediaReady } from "./lightbox";
import {
  clearAccountMediaTracking,
  clearGifSearchGuard,
  getLastRequestedGifQuery,
} from "./media";
import { clearPendingInlineButton, handleTelegramLinkOrUrl } from "./messages";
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
    conv.botInfo
      ? `${conv.botInfo.commands.map((c) => c.command).join(",")}:${conv.botInfo.menuButton?.type || ""}:${conv.botInfo.menuButton?.url || ""}`
      : "",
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
  pruneMissingConversationTyping(validConvIds);
  const maps: Record<string, unknown>[] = [
    state.messagesByConv,
    state.chatInfoByConv,
    state.pinnedByConv,
    state.pinnedIndexByConv,
    state.draftByConv,
    state.replyByConv,
    state.attachmentByConv,
    state.editingMsgByConv,
    state.loadingOlderByConv,
    state.hasMoreOlderByConv,
    state.replyKeyboardCollapsedByConv,
  ];
  for (let i = 0; i < maps.length; i++) {
    const rec = maps[i];
    for (const cid of Object.keys(rec)) {
      if (!validConvIds.has(cid)) delete rec[cid];
    }
  }
}

export function handleBridgeEvent(push: BridgePushEvent) {
  switch (push.event) {
    case "auth_flow": {
      const payload = push.payload as AuthFlowPayload;
      if (!state.modal.open) break;
      if (!state.modal.flow?.flowId || state.modal.flow.flowId === payload.flowId) {
        state.modal.flow = payload;
        if (payload.state === "error") {
          state.modal.error = cleanErrorMessage(
            payload.error || payload.message,
            "Lỗi xác thực."
          );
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
        chatMessages: !state.selectedConvId,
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
      if (state.selectedFolderKey.startsWith(`folder:${p.accountId}:`)) {
        state.selectedFolderKey = "all";
      }

      const validIds = new Set(state.conversations.map((c) => c.id));
      pruneOrphanedConvCaches(validIds);

      if (state.lightbox.open) {
        const cur = state.lightbox.items[state.lightbox.index];
        if (cur?.accountId === p.accountId) closeLightbox();
      }

      telegramApi.closeWebview(p.accountId).catch(() => {});
      let chatCleared = false;
      if (!state.selectedConvId || !validIds.has(state.selectedConvId)) {
        const nextConvId = pickInitialConversationId();
        if (nextConvId) {
          void selectConversation(nextConvId, { silentMarkRead: true });
        } else {
          state.selectedConvId = null;
          chatCleared = true;
        }
      }
      scheduleRender({
        header: true,
        convHeader: true,
        convList: true,
        chatHeader: chatCleared,
        chatMessages: chatCleared || !state.selectedConvId,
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
      if (p.conversations.length > 0 && (!state.selectedConvId || !conversationById(state.selectedConvId))) {
        const nextConvId = pickInitialConversationId();
        if (nextConvId) {
          void selectConversation(nextConvId, { silentMarkRead: true });
        }
      }
      const activeConv = activeConversation();
      if (activeConv?.platform === "telegram" && !refreshedOnSyncAccounts.has(activeConv.accountId)) {
        refreshedOnSyncAccounts.add(activeConv.accountId);
        if (!wasRecentlyHistoryFetched(activeConv.id)) {
          recordHistoryFetched(activeConv.id);
          telegramApi.fetchHistory(activeConv.accountId, activeConv.peerId, 50).catch(() => {});
        }
        if (activeConv.isBot && !activeConv.botInfo) {
          telegramApi.fetchBotInfo(activeConv.accountId, activeConv.peerId).catch(() => {});
        }
      }
      const nextFp = activeConvFingerprint(activeConv);
      if (nextFp !== lastActiveConvFingerprint) {
        lastActiveConvFingerprint = nextFp;
        scheduleRender({ chatHeader: true, composer: true, slashPopup: true });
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
      const prevList = state.messagesByConv[p.convId] || [];
      const hadNone = prevList.length === 0;
      const prevById = new Map<string, ChatMessage>();
      for (let i = 0; i < prevList.length; i++) prevById.set(String(prevList[i].id), prevList[i]);
      state.messagesByConv[p.convId] = p.messages.map((m) =>
        normalizeIncomingMessage(m, prevById.get(String(m.id)))
      );
      if (p.olderLoaded) {
        state.loadingOlderByConv[p.convId] = false;
        if (p.hasMoreOlder === false) state.hasMoreOlderByConv[p.convId] = false;
      }
      if (state.selectedConvId === p.convId) {
        state.loadingMessages = false;
        scheduleRender({
          chatMessages: true,
          composer: hadNone,
          scrollToBottom: !p.olderLoaded && (hadNone || state.stickToBottom),
        });
      }
      break;
    }
    case "message_updated": {
      const p = push.payload as {
        convId?: string;
        message?: ChatMessage;
        conversation?: Conversation;
        replaceLocalId?: string | null;
        isFullEdit?: boolean;
        callbackDone?: boolean;
      };
      if (!p?.message) break;
      const convId = p.convId || p.message.convId;
      if (!convId) break;
      const msgWithConv: ChatMessage = p.message.convId ? p.message : { ...p.message, convId };
      if (p.replaceLocalId) {
        registerMessageIdRename(p.replaceLocalId, msgWithConv.id);
      }
      const appRes = appendMessageLocal(msgWithConv, p.replaceLocalId);
      if (appRes.replacedId) {
        registerMessageIdRename(appRes.replacedId, msgWithConv.id);
      }
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          p.conversation.unreadCount = 0;
        }
        upsertConversationLocal(p.conversation);
      }
      if (p.callbackDone) {
        clearPendingInlineButton();
      } else {
        clearPendingInlineButton(msgWithConv.id);
      }
      const isActiveConv = state.selectedConvId === convId;
      const hasKbChange = Boolean(
        (msgWithConv.keyboardButtons && msgWithConv.keyboardButtons.length > 0) ||
          msgWithConv.shouldHideKeyboardButtons
      );
      if (isActiveConv && msgWithConv.keyboardButtons?.length) {
        state.replyKeyboardCollapsedByConv[convId] = false;
      }
      scheduleRender({
        header: Boolean(p.conversation),
        convList: Boolean(p.conversation),
        chatMessages: isActiveConv,
        composer: isActiveConv && hasKbChange,
      });
      break;
    }
    case "messages_read": {
      const p = push.payload as {
        convId?: string;
        readOutboxMaxId?: number;
        updatedIds?: string[];
        status?: string;
      };
      if (!p?.convId) break;
      const list = state.messagesByConv[p.convId];
      if (!Array.isArray(list) || list.length === 0) break;
      const targetStatus = p.status || "read";
      const idSet = Array.isArray(p.updatedIds) && p.updatedIds.length > 0
        ? new Set(p.updatedIds.map(String))
        : null;
      const maxId = typeof p.readOutboxMaxId === "number" && p.readOutboxMaxId > 0 ? p.readOutboxMaxId : 0;
      let changed = false;
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m.isSelf) continue;
        let matches = false;
        if (idSet && idSet.has(String(m.id))) {
          matches = true;
        } else if (maxId > 0 && !isTemporaryMessageId(m.id)) {
          const n = Number(m.id);
          if (Number.isInteger(n) && n > 0 && n <= maxId) matches = true;
        }
        if (!matches) continue;
        const nextStatus = pickMonotonicStatus(m.status, targetStatus, true, m.platform);
        if (nextStatus !== m.status) {
          m.status = nextStatus;
          changed = true;
        }
      }
      if (changed && state.selectedConvId === p.convId) {
        scheduleRender({ chatMessages: true });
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
      if (!state.inChatSearchOpen || !p || p.convId !== state.selectedConvId) break;
      if (p.query.trim().toLowerCase() !== state.inChatSearchQuery.trim().toLowerCase()) break;
      state.inChatSearchLoading = false;
      const mergedMap = new Map<string, ChatMessage>();
      for (const m of p.messages || []) mergedMap.set(m.id, m);
      for (const m of state.inChatSearchResults) {
        if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
      }
      state.inChatSearchResults = Array.from(mergedMap.values()).sort((a, b) => b.timestamp - a.timestamp);
      const firstVisibleIdx = state.inChatSearchResults.findIndex((m) =>
        Boolean(document.getElementById(`msg-row-${m.id}`))
      );
      state.inChatSearchIndex = firstVisibleIdx >= 0 ? firstVisibleIdx : 0;
      if (firstVisibleIdx >= 0) {
        jumpToMessage(state.inChatSearchResults[firstVisibleIdx].id, true);
      }
      scheduleRender({ chatHeader: true });
      break;
    }
    case "full_media_ready": {
      const p = push.payload as { convId: string; msgId: string; fullMediaUrl: string };
      if (!p?.convId || !p.msgId || !p.fullMediaUrl) break;
      const list = state.messagesByConv[p.convId];
      if (Array.isArray(list)) {
        const target = list.find((m) => m.id === p.msgId);
        if (target && target.fullMediaUrl !== p.fullMediaUrl) {
          target.fullMediaUrl = p.fullMediaUrl;
          if (state.selectedConvId === p.convId) {
            scheduleRender({ chatMessages: true });
          }
        }
      }
      onLightboxFullMediaReady(p.convId, p.msgId, p.fullMediaUrl);
      break;
    }
    case "action_feedback": {
      const p = push.payload as { ok?: boolean; message?: string };
      if (p?.ok === false) {
        if (isBenignError(p.message)) break;
        soundEngine.play("alert");
        if (p.message) showToast(cleanErrorMessage(p.message));
      } else if (p?.message) {
        showToast(p.message);
      }
      break;
    }
    case "callback_answer":
    case "bot_callback_answer": {
      const p = push.payload as {
        convId?: string;
        messageId?: string;
        message?: string;
        alert?: boolean;
        url?: string;
        error?: string;
        callbackDone?: boolean;
      };
      clearPendingInlineButton(p?.callbackDone ? undefined : p?.messageId || undefined);
      if (p?.error) {
        if (!isBenignError(p.error)) {
          soundEngine.play("alert");
          showToast(cleanErrorMessage(p.error));
        }
      } else if (p?.alert && p.message) {
        soundEngine.play("alert");
        const conv = activeConversation();
        state.botAlert = { title: conv?.title || "Thông báo từ Bot", message: p.message };
        scheduleRender({ modal: true });
      } else if (p?.message) {
        showToast(p.message, { kind: "bot" });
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
      const expectedQ = getLastRequestedGifQuery();
      if (expectedQ && (p.query || "").trim().toLowerCase() !== expectedQ.toLowerCase()) break;
      clearGifSearchGuard();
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
      const curQ = state.searchQuery.trim().toLowerCase();
      if (curQ.length < 2 || state.railView === "zalo" || p.query.trim().toLowerCase() !== curQ) break;
      clearRemoteSearchGuard();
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
      if (isBenignError(p?.error)) break;
      showToast(`Không gửi được tin: ${cleanErrorMessage(p?.error, "Lỗi gửi tin Telegram")}`);
      break;
    }
    case "reaction_failed": {
      const p = push.payload as { error?: string };
      if (isBenignError(p?.error)) break;
      showToast(cleanErrorMessage(p?.error, "Cảm xúc không hợp lệ cho hội thoại này"));
      break;
    }
    case "message_new": {
      const p = push.payload as {
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string | null;
        silent?: boolean;
      };
      const existedBefore = Boolean(
        p.message && (state.messagesByConv[p.message.convId] || []).some((m) => m.id === p.message.id)
      );
      let replacedExisting = false;
      if (p.message) {
        if (p.replaceLocalId) {
          registerMessageIdRename(p.replaceLocalId, p.message.id);
        }
        const appRes = appendMessageLocal(p.message, p.replaceLocalId);
        if (appRes.replacedId) {
          registerMessageIdRename(appRes.replacedId, p.message.id);
          replacedExisting = true;
        }
        if (!p.message.isSelf && state.typingByConv[p.message.convId]) {
          clearTypingForConversation(p.message.convId);
        }
      }
      if (p.conversation) {
        if (state.selectedConvId === p.conversation.id && p.conversation.unreadCount > 0) {
          markConversationReadNow(p.conversation);
        } else {
          upsertConversationLocal(p.conversation);
        }
        if (!state.selectedConvId) {
          const nextConvId = pickInitialConversationId();
          if (nextConvId) {
            void selectConversation(nextConvId, { silentMarkRead: true });
          }
        }
      }
      const isActiveConv = Boolean(p.message && state.selectedConvId === p.message.convId);
      const isFreshIncoming = Boolean(
        p.message &&
          !p.silent &&
          !p.message.isSelf &&
          !existedBefore &&
          !replacedExisting &&
          !p.message.isEdited &&
          !isTemporaryMessageId(p.message.id) &&
          Date.now() - p.message.timestamp < 90_000
      );
      if (isActiveConv && p.message && !existedBefore && !replacedExisting && !p.message.isEdited) {
        markMessageEnter(p.message.id);
      }
      if (isActiveConv && p.message && !p.message.isSelf && state.pendingInlineBtnKey) {
        clearPendingInlineButton();
      }
      if (isFreshIncoming) {
        if (isActiveConv && document.hasFocus()) {
          soundEngine.play("incoming_active");
        } else if (
          p.conversation &&
          !p.conversation.isMuted &&
          !p.conversation.isArchived &&
          (document.hasFocus() || state.desktopNotifications)
        ) {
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
        scrollToBottom: isActiveConv && Boolean(p.message?.isSelf) && !replacedExisting,
      });
      break;
    }
  }
}
