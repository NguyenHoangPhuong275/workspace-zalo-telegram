import { ICONS } from "../icons";
import { soundEngine } from "../sound";
import { accountById, state } from "../state";
import type { AppTheme } from "../types";
import { escapeHtml, formatBadge, statusLabel } from "../utils";
import { renderAvatar } from "./avatar";

function computeUnreadCounts() {
  let zaloUnread = 0;
  let tgUnread = 0;
  for (const c of state.conversations) {
    if (c.isMuted || c.isArchived || !c.unreadCount) continue;
    if (c.platform === "zalo") zaloUnread += c.unreadCount;
    else tgUnread += c.unreadCount;
  }
  let webviewOnlyUnread = 0;
  for (const a of state.accounts) {
    if (a.mode === "webview" && (a.conversationCount || 0) === 0 && a.unreadTotal) {
      webviewOnlyUnread += a.unreadTotal;
    }
  }
  tgUnread += webviewOnlyUnread;
  return { totalUnread: zaloUnread + tgUnread, zaloUnread, tgUnread };
}

export function renderHeaderBrandHtml(): string {
  const total = state.accounts.length;
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;
  const statusText =
    total === 0
      ? "Chưa kết nối"
      : onlineCount === total
        ? `${onlineCount} trực tuyến`
        : onlineCount > 0
          ? `${onlineCount}/${total} trực tuyến`
          : "Ngoại tuyến";

  return `
    <div class="brand-cluster">
      <span class="brand-mark" aria-hidden="true">ZT</span>
      <span class="brand-title">Chat Hub</span>
      <span class="brand-sep" aria-hidden="true">·</span>
      <span class="brand-status ${onlineCount > 0 ? "online" : ""}" title="${onlineCount}/${total} tài khoản trực tuyến">${statusText}</span>
    </div>
  `;
}

export function renderSpaceRailHtml(): string {
  const { totalUnread, zaloUnread, tgUnread } = computeUnreadCounts();
  const isAll = !state.selectedAccountId && state.railView === "all";
  const isZalo = !state.selectedAccountId && state.railView === "zalo";
  const isTg = !state.selectedAccountId && state.railView === "telegram";
  const isUnread = !state.selectedAccountId && state.railView === "unread";

  return `
    <nav class="space-rail-top" aria-label="Không gian hộp thư">
      <button class="space-btn all ${isAll ? "active" : ""}" data-action="set-rail-view" data-view="all" title="Tất cả hội thoại" aria-label="Tất cả hội thoại">
        <span class="space-notch"></span>
        <span class="space-icon">${ICONS.inbox}</span>
        ${totalUnread > 0 ? `<span class="space-badge" data-badge-key="all">${formatBadge(totalUnread)}</span>` : ""}
      </button>

      <button class="space-btn zalo ${isZalo ? "active" : ""}" data-action="set-rail-view" data-view="zalo" title="Hội thoại Zalo" aria-label="Hội thoại Zalo">
        <span class="space-notch"></span>
        <span class="space-icon">${ICONS.zaloMark}</span>
        ${zaloUnread > 0 ? `<span class="space-badge zalo" data-badge-key="zalo">${formatBadge(zaloUnread)}</span>` : ""}
      </button>

      <button class="space-btn telegram ${isTg ? "active" : ""}" data-action="set-rail-view" data-view="telegram" title="Hội thoại Telegram" aria-label="Hội thoại Telegram">
        <span class="space-notch"></span>
        <span class="space-icon">${ICONS.telegramMark}</span>
        ${tgUnread > 0 ? `<span class="space-badge telegram" data-badge-key="telegram">${formatBadge(tgUnread)}</span>` : ""}
      </button>

      <button class="space-btn unread ${isUnread ? "active" : ""}" data-action="set-rail-view" data-view="unread" title="Hội thoại chưa đọc" aria-label="Hội thoại chưa đọc">
        <span class="space-notch"></span>
        <span class="space-icon">${ICONS.unread}</span>
        ${totalUnread > 0 ? `<span class="space-badge" data-badge-key="unread">${formatBadge(totalUnread)}</span>` : ""}
      </button>
    </nav>

    <div class="space-rail-bottom">
      <div class="space-divider"></div>
      <button class="space-util-btn" data-action="open-new-chat" title="Bắt đầu cuộc trò chuyện mới (SĐT Zalo / @username Telegram)" aria-label="Cuộc trò chuyện mới">
        ${ICONS.compose}
      </button>
      <button
        class="space-util-btn ${state.sidebarCollapsed ? "active" : ""}"
        data-action="toggle-sidebar"
        title="${state.sidebarCollapsed ? "Hiện danh sách hội thoại (Ctrl+\\)" : "Thu gọn danh sách hội thoại (Ctrl+\\)"}"
        aria-label="${state.sidebarCollapsed ? "Hiện danh sách hội thoại" : "Thu gọn danh sách hội thoại"}"
      >
        ${ICONS.sidebarToggle}
      </button>
    </div>
  `;
}

function renderAccountDropdownMenuHtml(onlineCount: number): string {
  if (!state.accountMenuOpen) return "";

  const dropdownItems =
    state.accounts.length === 0
      ? `<div class="account-dropdown-empty">Chưa có tài khoản Zalo hoặc Telegram nào được kết nối.</div>`
      : state.accounts
          .map((acc) => {
            const isActive = state.selectedAccountId === acc.id;
            const accId = escapeHtml(acc.id);
            return `
              <div class="account-dropdown-item ${isActive ? "active" : ""}" data-action="select-account" data-account-id="${accId}">
                ${renderAvatar(acc.label, acc.avatar, acc.platform, { seed: acc.id, isOnline: acc.status === "online" })}
                <div class="account-meta">
                  <div class="account-name-row">
                    <span class="account-name" title="${escapeHtml(acc.displayName)}">${escapeHtml(acc.label)}</span>
                    ${isActive ? `<span class="account-active-check">${ICONS.check}</span>` : ""}
                  </div>
                  <div class="account-sub" title="${escapeHtml(acc.error || statusLabel(acc.status))}">
                    ${escapeHtml(acc.error ? "Lỗi phiên" : statusLabel(acc.status))} · ${acc.conversationCount} chat
                  </div>
                </div>
                <div class="account-actions">
                  ${acc.unreadTotal > 0 ? `<span class="count-badge unread">${formatBadge(acc.unreadTotal)}</span>` : ""}
                  <button class="icon-btn" title="${acc.status === "online" ? "Đồng bộ lại" : "Kết nối lại"}" data-action="sync-or-reconnect" data-account-id="${accId}">${ICONS.refresh}</button>
                  <button class="icon-btn danger" title="Gỡ tài khoản" data-action="remove-account" data-account-id="${accId}">${ICONS.close}</button>
                </div>
              </div>
            `;
          })
          .join("");

  return `
    <div class="account-dropdown-menu" id="account-dropdown-menu" role="menu">
      <div class="account-dropdown-head">
        <span>Tài khoản kết nối (${state.accounts.length})</span>
        <span class="account-dropdown-online">
          <span class="dot ${onlineCount > 0 ? "online" : "offline"}"></span>
          ${onlineCount}/${state.accounts.length} trực tuyến
        </span>
      </div>
      ${
        state.accounts.length > 0
          ? `
            <button class="account-dropdown-all ${!state.selectedAccountId ? "active" : ""}" data-action="select-all-accounts">
              <span class="account-dropdown-all-left">
                <span class="platform-pill all">${ICONS.inbox}</span>
                <span>Tất cả tài khoản</span>
              </span>
              <span class="account-dropdown-all-right">
                <span class="count-badge">${formatBadge(state.conversations.length)}</span>
                ${!state.selectedAccountId ? `<span class="account-active-check">${ICONS.check}</span>` : ""}
              </span>
            </button>
            <div class="account-dropdown-sep"></div>
          `
          : ""
      }
      <div class="account-dropdown-list">${dropdownItems}</div>
    </div>
  `;
}

function renderThemeMenuHtml(): string {
  if (!state.themeMenuOpen) return "";
  const items: { id: AppTheme; title: string; sub: string; swatchClass: string }[] = [
    { id: "obsidian", title: "Obsidian Carbon", sub: "Than chì tối giản (Mặc định)", swatchClass: "obsidian" },
    { id: "midnight", title: "Midnight Slate", sub: "Xanh đêm sâu dịu mắt", swatchClass: "midnight" },
    { id: "daylight", title: "Daylight Porcelain", sub: "Sáng tinh gọn ban ngày", swatchClass: "daylight" },
  ];
  return `
    <div class="theme-dropdown-menu" id="theme-dropdown-menu" role="menu">
      <div class="account-dropdown-head">
        <span>Chủ đề giao diện</span>
      </div>
      <div class="theme-menu-list">
        ${items
          .map(
            (it) => `
              <button class="theme-option ${state.theme === it.id ? "active" : ""}" data-action="set-theme" data-theme="${it.id}">
                <span class="theme-swatch ${it.swatchClass}"></span>
                <span class="theme-option-meta">
                  <span class="theme-option-title">${it.title}</span>
                  <span class="theme-option-sub">${it.sub}</span>
                </span>
                ${state.theme === it.id ? `<span class="account-active-check">${ICONS.check}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderSoundMenuHtml(): string {
  if (!state.soundMenuOpen) return "";
  const s = soundEngine.getSettings();
  const pct = Math.round(s.volume * 100);
  return `
    <div class="sound-dropdown-menu" id="sound-dropdown-menu">
      <div class="account-dropdown-head">
        <span>Hiệu ứng âm thanh</span>
        <button class="sound-toggle-pill ${s.enabled ? "on" : ""}" data-action="sound-toggle-enabled">
          ${s.enabled ? "Đang bật" : "Đã tắt"}
        </button>
      </div>
      <div class="sound-menu-body">
        <div class="sound-row">
          <span class="sound-label">Âm lượng</span>
          <span class="sound-val" id="sound-vol-label">${pct}%</span>
        </div>
        <input
          id="sound-volume-slider"
          class="sound-slider"
          type="range"
          min="0"
          max="100"
          value="${pct}"
        />
        <div class="sound-label sound-section-label">Phong cách âm thanh</div>
        <div class="sound-theme-row">
          <button class="sound-theme-chip ${s.theme === "glass" ? "active" : ""}" data-action="sound-set-theme" data-theme="glass">Telegram Glass</button>
          <button class="sound-theme-chip ${s.theme === "crisp" ? "active" : ""}" data-action="sound-set-theme" data-theme="crisp">Zalo Crisp</button>
          <button class="sound-theme-chip ${s.theme === "minimal" ? "active" : ""}" data-action="sound-set-theme" data-theme="minimal">Êm dịu</button>
        </div>
        <div class="sound-checks">
          <button class="sound-check-row ${s.playIncoming ? "active" : ""}" data-action="sound-toggle-incoming">
            <span>Âm tin nhắn đến (Zalo / Tele)</span>
            <span class="sound-dot"></span>
          </button>
          <button class="sound-check-row ${s.playInteractions ? "active" : ""}" data-action="sound-toggle-interactions">
            <span>Âm gửi tin, cảm xúc &amp; nút Bot</span>
            <span class="sound-dot"></span>
          </button>
        </div>
        <div class="sound-preview-row">
          <button class="btn-secondary sound-preview-btn" data-action="sound-preview" data-kind="incoming_tg">Thử Tele</button>
          <button class="btn-secondary sound-preview-btn" data-action="sound-preview" data-kind="incoming_zalo">Thử Zalo</button>
          <button class="btn-secondary sound-preview-btn" data-action="sound-preview" data-kind="reaction_add">Thử Icon</button>
        </div>
      </div>
    </div>
  `;
}

export function renderHeaderRightHtml(): string {
  const onlineCount = state.accounts.filter((a) => a.status === "online").length;
  const selectedAcc = state.selectedAccountId ? accountById(state.selectedAccountId) : null;

  let triggerVisual = "";
  let triggerLabel = "";
  if (selectedAcc) {
    triggerVisual = renderAvatar(selectedAcc.label, selectedAcc.avatar, selectedAcc.platform, {
      size: "xs",
      seed: selectedAcc.id,
      isOnline: selectedAcc.status === "online",
      showBadge: true,
    });
    triggerLabel = escapeHtml(selectedAcc.label);
  } else if (state.accounts.length > 0) {
    const stack = state.accounts
      .slice(0, 3)
      .map((acc) =>
        renderAvatar(acc.label, acc.avatar, acc.platform, {
          size: "xs",
          seed: acc.id,
          isOnline: false,
          showBadge: true,
        })
      )
      .join("");
    triggerVisual = `<span class="header-avatar-stack">${stack}</span>`;
    triggerLabel = `Tài khoản (${state.accounts.length})`;
  } else {
    triggerVisual = `<span class="header-account-icon">${ICONS.users}</span>`;
    triggerLabel = "Chưa có tài khoản";
  }

  const themeIcon = state.theme === "daylight" ? ICONS.sun : state.theme === "midnight" ? ICONS.moon : ICONS.palette;
  const soundEnabled = soundEngine.getSettings().enabled;

  return `
    <div class="theme-dropdown-wrap" id="theme-dropdown-wrap">
      <button
        class="header-icon-trigger ${state.themeMenuOpen ? "open" : ""}"
        data-action="toggle-theme-menu"
        title="Đổi giao diện (Obsidian / Midnight / Daylight)"
        aria-label="Đổi giao diện"
      >
        ${themeIcon}
      </button>
      ${renderThemeMenuHtml()}
    </div>

    <div class="sound-dropdown-wrap" id="sound-dropdown-wrap">
      <button
        class="header-icon-trigger ${state.soundMenuOpen ? "open" : ""} ${soundEnabled ? "" : "muted"}"
        data-action="toggle-sound-menu"
        title="Cài đặt hiệu ứng âm thanh"
        aria-label="Cài đặt hiệu ứng âm thanh"
      >
        ${soundEnabled ? ICONS.volumeOn : ICONS.volumeOff}
      </button>
      ${renderSoundMenuHtml()}
    </div>

    <span class="header-sep" aria-hidden="true"></span>

    <div class="account-dropdown-wrap" id="account-dropdown-wrap">
      <button
        class="account-dropdown-trigger ${state.accountMenuOpen ? "open" : ""} ${selectedAcc ? "filtered" : ""}"
        id="btn-account-dropdown"
        data-action="toggle-account-menu"
        aria-expanded="${state.accountMenuOpen ? "true" : "false"}"
        title="Chọn hoặc quản lý tài khoản"
      >
        ${triggerVisual}
        <span class="account-trigger-label">${triggerLabel}</span>
        <span class="account-trigger-chevron">${ICONS.chevronDown}</span>
      </button>
      ${renderAccountDropdownMenuHtml(onlineCount)}
    </div>

    <button class="btn-header-add" id="btn-add-account" data-action="open-add" data-platform="zalo">
      ${ICONS.plus}
      <span>Thêm tài khoản</span>
    </button>
  `;
}
