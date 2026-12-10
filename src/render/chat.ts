import {
  FALLBACK_TELEGRAM_REACTIONS,
  QUICK_REACTIONS,
  canonicalReactionEmoji,
  displayReactionEmoji,
  peerPalette,
} from "../emoji";
import { ICONS } from "../icons";
import { accountById, formatTypingText, getLibraryForAccount, state } from "../state";
import type { ChatMessage, Conversation, InlineButtonItem, KeyboardButtonItem } from "../types";
import {
  escapeHtml,
  formatDateHeading,
  formatMembers,
  isAudioUrl,
  isImageMedia,
  isVideoUrl,
  renderFormattedMessageText,
} from "../utils";
import { renderAvatarHtml } from "./avatar";

const MSG_TIME_FMT = new Intl.DateTimeFormat("vi-VN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const ZALO_REACTIONS = ["❤", "👍", "🤣", "😮", "😢", "😠", "🔥", "😘", "👌", "🥰"];

function renderMessageTicks(status: string): string {
  if (status === "seen") return `<span class="tick seen" title="Đã xem">${ICONS.doubleCheck}</span>`;
  if (status === "delivered") return `<span class="tick" title="Đã nhận">${ICONS.doubleCheck}</span>`;
  return `<span class="tick" title="Đang gửi">${ICONS.check}</span>`;
}

function getAllReactionsForConv(conv: Conversation): string[] {
  if (conv.platform === "telegram") {
    const lib = getLibraryForAccount(conv.accountId);
    if (lib && lib.availableReactions.length > 0) {
      const free = lib.availableReactions.filter((r) => !r.isPremium).map((r) => r.emoji);
      if (free.length > 0) return free;
    }
    return FALLBACK_TELEGRAM_REACTIONS;
  }
  return ZALO_REACTIONS;
}

export function getActiveReplyKeyboard(convId: string): {
  rows: KeyboardButtonItem[][];
  placeholder: string;
  singleUse: boolean;
  sourceMsgId: string;
} | null {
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
  if (conv?.activeReplyKeyboard && Array.isArray(conv.activeReplyKeyboard.rows) && conv.activeReplyKeyboard.rows.length > 0) {
    return conv.activeReplyKeyboard;
  }
  return null;
}

function renderInlineButtonCornerIcon(btn: InlineButtonItem): string {
  switch (btn.type) {
    case "url":
    case "urlAuth":
      return `<span class="inline-kb-corner">${ICONS.externalArrow}</span>`;
    case "webView":
    case "simpleWebView":
      return `<span class="inline-kb-corner">${ICONS.webApp}</span>`;
    case "copy":
      return `<span class="inline-kb-corner">${ICONS.copy}</span>`;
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
            const styleCls = btn.style ? ` style-${escapeHtml(btn.style)}` : "";
            const disabledAttr = btn.type === "disabled" ? " disabled" : "";
            return `<button class="inline-kb-btn${styleCls}${isLoading ? " loading" : ""}" data-action="click-inline-btn" data-msg-id="${safeMsgId}" data-row="${rIdx}" data-col="${cIdx}" title="${escapeHtml(btn.url || btn.copyText || btn.text)}"${disabledAttr}><span class="inline-kb-text">${escapeHtml(btn.text)}</span>${renderInlineButtonCornerIcon(btn)}</button>`;
          })
          .join("")}</div>`
    )
    .join("")}</div>`;
}

export function syncComposerControls(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(120, Math.max(34, textarea.scrollHeight))}px`;
  const convId = state.selectedConvId;
  const hasAtt = Boolean(convId && state.attachmentByConv[convId]);
  const sendBtn = document.getElementById("btn-send-msg") as HTMLButtonElement | null;
  if (sendBtn) {
    sendBtn.disabled = state.sendingMessage || (!textarea.value.trim() && !hasAtt);
  }
}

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
          <div class="pinned-bar-text">
            <div class="pinned-bar-label">Tin nhắn đã ghim${pinned.length > 1 ? ` #${idx + 1}/${pinned.length}` : ""}</div>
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
    : `<button class="btn-secondary" data-action="edit-tags">${ICONS.tag}<span>Gắn thẻ</span></button>`;

  const subStatusHtml = typingText
    ? `<span class="typing-status-inline" id="chat-header-typing"><span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`
    : conv.isBot
      ? `<span id="chat-header-typing">bot${conv.username ? ` · @${escapeHtml(conv.username)}` : ""}</span>`
      : conv.isOnline
        ? `<span class="online-text" id="chat-header-typing">Đang hoạt động</span>`
        : conv.membersCount && conv.membersCount > 0
          ? `<span id="chat-header-typing">${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}</span>`
          : `<span id="chat-header-typing">${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>`;

  return `
    <div class="chat-header-main">
      <div class="chat-header-left">
        ${renderAvatarHtml(conv.title, conv.avatar, conv.platform, { size: "md", seed: conv.peerId, isOnline: Boolean(conv.isOnline) })}
        <div class="chat-header-meta">
          <div class="chat-header-title-row">
            <span class="chat-header-title">${escapeHtml(conv.title)}</span>
            ${conv.isBot ? `<span class="bot-tag">BOT</span>` : ""}
            ${conv.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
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

function renderMessageMedia(conv: Conversation, m: ChatMessage): { mediaHtml: string; isSticker: boolean; hidePlaceholder: boolean } {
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
  const timeStr = MSG_TIME_FMT.format(m.timestamp);

  const showSenderName = !m.isSelf && isGroupLike && isGroupStart && Boolean(m.senderName);
  const senderPal = showSenderName ? peerPalette(m.senderId || m.senderName) : null;
  const avatarSlot =
    !m.isSelf && isGroupLike
      ? `<div class="msg-avatar-slot">${
          isGroupEnd
            ? renderAvatarHtml(m.senderName || conv.title, m.senderAvatar || "", null, {
                size: "sm",
                seed: m.senderId || m.senderName,
                showBadge: false,
              })
            : ""
        }</div>`
      : "";

  const quoteHtml =
    m.replyTo && (m.replyTo.text || m.replyTo.id)
      ? `<div class="msg-quote" data-action="jump-msg" data-msg-id="${escapeHtml(m.replyTo.id)}"><span class="msg-quote-sender">${escapeHtml(m.replyTo.senderName || "Tin nhắn trước")}</span><span class="msg-quote-text">${escapeHtml(m.replyTo.text || "Xem tin nhắn gốc")}</span></div>`
      : "";

  const { mediaHtml, isSticker, hidePlaceholder } = renderMessageMedia(conv, m);
  const bodyText = hidePlaceholder
    ? ""
    : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");

  const reactions = m.reactions || [];
  const reactionsHtml =
    reactions.length > 0
      ? `<div class="msg-reactions">${reactions
          .map(
            (r) =>
              `<button class="reaction-pill ${r.isSelf ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${escapeHtml(canonicalReactionEmoji(r.emoji))}" data-is-self="${r.isSelf ? "1" : "0"}"><span>${escapeHtml(displayReactionEmoji(r.emoji))}</span><span>${r.count}</span></button>`
          )
          .join("")}</div>`
      : "";

  const selfEmojis = new Set(
    reactions.filter((r) => r.isSelf).map((r) => canonicalReactionEmoji(r.emoji))
  );
  const moreOpen = state.expandedReactionMsgId === m.id;
  const morePopover = moreOpen
    ? `<div class="reaction-more-popover" id="reaction-more-popover">${allReactions
        .map((em) => {
          const canon = canonicalReactionEmoji(em);
          const active = selfEmojis.has(canon);
          return `<button class="reaction-more-cell ${active ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${escapeHtml(canon)}" data-is-self="${active ? "1" : "0"}">${displayReactionEmoji(em)}</button>`;
        })
        .join("")}</div>`
    : "";

  const replyPreviewText = escapeHtml((m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120));
  const replySender = escapeHtml(m.isSelf ? "Bạn" : m.senderName || conv.title);
  const quickReactionBtns = QUICK_REACTIONS.map((em) => {
    const canon = canonicalReactionEmoji(em);
    return `<button class="hover-react-btn" title="Thả ${em}" data-action="toggle-reaction" data-msg-id="${safeMsgId}" data-cli-msg-id="${safeCliId}" data-emoji="${escapeHtml(canon)}" data-is-self="${selfEmojis.has(canon) ? "1" : "0"}">${em}</button>`;
  }).join("");

  const hoverBar = `<div class="msg-hover-bar">${quickReactionBtns}<button class="hover-act-btn" title="Tất cả cảm xúc" data-action="toggle-more-reactions" data-msg-id="${safeMsgId}">${ICONS.plus}</button><span class="hover-bar-sep"></span><button class="hover-act-btn" title="Trả lời" data-action="start-reply" data-msg-id="${safeMsgId}" data-sender="${replySender}" data-text="${replyPreviewText}">${ICONS.reply}</button><button class="hover-act-btn" title="Chuyển tiếp" data-action="open-forward" data-conv-id="${safeConvId}" data-msg-id="${safeMsgId}">${ICONS.forward}</button><button class="hover-act-btn" title="Thao tác khác (chuột phải)" data-action="open-msg-menu" data-conv-id="${safeConvId}" data-msg-id="${safeMsgId}">${ICONS.moreDots}</button></div>`;

  const inlineKbHtml = renderInlineKeyboardHtml(m.id, m.inlineButtons);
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

  const senderNameHtml =
    showSenderName && senderPal
      ? `<div class="msg-sender-name" style="--sender-color:${senderPal.text}">${escapeHtml(m.senderName)}</div>`
      : "";
  const textBodyHtml = bodyText
    ? `<span class="msg-text-body">${renderFormattedMessageText(bodyText, m.entities, conv.platform === "telegram")}</span>`
    : "";
  const metaHtml = `<span class="msg-inline-meta">${m.isEdited ? `<span class="msg-edited-tag">đã sửa</span>` : ""}<span>${timeStr}</span>${m.isSelf ? renderMessageTicks(m.status) : ""}</span>`;

  return `<div id="msg-row-${safeMsgId}" class="${rowClasses}">${avatarSlot}<div class="msg-bubble-col${inlineKbHtml ? " has-inline-kb" : ""}">${morePopover}${hoverBar}<div class="msg-bubble${isSticker ? " is-sticker" : ""}" data-ctx-msg-id="${safeMsgId}" data-ctx-conv-id="${safeConvId}">${senderNameHtml}${quoteHtml}${mediaHtml}${textBodyHtml}${metaHtml}${reactionsHtml}</div>${inlineKbHtml}</div></div>`;
}

export function renderMessagesHtml(conv: Conversation | undefined): string {
  if (!conv) {
    return `
      <div class="empty-chat-stage">
        <div class="empty-chat-emblem">ZT</div>
        <div class="empty-chat-title">Không gian hội thoại hợp nhất</div>
        <div class="empty-chat-sub">Chọn một cuộc trò chuyện bên trái để nhắn tin trực tiếp trên Zalo và Telegram.</div>
        <div class="empty-chat-hints">
          <span class="empty-hint-chip"><kbd>Ctrl+K</kbd> Tìm nhanh</span>
          <span class="empty-hint-chip"><kbd>Ctrl+F</kbd> Tìm trong chat</span>
          <span class="empty-hint-chip"><kbd>Ctrl+\\</kbd> Tập trung</span>
        </div>
      </div>
    `;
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

  const loadOlderHtml =
    conv.platform === "telegram" && msgs.length >= 25 && state.hasMoreOlderByConv[conv.id] !== false
      ? `
        <div class="load-older-wrap">
          <button class="load-older-btn" data-action="load-older-history" ${state.loadingOlderByConv[conv.id] ? "disabled" : ""}>
            ${state.loadingOlderByConv[conv.id] ? "Đang tải tin nhắn cũ hơn..." : "Tải thêm tin nhắn cũ hơn"}
          </button>
        </div>
      `
      : "";

  let lastDateLabel = "";
  const rowsHtml = msgs
    .map((m, idx) => {
      const prev = idx > 0 ? msgs[idx - 1] : null;
      const next = idx + 1 < msgs.length ? msgs[idx + 1] : null;

      const dateHeading = formatDateHeading(m.timestamp);
      const isNewDay = dateHeading !== lastDateLabel;
      const divider = isNewDay
        ? ((lastDateLabel = dateHeading), `<div class="date-divider">${escapeHtml(dateHeading)}</div>`)
        : "";

      const samePrev =
        !isNewDay &&
        Boolean(prev) &&
        prev!.isSelf === m.isSelf &&
        prev!.senderId === m.senderId &&
        m.timestamp - prev!.timestamp < 4 * 60 * 1000;

      const nextDateHeading = next ? formatDateHeading(next.timestamp) : "";
      const sameNext =
        Boolean(next) &&
        nextDateHeading === dateHeading &&
        next!.isSelf === m.isSelf &&
        next!.senderId === m.senderId &&
        next!.timestamp - m.timestamp < 4 * 60 * 1000;

      return (
        divider +
        renderMessageRow(conv, m, isGroupLike, !samePrev, !sameNext, allReactions)
      );
    })
    .join("");

  return loadOlderHtml + rowsHtml;
}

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
                  const styleCls = btn.style ? ` style-${escapeHtml(btn.style)}` : "";
                  const icon = btn.type === "simpleWebView" ? `<span class="reply-kb-icon">${ICONS.webApp}</span>` : "";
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
          ? `<button class="composer-tool-btn ${replyKbVisible ? "active" : ""}" title="${replyKbVisible ? "Ẩn bàn phím bot" : "Hiện bàn phím bot"}" data-action="toggle-reply-kb">${ICONS.keyboard}</button>`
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
        title="Kho nhãn dán Telegram (Sticker)"
        data-action="open-drawer"
        data-tab="sticker"
      >
        ${ICONS.sticker}
      </button>
      <button
        class="composer-tool-btn ${state.mediaDrawerOpen && state.mediaDrawerTab === "gif" ? "active" : ""}"
        title="Kho GIF Telegram"
        data-action="open-drawer"
        data-tab="gif"
      >
        ${ICONS.gif}
      </button>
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
    ${replyKbVisible && replyKb ? renderReplyKeyboardHtml(replyKb.rows) : ""}
  `;
}
