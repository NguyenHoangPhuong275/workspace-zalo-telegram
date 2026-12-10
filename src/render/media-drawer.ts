import { EMOJI_CATEGORIES } from "../emoji";
import { ICONS } from "../icons";
import { activeConversation, activeTelegramAccountId, getLibraryForAccount, state } from "../state";
import type { TelegramGifItem, TelegramStickerItem } from "../types";
import { escapeHtml, initials, isVideoUrl } from "../utils";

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

export function patchLibraryMediaUrlInPlace(
  accountId: string,
  targetKind: string,
  itemId: string,
  mediaUrl: string
) {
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

  // Patch ONLY the single matching slot in the open drawer so playing GIFs/videos never restart
  if (!state.mediaDrawerOpen) return;
  const slots = document.querySelectorAll<HTMLElement>(
    `[data-lib-slot="${CSS.escape(`${targetKind}:${itemId}`)}"]`
  );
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

export function renderMediaDrawerHtml(): string {
  if (!state.mediaDrawerOpen || !activeConversation()) return "";

  const tgAccId = activeTelegramAccountId();
  const lib = getLibraryForAccount(tgAccId);
  const tab = state.mediaDrawerTab;

  let subBar = "";
  let bodyContent = "";

  if (tab === "emoji") {
    const activeCat =
      EMOJI_CATEGORIES.find((c) => c.id === state.emojiCategory) || EMOJI_CATEGORIES[0];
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
            (em) =>
              `<button class="emoji-cell" data-action="insert-emoji" data-emoji="${escapeHtml(em)}">${em}</button>`
          )
          .join("")}
      </div>
    `;
  } else if (tab === "sticker") {
    const conv = activeConversation();
    if (conv?.platform === "zalo") {
      subBar = `
        <div class="media-drawer-search">
          <input
            id="zalo-sticker-search-input"
            class="media-search-input"
            type="text"
            placeholder="Tìm nhãn dán Zalo (VD: vui, cảm ơn, ok, mèo)..."
            value="${escapeHtml(state.zaloStickerQuery)}"
          />
        </div>
      `;
      if (state.zaloStickerLoading && state.zaloStickers.length === 0) {
        bodyContent = `<div class="drawer-empty">Đang tải nhãn dán Zalo...</div>`;
      } else if (state.zaloStickers.length === 0) {
        bodyContent = `<div class="drawer-empty">Nhập từ khóa để tìm nhãn dán Zalo (VD: vui, ok, chào).</div>`;
      } else {
        bodyContent = `
          <div class="emoji-cat-title"><span>Nhãn dán Zalo (${state.zaloStickers.length})</span></div>
          <div class="sticker-grid">
            ${state.zaloStickers
              .map(
                (st) => `
                  <button
                    class="sticker-tile"
                    title="Gửi nhãn dán Zalo"
                    data-action="send-zalo-sticker"
                    data-sticker-id="${st.id}"
                    data-cate-id="${st.cateId}"
                    data-sticker-type="${st.type}"
                    data-url="${escapeHtml(st.url)}"
                  ><img src="${escapeHtml(st.url)}" alt="Zalo Sticker" decoding="async" /></button>
                `
              )
              .join("")}
          </div>
        `;
      }
    } else {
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
    }
  } else {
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
    const gifs = hasQuery
      ? state.gifSearchResults
      : lib?.savedGifs?.length
        ? lib.savedGifs
        : state.gifSearchResults;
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
