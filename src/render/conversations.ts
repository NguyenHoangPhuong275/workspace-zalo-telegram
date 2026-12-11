import { ICONS } from "../icons";
import { accountById, formatTypingText, state } from "../state";
import type { Conversation, TelegramSearchResult } from "../types";
import { escapeHtml, formatBadge, formatShortTime } from "../utils";
import { detectSpecialSelfKind, renderAvatarHtml } from "./avatar";

const SUB_FILTERS = ["all", "unread", "user", "group"] as const;

function buildFoldersData() {
  const folderEntries: { key: string; label: string }[] = [];
  if (state.railView !== "zalo") {
    for (const [accId, list] of Object.entries(state.foldersByAccount)) {
      if (state.selectedAccountId && state.selectedAccountId !== accId) continue;
      for (const f of list || []) {
        folderEntries.push({
          key: `folder:${accId}:${f.id}`,
          label: `${f.emoticon ? `${f.emoticon} ` : ""}${f.title}`,
        });
      }
    }
  }

  let archivedCount = 0;
  for (const c of state.conversations) {
    if (
      c.isArchived &&
      (!state.selectedAccountId || c.accountId === state.selectedAccountId) &&
      (state.railView !== "zalo" || c.platform === "zalo")
    ) {
      archivedCount++;
    }
  }

  const signature =
    folderEntries.map((f) => `${f.key}=${f.label}`).join("|") + `#arch:${archivedCount}`;
  return { folderEntries, archivedCount, signature };
}

function renderFoldersStripInner(
  folderEntries: { key: string; label: string }[],
  archivedCount: number
): string {
  if (folderEntries.length === 0 && archivedCount === 0) return "";
  return `
    <div class="folder-strip">
      <button class="folder-chip ${state.selectedFolderKey === "all" ? "active" : ""}" data-action="select-folder" data-folder-key="all">Chính</button>
      ${folderEntries
        .map(
          (f) => `
            <button class="folder-chip ${state.selectedFolderKey === f.key ? "active" : ""}" data-action="select-folder" data-folder-key="${escapeHtml(f.key)}">${escapeHtml(f.label)}</button>
          `
        )
        .join("")}
      ${
        archivedCount > 0
          ? `<button class="folder-chip ${state.selectedFolderKey === "archived" ? "active" : ""}" data-action="select-folder" data-folder-key="archived">${ICONS.archive}<span>Lưu trữ (${archivedCount})</span></button>`
          : ""
      }
    </div>
  `;
}

export function renderFilterPillsHtml(): string {
  const { folderEntries, archivedCount, signature } = buildFoldersData();
  const activeTabIdx = Math.max(0, SUB_FILTERS.indexOf(state.subFilter));
  const foldersInner = renderFoldersStripInner(folderEntries, archivedCount);

  return `
    <div class="filter-pills-row" style="--active-tab:${activeTabIdx};">
      <button class="filter-pill ${activeTabIdx === 0 ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
      <button class="filter-pill ${activeTabIdx === 1 ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
      <button class="filter-pill ${activeTabIdx === 2 ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
      <button class="filter-pill ${activeTabIdx === 3 ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
      <span class="filter-tab-slider" aria-hidden="true"></span>
    </div>
    <div class="folder-strip-host" data-folders-sig="${escapeHtml(signature)}">${foldersInner}</div>
  `;
}

/**
 * Patches filter tab active states, sliding underline, and folder chips in-place
 * so tab underlines glide smoothly without recreating DOM nodes.
 */
export function syncFilterPillsInPlace(container: HTMLElement | null) {
  if (!container) return;
  const row = container.querySelector<HTMLElement>(".filter-pills-row");
  const folderHost = container.querySelector<HTMLElement>(".folder-strip-host");
  if (!row || !folderHost) {
    container.innerHTML = renderFilterPillsHtml();
    return;
  }

  const activeTabIdx = Math.max(0, SUB_FILTERS.indexOf(state.subFilter));
  row.style.setProperty("--active-tab", String(activeTabIdx));
  const pills = row.querySelectorAll<HTMLElement>(".filter-pill[data-filter]");
  for (let i = 0; i < pills.length; i++) {
    pills[i].classList.toggle("active", pills[i].dataset.filter === state.subFilter);
  }

  const { folderEntries, archivedCount, signature } = buildFoldersData();
  if (folderHost.dataset.foldersSig !== signature) {
    folderHost.dataset.foldersSig = signature;
    folderHost.innerHTML = renderFoldersStripInner(folderEntries, archivedCount);
  } else {
    const chips = folderHost.querySelectorAll<HTMLElement>(".folder-chip[data-folder-key]");
    for (let i = 0; i < chips.length; i++) {
      chips[i].classList.toggle("active", chips[i].dataset.folderKey === state.selectedFolderKey);
    }
  }
}

function renderConversationItem(c: Conversation, showAccountTag: boolean, hasQuery: boolean): string {
  const acc = accountById(c.accountId);
  const isActive = state.selectedConvId === c.id;
  const typingText = formatTypingText(state.typingByConv[c.id], c.threadType !== "user");
  const tagsHtml = (c.tags || [])
    .map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`)
    .join("");

  const previewInner = typingText
    ? `<span class="conv-typing-text"><span class="typing-dots sm"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`
    : c.lastMessageSender && c.threadType !== "user"
      ? `<span class="conv-preview-sender">${escapeHtml(c.lastMessageSender)}: </span>${escapeHtml(c.lastMessageText || "Chưa có tin nhắn")}`
      : escapeHtml(c.lastMessageText || (c.username ? `@${c.username}` : "Chưa có tin nhắn"));

  const badgeHtml =
    c.unreadCount > 0
      ? `<span class="count-badge ${c.isMuted || c.isArchived ? "muted" : "unread"}">${formatBadge(c.unreadCount)}</span>`
      : c.pinned
        ? `<span class="conv-pin-icon" title="Đã ghim">${ICONS.pin}</span>`
        : "";

  const metaBadges = [
    showAccountTag ? `<span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>` : "",
    c.isBot ? `<span class="bot-tag">BOT</span>` : "",
    c.isArchived ? `<span class="archive-tag">Lưu trữ</span>` : "",
    hasQuery && c.username ? `<span class="handle-tag">@${escapeHtml(c.username)}</span>` : "",
    tagsHtml,
  ]
    .filter(Boolean)
    .join("");

  const convId = escapeHtml(c.id);
  return `
    <button class="conv-item ${isActive ? "active" : ""}" data-platform="${c.platform}" data-action="select-conv" data-conv-id="${convId}">
      <span class="conv-active-bar"></span>
      ${renderAvatarHtml(c.title, c.avatar, c.platform, { size: "lg", seed: c.peerId, isOnline: Boolean(c.isOnline), specialKind: detectSpecialSelfKind(c, acc) })}
      <div class="conv-body">
        <div class="conv-top-row">
          <span class="conv-title-wrap">
            <span class="conv-title">${escapeHtml(c.title)}</span>
            ${c.isVerified ? `<span class="verified-badge" title="Đã xác minh">${c.platform === "zalo" ? ICONS.verifiedZalo : ICONS.verified}</span>` : ""}
            ${c.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
          </span>
          <span class="conv-time">${escapeHtml(formatShortTime(c.lastMessageAt))}</span>
        </div>
        <div class="conv-preview-row">
          <span class="conv-preview" data-conv-preview="${convId}">${previewInner}</span>
          ${badgeHtml}
        </div>
        ${metaBadges ? `<div class="conv-meta-row">${metaBadges}</div>` : ""}
      </div>
    </button>
  `;
}

function renderRemoteMatchItem(r: TelegramSearchResult): string {
  return `
    <button
      class="conv-item"
      data-action="open-search-result"
      data-account-id="${escapeHtml(r.accountId)}"
      data-peer-id="${escapeHtml(r.peerId)}"
    >
      ${renderAvatarHtml(r.title, r.avatar, "telegram", { size: "lg", seed: r.peerId, isOnline: false })}
      <div class="conv-body">
        <div class="conv-top-row">
          <span class="conv-title-wrap">
            <span class="conv-title">${escapeHtml(r.title)}</span>
            ${r.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
          </span>
        </div>
        <div class="conv-preview-row">
          <span class="conv-preview">${r.username ? `@${escapeHtml(r.username)}` : r.isBot ? "Bot Telegram" : "Hội thoại Telegram"}</span>
        </div>
        <div class="conv-meta-row">
          ${r.isBot ? `<span class="bot-tag">BOT</span>` : ""}
          <span class="account-tag">${r.isGlobal ? "Toàn cầu" : "Telegram"}</span>
        </div>
      </div>
    </button>
  `;
}

export function renderConversationListHtml(list: Conversation[]): string {
  const query = state.searchQuery.trim();
  const hasQuery = Boolean(query);
  const visibleList = hasQuery ? list.slice(0, 200) : list.slice(0, state.convRenderLimit);
  let zaloAccountCount = 0;
  let tgAccountCount = 0;
  for (let i = 0; i < state.accounts.length; i++) {
    if (state.accounts[i].platform === "zalo") zaloAccountCount++;
    else tgAccountCount++;
  }
  const localIds = new Set(visibleList.map((c) => c.id));
  const remoteMatches =
    query.length >= 2 && state.railView !== "zalo"
      ? state.remoteSearchResults.filter((r) => !localIds.has(`${r.accountId}:${r.peerId}`))
      : [];

  const localHtml = visibleList
    .map((c) => {
      const showAccountTag = c.platform === "zalo" ? zaloAccountCount > 1 : tgAccountCount > 1;
      return renderConversationItem(c, showAccountTag, hasQuery);
    })
    .join("");

  let remoteHtml = "";
  if (query.length >= 2 && state.railView !== "zalo" && (remoteMatches.length > 0 || state.remoteSearchLoading)) {
    remoteHtml = `
      <div class="conv-section-divider">
        <span>Kết quả từ máy chủ Telegram${state.remoteSearchLoading ? " · Đang tìm..." : ` (${remoteMatches.length})`}</span>
      </div>
      ${remoteMatches.map(renderRemoteMatchItem).join("")}
    `;
  }

  if (list.length === 0 && !remoteHtml) {
    return `
      <div class="empty-pane">
        <div class="empty-desc">
          ${
            state.accounts.length === 0
              ? "Chưa có tài khoản kết nối."
              : "Không có cuộc trò chuyện nào khớp bộ lọc hiện tại."
          }
        </div>
      </div>
    `;
  }

  return localHtml + remoteHtml;
}
