import { ICONS } from "../icons";
import { state } from "../state";
import type { ChatMessage, Conversation } from "../types";
import { escapeHtml } from "../utils";
import { isRecalledMessage } from "./chat";

const MENU_ESTIMATED_WIDTH = 236;
const MENU_ESTIMATED_HEIGHT = 310;

function computeMenuPlacement(x: number, y: number): { left: number; top: number; origin: string } {
  const maxX = Math.max(8, window.innerWidth - MENU_ESTIMATED_WIDTH);
  const maxY = Math.max(8, window.innerHeight - MENU_ESTIMATED_HEIGHT);
  const left = Math.min(Math.max(8, x), maxX);
  const top = Math.min(Math.max(8, y), maxY);
  const originX = x > maxX ? "right" : "left";
  const originY = y > maxY ? "bottom" : "top";
  return { left, top, origin: `${originY} ${originX}` };
}

function renderConversationMenuItems(conv: Conversation): string {
  const convId = escapeHtml(conv.id);
  const archiveBtn =
    conv.platform === "telegram"
      ? `<button class="ctx-item" data-action="conv-toggle-archive" data-conv-id="${convId}">${ICONS.archive}<span>${conv.isArchived ? "Bỏ lưu trữ" : "Chuyển vào Lưu trữ"}</span></button>`
      : "";

  return `
    <button class="ctx-item" data-action="conv-toggle-pin" data-conv-id="${convId}">
      ${ICONS.pin}<span>${conv.pinned ? "Bỏ ghim hội thoại" : "Ghim hội thoại"}</span>
    </button>
    <button class="ctx-item" data-action="conv-toggle-mute" data-conv-id="${convId}">
      ${conv.isMuted ? ICONS.bell : ICONS.muted}<span>${conv.isMuted ? "Bật thông báo" : "Tắt thông báo"}</span>
    </button>
    <button class="ctx-item" data-action="conv-toggle-unread" data-conv-id="${convId}">
      ${ICONS.unread}<span>${conv.unreadCount > 0 ? "Đánh dấu đã đọc" : "Đánh dấu chưa đọc"}</span>
    </button>
    ${archiveBtn}
    <div class="ctx-sep"></div>
    <button class="ctx-item" data-action="conv-open-info" data-conv-id="${convId}">
      ${ICONS.info}<span>Thông tin hội thoại</span>
    </button>
  `;
}

function renderMessageMenuItems(conv: Conversation, msg: ChatMessage): string {
  const convId = escapeHtml(conv.id);
  const msgId = escapeHtml(msg.id);
  const cliMsgId = escapeHtml(msg.cliMsgId || "");
  const senderId = escapeHtml(msg.senderId || "");
  const senderLabel = escapeHtml(msg.isSelf ? "Bạn" : msg.senderName || conv.title);
  const replySnippet = escapeHtml((msg.text || (msg.mediaType ? `[${msg.mediaType}]` : "")).slice(0, 120));

  const isPinned = (state.pinnedByConv[conv.id] || []).some((p) => p.id === msg.id);
  const recalled = isRecalledMessage(msg);
  const canEdit = !recalled && conv.platform === "telegram" && msg.isSelf && Boolean(msg.text) && !msg.id.includes(".");
  const canDelete = !msg.id.includes(".") && !msg.id.startsWith("local_");

  if (recalled) {
    if (!canDelete) return "";
    return `
      <button class="ctx-item danger" data-action="delete-msg" data-msg-id="${msgId}" data-cli-msg-id="${cliMsgId}" data-sender-id="${senderId}" data-for-all="0">
        ${ICONS.trash}<span>Xóa phía tôi</span>
      </button>
    `;
  }

  const deleteSection = canDelete
    ? `
      <div class="ctx-sep"></div>
      ${
        msg.isSelf || conv.platform === "telegram"
          ? `<button class="ctx-item danger" data-action="delete-msg" data-msg-id="${msgId}" data-cli-msg-id="${cliMsgId}" data-sender-id="${senderId}" data-for-all="1">${ICONS.trash}<span>${conv.platform === "zalo" ? "Thu hồi tin nhắn" : "Xóa cho mọi người"}</span></button>`
          : ""
      }
      <button class="ctx-item danger" data-action="delete-msg" data-msg-id="${msgId}" data-cli-msg-id="${cliMsgId}" data-sender-id="${senderId}" data-for-all="0">
        ${ICONS.trash}<span>Xóa phía tôi</span>
      </button>
    `
    : "";

  return `
    <button class="ctx-item" data-action="start-reply" data-msg-id="${msgId}" data-sender="${senderLabel}" data-text="${replySnippet}">
      ${ICONS.reply}<span>Trả lời</span>
    </button>
    ${canEdit ? `<button class="ctx-item" data-action="start-edit-msg" data-msg-id="${msgId}">${ICONS.edit}<span>Chỉnh sửa</span></button>` : ""}
    <button class="ctx-item" data-action="open-forward" data-conv-id="${convId}" data-msg-id="${msgId}">
      ${ICONS.forward}<span>Chuyển tiếp</span>
    </button>
    <button class="ctx-item" data-action="${isPinned ? "unpin-msg" : "pin-msg"}" data-msg-id="${msgId}">
      ${ICONS.pin}<span>${isPinned ? "Bỏ ghim tin nhắn" : "Ghim tin nhắn"}</span>
    </button>
    ${msg.text ? `<button class="ctx-item" data-action="copy-msg" data-text="${escapeHtml(msg.text)}">${ICONS.copy}<span>Sao chép văn bản</span></button>` : ""}
    ${deleteSection}
  `;
}

export function renderContextMenuHtml(): string {
  const cm = state.contextMenu;
  if (!cm) return "";
  const conv = state.conversations.find((c) => c.id === cm.convId);
  if (!conv) return "";

  const { left, top, origin } = computeMenuPlacement(cm.x, cm.y);
  let itemsHtml = "";

  if (cm.kind === "conversation") {
    itemsHtml = renderConversationMenuItems(conv);
  } else {
    const msg = (state.messagesByConv[conv.id] || []).find((m) => m.id === cm.msgId);
    if (!msg) return "";
    itemsHtml = renderMessageMenuItems(conv, msg);
    if (!itemsHtml) return "";
  }

  return `<div class="ctx-menu" id="ctx-menu" style="--ctx-x:${left}px;--ctx-y:${top}px;--ctx-origin:${origin};">${itemsHtml}</div>`;
}
