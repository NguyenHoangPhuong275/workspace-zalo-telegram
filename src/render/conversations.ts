import { ICONS } from "../icons";
import { accountById, formatTypingText, state } from "../state";
import type { Conversation, TelegramSearchResult } from "../types";
import { escapeHtml, formatBadge, formatShortTime } from "../utils";
import { renderAvatar } from "./avatar";

export function getConversationHeading(): string {
  const activeAcc = state.selectedAccountId ? accountById(state.selectedAccountId) : null;
  if (activeAcc) return activeAcc.label;
  if (state.railView === "zalo") return "Hội thoại Zalo";
  if (state.railView === "telegram") return "Hội thoại Telegram";
  if (state.railView === "unread") return "Tin chưa đọc";
  return "Tất cả hội thoại";
}

export function renderFilterPillsHtml(): string {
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

  const foldersHtml =
    folderEntries.length > 0 || archivedCount > 0
      ? `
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
      `
      : "";

  return `
    <div class="filter-pills-row">
      <button class="filter-pill ${state.subFilter === "all" ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
      <button class="filter-pill ${state.subFilter === "unread" ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
      <button class="filter-pill ${state.subFilter === "user" ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
      <button class="filter-pill ${state.subFilter === "group" ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
    </div>
    ${foldersHtml}
  `;
}

function renderConversationItem(c: Conversation, hasMultipleAccounts: boolean, hasQuery: boolean): string {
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
    hasMultipleAccounts ? `<span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>` : "",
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
      ${renderAvatar(c.title, c.avatar, c.platform, { size: "lg", seed: c.peerId, isOnline: Boolean(c.isOnline) })}
      <div class="conv-body">
        <div class="conv-top-row">
          <span class="conv-title-wrap">
            <span class="conv-title">${escapeHtml(c.title)}</span>
            ${c.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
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
      ${renderAvatar(r.title, r.avatar, "telegram", { size: "lg", seed: r.peerId, isOnline: false })}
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
  const hasMultipleAccounts = state.accounts.length > 1;
  const localIds = new Set(visibleList.map((c) => c.id));
  const remoteMatches =
    query.length >= 2 && state.railView !== "zalo"
      ? state.remoteSearchResults.filter((r) => !localIds.has(`${r.accountId}:${r.peerId}`))
      : [];

  const localHtml = visibleList
    .map((c) => renderConversationItem(c, hasMultipleAccounts, hasQuery))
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
