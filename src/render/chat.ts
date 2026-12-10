import {
  FALLBACK_TELEGRAM_REACTIONS,
  QUICK_REACTIONS,
  canonicalReactionEmoji,
  displayReactionEmoji,
  peerPalette,
} from "../emoji";
import { ICONS } from "../icons";
import { accountById, getLibraryForAccount, state } from "../state";
import type { Conversation } from "../types";
import {
  escapeHtml,
  formatDateHeading,
  formatMembers,
  isAudioUrl,
  isImageMedia,
  isVideoUrl,
  linkifyMessageText,
} from "../utils";
import { renderAvatar } from "./avatar";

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
  return ["❤", "👍", "🤣", "😮", "😢", "😠", "🔥", "😘", "👌", "🥰"];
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

export function renderChatHeaderHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const typing = state.typingByConv[conv.id];
  const tagEditorHtml = state.editingTags
    ? `
      <input
        id="tag-input"
        class="field-input"
        style="width: 185px; height: 30px; font-size: 12px;"
        placeholder="VD: VIP, Cần xử lý"
        value="${escapeHtml(state.tagDraft)}"
      />
      <button class="btn-secondary" data-action="save-tags">Lưu thẻ</button>
      <button class="btn-secondary" data-action="cancel-tags">Hủy</button>
    `
    : `<button class="btn-secondary" data-action="edit-tags">${ICONS.tag}<span>Gắn thẻ</span></button>`;

  const subStatusHtml = typing
    ? `<span class="online-text">${typing.senderName ? `${escapeHtml(typing.senderName)} đang nhập...` : "Đang nhập..."}</span>`
    : conv.isOnline
      ? `<span class="online-text">Đang hoạt động</span>`
      : conv.membersCount && conv.membersCount > 0
        ? `<span>${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}</span>`
        : `<span>${conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân"}</span>`;

  return `
    <div class="chat-header-left">
      ${renderAvatar(conv.title, conv.avatar, conv.platform, { size: "md", seed: conv.peerId, isOnline: Boolean(conv.isOnline) })}
      <div style="min-width:0">
        <div class="chat-header-title-row">
          <span class="chat-header-title">${escapeHtml(conv.title)}</span>
          ${conv.isVerified ? `<span class="verified-badge" title="Đã xác minh">${ICONS.verified}</span>` : ""}
          ${conv.isMuted ? `<span class="conv-muted-icon" title="Đã tắt thông báo">${ICONS.muted}</span>` : ""}
        </div>
        <div class="chat-header-sub">
          ${subStatusHtml}
          <span>·</span>
          <span>${conv.platform === "zalo" ? "Zalo" : "Telegram"} (${escapeHtml(acc?.label || conv.accountId)})</span>
          ${(conv.tags || []).map((t) => `<span class="user-tag">${escapeHtml(t)}</span>`).join("")}
        </div>
      </div>
    </div>
    <div class="chat-header-actions">
      ${tagEditorHtml}
      <button class="icon-btn" data-action="refresh-messages" title="Tải lại tin nhắn">${ICONS.refresh}</button>
    </div>
  `;
}

export function renderMessagesHtml(conv: Conversation | undefined): string {
  if (!conv) {
    return `
      <div class="empty-pane">
        <div class="empty-card">
          <div class="empty-title">Quản lý chat hợp nhất Zalo &amp; Telegram</div>
          <div class="empty-desc">
            Chọn một cuộc trò chuyện ở cột bên trái để bắt đầu nhắn tin, gửi ảnh, nhãn dán, GIF động, thả cảm xúc và trả lời trực tiếp trên cả Zalo lẫn Telegram.
          </div>
          <div class="empty-actions">
            <button class="btn-primary accent-zalo" data-action="open-add" data-platform="zalo">${ICONS.plus}<span>Thêm Zalo (QR)</span></button>
            <button class="btn-primary accent-telegram" data-action="open-add" data-platform="telegram">${ICONS.plus}<span>Thêm Telegram (QR)</span></button>
          </div>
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
    return `<div class="empty-pane"><div class="empty-desc">Chưa có tin nhắn cục bộ cho hội thoại này. Nhắn tin bên dưới hoặc chờ tin mới realtime.</div></div>`;
  }

  let lastDateLabel = "";
  return msgs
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
        prev &&
        prev.isSelf === m.isSelf &&
        prev.senderId === m.senderId &&
        m.timestamp - prev.timestamp < 4 * 60 * 1000;

      const nextDateHeading = next ? formatDateHeading(next.timestamp) : "";
      const sameNext =
        next &&
        nextDateHeading === dateHeading &&
        next.isSelf === m.isSelf &&
        next.senderId === m.senderId &&
        next.timestamp - m.timestamp < 4 * 60 * 1000;

      const isGroupStart = !samePrev;
      const isGroupEnd = !sameNext;

      const timeStr = new Date(m.timestamp).toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });

      const showSenderName = !m.isSelf && isGroupLike && isGroupStart && m.senderName;
      const senderPal = peerPalette(m.senderId || m.senderName);
      const avatarSlot =
        !m.isSelf && isGroupLike
          ? `<div class="msg-avatar-slot">${
              isGroupEnd
                ? renderAvatar(m.senderName || conv.title, m.senderAvatar || "", null, {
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
        mediaHtml = `<div class="msg-photo-wrap"><img class="msg-photo" src="${escapeHtml(url)}" alt="Ảnh" decoding="async" data-action="open-lightbox" data-url="${escapeHtml(url)}" onerror="this.parentElement.remove()" /></div>`;
      } else if (url) {
        mediaHtml = `<a class="msg-file-chip" data-action="open-url" data-url="${escapeHtml(url)}">${ICONS.file}<span>Mở ${escapeHtml(m.mediaType || "đính kèm")}</span></a>`;
      }

      const hidePlaceholderText =
        (isPhoto && m.text === "[Ảnh]") ||
        (isGif && m.text === "[GIF]") ||
        (isVideoClip && m.text === "[Video]") ||
        (isAudio && (m.text === "[Tin nhắn thoại]" || m.text === "[Âm thanh]")) ||
        (isSticker && (m.text === "[Sticker]" || m.text.endsWith("[Sticker]")));
      const bodyText = hidePlaceholderText
        ? ""
        : m.text || (m.mediaType && !mediaHtml ? `[${m.mediaType}]` : "");

      const reactions = m.reactions || [];
      const reactionsHtml =
        reactions.length > 0
          ? `<div class="msg-reactions">${reactions
              .map(
                (r) =>
                  `<button class="reaction-pill ${r.isSelf ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canonicalReactionEmoji(r.emoji))}" data-is-self="${r.isSelf ? "1" : "0"}"><span>${escapeHtml(displayReactionEmoji(r.emoji))}</span><span>${r.count}</span></button>`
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
              return `<button class="reaction-more-cell ${active ? "self" : ""}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canon)}" data-is-self="${active ? "1" : "0"}">${displayReactionEmoji(em)}</button>`;
            })
            .join("")}</div>`
        : "";

      const hoverBar = `<div class="msg-hover-bar">${QUICK_REACTIONS.map((em) => {
        const canon = canonicalReactionEmoji(em);
        return `<button class="hover-react-btn" title="Thả ${em}" data-action="toggle-reaction" data-msg-id="${escapeHtml(m.id)}" data-cli-msg-id="${escapeHtml(m.cliMsgId || "")}" data-emoji="${escapeHtml(canon)}" data-is-self="${selfEmojis.has(canon) ? "1" : "0"}">${em}</button>`;
      }).join("")}<button class="hover-act-btn" title="Tất cả cảm xúc" data-action="toggle-more-reactions" data-msg-id="${escapeHtml(m.id)}">${ICONS.plus}</button><span class="hover-bar-sep"></span><button class="hover-act-btn" title="Trả lời" data-action="start-reply" data-msg-id="${escapeHtml(m.id)}" data-sender="${escapeHtml(m.isSelf ? "Bạn" : m.senderName || conv.title)}" data-text="${escapeHtml((m.text || (m.mediaType ? `[${m.mediaType}]` : "")).slice(0, 120))}">${ICONS.reply}</button><button class="hover-act-btn" title="Sao chép" data-action="copy-msg" data-text="${escapeHtml(m.text || "")}">${ICONS.copy}</button></div>`;

      return `${divider}<div id="msg-row-${escapeHtml(m.id)}" class="msg-group-row ${m.isSelf ? "outgoing" : "incoming"} ${conv.platform} ${isGroupStart ? "group-start" : ""} ${isGroupEnd ? "group-end" : ""}" style="${moreOpen ? "z-index:35;" : ""}">${avatarSlot}<div class="msg-bubble-col">${morePopover}${hoverBar}<div class="msg-bubble ${isSticker ? "is-sticker" : ""}">${showSenderName ? `<div class="msg-sender-name" style="color:${senderPal.text}">${escapeHtml(m.senderName)}</div>` : ""}${quoteHtml}${mediaHtml}${bodyText ? `<span class="msg-text-body">${linkifyMessageText(bodyText)}</span>` : ""}<span class="msg-inline-meta"><span>${timeStr}</span>${m.isSelf ? renderMessageTicks(m.status) : ""}</span>${reactionsHtml}</div></div></div>`;
    })
    .join("");
}

export function renderComposerHtml(conv: Conversation | undefined): string {
  if (!conv) return "";
  const acc = accountById(conv.accountId);
  const draft = state.draftByConv[conv.id] || "";
  const reply = state.replyByConv[conv.id] || null;
  const attachment = state.attachmentByConv[conv.id] || null;
  const isOffline = !acc || acc.status !== "online";

  if (conv.canSend === false) {
    return `
      <div class="notice-box" style="display:flex;align-items:center;gap:8px;justify-content:center;">
        ${ICONS.megaphone}
        <span>Kênh thông báo chỉ đọc trên Telegram — tài khoản của bạn không có quyền đăng bài vào kênh này.</span>
      </div>
    `;
  }

  return `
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
    <div class="composer-bar">
      <button
        class="composer-tool-btn"
        title="Đính kèm ảnh hoặc tệp (hoặc dán ảnh Ctrl+V)"
        data-action="pick-file"
        ${state.uploadingFile || state.sendingMessage ? "disabled" : ""}
      >
        ${ICONS.paperclip}
      </button>
      <textarea
        id="composer-input"
        class="composer-textarea"
        rows="1"
        placeholder="${state.uploadingFile ? "Đang chuẩn bị tệp đính kèm..." : `Nhắn tin tới ${escapeHtml(conv.title)}...`}"
        ${state.sendingMessage ? "disabled" : ""}
      >${escapeHtml(draft)}</textarea>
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
  `;
}
