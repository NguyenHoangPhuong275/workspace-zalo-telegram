import { ICONS } from "../icons";
import { state } from "../state";
import { escapeHtml, formatBadge, statusLabel } from "../utils";
import { renderAvatar } from "./avatar";

export function renderRailBodyHtml(): string {
  const activeConvs = state.conversations.filter((c) => !c.isMuted);
  const convUnread = activeConvs.reduce((s, c) => s + (c.unreadCount || 0), 0);
  const webviewOnlyUnread = state.accounts
    .filter((a) => a.mode === "webview" && (a.conversationCount || 0) === 0)
    .reduce((s, a) => s + (a.unreadTotal || 0), 0);
  const totalUnread = convUnread + webviewOnlyUnread;
  const zaloUnread = activeConvs
    .filter((c) => c.platform === "zalo")
    .reduce((s, c) => s + (c.unreadCount || 0), 0);
  const tgUnread =
    activeConvs
      .filter((c) => c.platform === "telegram")
      .reduce((s, c) => s + (c.unreadCount || 0), 0) + webviewOnlyUnread;
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;

  const accountCards =
    state.accounts.length === 0
      ? `
        <div class="rail-empty-box">
          <div class="rail-empty-text">Chưa có tài khoản Zalo hoặc Telegram nào được kết nối.</div>
          <div class="rail-empty-btns">
            <button class="btn-secondary" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Zalo</span></button>
            <button class="btn-secondary" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Telegram</span></button>
          </div>
        </div>
      `
      : state.accounts
          .map((acc) => {
            const isActive = state.selectedAccountId === acc.id;
            return `
              <div class="account-card ${isActive ? "active" : ""}" data-action="select-account" data-account-id="${escapeHtml(acc.id)}">
                ${renderAvatar(acc.label, acc.avatar, acc.platform, { seed: acc.id, isOnline: acc.status === "online" })}
                <div class="account-meta">
                  <div class="account-name-row">
                    <span class="account-name" title="${escapeHtml(acc.displayName)}">${escapeHtml(acc.label)}</span>
                  </div>
                  <div class="account-sub" title="${escapeHtml(acc.error || statusLabel(acc.status))}">
                    ${escapeHtml(acc.error ? "Lỗi phiên" : statusLabel(acc.status))} · ${acc.conversationCount} chat
                  </div>
                </div>
                <div class="account-actions">
                  ${acc.unreadTotal > 0 ? `<span class="count-badge unread">${formatBadge(acc.unreadTotal)}</span>` : ""}
                  <button class="icon-btn" title="${acc.status === "online" ? "Đồng bộ lại" : "Kết nối lại"}" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">${ICONS.refresh}</button>
                  <button class="icon-btn danger" title="Gỡ tài khoản" data-action="remove-account" data-account-id="${escapeHtml(acc.id)}">${ICONS.close}</button>
                </div>
              </div>
            `;
          })
          .join("");

  return `
    <div class="rail-header">
      <div class="brand-cluster">
        <div class="brand-mark">ZT</div>
        <div>
          <div class="brand-title">Chat Hub</div>
          <div class="brand-sub">
            <span class="dot ${onlineCount > 0 ? "online" : "offline"}"></span>
            <span>${onlineCount}/${state.accounts.length} trực tuyến</span>
          </div>
        </div>
      </div>
    </div>

    <div class="rail-cta-wrap">
      <button class="btn-primary" id="btn-add-account" data-action="open-add" data-platform="zalo">
        ${ICONS.plus}
        <span>Thêm tài khoản</span>
      </button>
    </div>

    <div class="rail-section-label"><span>Hộp thư chung</span></div>
    <nav class="nav-list">
      <button class="nav-item ${!state.selectedAccountId && state.railView === "all" ? "active" : ""}" data-action="set-rail-view" data-view="all">
        <span class="nav-item-left"><span class="platform-pill all">${ICONS.inbox}</span><span>Tất cả hội thoại</span></span>
        ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : `<span class="count-badge">${formatBadge(state.conversations.length)}</span>`}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "zalo" ? "active" : ""}" data-action="set-rail-view" data-view="zalo">
        <span class="nav-item-left"><span class="platform-pill zalo">${ICONS.zaloMark}</span><span>Zalo</span></span>
        ${zaloUnread > 0 ? `<span class="count-badge unread">${formatBadge(zaloUnread)}</span>` : ""}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "telegram" ? "active" : ""}" data-action="set-rail-view" data-view="telegram">
        <span class="nav-item-left"><span class="platform-pill telegram">${ICONS.telegramMark}</span><span>Telegram</span></span>
        ${tgUnread > 0 ? `<span class="count-badge unread">${formatBadge(tgUnread)}</span>` : ""}
      </button>
      <button class="nav-item ${!state.selectedAccountId && state.railView === "unread" ? "active" : ""}" data-action="set-rail-view" data-view="unread">
        <span class="nav-item-left"><span class="platform-pill all">${ICONS.unread}</span><span>Chưa đọc</span></span>
        ${totalUnread > 0 ? `<span class="count-badge unread">${formatBadge(totalUnread)}</span>` : ""}
      </button>
    </nav>

    <div class="rail-section-label">
      <span>Tài khoản (${state.accounts.length})</span>
    </div>
    <div class="accounts-scroll">
      ${accountCards}
    </div>
  `;
}
