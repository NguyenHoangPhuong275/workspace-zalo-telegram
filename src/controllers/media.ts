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

const requestedLibAccounts = new Set<string>();
const requestedStickerSets = new Set<string>();

let gifSearchTimer: number | null = null;
let zaloStickerTimer: number | null = null;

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
  state.gifSearchLoading = true;
  scheduleRender({ mediaDrawer: true });
  telegramApi.searchGifs(tgAccId, query).catch(() => {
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
      state.gifSearchLoading = false;
      scheduleRender({ mediaDrawer: true });
    }
  }, 380);
}

export async function triggerZaloStickerSearch(keyword: string) {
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

export function scheduleZaloStickerSearch(query: string) {
  state.zaloStickerQuery = query;
  if (zaloStickerTimer !== null) window.clearTimeout(zaloStickerTimer);
  zaloStickerTimer = window.setTimeout(() => {
    zaloStickerTimer = null;
    triggerZaloStickerSearch(state.zaloStickerQuery.trim() || "vui");
  }, 380);
}

export function openMediaDrawer(tab: MediaDrawerTab) {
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

export async function handleSendTelegramMedia(kind: "sticker" | "gif", mediaId: string) {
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

export async function handleMediaAction(action: string, target: HTMLElement): Promise<boolean> {
  switch (action) {
    case "open-drawer":
      openMediaDrawer((target.dataset.tab as MediaDrawerTab) || "emoji");
      return true;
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
      return true;
    }
    case "reload-library": {
      const tgAccId = activeTelegramAccountId();
      if (tgAccId) {
        ensureLibraryRequested(tgAccId, true);
        showToast("Đang đồng bộ lại thư viện Sticker, GIF & Cảm xúc từ Telegram...");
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
      if (!conv || conv.platform !== "zalo") return true;
      const sticker = {
        id: Number(target.dataset.stickerId || 0),
        cateId: Number(target.dataset.cateId || 0),
        type: Number(target.dataset.stickerType || 0),
        url: target.dataset.url || "",
      };
      if (!sticker.id) return true;
      state.mediaDrawerOpen = false;
      scheduleRender({ mediaDrawer: true, composer: true });
      try {
        await bridgeCall("zalo_send_sticker", { convId: conv.id, sticker });
        soundEngine.play("media");
      } catch (err) {
        showToast(`Gửi nhãn dán Zalo thất bại: ${String(err)}`);
      }
      return true;
    }
    default:
      return false;
  }
}
