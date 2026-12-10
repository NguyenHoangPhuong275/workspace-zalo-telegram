import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { bridgeCall, getE2eAction, openExternalUrl, stageUploadFile, telegramApi } from "./api";
import { EMOJI_CATEGORIES, canonicalReactionEmoji } from "./emoji";
import { ICONS } from "./icons";
import {
  getActiveReplyKeyboard,
  renderChatHeaderHtml,
  renderComposerHtml,
  renderMessagesHtml,
  syncComposerControls,
} from "./render/chat";
import {
  getConversationHeading,
  renderConversationListHtml,
  renderFilterPillsHtml,
} from "./render/conversations";
import { patchLibraryMediaUrlInPlace, renderMediaDrawerHtml } from "./render/media-drawer";
import { renderLightboxHtml, renderModalHtml } from "./render/overlays";
import { renderHeaderHtml } from "./render/header";
import {
  ALL_REGIONS,
  accountById,
  activeConversation,
  activeTelegramAccountId,
  appendMessageLocal,
  clearRegionHtml,
  filteredConversations,
  getLibraryForAccount,
  scheduleRender,
  setRegionHtml,
  setRenderFlusher,
  showToast,
  state,
  upsertAccountLocal,
  upsertConversationLocal,
} from "./state";
import type {
  AuthFlowPayload,
  BridgePushEvent,
  BridgeStateResponse,
  ChatMessage,
  ConvSubFilter,
  Conversation,
  MediaDrawerTab,
  Platform,
  PublicAccount,
  RailView,
  RenderFlags,
  TelegramGifItem,
  TelegramLibraryState,
  TelegramSearchResult,
  TypingEventPayload,
} from "./types";
import { escapeHtml, isTempLocalId, parseTelegramDeepLink } from "./utils";

let gifSearchTimer: number | null = null;
let chatSearchTimer: number | null = null;
let inlineBtnTimer: number | null = null;
const typingTimers = new Map<string, number>();
const refreshedOnSyncAccounts = new Set<string>();
const requestedLibAccounts = new Set<string>();
const requestedStickerSets = new Set<string>();

function ensureLibraryRequested(accountId: string | null, force = false) {
  if (!accountId) return;
  if (!force && requestedLibAccounts.has(accountId)) return;
  requestedLibAccounts.add(accountId);
  telegramApi.loadLibrary(accountId).catch(() => {});
}

function scrollMessagesToBottom(smooth = false) {
  requestAnimationFrame(() => {
    const convList = document.getElementById("conv-list");
  convList?.addEventListener("scroll", () => {
    const nearBottom = convList.scrollHeight - convList.scrollTop - convList.clientHeight < 420;
    if (nearBottom && !state.searchQuery.trim() && state.convRenderLimit < state.conversations.length) {
      state.convRenderLimit += 120;
      scheduleRender({ convList: true });
    }
  });

  const scroller = document.getElementById("messages-scroll");
    if (!scroller) return;
    if (smooth) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    state.showScrollFab = false;
    document.getElementById("scroll-bottom-fab")?.classList.remove("visible");
  });
}

async function loadInitialState() {
  try {
    const res = await bridgeCall<BridgeStateResponse>("get_state");
    state.accounts = res.accounts || [];
    state.conversations = res.conversations || [];
    state.librariesByAccount = res.libraries || {};
    scheduleRender({
      header: true,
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
            telegramApi.ensureWebview(id).catch(() => {});
          }
        }, 100);
      });
    }
  } catch (err) {
    showToast(`Lỗi tải dữ liệu bridge: ${String(err)}`);
  }
}

async function selectConversation(convId: string) {
  state.selectedConvId = convId;
  state.editingTags = false;
  state.mediaDrawerOpen = false;
  state.botMenuOpen = false;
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
      telegramApi.fetchHistory(conv.accountId, conv.peerId, 50).catch(() => {});
      if (conv.isBot && !conv.botInfo) {
        telegramApi.fetchBotInfo(conv.accountId, conv.peerId).catch(() => {});
      }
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
    showToast(`Không tải được lịch sử tin nhắn: ${String(err)}`);
  } finally {
    state.loadingMessages = false;
    scheduleRender({ chatMessages: true, composer: true, scrollToBottom: true });
  }
}

async function sendQuickTextToActiveConv(text: string) {
  const conv = activeConversation();
  const trimmed = text.trim();
  if (!conv || !trimmed) return;
  try {
    if (conv.platform === "telegram") {
      await telegramApi.sendMessage({
        accountId: conv.accountId,
        peerId: conv.peerId,
        text: trimmed,
        replyToId: null,
        mediaKey: null,
        filename: null,
        mimeType: null,
      });
    } else {
      const res = await bridgeCall<{
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string;
      }>("send_message", { convId: conv.id, text: trimmed });
      if (res.message) appendMessageLocal(res.message, res.replaceLocalId);
      if (res.conversation) upsertConversationLocal(res.conversation);
      scheduleRender({ convList: true, chatMessages: true, scrollToBottom: true });
    }
  } catch (err) {
    showToast(`Gửi lệnh thất bại: ${String(err)}`);
  }
}

function handleTelegramLinkOrUrl(url: string) {
  const trimmed = String(url || "").trim();
  if (!trimmed) return;
  const tgDeep = parseTelegramDeepLink(trimmed);
  const tgAccId = activeTelegramAccountId();
  if (tgDeep && tgAccId) {
    showToast(`Đang mở @${tgDeep.username}...`);
    telegramApi.resolveUsername(tgAccId, tgDeep.username, tgDeep.startParam).catch((err) => {
      showToast(`Không mở được @${tgDeep.username}: ${String(err)}`);
    });
    return;
  }
  openExternalUrl(trimmed).catch((err) => showToast(`Không mở được liên kết: ${String(err)}`));
}

async function handleClickInlineButton(msgId: string, rowIdx: number, colIdx: number) {
  const conv = activeConversation();
  if (!conv || conv.platform !== "telegram") return;
  const msgs = state.messagesByConv[conv.id] || [];
  const msg = msgs.find((m) => m.id === msgId);
  const btn = msg?.inlineButtons?.[rowIdx]?.[colIdx];
  if (!btn || btn.type === "disabled") return;

  if (btn.type === "url" || btn.type === "urlAuth") {
    if (btn.url) handleTelegramLinkOrUrl(btn.url);
    return;
  }

  if (btn.type === "copy") {
    const val = btn.copyText || btn.text;
    navigator.clipboard?.writeText(val).then(
      () => showToast(`Đã sao chép: ${val.slice(0, 60)}`),
      () => showToast("Không thể sao chép.")
    );
    return;
  }

  if (btn.type === "switchBotInline") {
    const handle = conv.username ? `@${conv.username} ` : "";
    const prefill = `${handle}${btn.query || ""}`;
    state.draftByConv[conv.id] = prefill;
    scheduleRender({ composer: true });
    requestAnimationFrame(() => {
      const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
      if (ta) {
        ta.value = prefill;
        ta.focus();
        syncComposerControls(ta);
      }
    });
    return;
  }

  if (btn.type === "callback" || btn.type === "game" || btn.type === "webView" || btn.type === "simpleWebView") {
    const key = `${msgId}:${rowIdx}:${colIdx}`;
    state.pendingInlineBtnKey = key;
    scheduleRender({ chatMessages: true });
    if (inlineBtnTimer) window.clearTimeout(inlineBtnTimer);
    inlineBtnTimer = window.setTimeout(() => {
      if (state.pendingInlineBtnKey === key) {
        state.pendingInlineBtnKey = null;
        scheduleRender({ chatMessages: true });
      }
    }, 6000);
    try {
      await telegramApi.clickInlineButton({
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: msgId,
        buttonType: btn.type,
        dataOrUrl: btn.type === "webView" || btn.type === "simpleWebView" ? btn.url || "" : btn.data || "",
      });
    } catch (err) {
      state.pendingInlineBtnKey = null;
      scheduleRender({ chatMessages: true });
      showToast(`Thao tác nút thất bại: ${String(err)}`);
    }
    return;
  }

  showToast(`Nút "${btn.text}" chưa được hỗ trợ (${btn.type}).`);
}

async function handleClickReplyKeyboard(rowIdx: number, colIdx: number) {
  const conv = activeConversation();
  if (!conv) return;
  const kb = getActiveReplyKeyboard(conv.id);
  const btn = kb?.rows?.[rowIdx]?.[colIdx];
  if (!btn) return;
  if (kb.singleUse) {
    state.replyKeyboardCollapsedByConv[conv.id] = true;
    scheduleRender({ composer: true });
  }
  if (btn.type === "simpleWebView" && btn.url && conv.platform === "telegram") {
    try {
      await telegramApi.clickInlineButton({
        accountId: conv.accountId,
        peerId: conv.peerId,
        messageId: kb.sourceMsgId,
        buttonType: "simpleWebView",
        dataOrUrl: btn.url,
      });
    } catch (err) {
      showToast(`Không mở được WebApp: ${String(err)}`);
    }
    return;
  }
  await sendQuickTextToActiveConv(btn.text);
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
    const safeName = file.name || `image_${Date.now()}.png`;
    const staged = await stageUploadFile(safeName, Array.from(new Uint8Array(buf)));
    const mimeType = file.type || "application/octet-stream";
    state.attachmentByConv[convId] = {
      ...staged,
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
  const conv = activeConversation();
  if (!conv || state.sendingMessage) return;
  const convId = conv.id;
  const text = (state.draftByConv[convId] || "").trim();
  const attachment = state.attachmentByConv[convId] || null;
  const reply = state.replyByConv[convId] || null;
  if (!text && !attachment) return;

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
      await telegramApi.sendMessage({
        accountId: conv.accountId,
        peerId: conv.peerId,
        text,
        replyToId: reply?.id || null,
        mediaKey: attachment?.mediaKey || null,
        filename: attachment?.filename || null,
        mimeType: attachment?.mimeType || null,
      });
    } else {
      const res = await bridgeCall<{
        message: ChatMessage;
        conversation: Conversation;
        replaceLocalId?: string;
      }>("send_message", {
        convId,
        text,
        replyToId: reply?.id || null,
        filePath: attachment?.filePath || null,
        filename: attachment?.filename || null,
        previewUrl: attachment?.previewUrl || null,
      });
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

async function handleSendTelegramMedia(kind: "sticker" | "gif", mediaId: string) {
  const conv = activeConversation();
  if (!conv || !mediaId) return;
  if (conv.platform !== "telegram") {
    showToast(
      kind === "sticker"
        ? "Nhãn dán Telegram chỉ gửi trực tiếp trong hội thoại Telegram."
        : "GIF Telegram chỉ gửi trực tiếp trong hội thoại Telegram."
    );
    return;
  }
  const reply = state.replyByConv[conv.id] || null;
  state.replyByConv[conv.id] = null;
  state.mediaDrawerOpen = false;
  scheduleRender({ mediaDrawer: true, composer: Boolean(reply) });
  try {
    if (kind === "sticker") {
      await telegramApi.sendSticker(conv.accountId, conv.peerId, mediaId, reply?.id || null);
    } else {
      await telegramApi.sendGif(conv.accountId, conv.peerId, mediaId, reply?.id || null);
    }
  } catch (err) {
    showToast(`Gửi ${kind === "sticker" ? "nhãn dán" : "GIF"} thất bại: ${String(err)}`);
  }
}

async function handleToggleReaction(
  msgId: string,
  cliMsgId: string,
  emoji: string,
  currentlySelf: boolean
) {
  const conv = activeConversation();
  if (!conv || !msgId || !emoji) return;
  if (isTempLocalId(msgId)) {
    showToast("Tin nhắn đang được gửi, thử lại sau giây lát.");
    return;
  }
  if (state.expandedReactionMsgId) {
    state.expandedReactionMsgId = null;
    scheduleRender({ chatMessages: true });
  }

  const canon = canonicalReactionEmoji(emoji);
  try {
    if (conv.platform === "telegram") {
      await bridgeCall("send_reaction", { convId: conv.id, msgId, emoji: canon, remove: currentlySelf });
      telegramApi
        .sendReaction({
          accountId: conv.accountId,
          peerId: conv.peerId,
          messageId: msgId,
          emoji: canon,
          remove: currentlySelf,
        })
        .catch((err) => showToast(`Không thả được cảm xúc: ${String(err)}`));
    } else {
      await bridgeCall("send_reaction", {
        convId: conv.id,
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

function triggerGifSearch(query: string) {
  const tgAccId = activeTelegramAccountId();
  if (!tgAccId) return;
  state.gifSearchLoading = true;
  scheduleRender({ mediaDrawer: true });
  telegramApi.searchGifs(tgAccId, query).catch(() => {
    state.gifSearchLoading = false;
    scheduleRender({ mediaDrawer: true });
  });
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
    if (tab === "sticker" && lib && state.activeStickerTab === "favorites" && lib.favoriteStickers.length === 0) {
      if (lib.recentStickers.length > 0) {
        state.activeStickerTab = "recent";
      } else if (lib.stickerSets.length > 0) {
        const firstSet = lib.stickerSets[0];
        state.activeStickerTab = firstSet.id;
        if (!requestedStickerSets.has(firstSet.id)) {
          requestedStickerSets.add(firstSet.id);
          telegramApi.loadStickerSet(tgAccId, firstSet.id, firstSet.accessHash).catch(() => {});
        }
      }
    }
    if (
      tab === "gif" &&
      (!lib || lib.savedGifs.length === 0) &&
      state.gifSearchResults.length === 0 &&
      !state.gifSearchLoading
    ) {
      triggerGifSearch(state.gifSearchQuery || "funny");
    }
  }
  scheduleRender({ mediaDrawer: true, composer: true });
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

function openAddModal(platform: Platform = "zalo") {
  state.accountMenuOpen = false;
  state.modal.open = true;
  state.modal.platform = platform;
  state.modal.error = null;
  state.modal.flow = null;
  state.modal.busy = false;
  scheduleRender({ header: true, modal: true });
}

async function cancelActiveModalFlow() {
  if (state.modal.flow?.flowId && state.modal.flow.state !== "success") {
    try {
      const res = await bridgeCall<{ closeWebviewId?: string }>("auth_cancel", {
        flowId: state.modal.flow.flowId,
      });
      if (res?.closeWebviewId) {
        telegramApi.closeWebview(res.closeWebviewId).catch(() => {});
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
    if (state.modal.flow) state.modal.flow.flowId = res.flowId;
    await telegramApi.ensureWebview(res.accountId);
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
  state.modal.flow = {
    flowId: "",
    platform: "zalo",
    state: "starting",
    message: "Đang yêu cầu mã QR từ Zalo...",
  };
  scheduleRender({ modal: true });
  try {
    const res = await bridgeCall<{ flowId: string }>("zalo_start_qr", { label: state.modal.label });
    if (state.modal.flow && !state.modal.flow.flowId) state.modal.flow.flowId = res.flowId;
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
    scheduleRender({ header: true, modal: true });
    showToast(`Đã thêm tài khoản Zalo: ${res.account?.displayName || ""}`);
  } catch (err) {
    state.modal.error = String(err);
    scheduleRender({ modal: true });
  } finally {
    state.modal.busy = false;
    scheduleRender({ modal: true });
  }
}

function handleBridgePush(push: BridgePushEvent) {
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
      state.accounts = p.accounts || [];
      state.conversations = p.conversations || [];
      delete state.librariesByAccount[p.accountId];
      if (state.selectedAccountId === p.accountId) state.selectedAccountId = null;
      telegramApi.closeWebview(p.accountId).catch(() => {});
      let chatCleared = false;
      if (state.selectedConvId && !state.conversations.some((c) => c.id === state.selectedConvId)) {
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
      });
      break;
    }
    case "conversations_updated": {
      const p = push.payload as { conversations: Conversation[] };
      if (!Array.isArray(p.conversations)) break;
      state.conversations = p.conversations;
      const activeConv = activeConversation();
      if (activeConv?.platform === "telegram" && !refreshedOnSyncAccounts.has(activeConv.accountId)) {
        refreshedOnSyncAccounts.add(activeConv.accountId);
        telegramApi.fetchHistory(activeConv.accountId, activeConv.peerId, 50).catch(() => {});
        if (activeConv.isBot && !activeConv.botInfo) {
          telegramApi.fetchBotInfo(activeConv.accountId, activeConv.peerId).catch(() => {});
        }
      }
      scheduleRender({ header: true, convHeader: true, convList: true, chatHeader: true, composer: true });
      break;
    }
    case "messages_updated": {
      const p = push.payload as { convId: string; messages: ChatMessage[] };
      if (!p?.convId || !Array.isArray(p.messages)) break;
      const hadNone = !(state.messagesByConv[p.convId]?.length);
      state.messagesByConv[p.convId] = p.messages;
      if (state.selectedConvId === p.convId) {
        state.loadingMessages = false;
        state.pendingInlineBtnKey = null;
        scheduleRender({
          chatMessages: true,
          composer: true,
          scrollToBottom: hadNone || !state.showScrollFab,
        });
      }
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
        showToast(p.error);
      } else if (p?.alert && p.message) {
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
      if (p.message) {
        appendMessageLocal(p.message, p.replaceLocalId);
        delete state.typingByConv[p.message.convId];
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

function mountAppShell() {
  const root = document.getElementById("app");
  if (!root) return;
  root.innerHTML = `
    <div class="hub-shell">
      <header class="app-header" id="region-header"></header>
      <div class="hub-body">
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
    </div>
    <div id="region-modal"></div>
    <div id="region-lightbox"></div>
    <div id="region-toast"></div>
  `;

  const convList = document.getElementById("conv-list");
  convList?.addEventListener("scroll", () => {
    const nearBottom = convList.scrollHeight - convList.scrollTop - convList.clientHeight < 420;
    if (nearBottom && !state.searchQuery.trim() && state.convRenderLimit < state.conversations.length) {
      state.convRenderLimit += 120;
      scheduleRender({ convList: true });
    }
  });

  const scroller = document.getElementById("messages-scroll");
  scroller?.addEventListener("scroll", () => {
    const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const shouldShow = dist > 220;
    if (shouldShow !== state.showScrollFab) {
      state.showScrollFab = shouldShow;
      document.getElementById("scroll-bottom-fab")?.classList.toggle("visible", shouldShow);
    }
  });
}

function flushRender(flags: RenderFlags) {
  const activeConv = activeConversation();

  if (flags.header) {
    setRegionHtml("header", document.getElementById("region-header"), renderHeaderHtml());
  }

  const filtered = flags.convHeader || flags.convList ? filteredConversations() : null;

  if (flags.convHeader && filtered) {
    const heading = getConversationHeading();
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
        clearRegionHtml("chatHeader", headerEl);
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
  if (wrapEl) wrapEl.style.display = activeConv ? "flex" : "none";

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
        clearRegionHtml("composer", compEl);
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
      if (
        setRegionHtml("mediaDrawer", drawerEl, renderMediaDrawerHtml()) &&
        activeId === "gif-search-input"
      ) {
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
    if (
      setRegionHtml("modal", document.getElementById("region-modal"), renderModalHtml()) &&
      activeId
    ) {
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
      state.accountMenuOpen &&
      !rawTarget?.closest("#account-dropdown-wrap")
    ) {
      state.accountMenuOpen = false;
      scheduleRender({ header: true });
    }

    if (
      state.botMenuOpen &&
      !rawTarget?.closest("#bot-cmd-popover") &&
      !rawTarget?.closest('[data-action="toggle-bot-menu"]')
    ) {
      state.botMenuOpen = false;
      scheduleRender({ composer: true });
    }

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
      if (rawTarget?.id === "modal-scrim") await closeAddModal();
      else if (rawTarget?.id === "bot-alert-scrim") {
        state.botAlert = null;
        scheduleRender({ modal: true });
      } else if (rawTarget?.id === "lightbox-scrim") {
        state.lightboxUrl = null;
        scheduleRender({ lightbox: true });
      }
      return;
    }

    switch (target.dataset.action) {
      case "open-add":
        openAddModal((target.dataset.platform as Platform) || "zalo");
        break;
      case "close-modal":
        await closeAddModal();
        break;
      case "set-modal-platform":
        await cancelActiveModalFlow();
        state.modal.platform = target.dataset.platform as Platform;
        state.modal.flow = null;
        state.modal.error = null;
        scheduleRender({ modal: true });
        break;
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
      case "toggle-account-menu":
        state.accountMenuOpen = !state.accountMenuOpen;
        scheduleRender({ header: true });
        break;
      case "select-all-accounts":
        state.selectedAccountId = null;
        state.accountMenuOpen = false;
        state.convRenderLimit = 120;
        scheduleRender({ header: true, convHeader: true, convList: true });
        break;
      case "set-rail-view":
        state.selectedAccountId = null;
        state.accountMenuOpen = false;
        state.convRenderLimit = 120;
        state.railView = (target.dataset.view as RailView) || "all";
        scheduleRender({ header: true, convHeader: true, convList: true });
        break;
      case "select-account": {
        const id = target.dataset.accountId || null;
        state.selectedAccountId = state.selectedAccountId === id ? null : id;
        state.accountMenuOpen = false;
        state.convRenderLimit = 120;
        scheduleRender({ header: true, convHeader: true, convList: true });
        break;
      }
      case "sync-or-reconnect": {
        ev.stopPropagation();
        const accountId = target.dataset.accountId;
        if (!accountId) break;
        const acc = accountById(accountId);
        if (acc?.mode === "webview") {
          telegramApi.syncAccount(accountId).catch(() => {});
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
        state.convRenderLimit = 120;
        scheduleRender({ convHeader: true, convList: true });
        break;
      case "select-conv":
        if (target.dataset.convId) await selectConversation(target.dataset.convId);
        break;
      case "open-search-result": {
        const accountId = target.dataset.accountId || "";
        const peerId = target.dataset.peerId || "";
        const match = state.remoteSearchResults.find(
          (r) => r.accountId === accountId && r.peerId === peerId
        );
        if (!match) break;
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
        break;
      }
      case "refresh-messages":
        if (state.selectedConvId) await selectConversation(state.selectedConvId);
        break;
      case "send-msg":
        await sendCurrentMessage();
        break;
      case "toggle-reaction":
        ev.stopPropagation();
        await handleToggleReaction(
          target.dataset.msgId || "",
          target.dataset.cliMsgId || "",
          target.dataset.emoji || "",
          target.dataset.isSelf === "1"
        );
        break;
      case "toggle-more-reactions": {
        ev.stopPropagation();
        const msgId = target.dataset.msgId || "";
        state.expandedReactionMsgId = state.expandedReactionMsgId === msgId ? null : msgId;
        ensureLibraryRequested(activeTelegramAccountId(), false);
        scheduleRender({ chatMessages: true });
        break;
      }
      case "start-reply":
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = {
          id: target.dataset.msgId || "",
          senderName: target.dataset.sender || "",
          text: target.dataset.text || "",
        };
        scheduleRender({ composer: true });
        requestAnimationFrame(() => document.getElementById("composer-input")?.focus());
        break;
      case "cancel-reply":
        if (!state.selectedConvId) break;
        state.replyByConv[state.selectedConvId] = null;
        scheduleRender({ composer: true });
        break;
      case "copy-msg":
        if (target.dataset.text) {
          navigator.clipboard?.writeText(target.dataset.text).then(
            () => showToast("Đã sao chép tin nhắn."),
            () => showToast("Không thể sao chép.")
          );
        }
        break;
      case "jump-msg": {
        const row = target.dataset.msgId
          ? document.getElementById(`msg-row-${target.dataset.msgId}`)
          : null;
        if (row) {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.remove("msg-highlight");
          void row.offsetWidth;
          row.classList.add("msg-highlight");
        }
        break;
      }
      case "open-drawer":
        openMediaDrawer((target.dataset.tab as MediaDrawerTab) || "emoji");
        break;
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
      case "select-emoji-cat":
        state.emojiCategory = target.dataset.cat || EMOJI_CATEGORIES[0].id;
        scheduleRender({ mediaDrawer: true });
        break;
      case "select-sticker-tab": {
        const tab = target.dataset.tab || "favorites";
        const accessHash = target.dataset.accessHash || "";
        state.activeStickerTab = tab;
        const tgAccId = activeTelegramAccountId();
        if (tgAccId && tab !== "favorites" && tab !== "recent") {
          const alreadyLoaded = Boolean(getLibraryForAccount(tgAccId)?.stickersBySet?.[tab]?.length);
          if (!alreadyLoaded || !requestedStickerSets.has(tab)) {
            requestedStickerSets.add(tab);
            telegramApi.loadStickerSet(tgAccId, tab, accessHash).catch(() => {});
          }
        }
        scheduleRender({ mediaDrawer: true });
        break;
      }
      case "insert-emoji":
        if (target.dataset.emoji) insertEmojiIntoDraft(target.dataset.emoji);
        break;
      case "send-sticker":
        if (target.dataset.stickerId) await handleSendTelegramMedia("sticker", target.dataset.stickerId);
        break;
      case "send-gif":
        if (target.dataset.gifId) await handleSendTelegramMedia("gif", target.dataset.gifId);
        break;
      case "pick-file": {
        const fileInput = document.getElementById("composer-file-input") as HTMLInputElement | null;
        if (fileInput) {
          fileInput.value = "";
          fileInput.click();
        }
        break;
      }
      case "clear-attachment":
        if (state.selectedConvId) {
          state.attachmentByConv[state.selectedConvId] = null;
          scheduleRender({ composer: true });
        }
        break;
      case "open-lightbox":
        if (target.dataset.url) {
          state.lightboxUrl = target.dataset.url;
          scheduleRender({ lightbox: true });
        }
        break;
      case "close-lightbox":
        state.lightboxUrl = null;
        scheduleRender({ lightbox: true });
        break;
      case "scroll-bottom":
        scrollMessagesToBottom(true);
        break;
      case "edit-tags":
        state.editingTags = true;
        state.tagDraft = (activeConversation()?.tags || []).join(", ");
        scheduleRender({ chatHeader: true });
        requestAnimationFrame(() => document.getElementById("tag-input")?.focus());
        break;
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
      case "open-url":
      case "open-tg-link":
        ev.preventDefault();
        if (target.dataset.url) handleTelegramLinkOrUrl(target.dataset.url);
        break;
      case "open-tg-username": {
        ev.preventDefault();
        const handle = target.dataset.username || "";
        const tgAccId = activeTelegramAccountId();
        if (handle && tgAccId) {
          showToast(`Đang mở @${handle}...`);
          telegramApi.resolveUsername(tgAccId, handle).catch((err) => {
            showToast(`Không mở được @${handle}: ${String(err)}`);
          });
        }
        break;
      }
      case "copy-code": {
        ev.stopPropagation();
        const val = target.dataset.copy || target.textContent || "";
        if (val) {
          navigator.clipboard?.writeText(val).then(
            () => showToast(`Đã sao chép: ${val.slice(0, 60)}`),
            () => showToast("Không thể sao chép.")
          );
        }
        break;
      }
      case "reveal-spoiler":
        target.classList.toggle("revealed");
        break;
      case "click-inline-btn": {
        ev.stopPropagation();
        const msgId = target.dataset.msgId || "";
        const rowIdx = Number(target.dataset.row || 0);
        const colIdx = Number(target.dataset.col || 0);
        if (msgId) await handleClickInlineButton(msgId, rowIdx, colIdx);
        break;
      }
      case "click-reply-kb": {
        const rowIdx = Number(target.dataset.row || 0);
        const colIdx = Number(target.dataset.col || 0);
        await handleClickReplyKeyboard(rowIdx, colIdx);
        break;
      }
      case "toggle-reply-kb": {
        if (!state.selectedConvId) break;
        const curr = Boolean(state.replyKeyboardCollapsedByConv[state.selectedConvId]);
        state.replyKeyboardCollapsedByConv[state.selectedConvId] = !curr;
        scheduleRender({ composer: true });
        break;
      }
      case "toggle-bot-menu": {
        state.botMenuOpen = !state.botMenuOpen;
        const conv = activeConversation();
        if (state.botMenuOpen && conv?.platform === "telegram" && !conv.botInfo) {
          telegramApi.fetchBotInfo(conv.accountId, conv.peerId).catch(() => {});
        }
        scheduleRender({ composer: true });
        break;
      }
      case "run-bot-command": {
        ev.preventDefault();
        const cmd = target.dataset.cmd || "";
        state.botMenuOpen = false;
        scheduleRender({ composer: true });
        if (cmd) await sendQuickTextToActiveConv(cmd);
        break;
      }
      case "open-bot-webapp": {
        const conv = activeConversation();
        const url = target.dataset.url || "";
        if (conv?.platform === "telegram" && url) {
          showToast("Đang mở ứng dụng Bot...");
          telegramApi.openBotMenuWebView(conv.accountId, conv.peerId, url).catch((err) => {
            showToast(`Không mở được WebApp: ${String(err)}`);
          });
        }
        break;
      }
      case "start-bot": {
        const conv = activeConversation();
        if (conv?.platform === "telegram") {
          try {
            await telegramApi.startBot(conv.accountId, conv.peerId);
            showToast(`Đã gửi lệnh /start tới ${conv.title}.`);
          } catch (err) {
            showToast(`Không khởi chạy được bot: ${String(err)}`);
          }
        }
        break;
      }
      case "close-bot-alert":
        state.botAlert = null;
        scheduleRender({ modal: true });
        break;
    }
  });

  document.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id === "composer-file-input" && input.files?.[0]) {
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
      case "search-input": {
        state.searchQuery = el.value;
        const q = el.value.trim();
        if (chatSearchTimer) window.clearTimeout(chatSearchTimer);
        if (q.length < 2) {
          state.remoteSearchResults = [];
          state.remoteSearchLoading = false;
          scheduleRender({ convList: true });
        } else {
          const tgAccId =
            (state.selectedAccountId &&
              accountById(state.selectedAccountId)?.platform === "telegram" &&
              state.selectedAccountId) ||
            activeTelegramAccountId();
          if (tgAccId && state.railView !== "zalo") {
            state.remoteSearchLoading = true;
            chatSearchTimer = window.setTimeout(() => {
              telegramApi.searchChats(tgAccId, state.searchQuery.trim()).catch(() => {
                state.remoteSearchLoading = false;
                scheduleRender({ convList: true });
              });
            }, 340);
          }
          scheduleRender({ convList: true });
        }
        break;
      }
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
      if (state.botAlert) {
        ev.preventDefault();
        state.botAlert = null;
        scheduleRender({ modal: true });
        return;
      }
      if (state.botMenuOpen) {
        ev.preventDefault();
        state.botMenuOpen = false;
        scheduleRender({ composer: true });
        return;
      }
      if (state.accountMenuOpen) {
        ev.preventDefault();
        state.accountMenuOpen = false;
        scheduleRender({ header: true });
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
  setRenderFlusher(flushRender);
  mountAppShell();
  flushRender(ALL_REGIONS);
  bindEvents();

  await listen<BridgePushEvent>("bridge:event", (ev) => {
    handleBridgePush(ev.payload);
  });
  await loadInitialState();

  try {
    const e2e = await getE2eAction();
    if (e2e === "open_account_dropdown") {
      state.accountMenuOpen = true;
      scheduleRender({ header: true });
    } else if (e2e === "open_tg_modal") {
      openAddModal("telegram");
    } else if (e2e === "open_tg_direct_qr") {
      openAddModal("telegram");
      await startTelegramQr();
    } else if (
      e2e === "select_first_tg_conv" ||
      e2e === "open_tg_sticker_drawer" ||
      e2e === "open_tg_gif_drawer"
    ) {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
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
    } else if (e2e === "select_first_bot_conv") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("Fujisan")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("HMAI")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot);
      if (target) await selectConversation(target.id);
    } else if (e2e && e2e.startsWith("select_peer:")) {
      const targetPeer = e2e.slice("select_peer:".length).trim();
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target = state.conversations.find(
        (c) => c.platform === "telegram" && c.peerId === targetPeer
      );
      if (target) await selectConversation(target.id);
    } else if (e2e === "open_bot_menu") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.isBot && c.title.includes("Fujisan")) ||
        state.conversations.find((c) => c.platform === "telegram" && c.isBot);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.botMenuOpen = true;
          scheduleRender({ composer: true });
        }, 7000);
      }
    } else if (e2e === "select_first_zalo_conv") {
      state.railView = "zalo";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "zalo" && c.lastMessageAt > 0) ||
        state.conversations.find((c) => c.platform === "zalo");
      if (target) await selectConversation(target.id);
    }
  } catch {}
}

boot();
