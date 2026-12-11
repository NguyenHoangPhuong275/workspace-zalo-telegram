import { renderTypingDockHtml, syncComposerControls } from "../render/chat";
import {
  conversationById,
  formatTypingText,
  setRegionHtml,
  showToast,
  state,
  syncRegionHtmlCache,
} from "../state";
import type { TypingEventPayload } from "../types";
import { escapeHtml, formatBadge, formatMembers } from "../utils";
import { triggerTransientClass } from "./motion";

let pendingPrependAnchorHeight: number | null = null;
let lastObservedScrollTop = 0;
let smoothScrollBottomUntil = 0;
let lastUserWheelUpAt = 0;
let typingTimers = new Map<string, number>();
let sidebarPanelTimer: number | null = null;

export function pinMessagesToBottomNow(scroller?: HTMLElement | null) {
  const el = scroller || document.getElementById("messages-scroll");
  if (!el) return;
  el.scrollTop = el.scrollHeight;
  lastObservedScrollTop = el.scrollTop;
  state.stickToBottom = true;
  state.showScrollFab = false;
  state.scrollFabUnreadCount = 0;
  syncScrollFabInPlace(false);
}

export function resetScrollStickiness(stick = true) {
  state.stickToBottom = stick;
  smoothScrollBottomUntil = 0;
  lastUserWheelUpAt = 0;
  const el = document.getElementById("messages-scroll");
  lastObservedScrollTop = el ? el.scrollTop : 0;
}

export function noteUserScrollUpIntent() {
  smoothScrollBottomUntil = 0;
  lastUserWheelUpAt = Date.now();
  const el = document.getElementById("messages-scroll");
  if (!el) return;
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
  if (dist > 40) {
    state.stickToBottom = false;
  }
}

export function syncObservedScrollTop(scroller: HTMLElement) {
  const now = Date.now();
  const top = scroller.scrollTop;
  const dist = scroller.scrollHeight - top - scroller.clientHeight;
  const movedUp = top < lastObservedScrollTop - 4;
  lastObservedScrollTop = top;

  if (now < smoothScrollBottomUntil) {
    if (dist <= 24) {
      smoothScrollBottomUntil = 0;
      state.stickToBottom = true;
      state.showScrollFab = false;
      state.scrollFabUnreadCount = 0;
      syncScrollFabInPlace(false);
    }
    return;
  }

  if (dist <= 96) {
    state.stickToBottom = true;
    if (state.scrollFabUnreadCount > 0 || state.showScrollFab) {
      state.scrollFabUnreadCount = 0;
      state.showScrollFab = false;
      syncScrollFabInPlace(false);
    }
    return;
  }

  if ((movedUp || now - lastUserWheelUpAt < 350) && dist > 110) {
    state.stickToBottom = false;
  }

  if (!state.stickToBottom) {
    const shouldShow = dist > 220;
    if (shouldShow !== state.showScrollFab) {
      state.showScrollFab = shouldShow;
      syncScrollFabInPlace(false);
    }
  }
}

export function getPrependAnchorHeight(): number | null {
  return pendingPrependAnchorHeight;
}

export function setPrependAnchorHeight(height: number | null) {
  pendingPrependAnchorHeight = height;
}

export function syncScrollFabInPlace(pulseBadge = false) {
  const fab = document.getElementById("scroll-bottom-fab");
  if (!fab) return;
  const visible = state.showScrollFab || state.scrollFabUnreadCount > 0;
  fab.classList.toggle("visible", visible);
  fab.classList.toggle("has-unread", state.scrollFabUnreadCount > 0);
  const badge = document.getElementById("scroll-fab-badge");
  if (badge) {
    const count = state.scrollFabUnreadCount;
    const nextText = count > 0 ? formatBadge(count) : "";
    const changed = badge.textContent !== nextText;
    if (changed) badge.textContent = nextText;
    badge.classList.toggle("is-empty", count <= 0);
    if (pulseBadge && count > 0 && changed) {
      triggerTransientClass(badge, "badge-pulse", 360);
    }
  }
}

export function toggleReplyKeyboardInPlace(collapsed: boolean): boolean {
  const shell = document.getElementById("reply-kb-shell");
  if (!shell) return false;
  const open = !collapsed;
  shell.classList.toggle("is-open", open);
  const btn = document.getElementById("btn-toggle-reply-kb");
  if (btn) {
    btn.classList.toggle("active", open);
    btn.title = open ? "Ẩn bàn phím bot" : "Hiện bàn phím bot";
  }
  return true;
}

export function scrollMessagesToBottom(smooth = false) {
  state.stickToBottom = true;
  state.showScrollFab = false;
  state.scrollFabUnreadCount = 0;
  syncScrollFabInPlace(false);
  requestAnimationFrame(() => {
    const scroller = document.getElementById("messages-scroll");
    if (!scroller) return;
    if (smooth) {
      smoothScrollBottomUntil = Date.now() + 550;
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    } else {
      smoothScrollBottomUntil = 0;
      scroller.scrollTop = scroller.scrollHeight;
      lastObservedScrollTop = scroller.scrollTop;
    }
  });
}

export function jumpToMessage(msgId: string, silent = false): boolean {
  if (!msgId) return false;
  const row = document.getElementById(`msg-row-${msgId}`);
  if (!row) {
    if (!silent) {
      showToast("Tin nhắn nằm ngoài khung hiện tại — bấm Tải thêm tin nhắn cũ hơn.");
    }
    return false;
  }
  smoothScrollBottomUntil = 0;
  state.stickToBottom = false;
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  triggerTransientClass(row, "msg-highlight", 1250);
  return true;
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTextEditableElement(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (!el) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

export function focusElementNoScroll(id: string, selectAll = false) {
  const el = document.getElementById(id);
  if (!isTextEditableElement(el) || el.disabled) return;
  el.focus({ preventScroll: true });
  if (selectAll && typeof el.select === "function") {
    try {
      el.select();
    } catch {}
  } else if (typeof el.setSelectionRange === "function") {
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {}
  }
}

export function focusComposerWithValue(value: string) {
  requestAnimationFrame(() => {
    const ta = document.getElementById("composer-input") as HTMLTextAreaElement | null;
    if (!ta || ta.disabled) return;
    ta.value = value;
    ta.focus({ preventScroll: true });
    const end = value.length;
    try {
      ta.setSelectionRange(end, end);
    } catch {}
    syncComposerControls(ta);
  });
}

export function syncSearchBarChrome(hasValue: boolean) {
  const clearBtn = document.getElementById("btn-clear-search");
  if (clearBtn) clearBtn.style.display = hasValue ? "inline-flex" : "none";
}

/**
 * Updates a DOM region via setRegionHtml while preserving focus and selection
 * ONLY for active text-editable inputs that already held focus inside that region.
 */
export function renderRegionPreservingFocus(
  key: string,
  el: HTMLElement | null,
  html: string,
  allowedInputIds?: readonly string[],
  onChanged?: () => void
): boolean {
  if (!el) return false;
  const activeEl = document.activeElement;
  const activeId = activeEl?.id || "";
  const shouldRestore = Boolean(
    activeId &&
      isTextEditableElement(activeEl) &&
      el.contains(activeEl) &&
      (!allowedInputIds || allowedInputIds.includes(activeId))
  );
  const selStart = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionStart : null;
  const selEnd = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionEnd : null;
  const selDir = shouldRestore ? (activeEl as HTMLInputElement | HTMLTextAreaElement).selectionDirection : null;

  const changed = setRegionHtml(key, el, html);
  if (!changed) return false;

  onChanged?.();

  if (shouldRestore) {
    const restored = document.getElementById(activeId);
    if (isTextEditableElement(restored) && !restored.disabled) {
      restored.focus({ preventScroll: true });
      if (selStart !== null && typeof restored.setSelectionRange === "function") {
        try {
          restored.setSelectionRange(selStart, selEnd ?? selStart, selDir || "none");
        } catch {}
      }
    }
  }
  return true;
}

export function patchTypingInPlace(convId: string) {
  const conv = conversationById(convId);
  if (!conv) return;
  const typingText = formatTypingText(state.typingByConv[convId], conv.threadType !== "user");

  // 1. Patch single conversation preview row without rebuilding #conv-list
  const prevEl = document.querySelector<HTMLElement>(
    `[data-conv-preview="${CSS.escape(convId)}"]`
  );
  if (prevEl) {
    if (typingText) {
      prevEl.innerHTML = `<span class="conv-typing-text"><span class="typing-dots sm"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span></span>`;
    } else if (conv.lastMessageSender && conv.threadType !== "user") {
      prevEl.innerHTML = `<span class="conv-preview-sender">${escapeHtml(conv.lastMessageSender)}: </span>${escapeHtml(conv.lastMessageText || "Chưa có tin nhắn")}`;
    } else {
      prevEl.textContent = conv.lastMessageText || (conv.username ? `@${conv.username}` : "Chưa có tin nhắn");
    }
  }

  // 2. If active conversation, patch typing dock bubble & chat header subtitle directly
  if (state.selectedConvId === convId) {
    const dockEl = document.getElementById("region-typing-dock");
    setRegionHtml("typingDock", dockEl, renderTypingDockHtml(conv));

    const hdrEl = document.getElementById("chat-header-typing");
    if (hdrEl) {
      if (typingText) {
        hdrEl.className = "typing-status-inline";
        hdrEl.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span>${escapeHtml(typingText)}</span>`;
      } else if (conv.isBot) {
        hdrEl.className = "";
        hdrEl.textContent = `bot${conv.username ? ` · @${conv.username}` : ""}`;
      } else if (conv.isOnline) {
        hdrEl.className = "online-text";
        hdrEl.textContent = "Đang hoạt động";
      } else if (conv.membersCount && conv.membersCount > 0) {
        hdrEl.className = "";
        hdrEl.textContent = `${formatMembers(conv.membersCount)} ${conv.threadType === "channel" ? "người đăng ký" : "thành viên"}`;
      } else {
        hdrEl.className = "";
        hdrEl.textContent =
          conv.threadType === "group" ? "Nhóm" : conv.threadType === "channel" ? "Kênh" : "Cá nhân";
      }
    }
  }
}

export function applyTypingEvent(p: TypingEventPayload) {
  if (!p?.convId) return;
  const senderKey = String(p.senderId || p.senderName || p.peerId || "peer");
  const timerKey = `${p.convId}::${senderKey}`;
  const prevTimer = typingTimers.get(timerKey);
  if (prevTimer !== undefined) window.clearTimeout(prevTimer);

  const now = Date.now();
  const list = (state.typingByConv[p.convId] || []).filter(
    (e) => e.expiresAt > now && e.senderId !== senderKey
  );

  if (p.active) {
    list.push({
      senderId: senderKey,
      senderName: p.senderName || "",
      actionType: p.actionType || "typing",
      expiresAt: now + 6000,
    });
    state.typingByConv[p.convId] = list;
    const t = window.setTimeout(() => {
      typingTimers.delete(timerKey);
      const next = (state.typingByConv[p.convId] || []).filter(
        (e) => e.senderId !== senderKey && e.expiresAt > Date.now()
      );
      if (next.length > 0) state.typingByConv[p.convId] = next;
      else delete state.typingByConv[p.convId];
      patchTypingInPlace(p.convId);
    }, 6000);
    typingTimers.set(timerKey, t);
  } else {
    if (list.length > 0) state.typingByConv[p.convId] = list;
    else delete state.typingByConv[p.convId];
    typingTimers.delete(timerKey);
  }
  patchTypingInPlace(p.convId);
}

export function clearTypingForConversation(convId: string) {
  const prefix = `${convId}::`;
  for (const [key, timerId] of typingTimers) {
    if (key.startsWith(prefix)) {
      window.clearTimeout(timerId);
      typingTimers.delete(key);
    }
  }
  if (state.typingByConv[convId]) {
    delete state.typingByConv[convId];
    patchTypingInPlace(convId);
  }
}

export function pruneExpiredTyping(convId: string) {
  const list = state.typingByConv[convId];
  if (!list || list.length === 0) return;
  const now = Date.now();
  const next = list.filter((e) => e.expiresAt > now);
  if (next.length === list.length) return;
  if (next.length > 0) {
    state.typingByConv[convId] = next;
  } else {
    delete state.typingByConv[convId];
    const prefix = `${convId}::`;
    for (const [key, timerId] of typingTimers) {
      if (key.startsWith(prefix)) {
        window.clearTimeout(timerId);
        typingTimers.delete(key);
      }
    }
  }
  patchTypingInPlace(convId);
}

export function pruneMissingConversationTyping(validConvIds: Set<string>) {
  for (const [key, timerId] of typingTimers) {
    const sep = key.indexOf("::");
    const cid = sep === -1 ? key : key.slice(0, sep);
    if (!validConvIds.has(cid)) {
      window.clearTimeout(timerId);
      typingTimers.delete(key);
    }
  }
  for (const cid of Object.keys(state.typingByConv)) {
    if (!validConvIds.has(cid)) {
      delete state.typingByConv[cid];
    }
  }
}

/**
 * Toggles `.active` directly on existing `.conv-item` rows so CSS selection transitions
 * and `.conv-active-bar` glide smoothly without rebuilding `#conv-list`.
 */
export function patchActiveConversationSelection(convId: string): boolean {
  const listEl = document.getElementById("conv-list");
  if (!listEl) return false;
  const target = listEl.querySelector<HTMLElement>(
    `.conv-item[data-conv-id="${CSS.escape(convId)}"]`
  );
  if (!target) return false;

  const prevActives = listEl.querySelectorAll<HTMLElement>(".conv-item.active");
  for (let i = 0; i < prevActives.length; i++) {
    if (prevActives[i] !== target) prevActives[i].classList.remove("active");
  }
  target.classList.add("active");
  syncRegionHtmlCache("convList", listEl.innerHTML);
  return true;
}

/**
 * Updates sidebar collapsed state and button chrome in-place without rebuilding header HTML,
 * triggering a 1-pass layout change paired with a pure GPU transform/opacity glide.
 */
export function syncSidebarCollapsedInPlace(collapsed: boolean, animate = true) {
  const bodyEl = document.getElementById("hub-body");
  if (bodyEl) {
    const wasCollapsed = bodyEl.classList.contains("sidebar-collapsed");
    if (animate && wasCollapsed !== collapsed) {
      if (sidebarPanelTimer !== null) {
        window.clearTimeout(sidebarPanelTimer);
        sidebarPanelTimer = null;
      }
      bodyEl.classList.remove("sidebar-collapsing", "sidebar-expanding");
      bodyEl.classList.toggle("sidebar-collapsed", collapsed);
      bodyEl.classList.add(collapsed ? "sidebar-collapsing" : "sidebar-expanding");
      sidebarPanelTimer = window.setTimeout(() => {
        sidebarPanelTimer = null;
        bodyEl.classList.remove("sidebar-collapsing", "sidebar-expanding");
      }, 135);
    } else if (!animate && wasCollapsed !== collapsed) {
      if (sidebarPanelTimer !== null) {
        window.clearTimeout(sidebarPanelTimer);
        sidebarPanelTimer = null;
      }
      bodyEl.classList.remove("sidebar-collapsing", "sidebar-expanding");
      bodyEl.classList.toggle("sidebar-collapsed", collapsed);
    }
  }

  const label = collapsed
    ? "Hiện danh sách hội thoại (Ctrl+\\)"
    : "Thu gọn danh sách hội thoại (Ctrl+\\)";
  const aria = collapsed ? "Hiện danh sách hội thoại" : "Thu gọn danh sách hội thoại";

  const headerBtn = document.querySelector<HTMLElement>(".header-sidebar-btn");
  if (headerBtn) {
    headerBtn.classList.toggle("active", collapsed);
    headerBtn.title = label;
    headerBtn.setAttribute("aria-label", aria);
  }

  const railBtn = document.querySelector<HTMLElement>("[data-rail-sidebar-toggle]");
  if (railBtn) {
    railBtn.classList.toggle("active", collapsed);
    railBtn.title = label;
    railBtn.setAttribute("aria-label", aria);
  }

  const restoreBtn = document.getElementById("chat-restore-sidebar-btn");
  if (restoreBtn) {
    restoreBtn.style.display = collapsed ? "inline-flex" : "none";
  }
}
