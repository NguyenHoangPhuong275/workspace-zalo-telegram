import {
  FALLBACK_TELEGRAM_REACTIONS,
  QUICK_REACTIONS,
  canonicalReactionEmoji,
  displayReactionEmoji,
  peerPalette,
} from "../emoji";
import { ICONS } from "../icons";
import { accountById, formatTypingText, getLibraryForAccount, state } from "../state";
import type {
  ActiveReplyKeyboard,
  BotCommandItem,
  ChatMessage,
  Conversation,
  InlineButtonItem,
  KeyboardButtonItem,
  MessageReaction,
} from "../types";
import {
  escapeHtml,
  formatDateHeading,
  formatMsgTime,
  formatMembers,
  isAudioUrl,
  isImageMedia,
  isVideoUrl,
  renderFormattedMessageText,
} from "../utils";
import { detectSpecialSelfKind, renderAvatarHtml } from "./avatar";

const ZALO_REACTIONS = ["❤", "👍", "🤣", "😮", "😢", "😠", "🔥", "😘", "👌", "🥰"];

export function isRecalledMessage(m: ChatMessage): boolean {
  return Boolean(
    m.recalled ||
      m.status === "recalled" ||
      (m.platform === "zalo" && m.text === "Tin nhắn đã được thu hồi" && !m.mediaUrl)
  );
}

function normalizeBtnStyle(btn: { style?: string; color?: string }): string {
  const raw = String(btn.style || btn.color || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw === "primary" || raw === "blue" || raw === "bgprimary") return "primary";
  if (raw === "destructive" || raw === "danger" || raw === "red" || raw === "bgdanger") return "destructive";
  if (raw === "success" || raw === "green" || raw === "bgsuccess") return "success";
  return "";
}

function normalizeTickBucket(status: string): "seen" | "delivered" | "sending" | "sent" {
  if (status === "read" || status === "seen") return "seen";
  if (status === "delivered") return "delivered";
  if (status === "sending") return "sending";
  return "sent";
}

function renderMessageTicks(status: string): string {
  const bucket = normalizeTickBucket(status);
  if (bucket === "seen") return `<span class="tick seen" title="Đã xem">${ICONS.doubleCheck}</span>`;
  if (bucket === "delivered") return `<span class="tick delivered" title="Đã nhận">${ICONS.doubleCheck}</span>`;
  if (bucket === "sending") return `<span class="tick sending" title="Đang gửi">${ICONS.clock}</span>`;
  return `<span class="tick sent" title="Đã gửi">${ICONS.check}</span>`;
}

const freeReactionsCache = new WeakMap<object, string[]>();

function getAllReactionsForConv(conv: Conversation): string[] {
  if (conv.platform === "telegram") {
    const lib = getLibraryForAccount(conv.accountId);
    if (lib && lib.availableReactions.length > 0) {
      let free = freeReactionsCache.get(lib.availableReactions);
      if (!free) {
        free = lib.availableReactions.filter((r) => !r.isPremium).map((r) => r.emoji);
        freeReactionsCache.set(lib.availableReactions, free);
      }
      if (free.length > 0) return free;
    }
    return FALLBACK_TELEGRAM_REACTIONS;
  }
  return ZALO_REACTIONS;
}

export function getActiveReplyKeyboard(convId: string): ActiveReplyKeyboard | null {
  const msgs = state.messagesByConv[convId];
  if (Array.isArray(msgs)) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.isSelf) continue;
      if (m.shouldHideKeyboardButtons) return null;
      if (Array.isArray(m.keyboardButtons) && m.keyboardButtons.length > 0) {
        return {
          rows: m.keyboardButtons,
          placeholder: m.keyboardPlaceholder || "",
          singleUse: Boolean(m.isKeyboardSingleUse),
          sourceMsgId: m.id,
        };
      }
    }
  }
  const conv = state.conversations.find((c) => c.id === convId);
  if (
    conv?.activeReplyKeyboard &&
    Array.isArray(conv.activeReplyKeyboard.rows) &&
    conv.activeReplyKeyboard.rows.length > 0
  ) {
    return {
      ...conv.activeReplyKeyboard,
      singleUse: Boolean(conv.activeReplyKeyboard.singleUse || conv.activeReplyKeyboard.oneTime),
    };
  }
  return null;
}

function renderInlineButtonCornerIcon(btn: InlineButtonItem): string {
  switch (btn.type) {
    case "url":
    case "urlAuth":
      return `<span class="inline-kb-corner" aria-hidden="true">${ICONS.externalArrow}</span>`;
    case "webView":
    case "simpleWebView":
    case "webApp":
      return `<span class="inline-kb-corner" aria-hidden="true">${ICONS.webApp}</span>`;
    case "copy":
    case "copyText":
      return `<span class="inline-kb-corner" aria-hidden="true">${ICONS.copy}</span>`;
    case "switchBotInline":
    case "switchInline":
    case "switchInlineCurrent":
      return `<span class="inline-kb-corner" aria-hidden="true">${ICONS.shareCorner}</span>`;
    default:
      return "";
  }
}

function renderInlineKeyboardHtml(msgId: string, rows?: InlineButtonItem[][]): string {
  if (!Array.isArray(rows) || rows.length === 0) return "";
  const safeMsgId = escapeHtml(msgId);
  return `<div class="inline-kb">${rows
    .map(
      (row, rIdx) =>
        `<div class="inline-kb-row" style="--kb-cols:${row.length}">${row
          .map((btn, cIdx) => {
            const key = `${msgId}:${rIdx}:${cIdx}`;
            const isLoading = state.pendingInlineBtnKey === key;
            const normStyle = normalizeBtnStyle(btn);
            const styleCls = normStyle ? ` style-${normStyle}` : "";
            const corner = renderInlineButtonCornerIcon(btn);
            const disabledAttr = btn.type === "disabled" ? " disabled" : "";
            return `<button class="inline-kb-btn tg-inline-btn${styleCls}${corner ? " has-corner" : ""}${isLoading ? " is-loading" : ""}" data-action="click-inline-btn" data-msg-id="${safeMsgId}" data-row="${rIdx}" data-col="${cIdx}" title="${escapeHtml(btn.url || btn.copyText || btn.text)}"${disabledAttr}><span class="inline-kb-text">${escapeHtml(btn.text)}</span>${corner}</button>`;
          })
          .join("")}</div>`
    )
    .join("")}</div>`;
}

export function syncComposerControls(textarea: HTMLTextAreaElement) {
  const val = textarea.value;
  const len = val.length;
  const prevLen = Number(textarea.dataset.prevLen || -1);
  const prevH = Number(textarea.dataset.prevH || 34);
  const prevOverflow = textarea.dataset.prevOv || "hidden";

  let nextHeight = 34;
  let nextOverflow = "hidden";
  if (len > 0) {
    // Only reset height to "auto" when shrinking or shedding newlines; growing reads scrollHeight directly
    if (len < prevLen || (prevH > 34 && val.indexOf("\n") === -1)) {
      textarea.style.height = "auto";
    }
    const scH = textarea.scrollHeight;
    nextHeight = Math.min(136, Math.max(34, scH));
    nextOverflow = scH > 136 ? "auto" : "hidden";
  }

  if (nextHeight !== prevH || !textarea.style.height) {
    textarea.style.height = `${nextHeight}px`;
    textarea.dataset.prevH = String(nextHeight);
  }
  if (nextOverflow !== prevOverflow) {
    textarea.style.overflowY = nextOverflow;
    textarea.dataset.prevOv = nextOverflow;
  }
  textarea.dataset.prevLen = String(len);

  const convId = state.selectedConvId;
  const hasAtt = Boolean(convId && state.attachmentByConv[convId]);
  const sendBtn = document.getElementById("btn-send-msg") as HTMLButtonElement | null;
  if (sendBtn) {
    const nextDisabled = state.sendingMessage || (!val.trim() && !hasAtt);
    if (sendBtn.disabled !== nextDisabled) sendBtn.disabled = nextDisabled;
  }
}

/* ==================== INLINE "/" SLASH-COMMAND AUTOCOMPLETE ==================== */

export function getSlashAutocompleteMatches(
  conv: Conversation | undefined,
  draft?: string
): BotCommandItem[] {
  if (!conv || conv.platform !== "telegram") return [];
  const commands = conv.botInfo?.commands;
  if (!Array.isArray(commands) || commands.length === 0) return [];
  if (state.botMenuOpen || state.quickReplyOpen || state.mediaDrawerOpen) return [];
  if (state.editingMsgByConv[conv.id]) return [];

  const text = draft !== undefined ? draft : state.draftByConv[conv.id] || "";
  if (!text.startsWith("/") || text === state.slashMenuDismissedDraft) return [];
  const match = /^\/([a-zA-Z0-9_]*)$/.exec(text);
  if (!match) return [];

  const q = match[1].toLowerCase();
  if (!q) return commands.slice(0, 12);

  const prefixHits: BotCommandItem[] = [];
  const containsHits: BotCommandItem[] = [];
  for (let i = 0; i < commands.length; i++) {
    const item = commands[i];
    const clean = item.command.replace(/^\/+/, "").toLowerCase();
    if (clean.startsWith(q)) {
      prefixHits.push(item);
    } else if (clean.includes(q) || (item.description || "").toLowerCase().includes(q)) {
      containsHits.push(item);
    }
  }
  return prefixHits.concat(containsHits).slice(0, 12);
}

export function renderSlashPopupHtml(conv: Conversation | undefined): string {
  const matches = getSlashAutocompleteMatches(conv);
  if (matches.length === 0) return "";
  const activeIdx = Math.max(0, Math.min(state.slashMenuIndex, matches.length - 1));
  state.slashMenuIndex = activeIdx;

  return `
    <div class="bot-slash-popup" id="bot-slash-popup" role="listbox" aria-label="Gợi ý lệnh bot">
      <div class="bot-slash-head">
        <span>Lệnh Bot (${matches.length})</span>
        <span class="bot-slash-hints"><kbd>↑↓</kbd> Chọn · <kbd>Tab</kbd> Chèn · <kbd>Enter</kbd> Gửi</span>
      </div>
      <div class="bot-slash-list">
        ${matches
          .map((c, idx) => {
            const cmd = escapeHtml(c.command.replace(/^\/+/, ""));
            const isSel = idx === activeIdx;
            return `
              <button
                class="bot-slash-item${isSel ? " active" : ""}"
                role="option"
                aria-selected="${isSel ? "true" : "false"}"
                data-action="select-slash-cmd"
                data-cmd="/${cmd}"
                data-slash-idx="${idx}"
              >
                <span class="bot-cmd-name">/${cmd}</span>
                <span class="bot-cmd-desc">${escapeHtml(c.description || "Gửi lệnh")}</span>
              </button>
            `;
          })
          .join("")}
      </div>
    </div>
  `;
}

export function syncSlashSelectionInPlace(index: number) {
  const popup = document.getElementById("bot-slash-popup");
  if (!popup) return;
  const items = popup.querySelectorAll<HTMLElement>(".bot-slash-item[data-slash-idx]");
  for (let i = 0; i < items.length; i++) {
    const active = i === index;
    items[i].classList.toggle("active", active);
    items[i].setAttribute("aria-selected", active ? "true" : "false");
    if (active) {
      items[i].scrollIntoView({ block: "nearest" });
    }
  }
}

/* ==================== CHAT HEADER & BANNERS ==================== */

function renderChatBannersHtml(conv: Conversation): string {
  const pinned = state.pinnedByConv[conv.id] || [];
  let pinHtml = "";
  if (pinned.length > 0) {
    const idx = Math.min(state.pinnedIndexByConv[conv.id] || 0, pinned.length - 1);
    const cur = pinned[idx];
    pinHtml = `
      <div class="pinned-banner">
        <button class="pinned-banner-body" data-action="cycle-pinned-msg" data-msg-id="${escapeHtml(cur.id)}">
          <span class="pinned-bar-accent"></span>
          <div class="pinned-bar-text" id="pinned-bar-text">
            <div class="pinned-bar-label">
              <span>Tin nhắn đã ghim</span>
              ${pinned.length > 1 ? `<span class="pinned-count-pill">#${idx + 1}/${pinned.length}</span>` : ""}
            </div>
            <div class="pinned-bar-snippet">${escapeHtml(cur.text || "[Tin nhắn]")}</div>
          </div>
        </button>
        <button class="icon-btn" title="Xem tất cả tin ghim" data-action="open-pinned-tab">${ICONS.pin}</button>
      </div>
    `;
  }

  let searchHtml = "";
  if (state.inChatSearchOpen) {
    const total = state.inChatSearchResults.length;
    const curIdx = total > 0 ? Math.min(state.inChatSearchIndex, total - 1) + 1 : 0;
    searchHtml = `
      <div class="inchat-search-bar">
        <span class="inchat-search-icon">${ICONS.search}</span>
        <input
          id="inchat-search-input"
          class="inchat-search-input"
          type="text"
          placeholder="Tìm tin nhắn trong ${escapeHtml(conv.title)}..."
          value="${escapeHtml(state.inChatSearchQuery)}"
        />
        <span class="inchat-search-count">
          ${state.inChatSearchLoading ? "Đang tìm..." : state.inChatSearchQuery.trim() ? `${curIdx}/${total}` : ""}
        </span>
        <button class="icon-btn" title="Kết quả trước" data-action="inchat-search-prev" ${total === 0 ? "disabled" : ""}>${ICONS.chevronUp}</button>
        <button class="icon-btn" title="Kết quả sau" data-action="inchat-search-next" ${total === 0 ? "disabled" : ""}>${ICONS.chevronDown}</button>
        <button class="icon-btn" title="Đóng tìm kiếm (Esc)" data-action="toggle-inchat-search">${ICONS.close}</button>
      </div>
    `;
  }

  return `${pinHtml}${searchHtml}`;
}

export function renderChatHeaderHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const typingText = formatTypingText(state.typingByConv[conv.id], conv.threadType !== "user");
  const tagEditorHtml = state.editingTags
    ? `
      <input
        id="tag-input"
        class="field-input tag-inline-input"
        placeholder="VD: VIP, Cần xử lý"
        value="${escapeHtml(state.tagDraft)}"
      />
      <button class="btn-secondary" data-action="save-tags">Lưu thẻ</button>
      <button class="btn-secondary" data-action="cancel-tags">Hủy</button>
    `
    : `<button class="icon-btn ${(conv.tags || []).length > 0 ? "active" : ""}" title="Gắn thẻ hội thoại" data-action="edit-tags">${ICONS.tag}</button>`;

  const subStatusHtml = typingText
    ? `<span class="typing-status-inline" id="chat-header-typing"><span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`
    : conv.isBot
      ? `<span id="chat-header-typing">bot${conv.username ? ` · @${escapeHtml(conv.username)}` : ""}</span>`
      : conv.isOnline
        ? `<span class="online-text" id="chat-header-typing">Đang hoạt động</span>`
        : conv.membersCount && conv.membersCount > 0
          ? `<span id="chat-header-typing">${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}</span>`
          : `<span id="chat-header-typing">${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>`;

  const restoreSidebarBtn = `<button id="chat-restore-sidebar-btn" class="chat-restore-sidebar-btn" data-action="toggle-sidebar" title="Hiện danh sách hội thoại (Ctrl+\\)" style="display:${state.sidebarCollapsed ? "inline-flex" : "none"}">${ICONS.sidebarToggle}<span>Hội thoại</span></button>`;

  return `
    <div class="chat-header-main">
      <div class="chat-header-left">
        ${restoreSidebarBtn}
        ${renderAvatarHtml(conv.title, conv.avatar, conv.platform, { size: "md", seed: conv.peerId, isOnline: Boolean(conv.isOnline), specialKind: detectSpecialSelfKind(conv, acc) })}
        <div class="chat-header-meta">
          <div class="chat-header-title-row">
            <span class="chat-header-title">${escapeHtml(conv.title)}</span>
            ${conv.isBot ? `<span class="bot-tag">BOT</span>` : ""}
            ${conv.isVerified ? `<span class="verified-badge" title="Đã xác minh">${conv.platform === "zalo" ? ICONS.verifiedZalo : ICONS.verified}</span>` : ""}
            ${conv.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
          </div>
          <div class="chat-header-sub">
            ${subStatusHtml}
            <span class="chat-header-dot" aria-hidden="true">·</span>
            <span class="chat-header-account">${conv.platform === "zalo" ? "Zalo" : "Telegram"} (${escapeHtml(acc?.label || conv.accountId)})</span>
            ${(conv.tags || []).map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`).join("")}
          </div>
        </div>
      </div>
      <div class="chat-header-actions">
        ${tagEditorHtml}
        <button class="icon-btn ${state.inChatSearchOpen ? "active" : ""}" title="Tìm tin nhắn trong hội thoại (Ctrl+F)" data-action="toggle-inchat-search">${ICONS.search}</button>
        <button class="icon-btn ${conv.isMuted ? "active" : ""}" title="${conv.isMuted ? "Bật thông báo" : "Tắt thông báo"}" data-action="conv-toggle-mute" data-conv-id="${escapeHtml(conv.id)}">${conv.isMuted ? ICONS.muted : ICONS.bell}</button>
        <button class="icon-btn" data-action="refresh-messages" title="Tải lại tin nhắn">${ICONS.refresh}</button>
        <button class="icon-btn ${state.infoDrawerOpen ? "active" : ""}" title="Thông tin hội thoại" data-action="toggle-info-drawer">${ICONS.info}</button>
      </div>
    </div>
    ${renderChatBannersHtml(conv)}
  `;
}

/* ==================== MESSAGE PARTS & KEYED IN-PLACE RECONCILER ==================== */

function renderMessageMedia(
  conv: Conversation,
  m: ChatMessage
): { mediaHtml: string; isSticker: boolean; hidePlaceholder: boolean } {
  const url = m.mediaUrl || "";
  const isSticker = m.mediaType === "Sticker" && Boolean(url);
  const isGif = m.mediaType === "GIF" && isVideoUrl(url);
  const isVideoClip = m.mediaType === "Video" && isVideoUrl(url);
  const isAudio = isAudioUrl(url);
  const isPhoto = !isSticker && !isGif && !isVideoClip && !isAudio && isImageMedia(m);

  let mediaHtml = "";
  if (isSticker) {
    mediaHtml = isVideoUrl(url)
      ? `<video class="msg-sticker-video" src="${escapeHtml(url)}" autoplay loop muted playsinline></video>`
      : `<img class="msg-sticker-img" src="${escapeHtml(url)}" alt="Sticker" decoding="async" data-action="open-lightbox" data-url="${escapeHtml(url)}" />`;
  } else if (isGif) {
    mediaHtml = `<div class="msg-gif-wrap"><video class="msg-gif" src="${escapeHtml(url)}" autoplay loop muted playsinline></video><span class="gif-badge">GIF</span></div>`;
  } else if (isVideoClip) {
    mediaHtml = `<div class="msg-gif-wrap"><video class="msg-video" src="${escapeHtml(url)}" controls preload="metadata"></video></div>`;
  } else if (isAudio) {
    mediaHtml = `<div class="msg-audio-wrap">${ICONS.mic}<audio class="msg-audio" src="${escapeHtml(url)}" controls preload="metadata"></audio></div>`;
  } else if (isPhoto) {
    mediaHtml = `<div class="msg-photo-wrap"><img class="msg-photo" src="${escapeHtml(url)}" alt="Ảnh" loading="lazy" decoding="async" data-action="open-lightbox" data-url="${escapeHtml(m.fullMediaUrl || url)}" data-conv-id="${escapeHtml(conv.id)}" data-msg-id="${escapeHtml(m.id)}" onerror="this.parentElement.remove()" /></div>`;
  } else if (url) {
    mediaHtml = `<a class="msg-file-chip" data-action="open-tg-link" data-url="${escapeHtml(url)}">${ICONS.file}<span>Mở ${escapeHtml(m.mediaType || "đính kèm")}</span></a>`;
  }

  const hidePlaceholder =
    (isPhoto && m.text === "[Ảnh]") ||
    (isGif && m.text === "[GIF]") ||
    (isVideoClip && m.text === "[Video]") ||
    (isAudio && (m.text === "[Tin nhắn thoại]" || m.text === "[Âm thanh]")) ||
    (isSticker && (m.text === "[Sticker]" || m.text.endsWith("[Sticker]")));

  return { mediaHtml, isSticker, hidePlaceholder };
}

function renderReactionsInnerHtml(
  safeMsgId: string,
  safeCliId: string,
  reactions: MessageReaction[]
): string {
  if (!reactions || reactions.length === 0) return "";
  return `<div class="msg-reactions">${reactions
    .map(
      (r) =>
        `<button class="reaction-pill ${r.isSelf ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${escapeHtml(canonicalReactionEmoji(r.emoji))}" data-is-self="${r.isSelf ? "1" : "0"}"><span>${escapeHtml(displayReactionEmoji(r.emoji))}</span><span>${r.count}</span></button>`
    )
    .join("")}</div>`;
}

interface PreparedReactionCell {
  canon: string;
  escCanon: string;
  display: string;
}
const preparedReactionListCache = new WeakMap<string[], PreparedReactionCell[]>();

function getPreparedReactionCells(allReactions: string[]): PreparedReactionCell[] {
  let cached = preparedReactionListCache.get(allReactions);
  if (!cached) {
    cached = allReactions.map((em) => {
      const canon = canonicalReactionEmoji(em);
      return {
        canon,
        escCanon: escapeHtml(canon),
        display: displayReactionEmoji(em),
      };
    });
    preparedReactionListCache.set(allReactions, cached);
  }
  return cached;
}

function renderMoreReactionsPopoverHtml(
  safeMsgId: string,
  safeCliId: string,
  reactions: MessageReaction[],
  allReactions: string[]
): string {
  let selfEmojis: Set<string> | null = null;
  for (let i = 0; i < reactions.length; i++) {
    if (reactions[i].isSelf) {
      if (!selfEmojis) selfEmojis = new Set<string>();
      selfEmojis.add(canonicalReactionEmoji(reactions[i].emoji));
    }
  }
  const cells = getPreparedReactionCells(allReactions);
  const parts = new Array<string>(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const active = selfEmojis ? selfEmojis.has(c.canon) : false;
    parts[i] = `<button class="reaction-more-cell ${active ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${c.escCanon}" data-is-self="${active ? "1" : "0"}">${c.display}</button>`;
  }
  return `<div class="reaction-more-popover" id="reaction-more-popover">${parts.join("")}</div>`;
}

function renderAvatarSlotInner(
  conv: Conversation,
  m: ChatMessage,
  isGroupEnd: boolean
): string {
  if (!isGroupEnd) return "";
  return renderAvatarHtml(m.senderName || conv.title, m.senderAvatar || "", null, {
    size: "sm",
    seed: m.senderId || m.senderName,
    showBadge: false,
  });
}

function renderMessageMetaInnerHtml(m: ChatMessage): string {
  const timeStr = formatMsgTime(m.timestamp);
  const edited = Boolean(m.isEdited || m.edited);
  const recalled = isRecalledMessage(m);
  return `${edited && !recalled ? `<span class="msg-edited-tag">đã sửa</span>` : ""}<span>${timeStr}</span>${m.isSelf && !recalled ? renderMessageTicks(m.status) : ""}`;
}

function renderMessageRow(
  conv: Conversation,
  m: ChatMessage,
  isGroupLike: boolean,
  isGroupStart: boolean,
  isGroupEnd: boolean,
  allReactions: string[]
): string {
  const safeMsgId = escapeHtml(m.id);
  const safeConvId = escapeHtml(conv.id);
  const safeCliId = escapeHtml(m.cliMsgId || "");
  const recalled = isRecalledMessage(m);

  const showSenderName = !m.isSelf && isGroupLike && isGroupStart && Boolean(m.senderName);
  const senderPal = showSenderName ? peerPalette(m.senderId || m.senderName) : null;
  const avatarSlot =
    !m.isSelf && isGroupLike
      ? `<div class="msg-avatar-slot">${renderAvatarSlotInner(conv, m, isGroupEnd)}</div>`
      : "";

  const senderNameHtml =
    showSenderName && senderPal
      ? `<div class="msg-sender-name" style="--sender-color:${senderPal.text}">${escapeHtml(m.senderName)}</div>`
      : "";

  const metaHtml = `<span class="msg-inline-meta">${renderMessageMetaInnerHtml(m)}</span>`;

  if (recalled) {
    const rowClasses = [
      "msg-group-row",
      m.isSelf ? "outgoing" : "incoming",
      conv.platform,
      isGroupStart ? "group-start" : "",
      isGroupEnd ? "group-end" : "",
      "is-recalled-row",
    ]
      .filter(Boolean)
      .join(" ");

    return `<div id="msg-row-${safeMsgId}" data-msg-id="${safeMsgId}" class="${rowClasses}">${avatarSlot}<div class="msg-bubble-col"><div class="msg-bubble-anchor"><div class="msg-bubble is-recalled" data-ctx-msg-id="${safeMsgId}" data-ctx-conv-id="${safeConvId}">${senderNameHtml}<span class="msg-recalled-text">${escapeHtml(m.text || "Tin nhắn đã được thu hồi")}</span>${metaHtml}</div></div></div></div>`;
  }

  const quoteHtml =
    m.replyTo && (m.replyTo.text || m.replyTo.id)
      ? `<div class="msg-quote" data-action="jump-msg" data-msg-id="${escapeHtml(m.replyTo.id)}"><span class="msg-quote-sender">${escapeHtml(m.replyTo.senderName || "Tin nhắn trước")}</span><span class="msg-quote-text">${escapeHtml(m.replyTo.text || "Xem tin nhắn gốc")}</span></div>`
      : "";

  const { mediaHtml, isSticker, hidePlaceholder } = renderMessageMedia(conv, m);
  const bodyText = hidePlaceholder
    ? ""
    : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");

  const reactions = m.reactions || [];
  const reactionsHtml = renderReactionsInnerHtml(safeMsgId, safeCliId, reactions);
  const selfEmojis = new Set(
    reactions.filter((r) => r.isSelf).map((r) => canonicalReactionEmoji(r.emoji))
  );
  const moreOpen = state.expandedReactionMsgId === m.id;
  const morePopover = moreOpen
    ? renderMoreReactionsPopoverHtml(safeMsgId, safeCliId, reactions, allReactions)
    : "";

  const replyPreviewText = escapeHtml(
    (m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120)
  );
  const replySender = escapeHtml(m.isSelf ? "Bạn" : m.senderName || conv.title);
  const quickReactionBtns = QUICK_REACTIONS.map((em) => {
    const canon = canonicalReactionEmoji(em);
    return `<button class="hover-react-btn" title="Thả ${em}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${escapeHtml(canon)}" data-is-self="${selfEmojis.has(canon) ? "1" : "0"}">${em}</button>`;
  }).join("");

  const hoverBar = `<div class="msg-hover-bar">${quickReactionBtns}<button class="hover-act-btn" title="Tất cả cảm xúc" data-action="toggle-more-reactions" data-msg-id="${safeMsgId}">${ICONS.plus}</button><span class="hover-bar-sep"></span><button class="hover-act-btn" title="Trả lời" data-action="start-reply" data-msg-id="${safeMsgId}" data-sender="${replySender}" data-text="${replyPreviewText}">${ICONS.reply}</button><button class="hover-act-btn" title="Chuyển tiếp" data-action="open-forward" data-conv-id="${safeConvId}" data-msg-id="${safeMsgId}">${ICONS.forward}</button><button class="hover-act-btn" title="Thao tác khác (chuột phải)" data-action="open-msg-menu" data-conv-id="${safeConvId}" data-msg-id="${safeMsgId}">${ICONS.moreDots}</button></div>`;

  const inlineRows = m.inlineButtons || m.inlineKeyboard;
  const inlineKbHtml = renderInlineKeyboardHtml(m.id, inlineRows);
  const rowClasses = [
    "msg-group-row",
    m.isSelf ? "outgoing" : "incoming",
    conv.platform,
    isGroupStart ? "group-start" : "",
    isGroupEnd ? "group-end" : "",
    moreOpen ? "reaction-popover-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const textBodyHtml = bodyText
    ? `<span class="msg-text-body">${renderFormattedMessageText(bodyText, m.entities, conv.platform === "telegram")}</span>`
    : "";

  return `<div id="msg-row-${safeMsgId}" data-msg-id="${safeMsgId}" class="${rowClasses}">${avatarSlot}<div class="msg-bubble-col${inlineKbHtml ? " has-inline-kb" : ""}"><div class="msg-bubble-anchor"><span class="msg-popover-slot">${morePopover}</span>${hoverBar}<div class="msg-bubble${isSticker ? " is-sticker" : ""}" data-ctx-msg-id="${safeMsgId}" data-ctx-conv-id="${safeConvId}"><span class="msg-sender-slot">${senderNameHtml}</span><span class="msg-quote-slot">${quoteHtml}</span><div class="msg-media-slot">${mediaHtml}</div><span class="msg-text-slot">${textBodyHtml}</span>${metaHtml}<div class="msg-reactions-slot">${reactionsHtml}</div></div></div><div class="msg-inline-kb-slot">${inlineKbHtml}</div></div></div>`;
}

function renderLoadOlderWrapHtml(conv: Conversation, msgCount: number): string {
  if (conv.platform !== "telegram" || msgCount < 25 || state.hasMoreOlderByConv[conv.id] === false) {
    return "";
  }
  const loading = Boolean(state.loadingOlderByConv[conv.id]);
  return `<div class="load-older-wrap" id="load-older-wrap"><button class="load-older-btn" data-action="load-older-history"${loading ? " disabled" : ""}>${loading ? "Đang tải tin nhắn cũ hơn..." : "Tải thêm tin nhắn cũ hơn"}</button></div>`;
}

interface MessageRowSnapshot {
  id: string;
  cliMsgId: string;
  dateHeading: string;
  isGroupStart: boolean;
  isGroupEnd: boolean;
  recalled: boolean;
  mediaSig: string;
  fullMediaUrl: string;
  textSig: string;
  quoteSig: string;
  kbSig: string;
  tickSig: string;
  reactSig: string;
  reactCounts: Map<string, number>;
  popoverOpen: boolean;
  avatarSig: string;
  edited: boolean;
  timeStr: string;
}

interface ReconcilerState {
  convId: string;
  ids: string[];
  snapshots: Map<string, MessageRowSnapshot>;
}

let reconcilerState: ReconcilerState | null = null;
const pendingIdRenames = new Map<string, string>(); // oldId -> newId

export function registerMessageIdRename(oldId: string, newId: string) {
  if (!oldId || !newId || oldId === newId) return;
  pendingIdRenames.set(String(oldId), String(newId));
}

export function resetMessageReconciler() {
  reconcilerState = null;
  pendingIdRenames.clear();
}

const EMPTY_REACT_COUNTS = new Map<string, number>();

function computeRowSnapshot(
  m: ChatMessage,
  dateHeading: string,
  isGroupStart: boolean,
  isGroupEnd: boolean
): MessageRowSnapshot {
  const recalled = isRecalledMessage(m);
  const inlineRows = m.inlineButtons || m.inlineKeyboard || [];
  const reactions = m.reactions || [];
  let reactCounts = EMPTY_REACT_COUNTS;
  let reactSig = "";
  if (reactions.length > 0) {
    reactCounts = new Map<string, number>();
    for (let i = 0; i < reactions.length; i++) {
      const r = reactions[i];
      const canon = canonicalReactionEmoji(r.emoji);
      reactCounts.set(canon, r.count);
      reactSig += `${canon}:${r.count}:${r.isSelf ? 1 : 0};`;
    }
  }
  const kbSig =
    inlineRows.length > 0
      ? inlineRows
          .map((row) =>
            row
              .map(
                (b) =>
                  `${b.text}|${b.type}|${b.style || b.color || ""}|${b.data || ""}|${b.url || ""}|${b.copyText || ""}`
              )
              .join(",")
          )
          .join(";")
      : "";
  const entSig =
    m.entities && m.entities.length > 0
      ? m.entities.map((e) => `${e.type}:${e.offset}:${e.length}:${e.url || ""}`).join(",")
      : "";

  return {
    id: String(m.id),
    cliMsgId: m.cliMsgId || "",
    dateHeading,
    isGroupStart,
    isGroupEnd,
    recalled,
    mediaSig: `${m.mediaType || ""}|${m.mediaUrl || ""}`,
    fullMediaUrl: m.fullMediaUrl || "",
    textSig: `${m.text || ""}\u0000${entSig}`,
    quoteSig: m.replyTo ? `${m.replyTo.id}|${m.replyTo.senderName}|${m.replyTo.text}` : "",
    kbSig,
    tickSig: m.isSelf ? normalizeTickBucket(m.status) : "",
    reactSig,
    reactCounts,
    popoverOpen: state.expandedReactionMsgId === m.id,
    avatarSig: `${m.senderAvatar || ""}|${m.senderName || ""}`,
    edited: Boolean(m.isEdited || m.edited),
    timeStr: formatMsgTime(m.timestamp),
  };
}

function computeGrouping(msgs: ChatMessage[]): {
  dateHeadings: string[];
  isGroupStart: boolean[];
  isGroupEnd: boolean[];
} {
  const len = msgs.length;
  const dateHeadings = new Array<string>(len);
  const isGroupStart = new Array<boolean>(len);
  const isGroupEnd = new Array<boolean>(len);

  for (let i = 0; i < len; i++) {
    dateHeadings[i] = formatDateHeading(msgs[i].timestamp);
  }
  for (let i = 0; i < len; i++) {
    const m = msgs[i];
    const prev = i > 0 ? msgs[i - 1] : null;
    const next = i + 1 < len ? msgs[i + 1] : null;
    const samePrev =
      Boolean(prev) &&
      dateHeadings[i - 1] === dateHeadings[i] &&
      prev!.isSelf === m.isSelf &&
      prev!.senderId === m.senderId &&
      m.timestamp - prev!.timestamp < 4 * 60 * 1000;
    const sameNext =
      Boolean(next) &&
      dateHeadings[i + 1] === dateHeadings[i] &&
      next!.isSelf === m.isSelf &&
      next!.senderId === m.senderId &&
      next!.timestamp - m.timestamp < 4 * 60 * 1000;
    isGroupStart[i] = !samePrev;
    isGroupEnd[i] = !sameNext;
  }
  return { dateHeadings, isGroupStart, isGroupEnd };
}

function createElementFromHtml(html: string): HTMLElement | null {
  const tpl = document.createElement("template");
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild as HTMLElement | null;
}

function syncRowCliMsgId(row: HTMLElement, cliMsgId: string) {
  const els = row.querySelectorAll<HTMLElement>("[data-cli-msg-id]");
  for (let i = 0; i < els.length; i++) {
    els[i].dataset.cliMsgId = cliMsgId;
  }
}

function renameRowIdInPlace(row: HTMLElement, oldId: string, newId: string, newCliMsgId?: string) {
  row.id = `msg-row-${newId}`;
  row.dataset.msgId = newId;
  const ctxBubble = row.querySelector<HTMLElement>("[data-ctx-msg-id]");
  if (ctxBubble) ctxBubble.dataset.ctxMsgId = newId;
  const withMsgId = row.querySelectorAll<HTMLElement>("[data-msg-id]");
  for (let i = 0; i < withMsgId.length; i++) {
    if (withMsgId[i].dataset.msgId === oldId) {
      withMsgId[i].dataset.msgId = newId;
    }
  }
  if (newCliMsgId !== undefined) {
    syncRowCliMsgId(row, newCliMsgId);
  }
}

function syncLoadOlderInPlace(container: HTMLElement, conv: Conversation, msgCount: number) {
  const html = renderLoadOlderWrapHtml(conv, msgCount);
  const existing = container.querySelector<HTMLElement>("#load-older-wrap");
  if (!html) {
    existing?.remove();
    return;
  }
  if (!existing) {
    container.insertAdjacentHTML("afterbegin", html);
    return;
  }
  const btn = existing.querySelector<HTMLButtonElement>(".load-older-btn");
  if (btn) {
    const loading = Boolean(state.loadingOlderByConv[conv.id]);
    btn.disabled = loading;
    const label = loading ? "Đang tải tin nhắn cũ hơn..." : "Tải thêm tin nhắn cũ hơn";
    if (btn.textContent !== label) btn.textContent = label;
  }
}

function cleanupOrphanedDateDividers(container: HTMLElement) {
  const children = Array.from(container.children) as HTMLElement[];
  let prevDivider: HTMLElement | null = null;
  for (let i = 0; i < children.length; i++) {
    const el = children[i];
    if (el.classList.contains("date-divider")) {
      if (prevDivider) prevDivider.remove();
      prevDivider = el;
    } else if (el.classList.contains("msg-group-row")) {
      prevDivider = null;
    }
  }
  if (prevDivider) prevDivider.remove();
}

function patchMessageRowInPlace(
  row: HTMLElement,
  conv: Conversation,
  m: ChatMessage,
  prev: MessageRowSnapshot,
  next: MessageRowSnapshot,
  isGroupLike: boolean,
  allReactions: string[],
  onAnimate: (el: HTMLElement | null, cls: string, ms: number) => void
) {
  const safeMsgId = escapeHtml(m.id);
  const safeCliId = escapeHtml(m.cliMsgId || "");

  // 1. If recalled state changed, replace row content cleanly in-place
  if (prev.recalled !== next.recalled) {
    const fresh = createElementFromHtml(
      renderMessageRow(conv, m, isGroupLike, next.isGroupStart, next.isGroupEnd, allReactions)
    );
    if (fresh) {
      row.replaceWith(fresh);
      const bubble = fresh.querySelector<HTMLElement>(".msg-bubble");
      onAnimate(bubble, "msg-bot-morph", 280);
    }
    return;
  }

  // 2. Grouping classes & avatar/sender name updates
  if (prev.isGroupStart !== next.isGroupStart) {
    row.classList.toggle("group-start", next.isGroupStart);
    if (!m.isSelf && isGroupLike) {
      const senderSlot = row.querySelector<HTMLElement>(".msg-sender-slot");
      if (senderSlot) {
        if (next.isGroupStart && m.senderName) {
          const pal = peerPalette(m.senderId || m.senderName);
          senderSlot.innerHTML = `<div class="msg-sender-name" style="--sender-color:${pal.text}">${escapeHtml(m.senderName)}</div>`;
        } else {
          senderSlot.innerHTML = "";
        }
      }
    }
  }
  if (prev.isGroupEnd !== next.isGroupEnd || prev.avatarSig !== next.avatarSig) {
    row.classList.toggle("group-end", next.isGroupEnd);
    if (!m.isSelf && isGroupLike) {
      const avatarSlot = row.querySelector<HTMLElement>(".msg-avatar-slot");
      if (avatarSlot) {
        avatarSlot.innerHTML = renderAvatarSlotInner(conv, m, next.isGroupEnd);
      }
    }
  }

  if (next.recalled) return;

  if (prev.cliMsgId !== next.cliMsgId) {
    syncRowCliMsgId(row, next.cliMsgId);
  }

  const bubble = row.querySelector<HTMLElement>(".msg-bubble");

  // 3. Media patching (NEVER touch existing loaded img/video if mediaUrl unchanged!)
  const mediaChanged = prev.mediaSig !== next.mediaSig;
  if (mediaChanged) {
    const mediaSlot = row.querySelector<HTMLElement>(".msg-media-slot");
    const { mediaHtml, isSticker } = renderMessageMedia(conv, m);
    if (bubble) bubble.classList.toggle("is-sticker", isSticker);
    if (mediaSlot) {
      mediaSlot.innerHTML = mediaHtml;
      const mediaChild = mediaSlot.firstElementChild as HTMLElement | null;
      if (mediaChild) onAnimate(mediaChild, "media-fade-in", 260);
    }
  } else if (prev.fullMediaUrl !== next.fullMediaUrl && next.fullMediaUrl) {
    const photo = row.querySelector<HTMLElement>(".msg-photo");
    if (photo) photo.dataset.url = next.fullMediaUrl;
  }

  // 4. Quote patching
  if (prev.quoteSig !== next.quoteSig) {
    const quoteSlot = row.querySelector<HTMLElement>(".msg-quote-slot");
    if (quoteSlot) {
      quoteSlot.innerHTML =
        m.replyTo && (m.replyTo.text || m.replyTo.id)
          ? `<div class="msg-quote" data-action="jump-msg" data-msg-id="${escapeHtml(m.replyTo.id)}"><span class="msg-quote-sender">${escapeHtml(m.replyTo.senderName || "Tin nhắn trước")}</span><span class="msg-quote-text">${escapeHtml(m.replyTo.text || "Xem tin nhắn gốc")}</span></div>`
          : "";
    }
  }

  // 5. Text / entities update (e.g. Telegram Bot UpdateEditMessage)
  const textChanged = prev.textSig !== next.textSig || mediaChanged;
  if (textChanged) {
    const { mediaHtml, hidePlaceholder } = renderMessageMedia(conv, m);
    const bodyText = hidePlaceholder
      ? ""
      : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");
    const textSlot = row.querySelector<HTMLElement>(".msg-text-slot");
    if (textSlot) {
      textSlot.innerHTML = bodyText
        ? `<span class="msg-text-body">${renderFormattedMessageText(bodyText, m.entities, conv.platform === "telegram")}</span>`
        : "";
    }
    const replyBtn = row.querySelector<HTMLElement>('.hover-act-btn[data-action="start-reply"]');
    if (replyBtn) {
      replyBtn.dataset.text = (m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120);
    }
    if (prev.textSig !== next.textSig) {
      onAnimate(bubble, "msg-bot-morph", 260);
    }
  }

  // 6. Meta / tick morphing
  const tickChanged = prev.tickSig !== next.tickSig;
  if (tickChanged || prev.edited !== next.edited || prev.timeStr !== next.timeStr) {
    const metaEl = row.querySelector<HTMLElement>(".msg-inline-meta");
    if (metaEl) {
      metaEl.innerHTML = renderMessageMetaInnerHtml(m);
      if (tickChanged) {
        const tickEl = metaEl.querySelector<HTMLElement>(".tick");
        onAnimate(tickEl, "tick-morph", 240);
      }
    }
  }

  // 7. Inline keyboard update (Telegram Bot UpdateEditMessage)
  if (prev.kbSig !== next.kbSig) {
    const kbSlot = row.querySelector<HTMLElement>(".msg-inline-kb-slot");
    const bubbleCol = row.querySelector<HTMLElement>(".msg-bubble-col");
    const inlineRows = m.inlineButtons || m.inlineKeyboard;
    const kbHtml = renderInlineKeyboardHtml(m.id, inlineRows);
    if (kbSlot) {
      kbSlot.innerHTML = kbHtml;
      if (kbHtml) onAnimate(kbSlot, "msg-kb-morph", 240);
    }
    if (bubbleCol) bubbleCol.classList.toggle("has-inline-kb", Boolean(kbHtml));
  }

  // 8. Reactions update + pill bounce
  if (prev.reactSig !== next.reactSig) {
    const reactSlot = row.querySelector<HTMLElement>(".msg-reactions-slot");
    const reactions = m.reactions || [];
    if (reactSlot) {
      reactSlot.innerHTML = renderReactionsInnerHtml(safeMsgId, safeCliId, reactions);
      // Bounce any newly added or count-increased pill in-place
      for (const [canon, nextCount] of next.reactCounts) {
        const oldCount = prev.reactCounts.get(canon) || 0;
        if (nextCount > oldCount) {
          const pill = reactSlot.querySelector<HTMLElement>(
            `.reaction-pill[data-emoji="${CSS.escape(canon)}"]`
          );
          if (pill) onAnimate(pill, "reaction-pop", 260);
        }
      }
    }
    // Sync hover bar self-state so toggling again sends the right `remove` flag
    const selfEmojis = new Set(
      reactions.filter((r) => r.isSelf).map((r) => canonicalReactionEmoji(r.emoji))
    );
    const hoverBtns = row.querySelectorAll<HTMLElement>(".hover-react-btn[data-emoji]");
    for (let i = 0; i < hoverBtns.length; i++) {
      const em = hoverBtns[i].dataset.emoji || "";
      hoverBtns[i].dataset.isSelf = selfEmojis.has(em) ? "1" : "0";
    }
  }

  // 9. Reaction "+" more popover in-place mount/unmount
  if (prev.popoverOpen !== next.popoverOpen || (next.popoverOpen && prev.reactSig !== next.reactSig)) {
    row.classList.toggle("reaction-popover-open", next.popoverOpen);
    const popSlot = row.querySelector<HTMLElement>(".msg-popover-slot");
    if (popSlot) {
      popSlot.innerHTML = next.popoverOpen
        ? renderMoreReactionsPopoverHtml(safeMsgId, safeCliId, m.reactions || [], allReactions)
        : "";
    }
  }
}

export interface ReconcileMessagesResult {
  mode: "full" | "append" | "patch" | "noop";
  appendedIds: string[];
  appendedIncomingCount: number;
  appendedSelf: boolean;
}

export function renderMessagesHtml(conv: Conversation | undefined): string {
  if (!conv) {
    if (!state.initialLoaded || (state.accounts.length > 0 && state.conversations.length > 0)) {
      return "";
    }
    return `<div class="empty-pane"><div class="empty-desc">${
      state.accounts.length === 0
        ? 'Chưa có tài khoản kết nối. Bấm "+ Thêm tài khoản" ở góc trên để quét mã QR Zalo hoặc Telegram.'
        : "Đang đồng bộ danh sách hội thoại..."
    }</div></div>`;
  }

  const msgs = state.messagesByConv[conv.id] || [];
  const isGroupLike = conv.threadType !== "user";
  const allReactions = getAllReactionsForConv(conv);

  if (state.loadingMessages && msgs.length === 0) {
    return `<div class="empty-pane"><div class="empty-desc">Đang tải lịch sử tin nhắn...</div></div>`;
  }
  if (msgs.length === 0) {
    if (conv.isBot && conv.botInfo?.description) {
      return `
        <div class="empty-pane">
          <div class="bot-intro-card">
            <div class="bot-intro-title">Bot này có thể làm gì?</div>
            <div class="bot-intro-desc">${renderFormattedMessageText(conv.botInfo.description, undefined, true)}</div>
          </div>
        </div>
      `;
    }
    return `<div class="empty-pane"><div class="empty-desc">Chưa có tin nhắn cục bộ cho hội thoại này. Nhắn tin bên dưới hoặc chờ tin mới realtime.</div></div>`;
  }

  const loadOlderHtml = renderLoadOlderWrapHtml(conv, msgs.length);
  const { dateHeadings, isGroupStart, isGroupEnd } = computeGrouping(msgs);
  let lastDateLabel = "";
  const rowsHtml = msgs
    .map((m, idx) => {
      const dateHeading = dateHeadings[idx];
      const divider =
        dateHeading !== lastDateLabel
          ? ((lastDateLabel = dateHeading),
            `<div class="date-divider" data-date-label="${escapeHtml(dateHeading)}">${escapeHtml(dateHeading)}</div>`)
          : "";
      return (
        divider +
        renderMessageRow(conv, m, isGroupLike, isGroupStart[idx], isGroupEnd[idx], allReactions)
      );
    })
    .join("");

  return loadOlderHtml + rowsHtml;
}

/**
 * Keyed in-place reconciler for `#messages-scroll`.
 * - Appends new tail messages directly with GPU glide-in (zero innerHTML wipe).
 * - Patches edited bot messages, reactions, read ticks, local->server ID renames,
 *   HD media upgrades, and Zalo recalls directly in-place.
 * - Falls back to full render strictly on conversation switch, empty/loading switch,
 *   older history prepend, or bulk structural reload.
 */
export function reconcileChatMessages(
  container: HTMLElement,
  conv: Conversation | undefined,
  options: {
    forceFull?: boolean;
    onAnimate: (el: HTMLElement | null, cls: string, ms: number) => void;
    enterMsgIds?: string[];
  }
): ReconcileMessagesResult {
  const { forceFull = false, onAnimate, enterMsgIds = [] } = options;

  if (!conv) {
    const emptyStageKey = `empty-stage:${state.initialLoaded ? 1 : 0}:${state.accounts.length === 0 ? 0 : 1}:${state.conversations.length > 0 ? 1 : 0}`;
    if (container.dataset.renderedState !== emptyStageKey) {
      container.innerHTML = renderMessagesHtml(undefined);
      container.dataset.renderedState = emptyStageKey;
      container.dataset.renderedConvId = "";
      reconcilerState = null;
      pendingIdRenames.clear();
      return { mode: "full", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
    }
    return { mode: "noop", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
  }

  const msgs = state.messagesByConv[conv.id] || [];
  if (msgs.length === 0) {
    const emptyKey = state.loadingMessages
      ? `loading:${conv.id}`
      : `empty:${conv.id}:${conv.botInfo?.description || ""}`;
    if (container.dataset.renderedState !== emptyKey) {
      container.innerHTML = renderMessagesHtml(conv);
      container.dataset.renderedState = emptyKey;
      container.dataset.renderedConvId = conv.id;
      reconcilerState = null;
      pendingIdRenames.clear();
      return { mode: "full", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
    }
    return { mode: "noop", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
  }

  const isGroupLike = conv.threadType !== "user";
  const allReactions = getAllReactionsForConv(conv);
  const { dateHeadings, isGroupStart, isGroupEnd } = computeGrouping(msgs);
  const nextSnapshots = new Map<string, MessageRowSnapshot>();
  const nextIds = new Array<string>(msgs.length);
  for (let i = 0; i < msgs.length; i++) {
    const id = String(msgs[i].id);
    nextIds[i] = id;
    nextSnapshots.set(id, computeRowSnapshot(msgs[i], dateHeadings[i], isGroupStart[i], isGroupEnd[i]));
  }

  const canReconcileInPlace =
    !forceFull &&
    reconcilerState !== null &&
    reconcilerState.convId === conv.id &&
    container.dataset.renderedConvId === conv.id &&
    container.dataset.renderedState === "messages";

  if (!canReconcileInPlace) {
    container.innerHTML = renderMessagesHtml(conv);
    container.dataset.renderedConvId = conv.id;
    container.dataset.renderedState = "messages";
    reconcilerState = { convId: conv.id, ids: nextIds, snapshots: nextSnapshots };
    pendingIdRenames.clear();
    return { mode: "full", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
  }

  // Apply any registered optimistic `local_*` -> server `msgId` renames in-place first
  const prevState = reconcilerState!;
  if (pendingIdRenames.size > 0) {
    for (const [oldId, newId] of pendingIdRenames) {
      if (prevState.snapshots.has(oldId) && nextSnapshots.has(newId) && !prevState.snapshots.has(newId)) {
        const nextSnapForRename = nextSnapshots.get(newId)!;
        const row = document.getElementById(`msg-row-${oldId}`);
        if (row) renameRowIdInPlace(row, oldId, newId, nextSnapForRename.cliMsgId);
        const snap = prevState.snapshots.get(oldId)!;
        snap.id = newId;
        snap.cliMsgId = nextSnapForRename.cliMsgId;
        prevState.snapshots.delete(oldId);
        prevState.snapshots.set(newId, snap);
        const idx = prevState.ids.indexOf(oldId);
        if (idx !== -1) prevState.ids[idx] = newId;
      }
    }
    pendingIdRenames.clear();
  }

  // Verify order compatibility of surviving IDs; if bulk reordering occurred, do a clean full render
  const nextPosById = new Map<string, number>();
  for (let i = 0; i < nextIds.length; i++) nextPosById.set(nextIds[i], i);

  let lastMappedPos = -1;
  let survivingCount = 0;
  let removedIds: string[] = [];
  let orderBroken = false;
  for (let i = 0; i < prevState.ids.length; i++) {
    const oldId = prevState.ids[i];
    const nextPos = nextPosById.get(oldId);
    if (nextPos === undefined) {
      removedIds.push(oldId);
    } else {
      if (nextPos < lastMappedPos) {
        orderBroken = true;
        break;
      }
      lastMappedPos = nextPos;
      survivingCount++;
    }
  }

  const addedCount = nextIds.length - survivingCount;
  // Detect prepend / bulk reload (e.g. > 6 insertions or removals, or non-tail prepend)
  const firstSurvivingOldId = prevState.ids.find((id) => nextPosById.has(id));
  const firstSurvivingNewPos = firstSurvivingOldId !== undefined ? nextPosById.get(firstSurvivingOldId)! : 0;
  const isPrependOrBulk =
    orderBroken ||
    survivingCount === 0 ||
    firstSurvivingNewPos > 0 ||
    addedCount > 8 ||
    removedIds.length > 8;

  if (isPrependOrBulk) {
    container.innerHTML = renderMessagesHtml(conv);
    container.dataset.renderedConvId = conv.id;
    container.dataset.renderedState = "messages";
    reconcilerState = { convId: conv.id, ids: nextIds, snapshots: nextSnapshots };
    return { mode: "full", appendedIds: [], appendedIncomingCount: 0, appendedSelf: false };
  }

  syncLoadOlderInPlace(container, conv, msgs.length);

  let didMutate = false;

  // 1. Remove deleted rows cleanly
  if (removedIds.length > 0) {
    for (let i = 0; i < removedIds.length; i++) {
      document.getElementById(`msg-row-${removedIds[i]}`)?.remove();
    }
    cleanupOrphanedDateDividers(container);
    didMutate = true;
  }

  // 2. Patch surviving rows in-place where any sub-part changed
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const id = nextIds[i];
    const prevSnap = prevState.snapshots.get(id);
    if (!prevSnap) continue;
    const nextSnap = nextSnapshots.get(id)!;
    const row = document.getElementById(`msg-row-${id}`);
    if (!row) continue;

    if (
      prevSnap.cliMsgId !== nextSnap.cliMsgId ||
      prevSnap.recalled !== nextSnap.recalled ||
      prevSnap.isGroupStart !== nextSnap.isGroupStart ||
      prevSnap.isGroupEnd !== nextSnap.isGroupEnd ||
      prevSnap.mediaSig !== nextSnap.mediaSig ||
      prevSnap.fullMediaUrl !== nextSnap.fullMediaUrl ||
      prevSnap.quoteSig !== nextSnap.quoteSig ||
      prevSnap.textSig !== nextSnap.textSig ||
      prevSnap.kbSig !== nextSnap.kbSig ||
      prevSnap.tickSig !== nextSnap.tickSig ||
      prevSnap.reactSig !== nextSnap.reactSig ||
      prevSnap.popoverOpen !== nextSnap.popoverOpen ||
      prevSnap.avatarSig !== nextSnap.avatarSig ||
      prevSnap.edited !== nextSnap.edited ||
      prevSnap.timeStr !== nextSnap.timeStr
    ) {
      patchMessageRowInPlace(row, conv, m, prevSnap, nextSnap, isGroupLike, allReactions, onAnimate);
      didMutate = true;
    }
  }

  // 3. Append (or insert) new rows directly without touching existing DOM nodes
  const appendedIds: string[] = [];
  let appendedIncomingCount = 0;
  let appendedSelf = false;
  const enterSet = new Set(enterMsgIds);

  if (addedCount > 0) {
    let prevDateLabel = "";
    const existingDividers = container.querySelectorAll<HTMLElement>(".date-divider");
    if (existingDividers.length > 0) {
      prevDateLabel = existingDividers[existingDividers.length - 1].dataset.dateLabel || "";
    } else if (prevState.ids.length > 0) {
      const lastPrevSnap = prevState.snapshots.get(prevState.ids[prevState.ids.length - 1]);
      prevDateLabel = lastPrevSnap?.dateHeading || "";
    }

    for (let i = 0; i < msgs.length; i++) {
      const id = nextIds[i];
      if (prevState.snapshots.has(id)) continue;
      const m = msgs[i];
      const nextSnap = nextSnapshots.get(id)!;

      // Find next surviving DOM row if inserting before tail
      let anchorEl: HTMLElement | null = null;
      for (let j = i + 1; j < msgs.length; j++) {
        const candidate = document.getElementById(`msg-row-${nextIds[j]}`);
        if (candidate) {
          anchorEl = candidate;
          break;
        }
      }

      if (!anchorEl && nextSnap.dateHeading !== prevDateLabel) {
        const divEl = createElementFromHtml(
          `<div class="date-divider" data-date-label="${escapeHtml(nextSnap.dateHeading)}">${escapeHtml(nextSnap.dateHeading)}</div>`
        );
        if (divEl) container.appendChild(divEl);
        prevDateLabel = nextSnap.dateHeading;
      }

      const rowEl = createElementFromHtml(
        renderMessageRow(conv, m, isGroupLike, isGroupStart[i], isGroupEnd[i], allReactions)
      );
      if (rowEl) {
        if (anchorEl) container.insertBefore(rowEl, anchorEl);
        else container.appendChild(rowEl);

        if (enterSet.has(id) || !anchorEl) {
          onAnimate(rowEl, "msg-enter", 180);
        }
        appendedIds.push(id);
        if (m.isSelf) appendedSelf = true;
        else appendedIncomingCount++;
        didMutate = true;
      }
    }
  }

  reconcilerState = { convId: conv.id, ids: nextIds, snapshots: nextSnapshots };

  if (appendedIds.length > 0) {
    return { mode: "append", appendedIds, appendedIncomingCount, appendedSelf };
  }
  return {
    mode: didMutate ? "patch" : "noop",
    appendedIds: [],
    appendedIncomingCount: 0,
    appendedSelf: false,
  };
}

/**
 * Patches a single message row's reaction pills and/or expanded reaction popover in O(1)
 * without scanning or re-snapshotting the rest of the conversation list in DOM.
 */
export function patchSingleMessageReactionInPlace(
  conv: Conversation,
  msgId: string,
  onAnimate: (el: HTMLElement | null, cls: string, durationMs: number) => void
): boolean {
  if (!reconcilerState || reconcilerState.convId !== conv.id) return false;
  const row = document.getElementById(`msg-row-${msgId}`);
  if (!row) return false;
  const msgs = state.messagesByConv[conv.id] || [];
  const msg = msgs.find((x) => x.id === msgId);
  const prevSnap = reconcilerState.snapshots.get(msgId);
  if (!msg || !prevSnap) return false;

  // Close any other currently open popover in O(1) snapshot scan or DOM query
  const prevPopRow = document.querySelector<HTMLElement>(".msg-group-row.reaction-popover-open");
  if (prevPopRow && prevPopRow !== row) {
    const prevId = prevPopRow.dataset.msgId;
    prevPopRow.classList.remove("reaction-popover-open");
    const prevSlot = prevPopRow.querySelector<HTMLElement>(".msg-popover-slot");
    if (prevSlot) prevSlot.innerHTML = "";
    if (prevId) {
      const ps = reconcilerState.snapshots.get(prevId);
      if (ps) ps.popoverOpen = false;
    }
  }

  const nextSnap = computeRowSnapshot(
    msg,
    prevSnap.dateHeading,
    prevSnap.isGroupStart,
    prevSnap.isGroupEnd
  );
  const allReactions = getAllReactionsForConv(conv);
  const isGroupLike = conv.threadType !== "user";
  patchMessageRowInPlace(row, conv, msg, prevSnap, nextSnap, isGroupLike, allReactions, onAnimate);
  reconcilerState.snapshots.set(msgId, nextSnap);
  return true;
}

/* ==================== TYPING DOCK, BOT POPOVERS & COMPOSER ==================== */

export function renderTypingDockHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const text = formatTypingText(state.typingByConv[conv.id], conv.threadType !== "user");
  if (!text) return "";
  return `
    <div class="typing-dock-pill">
      <span class="typing-dots"><i></i><i></i><i></i></span>
      <span>${escapeHtml(text)}</span>
    </div>
  `;
}

function renderBotMenuPopoverHtml(conv: Conversation): string {
  const botCmds = conv.botInfo?.commands || [];
  if (!state.botMenuOpen || (botCmds.length === 0 && !conv.isBot)) return "";

  const itemsHtml =
    botCmds.length > 0
      ? botCmds
          .map((c) => {
            const cmd = escapeHtml(c.command.replace(/^\/+/, ""));
            return `
              <button class="bot-cmd-item" data-action="run-bot-command" data-cmd="/${cmd}">
                <span class="bot-cmd-name">/${cmd}</span>
                <span class="bot-cmd-desc">${escapeHtml(c.description || "Gửi lệnh")}</span>
              </button>
            `;
          })
          .join("")
      : `
          <button class="bot-cmd-item" data-action="run-bot-command" data-cmd="/start">
            <span class="bot-cmd-name">/start</span>
            <span class="bot-cmd-desc">Khởi động lại bot</span>
          </button>
        `;

  return `
    <div class="bot-cmd-popover" id="bot-cmd-popover">
      <div class="bot-cmd-head">
        <span>Lệnh Bot (${botCmds.length || 1})</span>
        ${conv.username ? `<span class="bot-cmd-handle">@${escapeHtml(conv.username)}</span>` : ""}
      </div>
      <div class="bot-cmd-list">${itemsHtml}</div>
    </div>
  `;
}

function renderQuickReplyPopoverHtml(): string {
  if (!state.quickReplyOpen) return "";

  const f = state.quickReplyFilter.trim().toLowerCase();
  const qrFiltered = f
    ? state.quickReplies.filter(
        (q) =>
          q.shortcut.toLowerCase().includes(f) ||
          q.title.toLowerCase().includes(f) ||
          q.text.toLowerCase().includes(f)
      )
    : state.quickReplies;

  const bodyHtml = state.quickReplyAdding
    ? `
      <div class="qr-add-form">
        <input id="qr-shortcut-input" class="field-input qr-shortcut-input" placeholder="Phím tắt (VD: stk, gia, bh)" />
        <textarea id="qr-text-input" class="field-textarea qr-text-input" placeholder="Nội dung tin nhắn mẫu..."></textarea>
        <button class="btn-primary accent-telegram qr-save-btn" data-action="save-quick-reply">Lưu mẫu tin nhắn nhanh</button>
      </div>
    `
    : `
      <div class="qr-search-wrap">
        <input id="qr-filter-input" class="media-search-input" type="text" placeholder="Lọc nhanh theo từ khóa hoặc /phím tắt..." value="${escapeHtml(state.quickReplyFilter)}" />
      </div>
      <div class="bot-cmd-list">
        ${
          qrFiltered.length > 0
            ? qrFiltered
                .map((q) => {
                  const qrId = escapeHtml(q.id);
                  return `
                    <div class="qr-item-row">
                      <button class="qr-item-main" data-action="use-quick-reply" data-qr-id="${qrId}">
                        <div class="qr-item-head">
                          <span class="bot-cmd-name">${q.shortcut ? `/${escapeHtml(q.shortcut)}` : escapeHtml(q.title)}</span>
                          ${q.source === "zalo" ? `<span class="account-tag">Zalo</span>` : ""}
                        </div>
                        <span class="bot-cmd-desc">${escapeHtml(q.text)}</span>
                      </button>
                      <button class="icon-btn" title="Xóa mẫu" data-action="delete-quick-reply" data-qr-id="${qrId}">${ICONS.trash}</button>
                    </div>
                  `;
                })
                .join("")
            : `<div class="drawer-empty">Chưa có mẫu tin nhắn nhanh nào. Bấm "+ Thêm mẫu" để tạo.</div>`
        }
      </div>
    `;

  return `
    <div class="quick-reply-popover" id="quick-reply-popover">
      <div class="bot-cmd-head">
        <span>Tin nhắn nhanh (${state.quickReplies.length})</span>
        <button class="link-btn" data-action="toggle-add-quick-reply">${state.quickReplyAdding ? "Đóng form" : "+ Thêm mẫu"}</button>
      </div>
      ${bodyHtml}
    </div>
  `;
}

function renderReplyKeyboardHtml(rows: KeyboardButtonItem[][]): string {
  return `
    <div class="reply-kb" id="reply-kb">
      ${rows
        .map(
          (row, rIdx) => `
            <div class="reply-kb-row" style="--kb-cols:${row.length}">
              ${row
                .map((btn, cIdx) => {
                  const normStyle = normalizeBtnStyle(btn);
                  const styleCls = normStyle ? ` style-${normStyle}` : "";
                  const icon =
                    btn.type === "simpleWebView" || btn.type === "webApp"
                      ? `<span class="reply-kb-icon">${ICONS.webApp}</span>`
                      : "";
                  return `<button class="reply-kb-btn${styleCls}" data-action="click-reply-kb" data-row="${rIdx}" data-col="${cIdx}" title="${escapeHtml(btn.text)}"><span>${escapeHtml(btn.text)}</span>${icon}</button>`;
                })
                .join("")}
            </div>
          `
        )
        .join("")}
    </div>
  `;
}

export function renderComposerHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const draft = state.draftByConv[conv.id] || "";
  const reply = state.replyByConv[conv.id] || null;
  const editingMsg = state.editingMsgByConv[conv.id] || null;
  const attachment = state.attachmentByConv[conv.id] || null;
  const isOffline = !acc || acc.status !== "online";
  const msgs = state.messagesByConv[conv.id] || [];

  if (conv.canSend === false) {
    return `
      <div class="notice-box readonly-channel-notice">
        ${ICONS.megaphone}
        <span>Kênh thông báo chỉ đọc trên Telegram — tài khoản của bạn không có quyền đăng bài vào kênh này.</span>
      </div>
    `;
  }

  const botCmds = conv.botInfo?.commands || [];
  const webAppMenu =
    conv.botInfo?.menuButton?.type === "webApp" && conv.botInfo.menuButton.url
      ? conv.botInfo.menuButton
      : null;
  const replyKb = conv.platform === "telegram" ? getActiveReplyKeyboard(conv.id) : null;
  const replyKbVisible = Boolean(replyKb && !state.replyKeyboardCollapsedByConv[conv.id]);

  const startBarHtml =
    conv.isBot && msgs.length === 0 && !state.loadingMessages
      ? `
        <div class="bot-start-bar">
          <button class="btn-primary accent-telegram" data-action="start-bot">
            <span>Bắt đầu (/start)</span>
          </button>
        </div>
      `
      : "";

  const placeholderText = editingMsg
    ? "Nhập nội dung mới để lưu chỉnh sửa (Enter)..."
    : state.uploadingFile
      ? "Đang chuẩn bị tệp đính kèm..."
      : replyKb?.placeholder || `Nhắn tin tới ${conv.title}...`;

  const stickerTitle =
    conv.platform === "zalo" ? "Nhãn dán Zalo (Sticker)" : "Kho nhãn dán Telegram (Sticker)";

  return `
    ${renderBotMenuPopoverHtml(conv)}
    ${renderQuickReplyPopoverHtml()}
    ${
      isOffline && acc
        ? `
          <div class="composer-offline-bar">
            <span>Tài khoản ${escapeHtml(acc.label)} đang ngoại tuyến</span>
            <button class="link-btn" data-action="sync-or-reconnect" data-account-id="${escapeHtml(acc.id)}">Kết nối lại</button>
          </div>
        `
        : ""
    }
    ${startBarHtml}
    ${
      editingMsg
        ? `
          <div class="reply-strip edit-strip">
            <div class="reply-strip-info">
              <div class="reply-strip-label">Đang chỉnh sửa tin nhắn</div>
              <div class="reply-strip-text">${escapeHtml(editingMsg.text)}</div>
            </div>
            <button class="icon-btn" title="Hủy chỉnh sửa (Esc)" data-action="cancel-edit-msg">${ICONS.close}</button>
          </div>
        `
        : ""
    }
    ${
      reply
        ? `
          <div class="reply-strip">
            <div class="reply-strip-info">
              <div class="reply-strip-label">Đang trả lời ${escapeHtml(reply.senderName || "tin nhắn")}</div>
              <div class="reply-strip-text">${escapeHtml(reply.text || "")}</div>
            </div>
            <button class="icon-btn" title="Hủy trả lời" data-action="cancel-reply">${ICONS.close}</button>
          </div>
        `
        : ""
    }
    ${
      attachment
        ? `
          <div class="attachment-strip">
            ${
              attachment.isImage
                ? `<img class="attachment-thumb" src="${escapeHtml(attachment.previewUrl)}" alt="" />`
                : `<span class="icon-btn">${ICONS.file}</span>`
            }
            <div class="reply-strip-info">
              <div class="reply-strip-label">${attachment.isImage ? "Ảnh đính kèm" : "Tệp đính kèm"}</div>
              <div class="reply-strip-text">${escapeHtml(attachment.filename)}</div>
            </div>
            <button class="icon-btn" title="Gỡ đính kèm" data-action="clear-attachment">${ICONS.close}</button>
          </div>
        `
        : ""
    }
    <input id="composer-file-input" type="file" hidden />
    <div class="composer-bar" data-platform="${conv.platform}">
      ${
        webAppMenu
          ? `<button class="bot-webapp-btn" title="Mở ứng dụng bot" data-action="open-bot-webapp" data-url="${escapeHtml(webAppMenu.url)}">${ICONS.webApp}<span>${escapeHtml(webAppMenu.text || "Ứng dụng")}</span></button>`
          : ""
      }
      ${
        conv.isBot || botCmds.length > 0
          ? `<button class="bot-menu-btn ${state.botMenuOpen ? "active" : ""}" title="Menu lệnh bot (/)" data-action="toggle-bot-menu">${ICONS.botMenu}<span>Menu</span></button>`
          : ""
      }
      <button
        class="composer-tool-btn"
        title="Đính kèm ảnh hoặc tệp (hoặc kéo thả / dán Ctrl+V)"
        data-action="pick-file"
        ${state.uploadingFile || state.sendingMessage ? "disabled" : ""}
      >
        ${ICONS.paperclip}
      </button>
      <button
        class="composer-tool-btn ${state.quickReplyOpen ? "active" : ""}"
        title="Tin nhắn nhanh / Mẫu trả lời sẵn"
        data-action="toggle-quick-reply"
      >
        ${ICONS.zap}
      </button>
      <textarea
        id="composer-input"
        class="composer-textarea"
        rows="1"
        placeholder="${escapeHtml(placeholderText)}"
        ${state.sendingMessage ? "disabled" : ""}
      >${escapeHtml(draft)}</textarea>
      ${
        replyKb
          ? `<button class="composer-tool-btn ${replyKbVisible ? "active" : ""}" id="btn-toggle-reply-kb" title="${replyKbVisible ? "Ẩn bàn phím bot" : "Hiện bàn phím bot"}" data-action="toggle-reply-kb">${ICONS.keyboard}</button>`
          : ""
      }
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "emoji" ? "active" : ""}"
        title="Biểu tượng cảm xúc (Emoji)"
        data-action="open-drawer"
        data-tab="emoji"
      >
        ${ICONS.smile}
      </button>
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "sticker" ? "active" : ""}"
        title="${stickerTitle}"
        data-action="open-drawer"
        data-tab="sticker"
      >
        ${ICONS.sticker}
      </button>
      ${
        conv.platform === "telegram"
          ? `
            <button
              class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "gif" ? "active" : ""}"
              title="Kho GIF Telegram"
              data-action="open-drawer"
              data-tab="gif"
            >
              ${ICONS.gif}
            </button>
          `
          : ""
      }
      <button
        class="btn-send-circle ${conv.platform}"
        id="btn-send-msg"
        title="Gửi tin nhắn (Enter)"
        data-action="send-msg"
        ${state.sendingMessage || (!draft.trim() && !attachment) ? "disabled" : ""}
      >
        ${ICONS.send}
      </button>
    </div>
    ${
      replyKb
        ? `<div class="reply-kb-shell${replyKbVisible ? " is-open" : ""}" id="reply-kb-shell"><div class="reply-kb-inner">${renderReplyKeyboardHtml(replyKb.rows)}</div></div>`
        : ""
    }
  `;
}
