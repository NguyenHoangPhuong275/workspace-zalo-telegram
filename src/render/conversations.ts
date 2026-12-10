import { ICONS } from "../icons";
import { accountById, state } from "../state";
import type { Conversation } from "../types";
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
  return `
    <button class="filter-pill ${state.subFilter === "all" ? "active" : ""}" data-action="set-subfilter" data-filter="all">Tất cả</button>
    <button class="filter-pill ${state.subFilter === "unread" ? "active" : ""}" data-action="set-subfilter" data-filter="unread">Chưa đọc</button>
    <button class="filter-pill ${state.subFilter === "user" ? "active" : ""}" data-action="set-subfilter" data-filter="user">Cá nhân</button>
    <button class="filter-pill ${state.subFilter === "group" ? "active" : ""}" data-action="set-subfilter" data-filter="group">Nhóm</button>
  `;
}

export function renderConversationListHtml(list: Conversation[]): string {
  if (list.length === 0) {
    return `
      <div class="empty-pane">
        <div class="empty-desc">
          ${
            state.accounts.length === 0
              ? "Thêm tài khoản Zalo hoặc Telegram để đồng bộ danh sách hội thoại vào đây."
              : "Không có cuộc trò chuyện nào khớp bộ lọc hiện tại."
          }
        </div>
        ${
          state.accounts.length === 0
            ? `<button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm tài khoản ngay</span></button>`
            : ""
        }
      </div>
    `;
  }

  return list
    .map((c) => {
      const acc = accountById(c.accountId);
      const isActive = state.selectedConvId === c.id;
      const typing = state.typingByConv[c.id];
      const tagsHtml = (c.tags || [])
        .map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`)
        .join("");

      const previewInner = typing
        ? `<span class="conv-typing-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
        : c.lastMessageSender && c.threadType !== "user"
          ? `<span class="conv-preview-sender">${escapeHtml(c.lastMessageSender)}: </span>${escapeHtml(c.lastMessageText || "Chưa có tin nhắn")}`
          : escapeHtml(c.lastMessageText || "Chưa có tin nhắn");

      const badgeHtml =
        c.unreadCount > 0
          ? `<span class="count-badge ${c.isMuted ? "muted" : "unread"}">${formatBadge(c.unreadCount)}</span>`
          : c.pinned
            ? `<span class="conv-pin-icon" title="Đã ghim">${ICONS.pin}</span>`
            : "";

      return `
        <button class="conv-item ${isActive ? "active" : ""}" data-action="select-conv" data-conv-id="${escapeHtml(c.id)}">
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
              <span class="conv-preview">${previewInner}</span>
              ${badgeHtml}
            </div>
            ${
              tagsHtml || state.accounts.length > 1
                ? `<div class="conv-meta-row"><span class="account-tag">${escapeHtml(acc?.label || c.platform)}</span>${tagsHtml}</div>`
                : ""
            }
          </div>
        </button>
      `;
    })
    .join("");
}
