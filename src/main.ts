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
  renderTypingDockHtml,
  syncComposerControls,
} from "./render/chat";
import {
  getConversationHeading,
  renderConversationListHtml,
  renderFilterPillsHtml,
} from "./render/conversations";
import { renderContextMenuHtml } from "./render/context-menu";
import { renderInfoDrawerHtml } from "./render/info-drawer";
import { patchLibraryMediaUrlInPlace, renderMediaDrawerHtml } from "./render/media-drawer";
import { renderLightboxHtml, renderModalHtml } from "./render/overlays";
import { renderHeaderBrandHtml, renderHeaderRightHtml, renderSpaceRailHtml } from "./render/header";
import { soundEngine, type SoundKind, type SoundTheme } from "./sound";
import {
  ALL_REGIONS,
  accountById,
  activeConversation,
  activeTelegramAccountId,
  appendMessageLocal,
  applyAppTheme,
  clearRegionHtml,
  filteredConversations,
  formatTypingText,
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
  AppTheme,
  AuthFlowPayload,
  BridgePushEvent,
  BridgeStateResponse,
  ChatInfoData,
  ChatMessage,
  ConvSubFilter,
  Conversation,
  InfoDrawerTab,
  LightboxItem,
  MediaDrawerTab,
  PinnedMessageItem,
  Platform,
  PublicAccount,
  QuickReplyItem,
  RailView,
  RenderFlags,
  TelegramFolder,
  TelegramGifItem,
  TelegramLibraryState,
  TelegramSearchResult,
  TypingEventPayload,
  ZaloStickerItem,
} from "./types";
import { escapeHtml, isImageMedia, isTempLocalId, parseTelegramDeepLink } from "./utils";

let gifSearchTimer: number | null = null;
let chatSearchTimer: number | null = null;
let inChatSearchTimer: number | null = null;
let zaloStickerTimer: number | null = null;
let inlineBtnTimer: number | null = null;
let convListThrottleTimer: number | null = null;
let lastSentTypingAt = 0;
let lastActiveConvFingerprint = "";
let pendingPrependAnchorHeight: number | null = null;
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

async function selectConversation(convId: string) {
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
    const conv = state.conversations.find((c) => c.id === convId);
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
    soundEngine.play("click");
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
  soundEngine.play("click");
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
  const editing = state.editingMsgByConv[convId] || null;

  if (editing) {
    if (!text) {
      showToast("Nội dung chỉnh sửa không được để trống.");
      return;
    }
    state.editingMsgByConv[convId] = null;
    state.draftByConv[convId] = "";
    const taEdit = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (taEdit) {
      taEdit.value = "";
      syncComposerControls(taEdit);
    }
    scheduleRender({ composer: true });
    try {
      await telegramApi.editMessage(conv.accountId, conv.peerId, editing.id, text);
    } catch (err) {
      showToast(`Không sửa được tin nhắn: ${String(err)}`);
    }
    return;
  }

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
      soundEngine.play(attachment ? "media" : "send");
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
      soundEngine.play(attachment ? "media" : "send");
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
    soundEngine.play("media");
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
  soundEngine.play(currentlySelf ? "reaction_remove" : "reaction_add");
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

function activeConvFingerprint(conv: Conversation | undefined): string {
  if (!conv) return "";
  return [
    conv.id,
    conv.title,
    conv.avatar,
    conv.isMuted ? "1" : "0",
    conv.isOnline ? "1" : "0",
    conv.pinned ? "1" : "0",
    conv.isArchived ? "1" : "0",
    conv.membersCount || 0,
    (conv.tags || []).join(","),
    conv.botInfo ? `${conv.botInfo.commands.length}:${conv.botInfo.menuButton?.type || ""}` : "",
    conv.activeReplyKeyboard?.sourceMsgId || "",
  ].join("|");
}

function scheduleThrottledConvListRender() {
  if (convListThrottleTimer !== null) return;
  convListThrottleTimer = window.setTimeout(() => {
    convListThrottleTimer = null;
    scheduleRender({ header: true, convHeader: true, convList: true });
  }, 160);
}

function patchTypingInPlace(convId: string) {
  const conv = state.conversations.find((c) => c.id === convId);
  if (!conv) return;
  const typingText = formatTypingText(state.typingByConv[convId], conv.threadType !== "user");

  // 1. Patch single conversation preview row without rebuilding #conv-list
  const prevEl = document.querySelector<HTMLElement>(
    `[data-conv-preview="${CSS.escape(convId)}"]`
  );
  if (prevEl) {
    if (typingText) {
      prevEl.innerHTML = `<span class="conv-typing-text"><span class="typing-dots sm"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`;
    } else if (conv.lastMessageSender && conv.threadType !== "user") {
      prevEl.innerHTML = `<span class="conv-preview-sender">${escapeHtml(conv.lastMessageSender)}: </span>${escapeHtml(conv.lastMessageText || "Chưa có tin nhắn")}`;
    } else {
      prevEl.textContent = conv.lastMessageText || (conv.username ? `@${conv.username}` : "Chưa có tin nhắn");
    }
  }

  // 2. If active conversation, patch typing dock bubble & chat header subtitle directly
  if (state.selectedConvId === convId) {
    const dockEl = document.getElementById("region-typing-dock");
    if (dockEl) dockEl.innerHTML = renderTypingDockHtml(conv);
    const hdrEl = document.getElementById("chat-header-typing");
    if (hdrEl) {
      if (typingText) {
        hdrEl.className = "typing-status-inline";
        hdrEl.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span>`;
      } else if (conv.isBot) {
        hdrEl.className = "";
        hdrEl.textContent = `bot${conv.username ? ` · @${conv.username}` : ""}`;
      } else if (conv.isOnline) {
        hdrEl.className = "online-text";
        hdrEl.textContent = "Đang hoạt động";
      } else if (conv.membersCount && conv.membersCount > 0) {
        hdrEl.className = "";
        hdrEl.textContent = `${Number(conv.membersCount).toLocaleString("vi-VN")} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}`;
      } else {
        hdrEl.className = "";
        hdrEl.textContent = conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân";
      }
    }
  }
}

function applyLightboxTransformInPlace() {
  const lb = state.lightbox;
  const img = document.getElementById("lightbox-img") as HTMLImageElement | null;
  if (img) {
    img.style.transform = `translate3d(${lb.panX}px, ${lb.panY}px, 0) scale(${lb.zoom}) rotate(${lb.rotation}deg)`;
  }
  const zoomPill = document.querySelector<HTMLElement>(".lb-zoom-pill");
  if (zoomPill) zoomPill.textContent = `${Math.round(lb.zoom * 100)}%`;
  const stage = document.getElementById("lightbox-stage");
  if (stage) stage.classList.toggle("pannable", lb.zoom > 1);
}

function requestHdForCurrentLightboxItem() {
  const lb = state.lightbox;
  if (!lb.open || lb.items.length === 0) return;
  const cur = lb.items[lb.index];
  if (!cur) return;
  const hasHd = Boolean(cur.fullUrl && cur.fullUrl !== cur.url) || cur.url.includes("/mhd_");
  if (cur.platform === "telegram" && cur.msgId && !cur.msgId.includes(".") && !hasHd) {
    lb.loadingHd = true;
    scheduleRender({ lightbox: true });
    telegramApi.fetchFullMedia(cur.accountId, cur.peerId, cur.msgId).catch(() => {
      if (state.lightbox.open) {
        state.lightbox.loadingHd = false;
        scheduleRender({ lightbox: true });
      }
    });
  } else {
    lb.loadingHd = false;
  }
}

function openLightbox(url: string, convId?: string, msgId?: string) {
  const cid = convId || state.selectedConvId || "";
  const conv = state.conversations.find((c) => c.id === cid);
  const items: LightboxItem[] = [];
  const seenMsg = new Set<string>();

  if (conv) {
    const combined = [
      ...(state.messagesByConv[conv.id] || []),
      ...(state.chatInfoByConv[conv.id]?.sharedMedia || []),
    ].sort((a, b) => a.timestamp - b.timestamp);

    for (const m of combined) {
      if (!m.mediaUrl || seenMsg.has(m.id)) continue;
      if (!isImageMedia(m) || (m.mediaType === "Sticker" && m.id !== msgId)) continue;
      seenMsg.add(m.id);
      items.push({
        convId: conv.id,
        msgId: m.id,
        url: m.mediaUrl,
        fullUrl: m.fullMediaUrl || "",
        senderName: m.isSelf ? "Bạn" : m.senderName || conv.title,
        caption: m.text || "",
        timestamp: m.timestamp,
        platform: conv.platform,
        accountId: conv.accountId,
        peerId: conv.peerId,
      });
    }
  }

  let idx = msgId ? items.findIndex((it) => it.msgId === msgId) : -1;
  if (idx === -1) idx = items.findIndex((it) => it.url === url || it.fullUrl === url);
  if (idx === -1) {
    items.push({
      convId: cid,
      msgId: msgId || "",
      url,
      fullUrl: "",
      senderName: conv?.title || "Ảnh",
      caption: "",
      timestamp: 0,
      platform: conv?.platform || "telegram",
      accountId: conv?.accountId || "",
      peerId: conv?.peerId || "",
    });
    idx = items.length - 1;
  }

  state.lightbox = {
    open: true,
    items,
    index: idx,
    zoom: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    loadingHd: false,
    naturalWidth: 0,
    naturalHeight: 0,
  };
  requestHdForCurrentLightboxItem();
  scheduleRender({ lightbox: true });
}

function closeLightbox() {
  state.lightbox.open = false;
  state.lightbox.items = [];
  state.lightbox.zoom = 1;
  state.lightbox.rotation = 0;
  state.lightbox.panX = 0;
  state.lightbox.panY = 0;
  state.lightbox.loadingHd = false;
  scheduleRender({ lightbox: true });
}

function navigateLightbox(delta: number) {
  const lb = state.lightbox;
  if (!lb.open || lb.items.length <= 1) return;
  const next = Math.max(0, Math.min(lb.items.length - 1, lb.index + delta));
  if (next === lb.index) return;
  lb.index = next;
  lb.zoom = 1;
  lb.rotation = 0;
  lb.panX = 0;
  lb.panY = 0;
  lb.naturalWidth = 0;
  lb.naturalHeight = 0;
  requestHdForCurrentLightboxItem();
  scheduleRender({ lightbox: true });
}

function zoomLightbox(nextZoom: number) {
  const lb = state.lightbox;
  if (!lb.open) return;
  lb.zoom = Math.max(0.25, Math.min(4.5, Math.round(nextZoom * 100) / 100));
  if (lb.zoom <= 1) {
    lb.panX = 0;
    lb.panY = 0;
  }
  applyLightboxTransformInPlace();
}

function fetchChatInfoForConv(conv: Conversation) {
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

function jumpToMessage(msgId: string) {
  const row = document.getElementById(`msg-row-${msgId}`);
  if (!row) {
    showToast("Tin nhắn nằm ngoài khung hiện tại — bấm Tải thêm tin nhắn cũ hơn.");
    return;
  }
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.remove("msg-highlight");
  void row.offsetWidth;
  row.classList.add("msg-highlight");
}

function loadOlderHistoryForActiveConv() {
  const conv = activeConversation();
  if (!conv || conv.platform !== "telegram") return;
  if (state.loadingOlderByConv[conv.id] || state.hasMoreOlderByConv[conv.id] === false) return;
  const msgs = state.messagesByConv[conv.id] || [];
  let oldestNum = Infinity;
  for (const m of msgs) {
    const n = Number(m.id);
    if (Number.isFinite(n) && n > 0 && !m.id.includes(".") && n < oldestNum) oldestNum = n;
  }
  if (!Number.isFinite(oldestNum)) return;
  const scroller = document.getElementById("messages-scroll");
  pendingPrependAnchorHeight = scroller ? scroller.scrollHeight : null;
  state.loadingOlderByConv[conv.id] = true;
  scheduleRender({ chatMessages: true });
  telegramApi.fetchOlderHistory(conv.accountId, conv.peerId, String(oldestNum), 40).catch(() => {
    state.loadingOlderByConv[conv.id] = false;
    pendingPrependAnchorHeight = null;
    scheduleRender({ chatMessages: true });
  });
}

function runInChatSearch(query: string) {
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

async function triggerZaloStickerSearch(keyword: string) {
  const conv = activeConversation();
  if (!conv || conv.platform !== "zalo") return;
  state.zaloStickerLoading = true;
  scheduleRender({ mediaDrawer: true });
  try {
    const res = await bridgeCall<{ stickers: ZaloStickerItem[] }>("zalo_search_stickers", {
      accountId: conv.accountId,
      keyword: keyword || "vui",
    });
    state.zaloStickers = res.stickers || [];
  } catch (err) {
    showToast(`Không tải được nhãn dán Zalo: ${String(err)}`);
  } finally {
    state.zaloStickerLoading = false;
    scheduleRender({ mediaDrawer: true });
  }
}

async function handleConfirmForward() {
  const fm = state.forwardModal;
  if (!fm.open || fm.selectedConvIds.length === 0 || fm.sending) return;
  const srcConv = state.conversations.find((c) => c.id === fm.sourceConvId);
  const srcMsg = (state.messagesByConv[fm.sourceConvId] || []).find((m) => m.id === fm.msgId);
  const textBody = fm.text || srcMsg?.text || "";
  state.forwardModal.sending = true;
  scheduleRender({ modal: true });

  let okCount = 0;
  for (const targetId of fm.selectedConvIds) {
    const target = state.conversations.find((c) => c.id === targetId);
    if (!target) continue;
    try {
      if (
        srcConv?.platform === "telegram" &&
        target.platform === "telegram" &&
        srcConv.accountId === target.accountId &&
        !fm.msgId.includes(".")
      ) {
        await telegramApi.forwardMessages(srcConv.accountId, srcConv.peerId, target.peerId, [fm.msgId]);
      } else if (target.platform === "telegram") {
        if (!textBody) continue;
        await telegramApi.sendMessage({
          accountId: target.accountId,
          peerId: target.peerId,
          text: textBody,
          replyToId: null,
          mediaKey: null,
          filename: null,
          mimeType: null,
        });
      } else {
        if (!textBody) continue;
        await bridgeCall("zalo_forward_message", { targetConvId: target.id, text: textBody });
      }
      okCount++;
    } catch {}
  }

  state.forwardModal = {
    open: false,
    sourceConvId: "",
    msgId: "",
    text: "",
    search: "",
    selectedConvIds: [],
    sending: false,
  };
  scheduleRender({ modal: true });
  showToast(okCount > 0 ? `Đã chuyển tiếp tới ${okCount} hội thoại.` : "Không chuyển tiếp được tin nhắn.");
}

async function handleSubmitNewChat() {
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

function openMediaDrawer(tab: MediaDrawerTab) {
  if (state.mediaDrawerOpen && state.mediaDrawerTab === tab) {
    state.mediaDrawerOpen = false;
    scheduleRender({ mediaDrawer: true, composer: true });
    return;
  }
  state.mediaDrawerOpen = true;
  state.mediaDrawerTab = tab;
  const activeConv = activeConversation();
  if (tab === "sticker" && activeConv?.platform === "zalo" && state.zaloStickers.length === 0) {
    triggerZaloStickerSearch(state.zaloStickerQuery || "vui");
  }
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
      const lb = state.lightbox;
      if (lb.open) {
        let hitCurrent = false;
        for (let i = 0; i < lb.items.length; i++) {
          if (lb.items[i].convId === p.convId && lb.items[i].msgId === p.msgId) {
            lb.items[i].fullUrl = p.fullMediaUrl;
            if (i === lb.index) hitCurrent = true;
          }
        }
        if (hitCurrent) {
          lb.loadingHd = false;
          scheduleRender({ lightbox: true });
        }
      }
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
      const p = push.payload as TypingEventPayload;
      if (!p?.convId) break;
      const senderKey = String(p.senderId || p.senderName || p.peerId || "peer");
      const timerKey = `${p.convId}::${senderKey}`;
      const prevTimer = typingTimers.get(timerKey);
      if (prevTimer) window.clearTimeout(prevTimer);

      const list = (state.typingByConv[p.convId] || []).filter(
        (e) => e.expiresAt > Date.now() && e.senderId !== senderKey
      );
      if (p.active) {
        list.push({
          senderId: senderKey,
          senderName: p.senderName || "",
          actionType: p.actionType || "typing",
          expiresAt: Date.now() + 6000,
        });
        state.typingByConv[p.convId] = list;
        const t = window.setTimeout(() => {
          typingTimers.delete(timerKey);
          const next = (state.typingByConv[p.convId] || []).filter(
            (e) => e.senderId !== senderKey && e.expiresAt > Date.now()
          );
          if (next.length > 0) state.typingByConv[p.convId] = next;
          else delete state.typingByConv[p.convId];
          patchTypingInPlace(p.convId);
        }, 6000);
        typingTimers.set(timerKey, t);
      } else {
        if (list.length > 0) state.typingByConv[p.convId] = list;
        else delete state.typingByConv[p.convId];
        typingTimers.delete(timerKey);
      }
      patchTypingInPlace(p.convId);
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
          delete state.typingByConv[p.message.convId];
          patchTypingInPlace(p.message.convId);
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

function mountAppShell() {
  const root = document.getElementById("app");
  if (!root) return;
  root.innerHTML = `
    <div class="hub-shell">
      <header class="app-header">
        <div class="header-left" id="region-header-brand"></div>
        <div class="header-search-wrap">
          <span class="search-icon">${ICONS.search}</span>
          <input
            id="search-input"
            class="header-search-input"
            type="text"
            placeholder="Tìm hội thoại, tin nhắn, @username, thẻ..."
          />
          <button
            id="btn-clear-search"
            class="search-clear-btn"
            style="display:none;"
            title="Xóa tìm kiếm"
            data-action="clear-search"
          >${ICONS.close}</button>
          <kbd class="search-kbd" id="search-kbd-hint">Ctrl+K</kbd>
        </div>
        <div class="header-right" id="region-header-right"></div>
      </header>
      <div class="hub-body" id="hub-body">
        <aside class="space-rail" id="region-rail"></aside>
        <section class="conv-column" id="conv-column">
          <div class="conv-header">
            <div class="conv-header-top">
              <div class="conv-title-group">
                <span class="conv-heading" id="conv-heading">Tất cả hội thoại</span>
                <span class="conv-count-label" id="conv-count-label">0</span>
              </div>
              <button class="icon-btn" title="Bắt đầu cuộc trò chuyện mới (SĐT Zalo / @username Telegram)" data-action="open-new-chat">${ICONS.compose}</button>
            </div>
            <div class="filter-pills" id="region-filter-pills"></div>
          </div>
          <div class="conv-list" id="conv-list"></div>
        </section>
        <main class="chat-pane" id="chat-pane">
          <header class="chat-header" id="region-chat-header" style="display:none;"></header>
          <div class="chat-stage">
            <div class="messages-scroll" id="messages-scroll"></div>
            <div class="typing-dock" id="region-typing-dock"></div>
            <button id="scroll-bottom-fab" class="scroll-bottom-fab" title="Xuống tin mới nhất" data-action="scroll-bottom">${ICONS.arrowDown}</button>
          </div>
          <footer class="composer-wrap" id="region-composer-wrap" style="display:none;">
            <div id="region-media-drawer"></div>
            <div id="region-composer" style="display:flex;flex-direction:column;gap:6px;"></div>
          </footer>
          <div class="chat-drop-overlay" id="chat-drop-overlay">
            <div class="chat-drop-card">
              ${ICONS.paperclip}
              <span>Thả ảnh hoặc tệp để gửi ngay</span>
            </div>
          </div>
        </main>
        <aside class="info-drawer" id="region-info-drawer" style="display:none;"></aside>
      </div>
    </div>
    <div id="region-context-menu"></div>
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
    if (scroller.scrollTop < 48 && state.selectedConvId) {
      loadOlderHistoryForActiveConv();
    }
  });

  const chatPane = document.getElementById("chat-pane");
  let dragDepth = 0;
  chatPane?.addEventListener("dragenter", (ev) => {
    if (!activeConversation() || !ev.dataTransfer?.types?.includes("Files")) return;
    ev.preventDefault();
    dragDepth++;
    document.getElementById("chat-drop-overlay")?.classList.add("visible");
  });
  chatPane?.addEventListener("dragover", (ev) => {
    if (!activeConversation() || !ev.dataTransfer?.types?.includes("Files")) return;
    ev.preventDefault();
  });
  chatPane?.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.getElementById("chat-drop-overlay")?.classList.remove("visible");
  });
  chatPane?.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    document.getElementById("chat-drop-overlay")?.classList.remove("visible");
    const file = ev.dataTransfer?.files?.[0];
    if (file) await stageFileForActiveConv(file);
  });
}

function flushRender(flags: RenderFlags) {
  const activeConv = activeConversation();

  if (flags.header) {
    setRegionHtml("headerBrand", document.getElementById("region-header-brand"), renderHeaderBrandHtml());
    setRegionHtml("headerRight", document.getElementById("region-header-right"), renderHeaderRightHtml());
    setRegionHtml("rail", document.getElementById("region-rail"), renderSpaceRailHtml());
    document.getElementById("hub-body")?.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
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
    const dockEl = document.getElementById("region-typing-dock");
    if (dockEl) dockEl.innerHTML = renderTypingDockHtml(activeConv);
    const headerEl = document.getElementById("region-chat-header");
    if (headerEl) {
      if (activeConv) {
        const activeId = document.activeElement?.id || "";
        const selStart =
          activeId === "inchat-search-input" || activeId === "tag-input"
            ? (document.activeElement as HTMLInputElement).selectionStart
            : null;
        headerEl.style.display = "flex";
        if (setRegionHtml("chatHeader", headerEl, renderChatHeaderHtml(activeConv)) && activeId) {
          const restored = document.getElementById(activeId) as HTMLInputElement | null;
          if (restored) {
            restored.focus();
            if (selStart !== null) {
              try {
                restored.setSelectionRange(selStart, selStart);
              } catch {}
            }
          }
        }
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
        if (pendingPrependAnchorHeight !== null) {
          const delta = msgEl.scrollHeight - pendingPrependAnchorHeight;
          msgEl.scrollTop = Math.max(0, prevScrollTop + delta);
          pendingPrependAnchorHeight = null;
        } else if (flags.scrollToBottom || wasNearBottom) {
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

  if (flags.infoDrawer) {
    const infoEl = document.getElementById("region-info-drawer");
    const bodyEl = document.getElementById("hub-body");
    const show = Boolean(state.infoDrawerOpen && activeConv);
    bodyEl?.classList.toggle("with-info-drawer", show);
    if (infoEl) {
      infoEl.style.display = show ? "flex" : "none";
      if (show) setRegionHtml("infoDrawer", infoEl, renderInfoDrawerHtml(activeConv));
      else clearRegionHtml("infoDrawer", infoEl);
    }
  }

  if (flags.contextMenu) {
    setRegionHtml("contextMenu", document.getElementById("region-context-menu"), renderContextMenuHtml());
  }

  if (flags.lightbox) {
    const lbEl = document.getElementById("region-lightbox");
    if (setRegionHtml("lightbox", lbEl, renderLightboxHtml())) {
      const img = document.getElementById("lightbox-img") as HTMLImageElement | null;
      if (img) {
        const updateDims = () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            state.lightbox.naturalWidth = img.naturalWidth;
            state.lightbox.naturalHeight = img.naturalHeight;
            const badge = document.querySelector<HTMLElement>(".lightbox-hd-badge");
            if (badge && !badge.classList.contains("loading")) {
              const isHd = badge.classList.contains("ready");
              badge.textContent = isHd
                ? `HD · ${img.naturalWidth}×${img.naturalHeight}`
                : `${img.naturalWidth}×${img.naturalHeight}`;
            }
          }
        };
        if (img.complete) updateDims();
        else img.addEventListener("load", updateDims, { once: true });
      }
    }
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
  document.addEventListener("contextmenu", (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const msgEl = rawTarget?.closest<HTMLElement>("[data-ctx-msg-id]");
    if (msgEl && msgEl.dataset.ctxConvId && msgEl.dataset.ctxMsgId) {
      ev.preventDefault();
      state.contextMenu = {
        kind: "message",
        x: ev.clientX,
        y: ev.clientY,
        convId: msgEl.dataset.ctxConvId,
        msgId: msgEl.dataset.ctxMsgId,
      };
      scheduleRender({ contextMenu: true });
      return;
    }
    const convEl = rawTarget?.closest<HTMLElement>(".conv-item[data-conv-id]");
    if (convEl && convEl.dataset.convId) {
      ev.preventDefault();
      state.contextMenu = {
        kind: "conversation",
        x: ev.clientX,
        y: ev.clientY,
        convId: convEl.dataset.convId,
      };
      scheduleRender({ contextMenu: true });
    }
  });

  window.addEventListener("focus", () => {
    for (const acc of state.accounts) {
      if (acc.platform === "telegram" && acc.status === "online") {
        telegramApi.setOnline(acc.id, true).catch(() => {});
      }
    }
  });

  // Pro Lightbox wheel zoom, double-click zoom, and drag-to-pan
  let lbDragging = false;
  let lbDragStartX = 0;
  let lbDragStartY = 0;
  let lbStartPanX = 0;
  let lbStartPanY = 0;

  document.addEventListener(
    "wheel",
    (ev) => {
      if (!state.lightbox.open) return;
      ev.preventDefault();
      const delta = ev.deltaY < 0 ? 0.25 : -0.25;
      zoomLightbox(state.lightbox.zoom + delta);
    },
    { passive: false }
  );

  document.addEventListener("dblclick", (ev) => {
    if (!state.lightbox.open) return;
    const raw = ev.target as HTMLElement | null;
    if (raw?.id === "lightbox-img" || raw?.id === "lightbox-stage") {
      zoomLightbox(state.lightbox.zoom > 1.05 ? 1 : 2.2);
    }
  });

  document.addEventListener("mousedown", (ev) => {
    if (!state.lightbox.open || state.lightbox.zoom <= 1) return;
    const raw = ev.target as HTMLElement | null;
    if (raw?.id !== "lightbox-img" && raw?.id !== "lightbox-stage") return;
    ev.preventDefault();
    lbDragging = true;
    lbDragStartX = ev.clientX;
    lbDragStartY = ev.clientY;
    lbStartPanX = state.lightbox.panX;
    lbStartPanY = state.lightbox.panY;
  });

  document.addEventListener("mousemove", (ev) => {
    if (!lbDragging || !state.lightbox.open) return;
    state.lightbox.panX = lbStartPanX + (ev.clientX - lbDragStartX);
    state.lightbox.panY = lbStartPanY + (ev.clientY - lbDragStartY);
    applyLightboxTransformInPlace();
  });

  document.addEventListener("mouseup", () => {
    lbDragging = false;
  });

  document.addEventListener("click", async (ev) => {
    const rawTarget = ev.target as HTMLElement | null;
    const target = rawTarget?.closest<HTMLElement>("[data-action]");

    if (state.contextMenu && !rawTarget?.closest("#ctx-menu") && !rawTarget?.closest('[data-action="open-msg-menu"]')) {
      state.contextMenu = null;
      scheduleRender({ contextMenu: true });
    }

    if (
      state.accountMenuOpen &&
      !rawTarget?.closest("#account-dropdown-wrap")
    ) {
      state.accountMenuOpen = false;
      scheduleRender({ header: true });
    }

    if (
      state.soundMenuOpen &&
      !rawTarget?.closest("#sound-dropdown-wrap")
    ) {
      state.soundMenuOpen = false;
      scheduleRender({ header: true });
    }

    if (
      state.themeMenuOpen &&
      !rawTarget?.closest("#theme-dropdown-wrap")
    ) {
      state.themeMenuOpen = false;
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
      state.quickReplyOpen &&
      !rawTarget?.closest("#quick-reply-popover") &&
      !rawTarget?.closest('[data-action="toggle-quick-reply"]')
    ) {
      state.quickReplyOpen = false;
      state.quickReplyAdding = false;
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
      else if (rawTarget?.id === "forward-scrim") {
        state.forwardModal.open = false;
        scheduleRender({ modal: true });
      } else if (rawTarget?.id === "new-chat-scrim") {
        state.newChatModal.open = false;
        scheduleRender({ modal: true });
      } else if (rawTarget?.id === "bot-alert-scrim") {
        state.botAlert = null;
        scheduleRender({ modal: true });
      } else if (rawTarget?.id === "lightbox-scrim" || rawTarget?.id === "lightbox-stage") {
        closeLightbox();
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
        state.soundMenuOpen = false;
        state.themeMenuOpen = false;
        scheduleRender({ header: true });
        break;
      case "toggle-sound-menu":
        state.soundMenuOpen = !state.soundMenuOpen;
        state.accountMenuOpen = false;
        state.themeMenuOpen = false;
        scheduleRender({ header: true });
        break;
      case "toggle-theme-menu":
        state.themeMenuOpen = !state.themeMenuOpen;
        state.accountMenuOpen = false;
        state.soundMenuOpen = false;
        scheduleRender({ header: true });
        break;
      case "set-theme": {
        const nextTheme = (target.dataset.theme as AppTheme) || "obsidian";
        applyAppTheme(nextTheme);
        state.themeMenuOpen = false;
        soundEngine.play("click");
        scheduleRender({ header: true });
        break;
      }
      case "toggle-sidebar":
        state.sidebarCollapsed = !state.sidebarCollapsed;
        soundEngine.play("click");
        scheduleRender({ header: true });
        break;
      case "clear-search": {
        state.searchQuery = "";
        state.remoteSearchResults = [];
        state.remoteSearchLoading = false;
        const si = document.getElementById("search-input") as HTMLInputElement | null;
        if (si) {
          si.value = "";
          si.focus();
        }
        const cb = document.getElementById("btn-clear-search");
        if (cb) cb.style.display = "none";
        const kh = document.getElementById("search-kbd-hint");
        if (kh) kh.style.display = "";
        scheduleRender({ convList: true });
        break;
      }
      case "sound-toggle-enabled": {
        const cur = soundEngine.getSettings();
        const next = soundEngine.updateSettings({ enabled: !cur.enabled });
        if (next.enabled) soundEngine.play("click", true);
        scheduleRender({ header: true });
        break;
      }
      case "sound-set-theme": {
        const theme = (target.dataset.theme as SoundTheme) || "glass";
        soundEngine.updateSettings({ theme, enabled: true });
        soundEngine.play("incoming_tg", true);
        scheduleRender({ header: true });
        break;
      }
      case "sound-toggle-incoming": {
        const cur = soundEngine.getSettings();
        soundEngine.updateSettings({ playIncoming: !cur.playIncoming });
        scheduleRender({ header: true });
        break;
      }
      case "sound-toggle-interactions": {
        const cur = soundEngine.getSettings();
        soundEngine.updateSettings({ playInteractions: !cur.playInteractions });
        scheduleRender({ header: true });
        break;
      }
      case "sound-preview": {
        const kind = (target.dataset.kind as SoundKind) || "incoming_tg";
        soundEngine.play(kind, true);
        break;
      }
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
          openLightbox(target.dataset.url, target.dataset.convId, target.dataset.msgId);
        }
        break;
      case "close-lightbox":
        closeLightbox();
        break;
      case "lb-prev":
        navigateLightbox(-1);
        break;
      case "lb-next":
        navigateLightbox(1);
        break;
      case "lb-zoom-in":
        zoomLightbox(state.lightbox.zoom + 0.35);
        break;
      case "lb-zoom-out":
        zoomLightbox(state.lightbox.zoom - 0.35);
        break;
      case "lb-zoom-reset":
        state.lightbox.rotation = 0;
        zoomLightbox(1);
        break;
      case "lb-rotate":
        state.lightbox.rotation = (state.lightbox.rotation + 90) % 360;
        applyLightboxTransformInPlace();
        break;
      case "lb-download": {
        const lb = state.lightbox;
        const cur = lb.items[lb.index];
        const src = cur ? cur.fullUrl || cur.url : "";
        if (!src) break;
        try {
          const resp = await fetch(src);
          const blob = await resp.blob();
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = objUrl;
          a.download = `photo_${cur.msgId || Date.now()}.jpg`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
          showToast("Đã lưu ảnh về máy.");
        } catch {
          openExternalUrl(src).catch(() => showToast("Không tải được ảnh."));
        }
        break;
      }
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
      case "select-folder": {
        state.selectedFolderKey = target.dataset.folderKey || "all";
        state.convRenderLimit = 120;
        scheduleRender({ convHeader: true, convList: true });
        break;
      }
      case "open-new-chat": {
        state.newChatModal = {
          open: true,
          platform: state.railView === "zalo" ? "zalo" : "telegram",
          query: "",
          busy: false,
          error: null,
        };
        scheduleRender({ modal: true });
        requestAnimationFrame(() => document.getElementById("new-chat-query-input")?.focus());
        break;
      }
      case "close-new-chat":
        state.newChatModal.open = false;
        scheduleRender({ modal: true });
        break;
      case "set-new-chat-platform":
        state.newChatModal.platform = (target.dataset.platform as Platform) || "telegram";
        state.newChatModal.error = null;
        scheduleRender({ modal: true });
        break;
      case "submit-new-chat":
        await handleSubmitNewChat();
        break;
      case "toggle-inchat-search": {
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
        break;
      }
      case "inchat-search-prev": {
        const list = state.inChatSearchResults;
        if (list.length === 0) break;
        state.inChatSearchIndex = (state.inChatSearchIndex - 1 + list.length) % list.length;
        jumpToMessage(list[state.inChatSearchIndex].id);
        scheduleRender({ chatHeader: true });
        break;
      }
      case "inchat-search-next": {
        const list = state.inChatSearchResults;
        if (list.length === 0) break;
        state.inChatSearchIndex = (state.inChatSearchIndex + 1) % list.length;
        jumpToMessage(list[state.inChatSearchIndex].id);
        scheduleRender({ chatHeader: true });
        break;
      }
      case "toggle-info-drawer": {
        state.infoDrawerOpen = !state.infoDrawerOpen;
        const conv = activeConversation();
        if (state.infoDrawerOpen && conv) {
          if (conv.threadType === "group" || conv.threadType === "channel") {
            state.infoDrawerTab = "members";
          } else if (state.infoDrawerTab === "members") {
            state.infoDrawerTab = "media";
          }
          fetchChatInfoForConv(conv);
        }
        scheduleRender({ chatHeader: true, infoDrawer: true });
        break;
      }
      case "set-info-tab": {
        state.infoDrawerTab = (target.dataset.tab as InfoDrawerTab) || "media";
        scheduleRender({ infoDrawer: true });
        break;
      }
      case "open-pinned-tab": {
        state.infoDrawerOpen = true;
        state.infoDrawerTab = "pinned";
        const conv = activeConversation();
        if (conv && !state.chatInfoByConv[conv.id]) fetchChatInfoForConv(conv);
        scheduleRender({ chatHeader: true, infoDrawer: true });
        break;
      }
      case "cycle-pinned-msg": {
        const conv = activeConversation();
        if (!conv) break;
        const pinned = state.pinnedByConv[conv.id] || [];
        if (pinned.length === 0) break;
        const curIdx = Math.min(state.pinnedIndexByConv[conv.id] || 0, pinned.length - 1);
        jumpToMessage(pinned[curIdx].id);
        if (pinned.length > 1) {
          state.pinnedIndexByConv[conv.id] = (curIdx + 1) % pinned.length;
          scheduleRender({ chatHeader: true });
        }
        break;
      }
      case "load-older-history":
        loadOlderHistoryForActiveConv();
        break;
      case "open-msg-menu": {
        ev.stopPropagation();
        const cid = target.dataset.convId || state.selectedConvId || "";
        const mid = target.dataset.msgId || "";
        if (!cid || !mid) break;
        const rect = target.getBoundingClientRect();
        state.contextMenu = {
          kind: "message",
          x: Math.max(8, rect.left - 140),
          y: rect.bottom + 6,
          convId: cid,
          msgId: mid,
        };
        scheduleRender({ contextMenu: true });
        break;
      }
      case "start-edit-msg": {
        state.contextMenu = null;
        const conv = activeConversation();
        const mid = target.dataset.msgId || "";
        if (!conv || !mid) break;
        const msg = (state.messagesByConv[conv.id] || []).find((m) => m.id === mid);
        if (!msg) break;
        state.replyByConv[conv.id] = null;
        state.editingMsgByConv[conv.id] = { id: msg.id, text: msg.text || "" };
        state.draftByConv[conv.id] = msg.text || "";
        scheduleRender({ composer: true, contextMenu: true });
        requestAnimationFrame(() => {
          const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
          if (ta) {
            ta.value = msg.text || "";
            ta.focus();
            syncComposerControls(ta);
          }
        });
        break;
      }
      case "cancel-edit-msg": {
        if (!state.selectedConvId) break;
        state.editingMsgByConv[state.selectedConvId] = null;
        state.draftByConv[state.selectedConvId] = "";
        scheduleRender({ composer: true });
        break;
      }
      case "pin-msg":
      case "unpin-msg": {
        state.contextMenu = null;
        const conv = activeConversation();
        const mid = target.dataset.msgId || "";
        const isUnpin = target.dataset.action === "unpin-msg";
        if (!conv || !mid) break;
        if (conv.platform === "telegram") {
          telegramApi.pinMessage(conv.accountId, conv.peerId, mid, isUnpin).catch((err) => {
            showToast(`Không thể ghim tin nhắn: ${String(err)}`);
          });
        } else {
          const existing = state.pinnedByConv[conv.id] || [];
          let next = existing;
          if (isUnpin) {
            next = existing.filter((p) => p.id !== mid);
          } else {
            const msg = (state.messagesByConv[conv.id] || []).find((m) => m.id === mid);
            if (msg) {
              next = [
                {
                  id: msg.id,
                  senderName: msg.isSelf ? "Bạn" : msg.senderName || conv.title,
                  text: msg.text || (msg.mediaType ? `[${msg.mediaType}]` : ""),
                  timestamp: msg.timestamp,
                },
                ...existing.filter((p) => p.id !== mid),
              ];
            }
          }
          await bridgeCall("conv_set_pinned_messages", { convId: conv.id, messages: next });
          showToast(isUnpin ? "Đã bỏ ghim tin nhắn." : "Đã ghim tin nhắn.");
        }
        scheduleRender({ contextMenu: true });
        break;
      }
      case "delete-msg": {
        state.contextMenu = null;
        const conv = activeConversation();
        const mid = target.dataset.msgId || "";
        const cliId = target.dataset.cliMsgId || "";
        const senderId = target.dataset.senderId || "";
        const forAll = target.dataset.forAll === "1";
        if (!conv || !mid) break;
        scheduleRender({ contextMenu: true });
        try {
          if (conv.platform === "telegram") {
            await telegramApi.deleteMessages(conv.accountId, conv.peerId, [mid], forAll);
          } else {
            await bridgeCall("zalo_undo_or_delete", {
              convId: conv.id,
              msgId: mid,
              cliMsgId: cliId,
              uidFrom: senderId,
              recall: forAll,
            });
            showToast(forAll ? "Đã thu hồi tin nhắn Zalo." : "Đã xóa tin nhắn phía bạn.");
          }
        } catch (err) {
          showToast(`Xóa tin nhắn thất bại: ${String(err)}`);
        }
        break;
      }
      case "open-forward": {
        state.contextMenu = null;
        const cid = target.dataset.convId || state.selectedConvId || "";
        const mid = target.dataset.msgId || "";
        const msg = (state.messagesByConv[cid] || []).find((m) => m.id === mid);
        if (!cid || !mid || !msg) break;
        state.forwardModal = {
          open: true,
          sourceConvId: cid,
          msgId: mid,
          text: msg.text || (msg.mediaType ? `[${msg.mediaType}]` : ""),
          search: "",
          selectedConvIds: [],
          sending: false,
        };
        scheduleRender({ modal: true, contextMenu: true });
        requestAnimationFrame(() => document.getElementById("forward-search-input")?.focus());
        break;
      }
      case "close-forward":
        state.forwardModal.open = false;
        scheduleRender({ modal: true });
        break;
      case "toggle-forward-target": {
        const cid = target.dataset.convId || "";
        if (!cid) break;
        const list = state.forwardModal.selectedConvIds;
        const idx = list.indexOf(cid);
        if (idx === -1) list.push(cid);
        else list.splice(idx, 1);
        scheduleRender({ modal: true });
        break;
      }
      case "confirm-forward":
        await handleConfirmForward();
        break;
      case "conv-toggle-pin": {
        state.contextMenu = null;
        const cid = target.dataset.convId || state.selectedConvId || "";
        const conv = state.conversations.find((c) => c.id === cid);
        if (!conv) break;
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
        break;
      }
      case "conv-toggle-mute": {
        state.contextMenu = null;
        const cid = target.dataset.convId || state.selectedConvId || "";
        const conv = state.conversations.find((c) => c.id === cid);
        if (!conv) break;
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
        break;
      }
      case "conv-toggle-unread": {
        state.contextMenu = null;
        const cid = target.dataset.convId || "";
        const conv = state.conversations.find((c) => c.id === cid);
        if (!conv) break;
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
        break;
      }
      case "conv-toggle-archive": {
        state.contextMenu = null;
        const cid = target.dataset.convId || state.selectedConvId || "";
        const conv = state.conversations.find((c) => c.id === cid);
        if (!conv || conv.platform !== "telegram") break;
        scheduleRender({ contextMenu: true });
        telegramApi.toggleChatArchived(conv.accountId, conv.peerId, !conv.isArchived).catch((err) => {
          showToast(`Không thể lưu trữ hội thoại: ${String(err)}`);
        });
        break;
      }
      case "conv-open-info": {
        state.contextMenu = null;
        const cid = target.dataset.convId || "";
        if (cid && cid !== state.selectedConvId) await selectConversation(cid);
        state.infoDrawerOpen = true;
        const conv = activeConversation();
        if (conv) {
          state.infoDrawerTab = conv.threadType === "user" ? "media" : "members";
          fetchChatInfoForConv(conv);
        }
        scheduleRender({ contextMenu: true, chatHeader: true, infoDrawer: true });
        break;
      }
      case "toggle-quick-reply": {
        state.quickReplyOpen = !state.quickReplyOpen;
        state.quickReplyAdding = false;
        state.botMenuOpen = false;
        scheduleRender({ composer: true });
        if (state.quickReplyOpen) {
          requestAnimationFrame(() => document.getElementById("qr-filter-input")?.focus());
        }
        break;
      }
      case "toggle-add-quick-reply":
        state.quickReplyAdding = !state.quickReplyAdding;
        scheduleRender({ composer: true });
        if (state.quickReplyAdding) {
          requestAnimationFrame(() => document.getElementById("qr-shortcut-input")?.focus());
        }
        break;
      case "save-quick-reply": {
        const scEl = document.getElementById("qr-shortcut-input") as HTMLInputElement | null;
        const txEl = document.getElementById("qr-text-input") as HTMLTextAreaElement | null;
        const shortcut = (scEl?.value || "").trim();
        const text = (txEl?.value || "").trim();
        if (!text) {
          showToast("Vui lòng nhập nội dung tin nhắn mẫu.");
          break;
        }
        try {
          const res = await bridgeCall<{ quickReplies: QuickReplyItem[] }>("quick_replies_save", {
            shortcut,
            text,
          });
          state.quickReplies = res.quickReplies || [];
          state.quickReplyAdding = false;
          scheduleRender({ composer: true });
          showToast("Đã lưu mẫu tin nhắn nhanh.");
        } catch (err) {
          showToast(`Lưu mẫu thất bại: ${String(err)}`);
        }
        break;
      }
      case "use-quick-reply": {
        const qrId = target.dataset.qrId || "";
        const item = state.quickReplies.find((q) => q.id === qrId);
        const convId = state.selectedConvId;
        if (!item || !convId) break;
        state.quickReplyOpen = false;
        const prev = state.draftByConv[convId] || "";
        const next = prev ? `${prev}\n${item.text}` : item.text;
        state.draftByConv[convId] = next;
        scheduleRender({ composer: true });
        requestAnimationFrame(() => {
          const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
          if (ta) {
            ta.value = next;
            ta.focus();
            syncComposerControls(ta);
          }
        });
        break;
      }
      case "delete-quick-reply": {
        const qrId = target.dataset.qrId || "";
        if (!qrId) break;
        try {
          const res = await bridgeCall<{ quickReplies: QuickReplyItem[] }>("quick_replies_delete", { id: qrId });
          state.quickReplies = res.quickReplies || [];
          scheduleRender({ composer: true });
        } catch (err) {
          showToast(`Không xóa được mẫu: ${String(err)}`);
        }
        break;
      }
      case "send-zalo-sticker": {
        const conv = activeConversation();
        if (!conv || conv.platform !== "zalo") break;
        const sticker = {
          id: Number(target.dataset.stickerId || 0),
          cateId: Number(target.dataset.cateId || 0),
          type: Number(target.dataset.stickerType || 0),
          url: target.dataset.url || "",
        };
        if (!sticker.id) break;
        state.mediaDrawerOpen = false;
        scheduleRender({ mediaDrawer: true, composer: true });
        try {
          await bridgeCall("zalo_send_sticker", { convId: conv.id, sticker });
        } catch (err) {
          showToast(`Gửi nhãn dán Zalo thất bại: ${String(err)}`);
        }
        break;
      }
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
        const cb = document.getElementById("btn-clear-search");
        if (cb) cb.style.display = el.value.length > 0 ? "inline-flex" : "none";
        const kh = document.getElementById("search-kbd-hint");
        if (kh) kh.style.display = el.value.length > 0 ? "none" : "";
        if (state.sidebarCollapsed && el.value.length > 0) {
          state.sidebarCollapsed = false;
          scheduleRender({ header: true });
        }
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
      case "zalo-sticker-search-input":
        state.zaloStickerQuery = el.value;
        if (zaloStickerTimer) window.clearTimeout(zaloStickerTimer);
        zaloStickerTimer = window.setTimeout(() => {
          triggerZaloStickerSearch(state.zaloStickerQuery.trim() || "vui");
        }, 380);
        break;
      case "inchat-search-input":
        state.inChatSearchQuery = el.value;
        if (inChatSearchTimer) window.clearTimeout(inChatSearchTimer);
        inChatSearchTimer = window.setTimeout(() => {
          runInChatSearch(state.inChatSearchQuery);
        }, 280);
        break;
      case "qr-filter-input":
        state.quickReplyFilter = el.value;
        scheduleRender({ composer: true });
        break;
      case "forward-search-input":
        state.forwardModal.search = el.value;
        scheduleRender({ modal: true });
        break;
      case "new-chat-query-input":
        state.newChatModal.query = el.value;
        break;
      case "sound-volume-slider": {
        const pct = Math.max(0, Math.min(100, Number(el.value || 0)));
        soundEngine.updateSettings({ volume: pct / 100, enabled: pct > 0 });
        const lbl = document.getElementById("sound-vol-label");
        if (lbl) lbl.textContent = `${pct}%`;
        break;
      }
      case "composer-input":
        if (state.selectedConvId) {
          state.draftByConv[state.selectedConvId] = el.value;
          syncComposerControls(el as HTMLTextAreaElement);
          const now = Date.now();
          if (el.value.trim() && now - lastSentTypingAt > 4000) {
            lastSentTypingAt = now;
            const conv = activeConversation();
            if (conv?.platform === "telegram") {
              telegramApi.sendTyping(conv.accountId, conv.peerId).catch(() => {});
            } else if (conv?.platform === "zalo") {
              bridgeCall("zalo_send_typing", { convId: conv.id }).catch(() => {});
            }
          }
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
      if (state.sidebarCollapsed) {
        state.sidebarCollapsed = false;
        scheduleRender({ header: true });
      }
      document.getElementById("search-input")?.focus();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "\\") {
      ev.preventDefault();
      state.sidebarCollapsed = !state.sidebarCollapsed;
      scheduleRender({ header: true });
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f" && activeConversation()) {
      ev.preventDefault();
      state.inChatSearchOpen = true;
      scheduleRender({ chatHeader: true });
      requestAnimationFrame(() => document.getElementById("inchat-search-input")?.focus());
      return;
    }
    if (state.lightbox.open) {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        navigateLightbox(-1);
        return;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        navigateLightbox(1);
        return;
      }
      if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        zoomLightbox(state.lightbox.zoom + 0.35);
        return;
      }
      if (ev.key === "-") {
        ev.preventDefault();
        zoomLightbox(state.lightbox.zoom - 0.35);
        return;
      }
      if (ev.key === "0") {
        ev.preventDefault();
        state.lightbox.rotation = 0;
        zoomLightbox(1);
        return;
      }
    }
    if (ev.key === "Escape") {
      if (state.contextMenu) {
        ev.preventDefault();
        state.contextMenu = null;
        scheduleRender({ contextMenu: true });
        return;
      }
      if (state.lightbox.open) {
        ev.preventDefault();
        closeLightbox();
        return;
      }
      if (state.soundMenuOpen) {
        ev.preventDefault();
        state.soundMenuOpen = false;
        scheduleRender({ header: true });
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
      if (state.forwardModal.open) {
        ev.preventDefault();
        state.forwardModal.open = false;
        scheduleRender({ modal: true });
        return;
      }
      if (state.newChatModal.open) {
        ev.preventDefault();
        state.newChatModal.open = false;
        scheduleRender({ modal: true });
        return;
      }
      if (state.quickReplyOpen) {
        ev.preventDefault();
        state.quickReplyOpen = false;
        state.quickReplyAdding = false;
        scheduleRender({ composer: true });
        return;
      }
      if (state.botMenuOpen) {
        ev.preventDefault();
        state.botMenuOpen = false;
        scheduleRender({ composer: true });
        return;
      }
      if (state.inChatSearchOpen) {
        ev.preventDefault();
        state.inChatSearchOpen = false;
        state.inChatSearchQuery = "";
        state.inChatSearchResults = [];
        scheduleRender({ chatHeader: true });
        return;
      }
      if (state.selectedConvId && state.editingMsgByConv[state.selectedConvId]) {
        ev.preventDefault();
        state.editingMsgByConv[state.selectedConvId] = null;
        state.draftByConv[state.selectedConvId] = "";
        scheduleRender({ composer: true });
        return;
      }
      if (state.accountMenuOpen || state.soundMenuOpen || state.themeMenuOpen) {
        ev.preventDefault();
        state.accountMenuOpen = false;
        state.soundMenuOpen = false;
        state.themeMenuOpen = false;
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
    } else if (el?.id === "new-chat-query-input" && ev.key === "Enter") {
      ev.preventDefault();
      await handleSubmitNewChat();
    } else if (el?.id === "inchat-search-input" && ev.key === "Enter") {
      ev.preventDefault();
      if (state.inChatSearchResults.length > 0) {
        state.inChatSearchIndex =
          (state.inChatSearchIndex + (ev.shiftKey ? -1 : 1) + state.inChatSearchResults.length) %
          state.inChatSearchResults.length;
        jumpToMessage(state.inChatSearchResults[state.inChatSearchIndex].id);
        scheduleRender({ chatHeader: true });
      }
    }
  });
}

async function boot() {
  applyAppTheme(state.theme);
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
    } else if (e2e === "verify_features_info") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.threadType === "group");
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.infoDrawerOpen = true;
          state.infoDrawerTab = "members";
          fetchChatInfoForConv(target);
          scheduleRender({ chatHeader: true, infoDrawer: true });
        }, 4500);
      }
    } else if (e2e === "verify_features_quick") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.inChatSearchOpen = true;
          state.quickReplyOpen = true;
          scheduleRender({ chatHeader: true, composer: true });
        }, 4500);
      }
    } else if (e2e === "verify_lightbox_hd") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.threadType === "group");
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          const msgs = state.messagesByConv[target.id] || [];
          const photoMsg =
            [...msgs].reverse().find((m) => m.mediaUrl && m.mediaType !== "Sticker" && isImageMedia(m)) ||
            [...msgs].reverse().find((m) => m.mediaUrl && isImageMedia(m));
          if (photoMsg?.mediaUrl) {
            openLightbox(photoMsg.fullMediaUrl || photoMsg.mediaUrl, target.id, photoMsg.id);
          }
        }, 4200);
      }
    } else if (e2e === "verify_typing_sound") {
      state.railView = "telegram";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false);
      if (target) {
        await selectConversation(target.id);
        window.setTimeout(() => {
          state.soundMenuOpen = true;
          state.typingByConv[target.id] = [
            { senderId: "demo_1", senderName: "Gau Sama", actionType: "typing", expiresAt: Date.now() + 20000 },
          ];
          scheduleRender({ header: true });
          patchTypingInPlace(target.id);
        }, 3800);
      }
    } else if (e2e === "verify_redesign_obsidian" || e2e === "verify_redesign_daylight" || e2e === "verify_redesign_midnight") {
      const targetTheme: AppTheme =
        e2e === "verify_redesign_daylight"
          ? "daylight"
          : e2e === "verify_redesign_midnight"
            ? "midnight"
            : "obsidian";
      applyAppTheme(targetTheme, false);
      state.railView = "all";
      scheduleRender({ header: true, convHeader: true, convList: true });
      const target =
        state.conversations.find((c) => c.platform === "telegram" && c.title === "Vibe Chat") ||
        state.conversations.find((c) => c.platform === "telegram" && c.canSend !== false) ||
        state.conversations[0];
      if (target) {
        await selectConversation(target.id);
        if (e2e === "verify_redesign_obsidian") {
          window.setTimeout(() => {
            state.infoDrawerOpen = true;
            state.infoDrawerTab = "members";
            fetchChatInfoForConv(target);
            state.typingByConv[target.id] = [
              { senderId: "demo_1", senderName: "Gau Sama", actionType: "typing", expiresAt: Date.now() + 25000 },
            ];
            scheduleRender({ chatHeader: true, infoDrawer: true });
            patchTypingInPlace(target.id);
          }, 4200);
        } else if (e2e === "verify_redesign_daylight") {
          window.setTimeout(() => {
            state.themeMenuOpen = true;
            scheduleRender({ header: true });
          }, 3800);
        }
      }
    } else if (e2e === "verify_redesign_empty") {
      applyAppTheme("obsidian", false);
      state.selectedConvId = null;
      scheduleRender(ALL_REGIONS);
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
