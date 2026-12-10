import { bridgeCall, telegramApi } from "../api";
import { EMOJI_CATEGORIES } from "../emoji";
import { syncComposerControls } from "../render/chat";
import { soundEngine } from "../sound";
import {
  activeConversation,
  activeTelegramAccountId,
  getLibraryForAccount,
  scheduleRender,
  showToast,
  state,
} from "../state";
import type { MediaDrawerTab, ZaloStickerItem } from "../types";
import { cleanErrorMessage, isBenignError } from "../utils";

const requestedLibAccounts = new Set<string>();
const requestedStickerSets = new Set<string>();

let gifSearchTimer: number | null = null;
let gifSearchGuardTimer: number | null = null;
let zaloStickerTimer: number | null = null;
let lastRequestedGifQuery = "";
let zaloStickerSearchSeq = 0;
let sendingMedia = false;

export function getLastRequestedGifQuery(): string {
  return lastRequestedGifQuery;
}

export function clearGifSearchGuard() {
  if (gifSearchGuardTimer !== null) {
    window.clearTimeout(gifSearchGuardTimer);
    gifSearchGuardTimer = null;
  }
}

export function cancelMediaSearchTimers() {
  if (gifSearchTimer !== null) {
    window.clearTimeout(gifSearchTimer);
    gifSearchTimer = null;
  }
  clearGifSearchGuard();
  if (zaloStickerTimer !== null) {
    window.clearTimeout(zaloStickerTimer);
    zaloStickerTimer = null;
  }
  zaloStickerSearchSeq++;
  state.gifSearchLoading = false;
  state.zaloStickerLoading = false;
}

export function ensureLibraryRequested(accountId: string | null, force = false) {
  if (!accountId) return;
  if (!force && requestedLibAccounts.has(accountId)) return;
  requestedLibAccounts.add(accountId);
  telegramApi.loadLibrary(accountId).catch(() => {});
}

export function clearAccountMediaTracking(accountId: string) {
  requestedLibAccounts.delete(accountId);
}

export function triggerGifSearch(query: string) {
  const tgAccId = activeTelegramAccountId();
  if (!tgAccId) return;
  const normalized = query.trim();
  lastRequestedGifQuery = normalized;
  state.gifSearchLoading = true;
  scheduleRender({ mediaDrawer: true });
  clearGifSearchGuard();
  gifSearchGuardTimer = window.setTimeout(() => {
    gifSearchGuardTimer = null;
    if (state.gifSearchLoading && lastRequestedGifQuery === normalized) {
      state.gifSearchLoading = false;
      if (state.mediaDrawerOpen && state.mediaDrawerTab === "gif") {
        scheduleRender({ mediaDrawer: true });
      }
    }
  }, 8000);
  telegramApi.searchGifs(tgAccId, normalized).catch(() => {
    clearGifSearchGuard();
    state.gifSearchLoading = false;
    scheduleRender({ mediaDrawer: true });
  });
}

export function scheduleGifSearch(query: string) {
  state.gifSearchQuery = query;
  if (gifSearchTimer !== null) window.clearTimeout(gifSearchTimer);
  gifSearchTimer = window.setTimeout(() => {
    gifSearchTimer = null;
    const q = state.gifSearchQuery.trim();
    if (q) triggerGifSearch(q);
    else {
      clearGifSearchGuard();
      lastRequestedGifQuery = "";
      state.gifSearchLoading = false;
      scheduleRender({ mediaDrawer: true });
    }
  }, 380);
}

export async function triggerZaloStickerSearch(keyword: string, isExplicit = true) {
  const conv = activeConversation();
  if (!conv || conv.platform !== "zalo") return;
  const reqSeq = ++zaloStickerSearchSeq;
  state.zaloStickerLoading = true;
  scheduleRender({ mediaDrawer: true });
  try {
    const res = await bridgeCall<{ stickers: ZaloStickerItem[] }>("zalo_search_stickers", {
      accountId: conv.accountId,
      keyword: keyword || "vui",
    });
    if (reqSeq !== zaloStickerSearchSeq || activeConversation()?.platform !== "zalo") return;
    state.zaloStickers = res.stickers || [];
  } catch (err) {
    if (isExplicit && reqSeq === zaloStickerSearchSeq && !isBenignError(err)) {
      showToast(`Không tải được nhãn dán Zalo: ${cleanErrorMessage(err)}`);
    }
  } finally {
    if (reqSeq === zaloStickerSearchSeq) {
      state.zaloStickerLoading = false;
      scheduleRender({ mediaDrawer: true });
    }
  }
}

export function scheduleZaloStickerSearch(query: string) {
  state.zaloStickerQuery = query;
  if (zaloStickerTimer !== null) window.clearTimeout(zaloStickerTimer);
  zaloStickerTimer = window.setTimeout(() => {
    zaloStickerTimer = null;
    triggerZaloStickerSearch(state.zaloStickerQuery.trim() || "vui", true);
  }, 380);
}

export function openMediaDrawer(tab: MediaDrawerTab) {
  const activeConv = activeConversation();
  const effectiveTab: MediaDrawerTab =
    activeConv?.platform === "zalo" && tab === "gif" ? "emoji" : tab;
  if (state.mediaDrawerOpen && state.mediaDrawerTab === effectiveTab) {
    state.mediaDrawerOpen = false;
    cancelMediaSearchTimers();
    scheduleRender({ mediaDrawer: true, composer: true, slashPopup: true });
    return;
  }
  state.mediaDrawerOpen = true;
  state.mediaDrawerTab = effectiveTab;
  state.botMenuOpen = false;
  state.quickReplyOpen = false;
  state.quickReplyAdding = false;
  if (effectiveTab === "sticker" && activeConv?.platform === "zalo" && state.zaloStickers.length === 0) {
    triggerZaloStickerSearch(state.zaloStickerQuery || "vui", false);
  }
  const tgAccId = activeTelegramAccountId();
  if (tgAccId) {
    ensureLibraryRequested(tgAccId, false);
    const lib = getLibraryForAccount(tgAccId);
    if (effectiveTab === "sticker" && lib && state.activeStickerTab === "favorites" && lib.favoriteStickers.length === 0) {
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
      effectiveTab === "gif" &&
      (!lib || lib.savedGifs.length === 0) &&
      state.gifSearchResults.length === 0 &&
      !state.gifSearchLoading
    ) {
      triggerGifSearch(state.gifSearchQuery || "funny");
    }
  }
  scheduleRender({ mediaDrawer: true, composer: true, slashPopup: true });
}

export function insertEmojiIntoDraft(emoji: string) {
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
    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(cursor, cursor);
    } catch {}
    syncComposerControls(input);
  } else {
    state.draftByConv[convId] = current + emoji;
    scheduleRender({ composer: true });
  }
}

export async function handleSendTelegramMedia(kind: "sticker" | "gif", mediaId: string) {
  const conv = activeConversation();
  if (!conv || !mediaId || sendingMedia) return;
  if (conv.platform !== "telegram") {
    showToast(
      kind === "sticker"
        ? "Nhãn dán Telegram chỉ gửi trực tiếp trong hội thoại Telegram."
        : "GIF Telegram chỉ gửi trực tiếp trong hội thoại Telegram."
    );
    return;
  }
  sendingMedia = true;
  const reply = state.replyByConv[conv.id] || null;
  state.replyByConv[conv.id] = null;
  state.mediaDrawerOpen = false;
  cancelMediaSearchTimers();
  scheduleRender({ mediaDrawer: true, composer: Boolean(reply) });
  try {
    if (kind === "sticker") {
      await telegramApi.sendSticker(conv.accountId, conv.peerId, mediaId, reply?.id || null);
    } else {
      await telegramApi.sendGif(conv.accountId, conv.peerId, mediaId, reply?.id || null);
    }
    soundEngine.play("media");
  } catch (err) {
    if (!isBenignError(err)) {
      showToast(`Gửi ${kind === "sticker" ? "nhãn dán" : "GIF"} thất bại: ${cleanErrorMessage(err)}`);
    }
  } finally {
    sendingMedia = false;
  }
}

export async function handleMediaAction(action: string, target: HTMLElement): Promise<boolean> {
  switch (action) {
    case "open-drawer":
      openMediaDrawer((target.dataset.tab as MediaDrawerTab) || "emoji");
      return true;
    case "switch-drawer-tab": {
      const tab = (target.dataset.tab as MediaDrawerTab) || "emoji";
      state.mediaDrawerTab = tab;
      const activeConv = activeConversation();
      if (tab === "sticker" && activeConv?.platform === "zalo" && state.zaloStickers.length === 0) {
        triggerZaloStickerSearch(state.zaloStickerQuery || "vui", false);
      }
      const tgAccId = activeTelegramAccountId();
      if (tgAccId && tab !== "emoji") ensureLibraryRequested(tgAccId, false);
      if (tab === "gif") {
        const lib = getLibraryForAccount(tgAccId);
        if ((!lib || lib.savedGifs.length === 0) && state.gifSearchResults.length === 0 && !state.gifSearchLoading) {
          triggerGifSearch(state.gifSearchQuery || "funny");
        }
      }
      scheduleRender({ mediaDrawer: true, composer: true });
      return true;
    }
    case "reload-library": {
      const tgAccId = activeTelegramAccountId();
      if (tgAccId) {
        ensureLibraryRequested(tgAccId, true);
        showToast("Đang đồng bộ lại thư viện Sticker, GIF & Cảm xúc...");
      }
      return true;
    }
    case "select-emoji-cat":
      state.emojiCategory = target.dataset.cat || EMOJI_CATEGORIES[0].id;
      scheduleRender({ mediaDrawer: true });
      return true;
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
      return true;
    }
    case "insert-emoji":
      if (target.dataset.emoji) insertEmojiIntoDraft(target.dataset.emoji);
      return true;
    case "send-sticker":
      if (target.dataset.stickerId) await handleSendTelegramMedia("sticker", target.dataset.stickerId);
      return true;
    case "send-gif":
      if (target.dataset.gifId) await handleSendTelegramMedia("gif", target.dataset.gifId);
      return true;
    case "send-zalo-sticker": {
      const conv = activeConversation();
      if (!conv || conv.platform !== "zalo" || sendingMedia) return true;
      const sticker = {
        id: Number(target.dataset.stickerId || 0),
        cateId: Number(target.dataset.cateId || 0),
        type: Number(target.dataset.stickerType || 0),
        url: target.dataset.url || "",
      };
      if (!sticker.id) return true;
      sendingMedia = true;
      state.mediaDrawerOpen = false;
      cancelMediaSearchTimers();
      scheduleRender({ mediaDrawer: true, composer: true });
      try {
        await bridgeCall("zalo_send_sticker", { convId: conv.id, sticker });
        soundEngine.play("media");
      } catch (err) {
        if (!isBenignError(err)) {
          showToast(`Gửi nhãn dán Zalo thất bại: ${cleanErrorMessage(err)}`);
        }
      } finally {
        sendingMedia = false;
      }
      return true;
    }
    default:
      return false;
  }
}
